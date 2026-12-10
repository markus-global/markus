/**
 * Guards for makeStreamHandlers — the single stream-event contract shared by
 * send() and tryReattachActiveStream (review W3 / SM-1).
 *
 * What these pin that the two old copies did NOT agree on:
 *  · the `output` branch exists in BOTH modes (reattach used to lack it — a
 *    reconnected tool card froze until the next snapshot);
 *  · the view guard applies to reattach only;
 *  · the streaming-bubble fallback applies to reattach only;
 *  · tool start/end/subagent revive `stopped` rows and keep committedSegments
 *    in sync with segments (no duplicate committed rows on repeated starts);
 *  · session_start is routed to the send-side hook and never becomes a commit
 *    row; reattach (no hook) treats it as a no-op;
 *  · onSnapshot exists only in reattach mode.
 *
 * Falsification: deleting the `output` branch, or the reattach fallback, or
 * forcing the view guard on send mode, turns the corresponding test red.
 */
import { describe, it, expect, vi } from 'vitest';
import { makeStreamHandlers, type StreamHandlerOptions } from './streamHandlers.ts';
import type { BufferWriteTarget } from './ConversationBufferManager.ts';
import type { ChatMsg, MsgSegment } from '../pages/ChatHelpers.ts';
import type { ActivityStep } from '../components/ActivityIndicator.tsx';

const toolSeg = (over: Partial<Extract<MsgSegment, { type: 'tool' }>> = {}): MsgSegment => ({
  type: 'tool', key: 'k1', tool: 'shell', status: 'running', ...over,
});

const agentBubble = (id: string, over: Partial<ChatMsg> = {}): ChatMsg => ({
  id, sender: 'agent', text: '', time: 'now', isStreaming: true, segments: [], ...over,
});

interface WriteRecord { key: string; session: BufferWriteTarget; raf: boolean }

function makeHarness(opts: {
  convKey?: string;
  currentConvKey?: string;
  mode?: 'send' | 'reattach';
  agentMsgId?: string;
  routeSession?: string;
  onSessionStart?: (event: any) => void;
} = {}) {
  const convKey = opts.convKey ?? 'conv:agent-a';
  let msgs: ChatMsg[] = [agentBubble(opts.agentMsgId ?? 'a1')];
  const writes: WriteRecord[] = [];
  const activities: Array<{ key: string; step: ActivityStep; session: BufferWriteTarget }> = [];
  const currentConvKeyRef = { current: opts.currentConvKey ?? convKey };
  let routeValue: string = opts.routeSession ?? 's1';
  const options: StreamHandlerOptions = {
    convKey,
    agentMsgId: opts.agentMsgId ?? 'a1',
    route: () => routeValue,
    mode: opts.mode ?? 'send',
    currentConvKeyRef,
    updateConvMsgs: (k, u, s) => { msgs = u(msgs); writes.push({ key: k, session: s, raf: false }); },
    updateConvMsgsRaf: (k, u, s) => { msgs = u(msgs); writes.push({ key: k, session: s, raf: true }); },
    appendConvActivity: (k, step, s) => { activities.push({ key: k, step, session: s }); },
    ...(opts.onSessionStart ? { onSessionStart: opts.onSessionStart } : {}),
  };
  const handlers = makeStreamHandlers(options);
  return {
    handlers,
    get msgs() { return msgs; },
    setMsgs(m: ChatMsg[]) { msgs = m; },
    writes,
    activities,
    currentConvKeyRef,
    setRoute(v: string) { routeValue = v; },
  };
}

const toolRows = (m: ChatMsg) => (m.segments ?? []).filter(s => s.type === 'tool');
const committedToolRows = (m: ChatMsg) => (m.committedSegments ?? []).filter(s => s.type === 'tool');

describe('makeStreamHandlers — text / thinking (both modes)', () => {
  it('onChunk appends prose + text segment to the exact-id bubble, RAF-batched, routed via route()', () => {
    const h = makeHarness();
    h.handlers.onChunk!('hello ');
    h.handlers.onChunk!('world');
    const m = h.msgs[0]!;
    expect(m.text).toBe('hello world');
    expect((m.segments ?? []).filter(s => s.type === 'text')).toHaveLength(1);
    expect(h.writes.every(w => w.raf)).toBe(true);
    expect(h.writes.every(w => w.key === 'conv:agent-a' && w.session === 's1')).toBe(true);
  });

  it('onThinking appends a thinking segment (structured — no inline tags)', () => {
    const h = makeHarness();
    h.handlers.onThinking!('pondering');
    const segs = h.msgs[0]!.segments ?? [];
    expect(segs.some(s => s.type === 'text' && s.thinking === 'pondering')).toBe(true);
    expect(h.msgs[0]!.text).toBe('');
  });

  it('route() is read AT EVENT TIME — a mid-stream session swap routes later writes to the new session', () => {
    const h = makeHarness();
    h.handlers.onChunk!('a');
    h.setRoute('s2');
    h.handlers.onChunk!('b');
    expect(h.writes.map(w => w.session)).toEqual(['s1', 's2']);
  });
});

describe('makeStreamHandlers — mode: send', () => {
  it('has NO view guard — background sends keep feeding their own buffer', () => {
    const h = makeHarness({ currentConvKey: 'conv:agent-B' });
    h.handlers.onChunk!('x');
    expect(h.msgs[0]!.text).toBe('x');
    expect(h.writes).toHaveLength(1);
  });

  it('has NO streaming-bubble fallback — a missing exact id is a no-op, never a sibling turn', () => {
    const h = makeHarness();
    // The exact bubble is GONE (e.g. realigned); a sibling is in flight.
    // Send mode must NOT reach for it — only reattach falls back.
    h.setMsgs([
      { id: 'u1', sender: 'user', text: 'q', time: 'now' },
      agentBubble('other', { isStreaming: true }),
    ]);
    h.handlers.onChunk!('x');
    expect(h.msgs.find(m => m.id === 'other')!.text).toBe('');
  });

  it('carries NO onSnapshot (only reattach receives server snapshots)', () => {
    const h = makeHarness();
    expect(h.handlers.onSnapshot).toBeUndefined();
  });

  it('session_start goes to the onSessionStart hook and becomes NO commit row', () => {
    const onSessionStart = vi.fn();
    const h = makeHarness({ onSessionStart });
    h.handlers.onCommit!({ type: 'session_start', sessionId: 's2', content: '', createdAt: 'now' });
    expect(onSessionStart).toHaveBeenCalledTimes(1);
    expect(onSessionStart.mock.calls[0]![0]).toMatchObject({ type: 'session_start', sessionId: 's2' });
    expect(h.writes).toHaveLength(0);
  });
});

describe('makeStreamHandlers — mode: reattach', () => {
  it('view guard DROPS events while its conversation is not the on-screen one', () => {
    const h = makeHarness({ mode: 'reattach', currentConvKey: 'conv:agent-B' });
    h.handlers.onChunk!('x');
    h.handlers.onActivity!({ tool: 'shell', phase: 'start' });
    expect(h.writes).toHaveLength(0);
    expect(h.msgs[0]!.text).toBe('');
  });

  it('falls back to the LAST in-flight agent bubble when the exact id is gone (id realignment)', () => {
    const h = makeHarness({ mode: 'reattach' });
    h.setMsgs([
      { id: 'u1', sender: 'user', text: 'q', time: 'now' },
      agentBubble('stale'),                       // completed — must NOT receive
      agentBubble('a9', { isStreaming: true }),   // in-flight — must receive
    ]);
    h.handlers.onChunk!('live');
    const a9 = h.msgs.find(m => m.id === 'a9')!;
    const stale = h.msgs.find(m => m.id === 'stale')!;
    expect(a9.text).toBe('live');
    expect(stale.text).toBe('');
  });

  it('carries onSnapshot: replaces text/segments/committedSegments and rebuilds activity chips', () => {
    const h = makeHarness({ mode: 'reattach' });
    h.handlers.onSnapshot!({
      content: 'full answer',
      segments: [
        { type: 'text', content: 'full answer', createdAt: 'now' },
        { type: 'tool', tool: 'shell', status: 'running', arguments: { cmd: 'ls' }, createdAt: 'now' },
        { type: 'tool', tool: 'grep', status: 'done', result: 'ok', durationMs: 12, createdAt: 'now' },
      ],
    });
    const m = h.msgs[0]!;
    expect(m.text).toBe('full answer');
    expect(m.segments).toHaveLength(3);
    expect(m.committedSegments).toHaveLength(3);
    expect(m.isStopped).toBe(false);
    // activity chips rebuilt from restored tool rows: running → start, done → end
    const phases = h.activities.map(a => a.step.phase);
    expect(phases).toEqual(['start', 'end']);
  });

  it('session_start WITHOUT a hook is a no-op (reattach receives snapshots instead)', () => {
    const h = makeHarness({ mode: 'reattach' });
    h.handlers.onCommit!({ type: 'session_start', sessionId: 's2', content: '', createdAt: 'now' });
    expect(h.writes).toHaveLength(0);
  });
});

describe('makeStreamHandlers — commit rows (both modes)', () => {
  it('thinking_commit stores content-empty + thinking; text_commit stores content', () => {
    const h = makeHarness();
    h.handlers.onCommit!({ type: 'thinking_commit', content: 'ponder', createdAt: 't1' });
    h.handlers.onCommit!({ type: 'text_commit', content: 'answer', createdAt: 't2' });
    const committed = h.msgs[0]!.committedSegments ?? [];
    expect(committed).toHaveLength(2);
    expect(committed[0]).toMatchObject({ type: 'text', content: '', thinking: 'ponder' });
    expect(committed[1]).toMatchObject({ type: 'text', content: 'answer' });
    expect(h.writes.every(w => !w.raf)).toBe(true); // structural events write immediately
  });
});

describe('makeStreamHandlers — tool events (both modes share one implementation)', () => {
  it('START pushes a running tool row; a repeated start REVIVES the same row instead of duplicating', () => {
    const h = makeHarness();
    // committedSegments is the snapshot/commit-seeded authoritative log: live
    // tool events sync INTO it when it exists, and never fabricate it.
    h.setMsgs([agentBubble('a1', { committedSegments: [] })]);
    h.handlers.onActivity!({ tool: 'shell', phase: 'start', arguments: { cmd: 'ls' } });
    h.handlers.onActivity!({ tool: 'shell', phase: 'start', arguments: { cmd: 'ls -la' } });
    const m = h.msgs[0]!;
    expect(toolRows(m)).toHaveLength(1);
    expect(toolRows(m)[0]).toMatchObject({ status: 'running', args: { cmd: 'ls -la' } });
    // The seeded committed log receives the SAME revive-or-push transform —
    // no twin rows (the old send copy pushed a second row per start).
    expect(committedToolRows(m)).toHaveLength(1);
    expect(committedToolRows(m)[0]).toMatchObject({ status: 'running' });
    // …and an UNSEEDED log stays unseeded (the commit-event path materialises it).
    const h2 = makeHarness();
    h2.handlers.onActivity!({ tool: 'shell', phase: 'start' });
    expect(h2.msgs[0]!.committedSegments).toBeUndefined();
  });

  it('START revives a soft-disconnect STOPPED tool (never pushes a twin)', () => {
    const h = makeHarness();
    h.setMsgs([agentBubble('a1', { segments: [toolSeg({ status: 'stopped' })] })]);
    h.handlers.onActivity!({ tool: 'shell', phase: 'start', arguments: { cmd: 'ls' } });
    const rows = toolRows(h.msgs[0]!);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'running' });
  });

  it('OUTPUT grows liveOutput on the running tool, RAF-batched — SM-1 gap: present in BOTH modes', () => {
    for (const mode of ['send', 'reattach'] as const) {
      const h = makeHarness({ mode });
      h.setMsgs([agentBubble('a1', { segments: [toolSeg()] })]);
      h.handlers.onActivity!({ tool: 'shell', phase: 'output', output: 'line1\n' });
      h.handlers.onActivity!({ tool: 'shell', phase: 'output', output: 'line2\n' });
      expect(h.writes.every(w => w.raf)).toBe(true);
      expect(toolRows(h.msgs[0]!)[0]).toMatchObject({ liveOutput: 'line1\nline2\n' });
    }
  });

  it('END finalizes running AND stopped rows (done/error), clears liveOutput', () => {
    const h = makeHarness();
    h.setMsgs([agentBubble('a1', { segments: [toolSeg({ status: 'stopped', liveOutput: 'x' })] })]);
    h.handlers.onActivity!({ tool: 'shell', phase: 'end', success: false, result: 'boom', error: 'E', durationMs: 5 });
    const rows = toolRows(h.msgs[0]!);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'error', result: 'boom', error: 'E', durationMs: 5, liveOutput: undefined });
  });

  it('END prefers subagent logs captured on the LIVE segment for the committed row', () => {
    const h = makeHarness();
    const logs = [{ eventType: 'started' as const, content: 'child up' }];
    h.setMsgs([agentBubble('a1', {
      segments: [toolSeg({ tool: 'spawn_subagent', subagentLogs: logs })],
      committedSegments: [toolSeg({ tool: 'spawn_subagent' })],
    })]);
    h.handlers.onActivity!({ tool: 'spawn_subagent', phase: 'end', success: true });
    expect(committedToolRows(h.msgs[0]!)[0]).toMatchObject({ status: 'done', subagentLogs: logs });
  });

  it('SUBAGENT_PROGRESS appends nested logs to a running spawn row (segments + committed)', () => {
    const h = makeHarness();
    h.setMsgs([agentBubble('a1', {
      segments: [toolSeg({ tool: 'spawn_subagents' })],
      committedSegments: [toolSeg({ tool: 'spawn_subagents' })],
    })]);
    h.handlers.onActivity!({
      tool: 'spawn_subagents', phase: 'subagent_progress',
      subagentEvent: { eventType: 'tool_start', content: 'child tool' },
    });
    const m = h.msgs[0]!;
    expect(toolRows(m)[0]).toMatchObject({ subagentLogs: [{ eventType: 'tool_start', content: 'child tool' }] });
    expect(committedToolRows(m)[0]).toMatchObject({ subagentLogs: [{ eventType: 'tool_start', content: 'child tool' }] });
  });

  it('HEARTBEAT is ignored; start/end also emit activity chips routed via route()', () => {
    const h = makeHarness();
    h.handlers.onActivity!({ tool: 'shell', phase: 'heartbeat' });
    expect(h.writes).toHaveLength(0);
    expect(h.activities).toHaveLength(0);
    h.handlers.onActivity!({ tool: 'shell', phase: 'start' });
    h.handlers.onActivity!({ tool: 'shell', phase: 'end', success: true });
    expect(h.activities.map(a => a.step.phase)).toEqual(['start', 'end']);
    expect(h.activities.every(a => a.key === 'conv:agent-a' && a.session === 's1')).toBe(true);
  });

  it('a tool event with no bubble present is a no-op (send mode: no fallback)', () => {
    const h = makeHarness();
    h.setMsgs([]);
    h.handlers.onActivity!({ tool: 'shell', phase: 'start' });
    h.handlers.onActivity!({ tool: 'shell', phase: 'output', output: 'x' });
    expect(h.writes.every(w => w.session === 's1')).toBe(true);
    // writes happened but updaters returned prev unchanged — msgs stay empty
    expect(h.msgs).toHaveLength(0);
  });
});