/**
 * Guards for the rAF coalescing path in useConversationBuffers (W42-5).
 *
 * The old `updateConvMsgsRaf` armed ONE frame and used the `key` of the call
 * that armed it inside the callback. Consequences, both user-visible as
 * "气泡文字来回跳 / 切过去多一条 / 切回来少一条":
 *
 *  · a write for conversation B while a frame was already armed for A was never
 *    flushed (the callback only ever looked at A) — B's bubble froze;
 *  · the flush re-resolved the view pointer at fire time, so it could commit a
 *    buffer it never wrote.
 *
 * New contract: the pending set holds every conversation that asked for a
 * flush; the callback reads the conversation CURRENT at fire time and only
 * repaints that one. Display-only writes never touch a buffer.
 *
 * Falsification: restoring the old body (`getMessages(key)` captured at arming
 * time) turns the first test red (B is never repainted).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useConversationBuffers } from './useConversationBuffers.ts';
import type { ChatMsg } from '../pages/ChatHelpers.ts';

const msg = (id: string): ChatMsg => ({ id, sender: 'user', text: id, time: 'now' });

describe('useConversationBuffers — rAF flush', () => {
  let frames: Map<number, FrameRequestCallback>;
  let nextId = 1;

  beforeEach(() => {
    frames = new Map();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const fireFrames = () => {
    const cbs = [...frames.values()];
    frames.clear();
    cbs.forEach(cb => cb(0));
  };

  it('flushes the conversation that is CURRENT when the frame fires (a second conv is not dropped)', () => {
    const { result } = renderHook(() => useConversationBuffers());

    // Conversation A (agent a) is on screen; a streaming write arms the frame.
    act(() => {
      result.current.manager.currentConvKey = 'agt_a';
      result.current.setActiveSession('agt_a', 'sess_A', { steal: true });
      result.current.updateConvMsgsRaf('agt_a', () => [msg('a1')], 'sess_A');
    });
    // The user switches to conversation B before the frame runs, and B streams.
    act(() => {
      result.current.manager.currentConvKey = 'agt_b';
      result.current.setActiveSession('agt_b', 'sess_B', { steal: true });
      result.current.updateConvMsgsRaf('agt_b', () => [msg('b1')], 'sess_B');
    });

    act(() => { fireFrames(); });

    // Old implementation flushed only A's captured key → B stayed stale.
    expect(result.current.messages.map(m => m.id)).toEqual(['b1']);
  });

  it('a background-session write never repaints the on-screen transcript', () => {
    const { result } = renderHook(() => useConversationBuffers());

    act(() => {
      result.current.manager.currentConvKey = 'agt_a';
      result.current.setActiveSession('agt_a', 'sess_A', { steal: true });
      result.current.updateConvMsgs('agt_a', () => [msg('a1')], 'sess_A');
      // A late write for session B (not viewed) must land in B's buffer only.
      result.current.updateConvMsgsRaf('agt_a', () => [msg('b1')], 'sess_B');
    });

    act(() => { fireFrames(); });

    expect(result.current.messages.map(m => m.id)).toEqual(['a1']);
    expect(result.current.manager.getBuffer('sess_B')!.map(m => m.id)).toEqual(['b1']);
  });

  it('resetDisplay never writes a buffer (display-only, guarded to the on-screen conv)', () => {
    const { result } = renderHook(() => useConversationBuffers());

    act(() => {
      result.current.manager.currentConvKey = 'agt_a';
      result.current.setActiveSession('agt_a', 'sess_A', { steal: true });
      result.current.updateConvMsgs('agt_a', () => [msg('a1')], 'sess_A');
    });
    expect(result.current.messages.map(m => m.id)).toEqual(['a1']);

    // Stale caller for another conversation: no effect.
    act(() => { result.current.resetDisplay('agt_other'); });
    expect(result.current.messages.map(m => m.id)).toEqual(['a1']);

    // On-screen conversation, buffer untouched — it is a projection reset only.
    act(() => { result.current.resetDisplay('agt_a'); });
    expect(result.current.messages).toEqual([]);
    expect(result.current.manager.getBuffer('sess_A')!.map(m => m.id)).toEqual(['a1']);
  });
});
