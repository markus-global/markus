/**
 * Guards for the **single-writer** message buffer contract (W42-5).
 *
 * The bug family these pin (all user-visible in the same shape: "气泡文字来回跳 /
 * 切过去凭空多一条 / 切回来少一条"):
 *
 *  1. `bufferIdFor` used to default an un-attributed write to **the session the
 *     user happens to be viewing** (`sessionId ?? view.get(key) ?? key`). With one
 *     agent open in two session tabs, a late WS message / late stream event for
 *     session A landed in session B's buffer.
 *  2. A session-scoped conversation could be written into its conv-keyed buffer
 *     (`key` = agent id), silently creating a THIRD store nobody reads.
 *  3. `{ view: true }` with no pointer pinned must resolve to the NEW_CHAT
 *     placeholder (a definite buffer), never to another session and never to the
 *     conv key.
 *
 * Falsification: restoring the old `bufferIdFor` / `updateMessages` signature
 * turns the second and third tests red (the write is routed by whatever the old
 * default resolves to), and the source-guard file pins the removal textually.
 */
import { describe, it, expect } from 'vitest';
import { ConversationBufferManager } from './ConversationBufferManager.ts';
import type { ChatMsg } from '../pages/ChatHelpers.ts';

const msg = (id: string, text: string): ChatMsg => ({
  id, sender: 'user', text, time: 'now',
});

describe('ConversationBufferManager — explicit write targets only', () => {
  it('a definite sessionId routes to THAT session — never the viewed one (two tabs, one agent)', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt_a';
    // User is looking at session B.
    mgr.setActiveSession('agt_a', 'sess_B', { steal: true });
    mgr.updateMessages('agt_a', () => [msg('b1', 'B 的首条')], 'sess_B');

    // A late event that belongs to session A arrives with its own id.
    const r = mgr.updateMessages('agt_a', prev => [...prev, msg('a_late', 'A 的迟到消息')], 'sess_A');

    expect(r.rejected).toBeFalsy();
    expect(r.bufferId).toBe('sess_A');
    expect(mgr.buffers.get('sess_A')!.map(m => m.id)).toEqual(['a_late']);
    // The viewed session must stay untouched — this is the contamination bug.
    expect(mgr.buffers.get('sess_B')!.map(m => m.id)).toEqual(['b1']);
    // …and the write must not repaint the on-screen transcript.
    expect(r.displayChanged).toBe(false);
  });

  it('a session-scoped key refuses a conv-keyed write instead of collapsing all sessions into one buffer', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt_a';
    mgr.setActiveSession('agt_a', 'sess_A', { steal: true });

    const r = mgr.updateMessages('agt_a', prev => [...prev, msg('x', 'nope')], { conv: true });

    expect(r.rejected).toBe(true);
    expect(r.displayChanged).toBe(false);
    expect(r.bufferId).toBeUndefined();
    // No third store keyed by the agent id, and the viewed buffer untouched.
    expect(mgr.buffers.get('agt_a')).toBeUndefined();
    expect(mgr.buffers.get('sess_A')).toBeUndefined();
  });

  it('an explicit view write with no pointer pinned lands on the NEW_CHAT placeholder (not another session, not the conv key)', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt_a';
    // No setActiveSession yet: the pointer is unpinned.
    const r = mgr.updateMessages('agt_a', () => [msg('u1', '新会话第一句')], { view: true });

    expect(r.bufferId).toBe(ConversationBufferManager.NEW_CHAT_ID);
    expect(mgr.buffers.get(ConversationBufferManager.NEW_CHAT_ID)!.map(m => m.id)).toEqual(['u1']);
    expect(mgr.buffers.get('agt_a')).toBeUndefined();
  });

  it('channel/dm conversations are keyed by their convKey regardless of the target shape', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'ch:group:g1';
    // Even a bogus session id cannot move a channel write into a session buffer.
    const r = mgr.updateMessages('ch:group:g1', () => [msg('m1', '群里的话')], 'cs_secretary');

    expect(r.bufferId).toBe('ch:group:g1');
    expect(mgr.buffers.get('cs_secretary')).toBeUndefined();
    expect(r.displayChanged).toBe(true);
  });

  it('activity writes obey the same target resolution (refused rather than guessed)', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt_a';
    mgr.setActiveSession('agt_a', 'sess_A', { steal: true });

    const rejected = mgr.appendActivity('agt_a', { tool: 'shell', phase: 'start', ts: 1 }, { conv: true });
    expect(rejected.displayChanged).toBe(false);
    expect(mgr.actBuffers.has('agt_a')).toBe(false);

    const ok = mgr.appendActivity('agt_a', { tool: 'shell', phase: 'start', ts: 2 }, 'sess_A');
    expect(ok.displayChanged).toBe(true);
    expect(mgr.actBuffers.get('sess_A')!.length).toBe(1);
  });

  it('getBuffer(id) reads a specific buffer without touching the view pointer', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt_a';
    mgr.setActiveSession('agt_a', 'sess_A', { steal: true });
    mgr.updateMessages('agt_a', () => [msg('a1', 'A')], 'sess_A');
    mgr.updateMessages('agt_a', () => [msg('b1', 'B')], 'sess_B');

    expect(mgr.getBuffer('sess_B')!.map(m => m.id)).toEqual(['b1']);
    expect(mgr.getMessages('agt_a')!.map(m => m.id)).toEqual(['a1']);
  });
});
