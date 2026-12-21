/**
 * Same-session human_chat supersede (double-bubble fix).
 *
 * Invariant: at most ONE queued human_chat item exists per (session, sender).
 * A newer human_chat enqueue folds every still-queued older human_chat item of
 * the same session+sender into itself (oldest first) and marks the older item
 * `merged`.
 *
 * Incident: session cs_5c0cc25382b347e7 had two queued human_chat items after
 * two "interrupt & resend" actions; both became turns (LIFO), producing two
 * assistant rows and reversed answer order.
 */
import { describe, it, expect, vi } from 'vitest';
import { AgentMailbox } from '../src/mailbox.js';
import { EventBus } from '../src/events.js';
import { WORK_UNIT_REF } from '@markus/shared';

const AGENT_ID = 'agt_supersede_test';
const SID = 'cs_5c0cc25382b347e7';
const SENDER = 'user_3cd21fb3205979a0ba7f8978';

function makeMailbox() {
  const eventBus = new EventBus();
  return { mailbox: new AgentMailbox(AGENT_ID, eventBus), eventBus };
}

function chat(
  mailbox: AgentMailbox,
  content: string,
  opts: {
    sessionId?: string | null;
    senderId?: string | null;
    round?: number;
    resolve?: (v: string) => void;
  } = {},
) {
  const round = opts.round ?? 2;
  const sessionId = opts.sessionId === undefined ? SID : opts.sessionId;
  const senderId = opts.senderId === undefined ? SENDER : opts.senderId;
  return mailbox.enqueue(
    'human_chat',
    { summary: content.slice(0, 40), content },
    {
      priority: 0,
      pipeline: undefined,
      metadata: {
        ...(senderId ? { senderId } : {}),
        ...(sessionId ? { dbSessionId: sessionId } : {}),
      },
      workUnitRef: sessionId ? WORK_UNIT_REF.chat(sessionId, round) : null,
      refOrigin: sessionId ? 'turn' : undefined,
      ...(opts.resolve ? { runtime: { responsePromise: { resolve: opts.resolve, reject: () => {} } } } : {}),
    } as never,
  );
}

describe('human_chat: one queued turn per (session, sender)', () => {
  it('a newer message supersedes an older queued message of the same session', () => {
    const { mailbox } = makeMailbox();
    const first = chat(mailbox, '你在干什么？', { round: 2 });
    const second = chat(mailbox, '别测移动端，先把桌面端的效果验证完', { round: 3 });

    const queued = mailbox.getQueuedItems();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.id).toBe(second.id);
    expect(queued[0]!.payload.content).toBe(
      '你在干什么？\n\n---\n\n别测移动端，先把桌面端的效果验证完',
    );
    // The superseded item is settled as merged (content preserved in the survivor)
    // and removed from the queue — it must never become its own turn.
    expect(first.status).toBe('merged');
    expect(first.mergedInto).toBe(second.id);
    expect(mailbox.getById(first.id)).toBeUndefined();
  });

  it('different sender in the same session does not supersede', () => {
    const { mailbox } = makeMailbox();
    chat(mailbox, 'from A', { senderId: 'user_A', round: 2 });
    chat(mailbox, 'from B', { senderId: 'user_B', round: 3 });
    expect(mailbox.getQueuedItems()).toHaveLength(2);
  });

  it('different session does not supersede', () => {
    const { mailbox } = makeMailbox();
    chat(mailbox, 'in session 1', { sessionId: 'cs_one', round: 2 });
    chat(mailbox, 'in session 2', { sessionId: 'cs_two', round: 3 });
    expect(mailbox.getQueuedItems()).toHaveLength(2);
  });

  it('items without a session id are never superseded (conservative)', () => {
    const { mailbox } = makeMailbox();
    chat(mailbox, 'new session 1', { sessionId: null });
    chat(mailbox, 'new session 2', { sessionId: null });
    expect(mailbox.getQueuedItems()).toHaveLength(2);
  });

  it('settles the superseded item responsePromise with [merged] so the caller cannot hang', () => {
    const { mailbox } = makeMailbox();
    const resolveFirst = vi.fn();
    chat(mailbox, 'older', { round: 2, resolve: resolveFirst });
    chat(mailbox, 'newer', { round: 3 });
    expect(resolveFirst).toHaveBeenCalledTimes(1);
    expect(resolveFirst).toHaveBeenCalledWith('[merged]');
  });

  it('does not touch an already-claimed (processing) older item', () => {
    const { mailbox } = makeMailbox();
    const first = chat(mailbox, 'in flight', { round: 2 });
    const claimed = mailbox.dequeue();
    expect(claimed?.id).toBe(first.id);
    chat(mailbox, 'newer', { round: 3 });

    // The claimed item is out of the queue: its content must be untouched.
    expect(claimed!.id).toBe(first.id);
    expect(claimed!.payload.content).toBe('in flight');
    expect(mailbox.getQueuedItems()).toHaveLength(1);
    expect(mailbox.getQueuedItems()[0]!.payload.content).toBe('newer');
  });
});
