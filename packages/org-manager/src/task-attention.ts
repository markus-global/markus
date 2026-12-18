/**
 * Task attention economy — the single execution point that answers
 * "does this comment wake someone up?".
 *
 * Why this file exists (2026-10-17 ITM/Anteum review):
 * the platform used to answer that question in three different places
 * (mailbox fan-out in `postTaskComment`, live injection in
 * `injectCommentIntoRunningTask`, post-task turns in `handlePostTaskComment`),
 * and every one of them treated "someone wrote a comment" as "you are needed".
 * 60% of wakes ended in `end_turn` — pure noise at ~113k input tokens each.
 *
 * The invariant, stated once:
 *
 *   A comment wakes an agent ONLY IF it names that agent (mention), or it
 *   changes a state that agent must know about (human author, or a reviewer
 *   verdict during review). Everything else is a RECORD — it stays in the
 *   thread and wakes nobody.
 *
 * Separately, and even stricter: a comment is only ever injected INTO a running
 * agent session if a HUMAN wrote it. Agents never interrupt agents — an agent's
 * comment never enters another agent's context while that agent is working.
 */

export type CommentAuthorType = 'agent' | 'human';

export interface CommentAttentionInput {
  /** Author of the comment. */
  authorId: string;
  authorType: CommentAuthorType;
  /** Explicitly addressed agent/user ids. */
  mentions?: string[];
  /** Task status at the moment the comment is posted. */
  taskStatus: string;
  assignedAgentId?: string;
  createdBy?: string;
  reviewerId?: string;
  /**
   * `decision_record` = the delivery of this comment is owned by another
   * channel (status transition), so the comment channel must not fan out.
   */
  commentKind?: string;
}

export type WakeReason = 'mention' | 'human_author' | 'review_verdict' | 'record_only';

export interface WakeTarget {
  agentId: string;
  reason: Exclude<WakeReason, 'record_only'>;
}

export interface CommentAttentionDecision {
  /** Agents to wake immediately. Empty ⇒ record-only. */
  wake: WakeTarget[];
  /** True when nobody is woken and the comment is pure record. */
  recordOnly: boolean;
  reason: WakeReason;
}

const TERMINAL_STATUSES = new Set(['completed', 'accepted', 'archived', 'failed', 'rejected', 'cancelled']);

export function isTerminalTaskStatus(status: string | undefined): boolean {
  return !!status && TERMINAL_STATUSES.has(status);
}

/**
 * Decide who (if anyone) must be woken by this comment.
 *
 * Precedence matters:
 *  1. A decision record never fans out — its delivery is another channel's job.
 *  2. Mentions always wake (explicit addressing is the cheapest signal we have).
 *  3. A human author's comment has ONE default responder: the assignee (the
 *     person who owns the card). The creator is NOT auto-woken — only a
 *     mention reaches them. Two state-dependent exceptions:
 *       - while the task is executing (`in_progress`), the comment is injected
 *         into the running session (context), so no mailbox wake is needed;
 *       - on a terminal card, the assignee's reply is owned by the post-task
 *         turn (`handlePostTaskComment`), so no mailbox wake is needed either.
 *     If the human @mentions the assignee while one of those paths already
 *     delivers the comment, that mention is not doubled.
 *  4. A reviewer posting while the card is in `review` wakes the assignee
 *     (this is a revision verdict).
 *  5. Everything else — including the 2026-10-17 storm case of one agent
 *     posting a long correction on another agent's card — is record-only.
 */
export function resolveCommentAttention(input: CommentAttentionInput): CommentAttentionDecision {
  const mentions = (input.mentions ?? []).filter(id => !!id && id !== input.authorId);

  if (input.commentKind === 'decision_record') {
    return { wake: [], recordOnly: true, reason: 'record_only' };
  }

  const wake: WakeTarget[] = [];
  const seen = new Set<string>();
  const add = (agentId: string | undefined, reason: WakeTarget['reason']) => {
    if (!agentId || agentId === input.authorId || seen.has(agentId)) return;
    seen.add(agentId);
    wake.push({ agentId, reason });
  };

  const { assignedAgentId } = input;

  if (input.authorType === 'human') {
    // The assignee is already reached by another channel when the task is
    // executing (live session inject) or terminal (post-task reply).
    const assigneeAlreadyDelivered =
      input.taskStatus === 'in_progress' || isTerminalTaskStatus(input.taskStatus);

    for (const mid of mentions) {
      if (assigneeAlreadyDelivered && mid === assignedAgentId) continue;
      add(mid, 'mention');
    }

    if (!assigneeAlreadyDelivered) {
      // Non-executing states: only the assignee replies. Creator wake was the
      // bug — the creator now hears about it only via an explicit mention.
      add(assignedAgentId, 'human_author');
    }
  } else {
    for (const mid of mentions) add(mid, 'mention');
    if (input.taskStatus === 'review' && input.reviewerId && input.reviewerId === input.authorId) {
      add(assignedAgentId, 'review_verdict');
    }
  }

  if (wake.length === 0) {
    return { wake: [], recordOnly: true, reason: 'record_only' };
  }
  const reason: WakeReason = wake.some(t => t.reason === 'mention') ? 'mention' : wake[0]!.reason;
  return { wake, recordOnly: false, reason };
}

/**
 * Does this comment belong in a running agent's session?
 *
 * Humans, yes — a person talking to a working agent is the one interruption
 * worth taking. Agents, no — an agent's comment stays in the thread and wakes
 * nobody's context. No buffering, no coalescing, no truncation: it simply does
 * not enter the session.
 */
export function shouldInjectIntoSession(authorType: CommentAuthorType): boolean {
  return authorType === 'human';
}
