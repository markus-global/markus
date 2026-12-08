/**
 * makeStreamHandlers — the SINGLE implementation of the chat-stream event
 * contract, shared by `send()` (agents.messageStream) and
 * `tryReattachActiveStream` (sessions.reattachStream) in useChatStream.
 *
 * Before (review W3 / SM-1) the two call sites each carried a ~200-line copy
 * of the handler family and the copies had ALREADY drifted: the reattach copy
 * lacked the tool `output` branch, so a reconnected tool card froze until the
 * next snapshot. The factory keeps the real differences as an explicit `mode`
 * parameter — nothing else may fork:
 *
 *  · view guard       — reattach drops events while its conversation is not
 *                       the on-screen one; send keeps feeding its own buffer
 *                       even in the background (routing is by convKey).
 *  · bubble fallback  — reattach may stream into the LAST in-flight agent
 *                       bubble when the exact id is gone (id realignment via
 *                       alignStreamedAgentId, or a newer attach re-created
 *                       it); send mints the bubble itself and never falls
 *                       back — a wrong-id write there would corrupt a sibling
 *                       turn's reply.
 *  · snapshot         — only reattach receives server snapshots (afterSeq=0).
 *
 * `route()` is a THUNK on purpose: send()'s session id is resolved MID-STREAM
 * (the session_start commit event swaps the placeholder for the real id), so
 * every write must read the CURRENT value at event time. Reattach passes a
 * constant.
 *
 * Where the two old copies disagreed on something that was not a real
 * difference, the reattach semantics won (the authoritative implementation is
 * pushed to every call site — the repo's standing methodology):
 *  · tool start/end/subagent matching accepts `stopped` as well as `running`
 *    (a soft-disconnect "stopped" tool is revived, never duplicated);
 *  · committedSegments receives the SAME transform as segments WHEN PRESENT
 *    (it is the snapshot/commit-seeded authoritative log — the old send copy
 *    pushed a second committed row on every repeated start event, duplicating
 *    the tool in the expanded full log; live events sync into a seeded log
 *    but never fabricate one);
 *  · tool `end` prefers subagent logs captured on the live segment for the
 *    committed row (progress may have arrived before the committed row).
 */
import type { RefObject } from 'react';
import type {
  AgentToolEvent, ChatStreamHandlers, StreamCommitEvent, StoredSegment, SubagentProgressEvent,
} from '../api.ts';
import {
  type ChatMsg, type MsgSegment,
  appendLiveOutput, appendSubagentLog, appendTextToSegments, appendThinkingToSegments,
} from '../pages/ChatHelpers.ts';
import type { ActivityStep } from '../components/ActivityIndicator.tsx';
import type { BufferWriteTarget } from './ConversationBufferManager.ts';

export type SessionStartCommit = StreamCommitEvent & { type: 'session_start' };

export interface StreamHandlerOptions {
  /** Conversation buffer key the handlers write into. */
  convKey: string;
  /** The in-flight agent bubble every event is applied to. */
  agentMsgId: string;
  /** Session route — the DEFINITE buffer this stream writes into, read AT EVENT
   *  TIME. Must never be null: send resolves a brand-new turn to
   *  `NEW_CHAT_ID` until `session_start` lands, reattach passes its real id. */
  route: () => string;
  mode: 'send' | 'reattach';
  currentConvKeyRef: RefObject<string>;
  updateConvMsgs: (k: string, u: (p: ChatMsg[]) => ChatMsg[], target: BufferWriteTarget) => void;
  updateConvMsgsRaf: (k: string, u: (p: ChatMsg[]) => ChatMsg[], target: BufferWriteTarget) => void;
  appendConvActivity: (k: string, a: ActivityStep, target: BufferWriteTarget) => void;
  /** send-only: session_start bookkeeping (session resolution, tab promotion).
   *  Reattach receives snapshots instead of session_start, so it passes none. */
  onSessionStart?: (event: SessionStartCommit) => void;
}

/** Tool statuses a live event may legitimately attach to / finalize.
 *  `stopped` counts: soft-disconnect persistence leaves tools stopped, and a
 *  later start/end/subagent event must REVIVE that row, not push a twin. */
const isRevivableTool = (s: MsgSegment, tool: string): s is Extract<MsgSegment, { type: 'tool' }> =>
  s.type === 'tool' && s.tool === tool && (s.status === 'running' || s.status === 'stopped');

export function makeStreamHandlers(opts: StreamHandlerOptions): ChatStreamHandlers {
  const { convKey, agentMsgId, route, mode, updateConvMsgs, updateConvMsgsRaf, appendConvActivity } = opts;

  /** Reattach only streams into the conversation the user is looking at;
   *  send keeps feeding its own buffer regardless of the view. */
  const ownsView = () => mode !== 'reattach' || opts.currentConvKeyRef.current === convKey;

  /** Exact-id first; reattach may fall back to the last in-flight bubble. */
  const bubbleIdx = (msgs: ChatMsg[]): number => {
    const idx = msgs.findIndex(m => m.id === agentMsgId);
    if (idx >= 0) return idx;
    if (mode === 'reattach') {
      for (let j = msgs.length - 1; j >= 0; j--) {
        const m = msgs[j]!;
        if (m.sender === 'agent' && m.isStreaming) return j;
      }
    }
    return -1;
  };

  /** Apply an updater to the in-flight bubble. `raf` batches high-frequency
   *  writes (text/thinking deltas, tool stdout, subagent logs); structural
   *  events (start/end/commit/snapshot) write immediately. */
  const patchBubble = (
    updater: (msg: ChatMsg) => ChatMsg,
    raf: boolean,
  ) => {
    const write = raf ? updateConvMsgsRaf : updateConvMsgs;
    write(convKey, prev => {
      const u = [...prev];
      const i = bubbleIdx(u);
      if (i < 0) return prev;
      u[i] = updater(u[i]!);
      return u;
    }, route());
  };

  // ── tool events ──────────────────────────────────────────────────────────

  /** start: revive a soft-disconnect stopped/running tool of the same name,
   *  else push a new running row. The SAME transform runs on committedSegments
   *  so the always-expanded full log stays in sync (no duplicate rows when a
   *  start event repeats with growing arguments). */
  const handleToolStart = (event: AgentToolEvent) => {
    const toolKey = `${event.tool}_${Date.now()}`;
    const now = new Date().toISOString();
    const reviveOrPush = (list: MsgSegment[]): MsgSegment[] => {
      const arr = [...list];
      for (let i = arr.length - 1; i >= 0; i--) {
        const s = arr[i]!;
        if (isRevivableTool(s, event.tool)) {
          arr[i] = { ...s, status: 'running', args: event.arguments ?? s.args };
          return arr;
        }
      }
      arr.push({ type: 'tool', key: toolKey, tool: event.tool, status: 'running', args: event.arguments, createdAt: now });
      return arr;
    };
    patchBubble(msg => {
      const segments = reviveOrPush(msg.segments ?? []);
      const committedSegments = msg.committedSegments
        ? reviveOrPush(msg.committedSegments)
        : msg.committedSegments;
      return { ...msg, segments, committedSegments, isStreaming: true };
    }, false);
  };

  /** end: finalize the revivable tool row (done/error), clear liveOutput.
   *  Committed rows prefer subagent logs captured on the live segment —
   *  progress may have arrived before this committed row existed. */
  const handleToolEnd = (event: AgentToolEvent) => {
    const now = new Date().toISOString();
    let endedSubagentLogs: SubagentProgressEvent[] | undefined;
    const finalize = (list: MsgSegment[], logsOverride?: SubagentProgressEvent[]): MsgSegment[] => {
      const arr = [...list];
      for (let i = arr.length - 1; i >= 0; i--) {
        const s = arr[i]!;
        if (isRevivableTool(s, event.tool)) {
          if (logsOverride === undefined && s.subagentLogs) endedSubagentLogs = s.subagentLogs;
          arr[i] = {
            ...s,
            status: event.success === false ? 'error' : 'done',
            args: event.arguments ?? s.args,
            result: event.result,
            error: event.error,
            durationMs: event.durationMs,
            liveOutput: undefined,
            createdAt: now,
            subagentLogs: logsOverride !== undefined ? (logsOverride ?? s.subagentLogs) : s.subagentLogs,
          };
          break;
        }
      }
      return arr;
    };
    patchBubble(msg => {
      const segments = finalize(msg.segments ?? []);
      const committedSegments = msg.committedSegments
        ? finalize(msg.committedSegments, endedSubagentLogs)
        : msg.committedSegments;
      return { ...msg, segments, committedSegments, isStreaming: true };
    }, false);
  };

  /** output: RAF-batched stdout chunks on the running tool's liveOutput.
   *  SM-1's gap: reattach used to lack this branch — a reconnected tool card
   *  froze until the next snapshot. Both modes share it now. */
  const handleToolOutput = (event: AgentToolEvent) => {
    patchBubble(msg => {
      const segs = [...(msg.segments ?? [])];
      for (let i = segs.length - 1; i >= 0; i--) {
        const s = segs[i]!;
        if (s.type === 'tool' && s.tool === event.tool && s.status === 'running') {
          segs[i] = { ...s, liveOutput: appendLiveOutput(s.liveOutput, event.output ?? '') };
          break;
        }
      }
      return { ...msg, segments: segs };
    }, true);
  };

  /** subagent_progress: nested logs on the running spawn_subagent(s) row. */
  const handleSubagentProgress = (event: AgentToolEvent) => {
    const appendLog = (list: MsgSegment[]): MsgSegment[] => {
      const next = [...list];
      for (let i = next.length - 1; i >= 0; i--) {
        const s = next[i]!;
        if (s.type === 'tool' && (s.tool === 'spawn_subagent' || s.tool === 'spawn_subagents')
          && (s.status === 'running' || s.status === 'stopped')) {
          next[i] = { ...s, status: 'running', subagentLogs: appendSubagentLog(s.subagentLogs, event.subagentEvent!) };
          break;
        }
      }
      return next;
    };
    patchBubble(msg => {
      const segments = appendLog(msg.segments ?? []);
      const committedSegments = msg.committedSegments ? appendLog(msg.committedSegments) : msg.committedSegments;
      return { ...msg, segments, committedSegments, isStreaming: true };
    }, true);
  };

  // ── snapshot (reattach only) ─────────────────────────────────────────────

  /** The server's authoritative UI snapshot replaces the bubble's text and
   *  segments wholesale, and rebuilds the activity chips from restored tool
   *  rows (the ring replay may have missed early events). */
  const handleSnapshot = (snapshot: { content: string; segments: StoredSegment[] }) => {
    if (!ownsView()) return;
    const segs: MsgSegment[] = (snapshot.segments ?? []).map((s, si) =>
      s.type === 'tool'
        ? {
            type: 'tool' as const,
            key: `${s.tool}_${si}`,
            tool: s.tool ?? 'tool',
            status: (s.status === 'error' ? 'error'
              : s.status === 'running' || s.status === 'stopped' ? 'running' : 'done') as Extract<MsgSegment, { type: 'tool' }>['status'],
            args: s.arguments,
            result: s.result,
            error: s.error,
            durationMs: s.durationMs,
            createdAt: s.createdAt,
            ...(s.subagentLogs?.length ? { subagentLogs: s.subagentLogs } : {}),
          }
        : {
            type: 'text' as const,
            content: s.content ?? '',
            thinking: s.thinking,
            createdAt: s.createdAt,
          },
    );
    updateConvMsgs(convKey, prev => {
      const u = [...prev];
      const i = bubbleIdx(u);
      if (i < 0) return prev;
      u[i] = {
        ...u[i]!,
        text: snapshot.content || u[i]!.text,
        segments: segs,
        committedSegments: segs,
        isStreaming: true,
        isStopped: false,
      };
      return u;
    }, route());
    // Rebuild activity chips from restored tool segments.
    for (const s of segs) {
      if (s.type !== 'tool') continue;
      appendConvActivity(convKey, {
        tool: s.tool,
        phase: s.status === 'running' || s.status === 'stopped' ? 'start' : 'end',
        success: s.status !== 'error',
        arguments: s.args,
        result: s.result,
        error: s.error,
        durationMs: s.durationMs,
        ts: Date.now(),
      }, route());
    }
  };

  // ── the contract ─────────────────────────────────────────────────────────

  const handlers: ChatStreamHandlers = {
    /** Answer prose only — reasoning arrives via onThinking (structured). */
    onChunk: (chunk: string) => {
      if (!ownsView()) return;
      patchBubble(msg => ({
        ...msg,
        text: (msg.text ?? '') + chunk,
        segments: appendTextToSegments(msg.segments ?? [], chunk),
        isStreaming: true,
      }), true);
    },
    onThinking: (thinking: string) => {
      if (!ownsView()) return;
      patchBubble(msg => ({
        ...msg,
        segments: appendThinkingToSegments(msg.segments ?? [], thinking),
        isStreaming: true,
      }), true);
    },
    onActivity: (event: AgentToolEvent) => {
      if (!ownsView()) return;
      if (event.phase === 'heartbeat') return;
      if (event.phase === 'start' || event.phase === 'end') {
        appendConvActivity(convKey, { ...event, phase: event.phase, ts: Date.now() }, route());
      }
      if (event.phase === 'start') handleToolStart(event);
      else if (event.phase === 'end') handleToolEnd(event);
      else if (event.phase === 'output') handleToolOutput(event);
      else if (event.phase === 'subagent_progress' && event.subagentEvent) handleSubagentProgress(event);
    },
    onCommit: (event: StreamCommitEvent) => {
      if (!ownsView()) return;
      // session_start is transport bookkeeping, not a commit row: hand it to
      // the send-side hook (session resolution, tab promotion) and stop.
      // Reattach passes no hook — the event is a no-op there (it receives
      // snapshots instead), matching the old reattach copy's fall-through.
      if (event.type === 'session_start') {
        opts.onSessionStart?.(event as SessionStartCommit);
        return;
      }
      patchBubble(msg => {
        const committed = [...(msg.committedSegments ?? [])];
        committed.push(event.type === 'thinking_commit'
          ? { type: 'text', content: '', thinking: event.content, createdAt: event.createdAt }
          : { type: 'text', content: event.content, createdAt: event.createdAt });
        return { ...msg, committedSegments: committed, isStreaming: true };
      }, false);
    },
  };

  if (mode === 'reattach') handlers.onSnapshot = handleSnapshot;
  return handlers;
}