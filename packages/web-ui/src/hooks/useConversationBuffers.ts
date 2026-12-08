/**
 * useConversationBuffers — Thin React wrapper over ConversationBufferManager.
 *
 * All buffer logic, phase state machine, and write routing live in the pure
 * ConversationBufferManager class. This hook provides:
 * - A stable manager instance (useRef)
 * - React state bridging (BufferWriteResult → setMessages / setActivities)
 * - RAF batching for text streaming updates
 * - Backward-compatible API surface for Team.tsx migration
 */
import { useCallback, useRef, useState, useEffect } from 'react';
import { ConversationBufferManager, type ConvPhase, type BufferWriteTarget, makeConvKey } from '../lib/ConversationBufferManager.ts';
import type { ChatMsg } from '../pages/ChatHelpers.ts';
import type { ActivityStep } from '../components/ActivityIndicator.tsx';
// (chatStore 已删除：agent 存活性统一由 lib/sessionStreamState.ts 的服务端权威决定)

export { type ConvPhase, type BufferWriteTarget } from '../lib/ConversationBufferManager.ts';
export { makeConvKey, parseConvKey, isSessionScopedConvKey } from '../lib/ConversationBufferManager.ts';
export const NEW_CHAT_PLACEHOLDER_ID = ConversationBufferManager.NEW_CHAT_ID;

// isAgentKey 已删除：它唯一的用途是决定「要不要写 chatStore 的 agent-busy 标记」，
// 而 chatStore 已整体退役（存活性权威见 lib/sessionStreamState.ts）。

export function useConversationBuffers(initialMessages?: ChatMsg[]) {
  // W42-3：`useRef(new X())` 的参数**每次渲染都会先求值**再被 React 丢弃 —— React 只
  // 保留首个 ref 值，但 `new ConversationBufferManager()` 已经在每次渲染执行了一遍，
  // 首帧之后所有实例都是垃圾（几百个渲染就是几百个被丢弃的 manager）。
  // 改成惰性初始化：只在 current 为空时构造一次，语义仍是「整个生命周期一个 manager」。
  // 注意：每个渲染仍会求值一次 `null!`，但那是零开销的；昂贵的 `new` 只在首帧发生。
  // 用 `null!` 作初始值（运行时就是 null，紧接着惰性填充）：`mgr` 仍直接是 useRef
  // 的返回值，ESLint 才能把它识别为 ref（而不是依赖数组里缺一个 `mgr`）。
  const mgr = useRef<ConversationBufferManager>(null!);
  if (!mgr.current) mgr.current = new ConversationBufferManager();
  const [messages, setMessages] = useState<ChatMsg[]>(initialMessages ?? []);
  const [sending, setSending] = useState(false);
  const [activities, setActivities] = useState<ActivityStep[]>([]);
  const rafRef = useRef<number | null>(null);
  /** Conversations whose display must be flushed on the next frame. */
  const rafPendingKeys = useRef<Set<string>>(new Set());
  // Bumped whenever a session enters/leaves the per-conversation streaming set.
  // The value is intentionally unused: this state lives in the CALLER's component
  // (the hook is invoked by Team.tsx), so bumping it re-renders the session tab
  // bar even when the change belongs to a session that is NOT the active one.
  // Without it, a background tab's "streaming" dot would only appear/disappear
  // on some unrelated re-render — the membership Set itself is not reactive.
  const [, setStreamMembershipTick] = useState(0);
  const bumpStreamMembership = useCallback(() => setStreamMembershipTick(v => v + 1), []);

  /**
   * Stream-membership helpers with STABLE identity.
   *
   * These are consumed as useCallback deps by useChatStream (see
   * tryReattachActiveStream). When they were inline arrow functions recreated on
   * every render, that callback changed identity every render → Team's
   * "reattach on return" effect re-fired on every render → clearStreamSession
   * bumped stream-membership state unconditionally → infinite render loop
   * (~120 renders/s, 0 DOM changes, 100%+ CPU while the UI was IDLE).
   *
   * Two independent guards now make that loop impossible:
   *  1. identity is stable, so the effect only re-fires on real key changes;
   *  2. the membership tick only bumps when the Set actually changed.
   */
  const getStreamSession = useCallback((k: string) => mgr.current.getStreamSessions(k), []);
  const setStreamSession = useCallback((k: string, s: string) => {
    const changed = mgr.current.addStreamSession(k, s);
    if (changed) bumpStreamMembership();
  }, [bumpStreamMembership]);
  const clearStreamSession = useCallback((k: string, s?: string) => {
    const changed = mgr.current.removeStreamSession(k, s);
    if (changed) bumpStreamMembership();
  }, [bumpStreamMembership]);
  const setActiveSession = useCallback(
    (k: string, s: string, opts?: { steal?: boolean; claimPlaceholder?: boolean }) =>
      mgr.current.setActiveSession(k, s, opts),
    [],
  );
  const clearActiveSession = useCallback((k: string) => mgr.current.clearActiveSession(k), []);

  useEffect(() => () => { if (rafRef.current !== null) cancelAnimationFrame(rafRef.current); }, []);

  const updateConvMsgs = useCallback((key: string, updater: (prev: ChatMsg[]) => ChatMsg[], target: BufferWriteTarget) => {
    const r = mgr.current.updateMessages(key, updater, target);
    if (r.displayChanged && r.newMessages) setMessages(r.newMessages);
    return r;
  }, []);

  /**
   * Coalesce high-frequency streaming writes into ONE React commit per frame.
   *
   * The old version captured the `key` of the call that ARMED the frame and used
   * it in the callback. Two failure modes followed:
   *  · a write for conversation B arriving while the frame was already armed for
   *    A never flushed B (the callback only ever looked at A) → B's bubble froze
   *    until some unrelated write;
   *  · flushing `getMessages(key)` re-resolved the view pointer at fire time, so
   *    the frame could commit a buffer it never wrote.
   * Now the pending set holds every conversation that asked for a flush and the
   * callback reads the CURRENT conversation at fire time — the call-time key is
   * never captured, and a background write can never repaint the on-screen view.
   */
  const updateConvMsgsRaf = useCallback((key: string, updater: (prev: ChatMsg[]) => ChatMsg[], target: BufferWriteTarget) => {
    const r = mgr.current.updateMessages(key, updater, target);
    if (!r.displayChanged) return r;
    rafPendingKeys.current.add(key);
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const pending = rafPendingKeys.current;
        rafPendingKeys.current = new Set();
        // 读取**触发时刻**的当前会话，而不是排帧时的那个 key。
        const curKey = mgr.current.currentConvKey;
        if (!pending.has(curKey)) return;
        const latest = mgr.current.getMessages(curKey);
        if (latest) setMessages([...latest]);
      });
    }
    return r;
  }, []);

  const appendConvActivity = useCallback((key: string, step: ActivityStep, target: BufferWriteTarget) => {
    const r = mgr.current.appendActivity(key, step, target);
    if (r.displayChanged && r.newActivities) setActivities(r.newActivities);
  }, []);

  // Phase transitions. beginStream marks the agent busy for the sidebar; the
  // busy mark is REMOVED only via clearStreamSession below (the single stream
  // lifecycle removal point) — NOT via endStream. This makes add/remove
  // pairing structural: every stream path (done, abort, stop, soft-disconnect
  // → reattach, session switch, retry) eventually calls clearStreamSession,
  // so the sidebar busy state cannot drift or leak.
  const getPhase = useCallback((key: string) => mgr.current.getPhase(key), []);
  const beginLoad = useCallback((key: string) => mgr.current.beginLoad(key), []);
  const beginStream = useCallback((key: string, sessionId?: string) => {
    mgr.current.beginStream(key, sessionId);
  }, []);
  const endStream = useCallback((key: string) => {
    mgr.current.endStream(key);
  }, []);
  // Single teardown entry for abort-like paths (stop / retry / interrupt /
  // channel abort / unmount). Replaces the copy-pasted cleanup sequences in
  // Team.tsx; see ConversationBufferManager.abortStream for the pure logic.
  const abortStream = useCallback((key: string, sessionId?: string | null) => {
    const affected = mgr.current.abortStream(key, sessionId);
    if (affected) bumpStreamMembership();
    if (mgr.current.currentConvKey === key) {
      setSending(false);
      setActivities([]);
    }
  }, [bumpStreamMembership]);
  // View-only reset — the manager owns the full semantics (placeholder draft
  // cleanup under the live-stream guard). No second deletion here: `deleteBuffer(key)`
  // used to destroy the conv-keyed fallback buffer behind the manager's back,
  // a second writer of the same "buffer lifecycle" fact.
  const resetConv = useCallback((key: string, repinTo?: string) => {
    mgr.current.resetConv(key, repinTo);
  }, []);

  // Phase-aware async load
  const loadAndDisplay = useCallback(async (
    sessionId: string,
    convKey: string,
    fetchFn: () => Promise<{ messages: ChatMsg[]; hasMore: boolean; oldestCursor: string | null }>,
  ) => {
    mgr.current.loadingSession = sessionId;
    mgr.current.beginLoad(convKey);
    try {
      const data = await fetchFn();
      const r = mgr.current.applyLoadResult(convKey, sessionId, data.messages);
      if (r.displayChanged && r.newMessages) setMessages(r.newMessages);
      return { count: data.messages.length, hasMore: data.hasMore, oldestCursor: data.oldestCursor };
    } catch {
      if (mgr.current.currentConvKey === convKey && mgr.current.getPhase(convKey) !== 'streaming') {
        setMessages([]);
        mgr.current.completeLoad(convKey);
      }
      return { count: 0, hasMore: false, oldestCursor: null };
    }
  }, []);

  return {
    manager: mgr.current,
    messages,
    sending, setSending,
    activities, setActivities,
    // 单一存储 + 视图指针（模型说明见 ConversationBufferManager 顶部）。
    // 旧的 msgBuffers / sessionMsgCache / activeSession 三件套已不存在：
    // 两个存储 + 一道路由门正是这一族 bug 的温床。
    get buffers() { return mgr.current.buffers; },
    get viewBuffer() { return mgr.current.activeSessions; },
    /** 语义未变：convKey → 当前查看的 bufferId。**只读** —— 写入只能走 setActiveSession。*/
    get activeSessionBuffer() { return mgr.current.activeSessions; },
    get actBuffers() { return mgr.current.actBuffers; },
    get sessionTabsBuffer() { return mgr.current.sessionTabs; },
    // Ref-shaped wrapper for currentConvKey (enables currentConvKeyRef.current = x)
    get currentConvKeyRef() {
      return {
        get current() { return mgr.current.currentConvKey; },
        set current(v: string) { mgr.current.currentConvKey = v; },
      };
    },
    // Ref-shaped wrapper for loadingSession
    get loadingSessionRef() {
      return {
        get current() { return mgr.current.loadingSession; },
        set current(v: string | null) { mgr.current.loadingSession = v; },
      };
    },
    // Methods
    updateConvMsgs, updateConvMsgsRaf, appendConvActivity,
    getPhase, beginLoad, beginStream, endStream, resetConv,
    abortStream,
    loadAndDisplay,
    // Route pinning (must mirror every setActiveSessionId transition so the
    // manager routes background streams to their own session cache — see
    // ConversationBufferManager.activeSession).
    setActiveSession,
    clearActiveSession,
    // Send counter helpers
    incrementSending: (k: string) => mgr.current.incrementSend(k),
    decrementSending: (k: string) => mgr.current.decrementSend(k),
    resetSending: (k: string) => mgr.current.resetSend(k),
    isSendingFor: (k: string) => mgr.current.isSending(k),
    // Stream session helpers. These are the SINGLE add/remove points for the
    // sidebar busy signal: calling setStreamSession marks the agent busy,
    // calling clearStreamSession unmarks it. Every other stream cleanup path
    // in Team.tsx funnels through clearStreamSession.
    setStreamSession,
    clearStreamSession,
    getStreamSession,
    // 会话切换辅助：save 已是 no-op（不存在第二个存储可搬），
    // restore 只做“把指针移到该会话 + 丢掉非 live 的 stale 流式行”。
    saveSessionToCache: (_k?: string, _s?: string) => mgr.current.saveToCache(),
    restoreSessionFromCache: (k: string, s: string) => {
      const msgs = mgr.current.restoreFromCache(k, s);
      setMessages(msgs ?? []);
      return msgs;
    },
    // 会话缓冲的唯一读/写入口（取代直接 .get/.set buffers）。
    readConvMsgs: (k: string) => mgr.current.getMessages(k),
    /** Read a SPECIFIC session's buffer — not the view projection. A stream's
     *  own bookkeeping (empty-bubble recovery, reattach target pick) must answer
     *  "what do I have for MY session", never "what is on screen right now". */
    readSessionMsgs: (sessionId: string) => mgr.current.buffers.get(sessionId),
    writeConvMsgs: (k: string, msgs: ChatMsg[], target: BufferWriteTarget) => {
      const r = mgr.current.updateMessages(k, () => msgs, target);
      if (r.displayChanged && r.newMessages) setMessages(r.newMessages);
      return r;
    },
    /**
     * Re-render the transcript of `key` from its viewed buffer. **Display-only**
     * (never writes a buffer): used when a conversation switch finds no buffered
     * rows yet — the target's buffer is simply empty, so the projection is [].
     * Guarded to the on-screen conversation; a stale caller cannot blank another
     * view.
     */
    resetDisplay: (k: string) => {
      if (mgr.current.currentConvKey === k) setMessages([]);
    },
    /**
     * Re-read and render the viewed buffer of `key` (already resolved by the
     * caller from the manager). Display-only; guarded to the on-screen
     * conversation so a late switch cannot repaint the wrong transcript.
     */
    setDisplayFromBuffer: (k: string) => {
      if (mgr.current.currentConvKey !== k) return;
      setMessages([...(mgr.current.getMessages(k) ?? [])]);
    },
  };
}
