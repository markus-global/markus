/**
 * ConversationBufferManager — Pure state machine for per-conversation message
 * buffer management. Zero React dependency; fully unit-testable.
 *
 * ## 模型：一个存储 + 一根指针
 *
 * 消息只有**一份**存储：`buffers: bufferId → ChatMsg[]`。
 * `bufferId` = 会话 id（会话态视图，如 direct 模式的某个 session tab）；
 * 没有会话概念的对话（`ch:*` / `dm:*`）退化为 convKey。
 *
 * `view: convKey → bufferId` **只是一根指针**，表示"这个对话现在在看哪个 buffer"。
 *
 * 于是"显示什么"是**投影**：`display(convKey) = buffers[view(convKey)]`。
 *
 * ## 为什么是这个模型（历史教训）
 *
 * 旧实现是**两个存储**：一份按 convKey 的共享"显示缓冲"，一份按 sessionId 的缓存，
 * 中间再插一道手工维护的**路由门**（`activeSession`）+ 切 tab 时的 save/restore。
 * 由此长出一族补偿机制：`isDisplayRoute`、`isCacheFresher`、`pinnedToOtherSession`、
 * `otherSessionStreaming`、`placeholderTurnBelongsTo`、save/restore……
 * 它们全部只为一件事服务：**猜"这份共享缓冲现在算谁的"。**
 *
 * 猜错就出这些 bug：
 *   - 后台会话的流把内容混进正在看的 tab（气泡漂移/错序/空白）；
 *   - 别的 tab 的 `session_start` 抢走路由门 → 正在看的 tab 增量写进缓存，
 *     气泡突然不动了（"看起来断了，其实服务端还在跑"）；
 *   - 一个 tab 的回合结束去清 Agent 级标记 → 兄弟 tab 被判死。
 *
 * 现在**跨会话污染在类型上就不可表达**：一条流的每一次写入都只可能落在
 * 它自己会话的 buffer 上，没有"这份缓冲算谁的"这个问题，所以也不需要任何补偿机制。
 *
 * 不变量：`buffers[id]` 只由 `id` 所属的会话/对话写入；`view` 只被用户显式切换
 * 或占位→真实 id 的**提升**改写。
 */
import type { ChatMsg, ChatMode } from '../pages/ChatHelpers.ts';
import type { ActivityStep } from '../components/ActivityIndicator.tsx';
import type { ChatSessionInfo } from '../api.ts';
import { insertMsgOrdered } from './messageOrder.ts';

export type ConvPhase = 'idle' | 'loading' | 'ready' | 'streaming';

/**
 * READ-ONLY projection of the view pointer (`convKey → bufferId`).
 *
 * Deliberately exposes `get` only. The pointer has exactly one legitimate writer —
 * `setActiveSession` — because that method also performs **placeholder promotion**
 * (folding the `__new_chat__` buffer into the real session when the server assigns
 * an id). A raw `view.set()` bypasses it: `setActiveSession`'s first line is
 * `if (cur === sessionId) return`, so writing the pointer first makes it return
 * early and SKIP promotion — silently turning the promotion logic into dead code.
 * That is exactly the H4 regression (a brand-new chat's first message vanished and
 * never streamed until the turn ended). Keeping the map private makes the bypass
 * unrepresentable rather than merely discouraged.
 */
export interface ActiveSessionView {
  get(key: string): string | undefined;
}

export interface BufferWriteResult {
  displayChanged: boolean;
  newMessages?: ChatMsg[];
  /** The buffer id that was actually written (`null` target = rejected, nothing written). */
  bufferId?: string;
  /** True when the write was REFUSED because a session-scoped conversation was
   *  given no definite session id. A refusal must never fall back to "whatever
   *  session the user happens to be viewing" — that is exactly how a late WS
   *  message for session A landed in session B (one agent, two session tabs). */
  rejected?: boolean;
}

/**
 * Where a write goes. **No default**: every write must state its target, and
 * TypeScript rejects a bare `undefined`/`null`. The old `sessionId ?? view…`
 * default silently routed un-attributed writes into the currently viewed
 * session, so two tabs of one agent cross-contaminated each other.
 *
 *  · `string`            — a definite session id (session-scoped conv), or the
 *                          convKey for channel/dm (ignored: those buffer by key);
 *  · `{ conv: true }`    — non-session-scoped conversation (`ch:` / `dm:`).
 *                          REFUSED for a session-scoped key (would mix every
 *                          session of an agent into one buffer);
 *  · `{ view: true }`    — explicit "the buffer being viewed" (UI operations on
 *                          the on-screen transcript). With no pointer pinned
 *                          yet this resolves to NEW_CHAT_ID — a definite
 *                          placeholder, never another session.
 */
export type BufferWriteTarget = string | { readonly conv: true } | { readonly view: true };

export interface ActivityWriteResult {
  displayChanged: boolean;
  newActivities?: ActivityStep[];
}

/**
 * 一个会话**窗口的边界**：还能往前翻吗（`hasMore`）、从哪儿翻（`oldestCursor`）。
 *
 * 它与窗口的**内容**（`buffers[id]`）是同一个事实的两半，所以必须**同一个 key**。
 */
export interface WindowBounds {
  hasMore: boolean;
  /** 下一页游标 = 该 buffer 已加载的最早一条消息的时间；null = 没有更早的了。 */
  oldestCursor: string | null;
}

export function makeConvKey(mode: ChatMode, agent: string, channel: string, dmUserId?: string): string {
  return mode === 'channel' ? `ch:${channel}` :
    mode === 'dm' ? `dm:${dmUserId ?? ''}` :
    (agent || '_direct');
}

/**
 * Inverse of makeConvKey: decompose a conv key back into its components.
 * Round-trip: `makeConvKey(parseConvKey(k))` === k for every canonical k
 * (guarded in ConversationBufferManager.test.ts). W6's URL sync needs it —
 * a deep link / refresh / browser-Back must restore exactly the conversation
 * the key names.
 */
export interface ConvKeyParts {
  mode: ChatMode;
  agent: string;
  channel: string;
  dmUserId: string;
}

export function parseConvKey(key: string): ConvKeyParts {
  if (key.startsWith('ch:')) return { mode: 'channel', agent: '', channel: key.slice(3), dmUserId: '' };
  if (key.startsWith('dm:')) return { mode: 'dm', agent: '', channel: '', dmUserId: key.slice(3) };
  return { mode: 'direct', agent: key === '_direct' ? '' : key, channel: '', dmUserId: '' };
}

/**
 * Does this key name a REAL conversation? The placeholders (`_direct`, `dm:`,
 * `ch:`, '') are "no conversation selected yet" — the auto-select fallback
 * churns through them before the agent list lands, and they must not
 * materialize into the URL (W6 sync seam gates on this).
 */
export function isRealConvKey(key: string): boolean {
  if (!key || key === '_direct') return false;
  if (key.startsWith('ch:') || key.startsWith('dm:')) return key.slice(3) !== '';
  return true;
}

/** 会话态视图（`direct`）才按 session 分 buffer；channel/dm 没有会话概念。
 *
 * 导出：这是「一个 key 有没有会话概念」的**唯一判据**，调用方（视图切换时保存指针、
 * 单测）必须用同一个函数，不得各自写一遍前缀判断。 */
export const isSessionScopedConvKey = (key: string): boolean =>
  !!key && !key.startsWith('ch:') && !key.startsWith('dm:') && key !== '_direct';

export class ConversationBufferManager {
  currentConvKey = '';
  loadingSession: string | null = null;

  /** 唯一消息存储：bufferId → messages。 */
  readonly buffers = new Map<string, ChatMsg[]>();
  /** convKey → 当前查看的 bufferId（**指针**，不是路由门）。 */
  private readonly view = new Map<string, string>();

  /** Stable, READ-ONLY projection of `view` (same object identity every access —
   *  an unstable identity here previously caused a 120-renders/s idle loop when it
   *  was used as an effect dependency). */
  private readonly viewReader: ActiveSessionView = { get: (key: string) => this.view.get(key) };

  /** Read the view pointer for `convKey`. Writing goes through the setters below. */
  get activeSessions(): ActiveSessionView { return this.viewReader; }
  readonly actBuffers = new Map<string, ActivityStep[]>();
  readonly sessionTabs = new Map<string, ChatSessionInfo[]>();

  /**
   * 窗口边界：`bufferId → { hasMore, oldestCursor }`。
   *
   * 为什么**必须**和消息存在同一个 key 上：一个会话窗口由「内容」与「边界」两半构成
   * （内容 = `buffers[id]`，边界 = 还能往前翻吗 / 从哪儿翻）。旧实现把内容放在这里
   * （per-buffer），却把边界放在 Team.tsx 的**全局** ref 里 —— 于是**任何**会话的加载都会
   * 覆盖当前视图的边界。用户报障「跨会话搜索，第一次正常，多试几次之后跳错 / 直接显示
   * 该会话最新消息」正是它：换 Agent 的 effect 会为「上次那个会话」发一次背景 soft-refresh，
   * 它与导航自己的加载**并发**，谁最后完成谁写边界；导航要跳的那条目标消息还没加载进来，
   * `loadMore` 的闸门却读到别人的 `hasMore=false` / `oldestCursor=null` → 一次都不翻 →
   * 判定「目标加载失败」→ 回到底部。
   *
   * 铁律：**边界的唯一写者是「加载这个 buffer 的那个请求」**；读侧（翻页闸门）只读这里，
   * 绝不读 React 派生值（见第五轮的教训）。切视图不需要"重置边界"—— 每个 buffer 自带边界。
   */
  private readonly windowBounds = new Map<string, WindowBounds>();

  /** 读「这个 buffer 的窗口边界」。权威、同步、per-buffer。无记录 = 没有更早的历史。 */
  getWindowBounds(bufferId: string): WindowBounds {
    return this.windowBounds.get(bufferId) ?? { hasMore: false, oldestCursor: null };
  }

  /** 写「这个 buffer 的窗口边界」。唯一写者：加载**这个 buffer** 的那个请求。 */
  setWindowBounds(bufferId: string, bounds: WindowBounds): void {
    this.windowBounds.set(bufferId, bounds);
  }

  private phase = new Map<string, ConvPhase>();
  /** 仅非会话态（channel/dm）仍用它：那里"会话 id"不存在，计数无歧义。 */
  private sendCount = new Map<string, number>();
  /** 正向归属记录：本对话下**正在飞**的会话集合。唯一的存活真相。 */
  private streamingSessions = new Map<string, Set<string>>();
  /**
   * 当前 streaming phase 的**归属会话**（预登记窗口用）。
   *
   * `phase` 是 agent 级（一个 convKey = 一个 agent），而流是 session 级。在
   * `session_start` 落定真 id 之前集合为空，旧实现把这个空集读成「任意会话都在流」
   * —— 同 agent 的兄弟 tab 加载 DB 时，缓存里的陈旧 `isStreaming` 行就被当 live
   * 尾巴保留下来（只有按钮没有正文的空气泡）。这里记下这一次 phase 属于哪个
   * session：默认 `__new_chat__`（回合从新会话发起，真 id 还没到），真 id 落定时由
   * `addStreamSession` 提升为真 id。live 判定只认这个归属者。
   */
  private phaseSession = new Map<string, string>();
  private bufferOrder: string[] = [];

  static readonly MAX_MESSAGES = 500;
  static readonly MAX_BUFFERS = 30;
  static readonly NEW_CHAT_ID = '__new_chat__';

  // ── Phase transitions ──

  /**
   * Effective phase for a conversation.
   *
   * The stored phase alone is NOT enough. `phase` is agent-level (one convKey =
   * one agent) while streams are tracked per SESSION, so with two tabs of the
   * same agent streaming at once, one turn finishing calls `endStream()` and
   * collapses the phase to 'ready' while the other turn is still live. Every
   * consumer that gated on the stored phase then declared the surviving turn
   * dead.
   *
   * So the stored phase is an OVERRIDE for the windows where the ownership
   * record cannot speak (pre-registration: `beginStream` flips the phase before
   * `session_start` lands the mark). Whenever the set is non-empty, it wins.
   */
  getPhase(key: string): ConvPhase {
    const stored = this.phase.get(key) ?? 'idle';
    if (stored === 'streaming') return stored;
    return this.hasLiveStream(key) ? 'streaming' : stored;
  }

  /**
   * Is at least one stream genuinely in flight for this conversation?
   * Single source of truth for both "is the agent busy" and the derived phase.
   */
  hasLiveStream(key: string): boolean {
    return (this.streamingSessions.get(key)?.size ?? 0) > 0;
  }

  beginLoad(key: string): void {
    if (this.getPhase(key) !== 'streaming') {
      this.phase.set(key, 'loading');
    }
  }

  completeLoad(key: string): void {
    if (this.getPhase(key) === 'loading') {
      this.phase.set(key, 'ready');
    }
  }

  /**
   * 开始一个流回合。
   *
   * `sessionId` 已知时（retry / reattach 到一个已有会话）直接登记为 phase 归属者；
   * 未知时（新会话发送）默认归 `__new_chat__`，真 id 由 `addStreamSession` 提升。
   * 已有兄弟会话在流时**不**把归属者降级回占位（他们由 `streamingSessions` 集合说话）。
   */
  beginStream(key: string, sessionId?: string): void {
    this.phase.set(key, 'streaming');
    if (!this.streamingSessions.get(key)?.size) {
      this.phaseSession.set(key, sessionId ?? ConversationBufferManager.NEW_CHAT_ID);
    }
  }

  /** Collapse the phase to 'ready' for this turn's end (siblings keep it alive
   * via the ownership set — see getPhase). */
  endStream(key: string): void {
    if (this.getPhase(key) === 'streaming') {
      this.phase.set(key, 'ready');
      this.phaseSession.delete(key);
    }
  }

  /**
   * Point the view at a fresh start (`repinTo`, usually the new-chat placeholder).
   *
   * **View-only reset.** A buffer belongs to its SESSION's lifecycle (DB load /
   * stream teardown / LRU eviction) — never to the view pointer. The old
   * implementation deleted `buffers[view]`, which under concurrent session tabs
   * is whichever session the user happened to be looking at: clicking "new
   * conversation" while session A was streaming destroyed A's live buffer, and
   * A's still-attached SSE then wrote deltas into a void (bubble gone → silent
   * drop). Switching back to A showed only the user message; a page refresh
   * "fixed" it because reattach rebuilt from the server snapshot.
   *
   * The only state a view reset may discard is the placeholder DRAFT — and only
   * when no turn is in flight under it (an in-flight placeholder turn is promoted
   * to its real session by `setActiveSession`; destroying it mid-turn is the same
   * bug one level down). Phase is stream-lifecycle state, not view state: it is
   * owned by beginStream/endStream/abortStream and derived via `getPhase`.
   */
  resetConv(key: string, repinTo?: string): void {
    if (!this.isStreamLiveForSession(key, ConversationBufferManager.NEW_CHAT_ID)) {
      this.buffers.delete(ConversationBufferManager.NEW_CHAT_ID);
      this.windowBounds.delete(ConversationBufferManager.NEW_CHAT_ID);
      this.actBuffers.delete(ConversationBufferManager.NEW_CHAT_ID);
      // Legacy conv-keyed activity fallback (writes with no session id yet).
      this.actBuffers.delete(key);
    }
    if (repinTo) this.writeViewPointer(key, repinTo);
    else this.view.delete(key);
  }

  /**
   * 视图指针的**唯一**写入函数（`this.view.set` 全文件只此一处）。
   *
   * 两个合法调用方向：`setActiveSession`（会话切换/提升）与 `resetConv`（重新钉到
   * 新会话占位）。把写入收口到一个函数，是为了让“绕过占位提升的裸写”在结构上
   * 不可表达 —— W42-4 之前 `restoreFromCache` 就是裸 `view.set` 跳过了提升。
   */
  private writeViewPointer(key: string, sessionId: string): void {
    this.view.set(key, sessionId);
  }

  // ── Message buffer writes ──

  /**
   * Resolve the buffer id a write belongs to — **explicitly**, never by guessing
   * the viewed session.
   *
   * Returns `null` when the request is not answerable (a session-scoped key
   * asked to write into its conv-keyed buffer): the caller must fail visibly
   * instead of silently picking a buffer.
   */
  private resolveBufferId(key: string, target: BufferWriteTarget): string | null {
    // channel/dm/_direct: there is no session concept, so the convKey IS the
    // buffer id. (Passing a session id here is meaningless — ignore it.)
    if (!isSessionScopedConvKey(key)) return key;
    if (typeof target === 'string') return target.length > 0 ? target : null;
    if ('view' in target) {
      // Explicit view write. An unpinned pointer means "no session selected
      // yet" → the placeholder buffer (definite), never another session and
      // never the agent-keyed buffer (which would be a third store).
      return this.viewBufferIdFor(key);
    }
    // `{ conv: true }` on a session-scoped key would collapse every session of
    // this agent into one buffer — refuse rather than corrupt.
    return null;
  }

  updateMessages(
    key: string,
    updater: (prev: ChatMsg[]) => ChatMsg[],
    target: BufferWriteTarget,
  ): BufferWriteResult {
    const id = this.resolveBufferId(key, target);
    if (id === null) return { displayChanged: false, rejected: true };
    let next = updater(this.buffers.get(id) ?? []);
    if (next.length > ConversationBufferManager.MAX_MESSAGES) {
      next = next.slice(-ConversationBufferManager.MAX_MESSAGES);
    }
    this.buffers.set(id, next);
    this.touchBuffer(id);
    this.evictIfNeeded(id);

    // "Changed the display" is now simply: this buffer is the one being viewed.
    const displayChanged = this.currentConvKey === key && this.viewBufferId() === id;
    return { displayChanged, newMessages: displayChanged ? next : undefined, bufferId: id };
  }

  /**
   * Apply a DB load result for `sessionId`.
   *
   * The DB is the ordering authority; a live streaming tail is the only thing
   * the buffer may add. Under this model a load can ONLY touch its own
   * session's buffer, so a background tab's load can never replace the
   * transcript the user is watching — that class of bug is gone by construction.
   */
  applyLoadResult(convKey: string, sessionId: string, msgs: ChatMsg[]): BufferWriteResult {
    const prev = this.buffers.get(sessionId) ?? [];
    const streamLive = this.isStreamLiveForSession(convKey, sessionId);
    const merged = this.mergeDbWithCache(msgs, prev, streamLive);
    this.buffers.set(sessionId, merged);
    this.touchBuffer(sessionId);
    this.evictIfNeeded(sessionId);

    if (this.loadingSession === sessionId) this.completeLoad(convKey);

    // 显示判定必须与 updateMessages / getMessages 用**同一个**指针解析。
    // 旧写法 `(view.get(convKey) ?? convKey) === sessionId` 在指针未钉时退化成
    // 「拿会话 id 和 convKey 比」—— 永远为假，于是 displayChanged 恒假：DB 历史
    // 写进了自己的 buffer，React 却永远不重画。
    // 症状：切回该 agent 时先看到空转圈（resetDisplay 清空），加载完成后只有
    // 输入框；手动刷新或切走再切回（restoreFromCache / setDisplayFromBuffer 走
    // 另一条读路径）才出现历史。
    // 指针未钉时加载者就是「这个视图即将显示谁」的权威（loadingSession 由
    // loadAndDisplay 在每次加载前写入）→ 把指针钉到被加载的会话上，显示随之点亮。
    // 钉在**别的**真会话上时不抢（隔离不回退）；channel/dm（非会话态）不受影响。
    if (isSessionScopedConvKey(convKey) && this.currentConvKey === convKey) {
      const cur = this.view.get(convKey);
      if (cur === undefined && this.loadingSession === sessionId) {
        // 只有「这个视图确实该显示这个会话」时才补钉：加载者就是权威
        // （loadAndDisplay 每次加载前写 loadingSession）。流式中的加载
        // （beginStream 已翻转 phase）显示归实时气泡管，补钉反而会把
        // 占位/旧会话的投影抢过来 —— 排除（race 测试：send before load）。
        const streaming = this.getPhase(convKey) === 'streaming';
        if (!streaming) this.setActiveSession(convKey, sessionId);
      }
    }
    const displayChanged = this.currentConvKey === convKey
      && this.viewBufferIdFor(convKey) === sessionId;
    return { displayChanged, newMessages: displayChanged ? merged : undefined };
  }

  /**
   * Build the buffer as: DB messages first (correct chronological order),
   * then any buffer-only rows (a streaming tail not yet persisted) inserted by
   * createdAt so late WS arrivals stay ordered. Duplicates by id are dropped.
   *
   * Ordering exception: LIVE-streaming agent bubbles are ALWAYS appended last.
   * Their rawCreatedAt is the OPTIMISTIC send time (earlier than the DB user
   * row's createdAt), so chronological insertion would place the in-flight
   * reply ABOVE the user message it answers.
   *
   * AUTHORITY RULE for agent rows: once a turn is over the DB is the sole
   * authority. A buffer-only agent row may therefore ONLY ever be the LIVE tail
   * of a stream still in flight. Any other buffer-only agent row is stale local
   * state whose id was never converged to the persisted messageId — the turn
   * ended while a different conversation was on screen, or the reply was
   * recovered by a reattach / poll (see `alignStreamedAgentId`), or the user
   * navigated away before `done`. It MUST be dropped rather than ordered: its
   * rawCreatedAt is the optimistic send time, so chronological insertion strands
   * a duplicate of the reply ABOVE its own user message (the "duplicate bubble
   * in front" report). The ONLY exception is a client-only terminal marker
   * (error / stopped / empty reply) — that carries the sole copy when a failure
   * never reached the DB, so it is kept.
   */
  private mergeDbWithCache(dbMsgs: ChatMsg[], buffered?: ChatMsg[], streamLive = false): ChatMsg[] {
    if (!buffered || buffered.length === 0) return [...dbMsgs];
    const byId = new Set<string>();
    const out: ChatMsg[] = [];
    for (const m of dbMsgs) {
      byId.add(m.id);
      out.push(m);
    }
    const streamingTail: ChatMsg[] = [];
    const rest: ChatMsg[] = [];
    // 本回合的持久化回复 = DB 的最后一条行（若为 agent）。在途气泡与它是同一回复的
    // 两个身份（本地合成 id `a_…` / `reattach_…` vs 持久化 messageId）：一个回合的
    // 回复只允许渲染一条。若两者 id 不同而都保留，就会看到「DB 的完成态快照」与
    // 「实时气泡」并排/互换 —— 这正是「流式时闪现一个完整气泡后直接进入结束态」的
    // 机制。合并规则：内容以**实时**为准（本地 deltas 领先于 DB 的 partial 快照），
    // 身份用**持久化 id**（React key 稳定 → 不再整条替换闪烁），DB 快照行移除。
    const dbTail = dbMsgs.length > 0 ? dbMsgs[dbMsgs.length - 1] : undefined;
    const dbTailIsAgentRow = !!dbTail && dbTail.sender === 'agent';
    let absorbedDbTailId = false;
    for (const cm of buffered) {
      if (byId.has(cm.id)) continue;
      if (cm.sender === 'agent') {
        const clientMarker = !!(cm.isError || cm.isStopped || cm.emptyReply);
        if (!clientMarker) {
          // DB is the sole authority for agent rows: only a LIVE tail survives.
          if (streamLive && cm.isStreaming) {
            if (dbTailIsAgentRow && dbTail && !absorbedDbTailId) {
              const i = out.findIndex(m => m.id === dbTail.id);
              if (i >= 0) out.splice(i, 1);
              absorbedDbTailId = true;
              streamingTail.push({ ...cm, id: dbTail.id });
              byId.add(dbTail.id);
            } else {
              streamingTail.push(cm);
              byId.add(cm.id);
            }
          }
          // else: stale local copy of an already-persisted reply → drop it.
          continue;
        }
        // client marker: keep (falls through to chronological insert below)
      }
      rest.push(cm);
    }
    for (const cm of rest) {
      if (byId.has(cm.id)) continue;
      // W42-4：插入位置收口到 lib/messageOrder.ts。乐观行（`optimistic: true`，
      // 本机时钟铸造）一律进本地尾段，**不**与服务端行做时间全序比较 —— 本机
      // 时钟与服务器差几秒时，按时间插入会把用户新消息塞到自己上一条回复之上。
      const ordered = insertMsgOrdered(out, cm);
      out.length = 0;
      out.push(...ordered);
      byId.add(cm.id);
    }
    for (const cm of streamingTail) out.push(cm);
    return out;
  }

  // ── Activity buffer ──

  appendActivity(key: string, step: ActivityStep, target: BufferWriteTarget): ActivityWriteResult {
    const bufKey = this.resolveBufferId(key, target);
    if (bufKey === null) return { displayChanged: false };
    const next = [...(this.actBuffers.get(bufKey) ?? []), step];
    this.actBuffers.set(bufKey, next);

    if (this.currentConvKey !== key) return { displayChanged: false };
    // Same projection rule as messages: display only when the written buffer is
    // the one the pointer shows.
    if (this.viewBufferId() === bufKey) return { displayChanged: true, newActivities: next };
    return { displayChanged: false };
  }

  // ── Session (view pointer) ──

  /** The buffer id currently viewed for this conversation. */
  getActiveSession(key: string): string | undefined {
    return this.view.get(key);
  }

  /**
   * Point the view at `sessionId`.
   *
   * One real job beyond assignment: **promote a placeholder buffer**. A turn
   * started from a fresh tab writes its optimistic rows under NEW_CHAT_ID
   * before the server assigns a real id; when `session_start` lands we must fold
   * that buffer into the real one and move the pointer, else the user bubble
   * stays behind under the placeholder and the tab looks half-empty.
   *
   * Never steals the view from another REAL session — a background stream
   * announcing its id must not yank the tab the user is reading.
   */
  setActiveSession(
    key: string,
    sessionId: string,
    opts?: {
      /** 用户**显式**切换（点 session tab / restore）：允许把指针从另一个真会话移走。 */
      steal?: boolean;
      /**
       * 本次落定的真 id **就是**占位缓冲里那批乐观行的身份（`session_start` / 流结果 /
       * 错误信封），即使指针已被切走，也必须把占位行折进本会话。
       */
      claimPlaceholder?: boolean;
    },
  ): void {
    // 没有会话概念的对话（`ch:*` / `dm:*` / `_direct`）**不允许**把指针移到某个会话上。
    //
    // 为什么必须在**唯一写者**这里拦，而不是靠调用方自律：一旦频道的 buffer id 变成
    // 某个 agent 的会话 id，之后每一条群聊写入（乐观气泡、WS 群回复、频道历史刷新）都会
    // 落进那个会话的 buffer —— 用户在「与 agent 的主会话」里看到自己发到群里的消息，
    // 而 DB 里从来没有这条（刷新即消失）。
    //
    // 实测（2026-10-24，localhost:8057）：群发两条消息后，它们作为用户气泡出现在
    // Secretary 的主会话末尾；`chat_messages` 零行。调用现场是视图切换时那句
    // `setActiveSession(prevKey, activeSessionId)` —— 切离群聊时 `activeSessionId` 还是
    // 上一个 direct 会话的 id，于是 `ch:group:…` 被钉到了 `cs_…` 上。
    if (!isSessionScopedConvKey(key)) return;
    const cur = this.view.get(key);
    // 占位提升与视图移动是**同一件事的两半**，必须在同一个写点里发生：
    //  · 指针在占位/未设置上 → 移走时把占位行折进真会话（旧行为）；
    //  · 调用方声明「本次真 id 就是占位行的身份」→ 即使指针已被切走也要折。
    // 旧实现把提升挂在「指针恰好不在真会话」的判断下，一旦用户在 session_start
    // 到达前切走，提升就被静默跳过 → 新会话首条消息切回来就没了。
    if (cur === undefined || cur === ConversationBufferManager.NEW_CHAT_ID || opts?.claimPlaceholder) {
      this.promotePlaceholder(sessionId);
    }
    if (cur === sessionId) return;
    if (cur === undefined || cur === ConversationBufferManager.NEW_CHAT_ID || opts?.steal) {
      this.writeViewPointer(key, sessionId);
      return;
    }
    // View is pinned to a different real session: leave it alone.
  }

  /** Fold the NEW_CHAT placeholder buffer into the real session buffer. */
  private promotePlaceholder(sessionId: string): void {
    const placeholder = this.buffers.get(ConversationBufferManager.NEW_CHAT_ID);
    if (!placeholder || placeholder.length === 0) return;
    const target = this.buffers.get(sessionId) ?? [];
    const ids = new Set(target.map(m => m.id));
    const merged = [...target, ...placeholder.filter(m => !ids.has(m.id))];
    this.buffers.set(sessionId, merged);
    this.touchBuffer(sessionId);
    this.buffers.delete(ConversationBufferManager.NEW_CHAT_ID);
  }

  clearActiveSession(key: string): void {
    this.view.delete(key);
  }

  /**
   * Historically snapshotted the shared display buffer into a per-session cache.
   * There is no second store to snapshot any more — buffers are already keyed by
   * session — so this is intentionally a no-op kept for call-site compatibility.
   */
  saveToCache(): void { /* nothing to move: one store, one pointer */ }

  /**
   * Switch the view to `sessionId` and return its buffer.
   *
   * Stale `isStreaming` rows are dropped unless this session has a live stream,
   * so switching back never renders an old duplicate bubble at the tail.
   */
  restoreFromCache(key: string, sessionId: string): ChatMsg[] | undefined {
    // **不得**裸 `view.set`：换会话时同样要跑占位提升（否则新会话首条消息没了），
    // 且占位行/会话作用域守卫都在 setActiveSession 里。这里是**用户显式切换**，
    // 所以允许移走指针（steal）；但绝不允许抢走用户正在看的**其他**真会话由被动公告引起
    // —— 那条路径不传 steal（见 setActiveSession 的默认行为）。
    this.setActiveSession(key, sessionId, { steal: true });
    const buffered = this.buffers.get(sessionId);
    if (!buffered || buffered.length === 0) return undefined;
    const live = this.isStreamLiveForSession(key, sessionId);
    if (live) return buffered;
    const usable = buffered.filter(m => !(m.sender === 'agent' && m.isStreaming && !m.isStopped));
    if (usable.length === 0) {
      this.buffers.delete(sessionId);
      return undefined;
    }
    this.buffers.set(sessionId, usable);
    return usable;
  }

  /**
   * Is a stream genuinely in flight for `sessionId` in this conversation?
   *
   * An EMPTY set during a `streaming` phase is the pre-registration window
   * (`beginStream` flips the phase before the session mark lands), so it must
   * NOT be read as "no stream".
   */
  private isStreamLiveForSession(convKey: string, sessionId: string): boolean {
    const set = this.streamingSessions.get(convKey);
    if (set?.has(sessionId)) return true;
    // phase 不是 streaming 且集合里也没有本会话 → 本会话没有活流。
    if ((this.phase.get(convKey) ?? 'idle') !== 'streaming') return false;
    if (set && set.size > 0) {
      // 集合里只有别人的会话：/ 有一个占位标记 → 占位回合属于“当前正在看的会话”。
      return this.placeholderTurnBelongsTo(convKey, sessionId);
    }
    // 预登记窗口（phase 已翻转，会话标记还没落）：旧实现在这里对**任意** sessionId
    // 返回 true，于是同 agent 的另一个 tab 加载 DB 时把缓存里的陈旧 isStreaming 行
    // 当 live 尾巴保留下来（空气泡）。现在只认**本次 phase 的归属者**：
    //  · 归属占位（新会话，真 id 未落）→ 只有占位缓冲自己算活；
    //  · 归属已落定的真会话（retry / reattach 到已有会话）→ 只算那一个。
    const owner = this.phaseSession.get(convKey) ?? ConversationBufferManager.NEW_CHAT_ID;
    return owner === sessionId;
  }

  /** A mark under the placeholder belongs to whichever session is being viewed. */
  private placeholderTurnBelongsTo(convKey: string, sessionId: string): boolean {
    const set = this.streamingSessions.get(convKey);
    if (!set || !set.has(ConversationBufferManager.NEW_CHAT_ID)) return false;
    return this.view.get(convKey) === sessionId;
  }

  // ── Send / stream tracking ──

  incrementSend(key: string): void {
    this.sendCount.set(key, (this.sendCount.get(key) ?? 0) + 1);
  }

  decrementSend(key: string): number {
    const n = Math.max(0, (this.sendCount.get(key) ?? 1) - 1);
    this.sendCount.set(key, n);
    return n;
  }

  resetSend(key: string): void {
    this.sendCount.set(key, 0);
  }

  isSending(key: string): boolean {
    return (this.sendCount.get(key) ?? 0) > 0;
  }

  /** Returns true when the membership actually changed (false = already present). */
  addStreamSession(key: string, sid: string): boolean {
    // 真 id 落定 = 本次 streaming phase 的归属者从占位提升到真会话。
    // 只在“还没落定过”时提升，不把姊妹会话的归属抢走。
    if (this.phaseSession.get(key) === ConversationBufferManager.NEW_CHAT_ID) {
      this.phaseSession.set(key, sid);
    }
    const s = this.streamingSessions.get(key) ?? new Set();
    if (s.has(sid)) {
      this.streamingSessions.set(key, s);
      return false;
    }
    s.add(sid);
    this.streamingSessions.set(key, s);
    return true;
  }

  /** Returns true when the membership actually changed (false = nothing to remove). */
  removeStreamSession(key: string, sid?: string): boolean {
    if (sid) {
      const s = this.streamingSessions.get(key);
      if (!s || !s.has(sid)) return false;
      s.delete(sid);
      if (s.size === 0) this.streamingSessions.delete(key);
      // 归属者也已经落定过（不再是占位）时，回合结束就该清掉；占位归属由
      // endStream / abortStream / 提升时改写，不在这里提前清（resetConv 的在途
      // 保护要用它）。
      if (this.phaseSession.get(key) === sid) this.phaseSession.delete(key);
      return true;
    }
    return this.streamingSessions.delete(key);
  }

  getStreamSessions(key: string): Set<string> | undefined {
    return this.streamingSessions.get(key);
  }

  /**
   * Single, idempotent teardown for ANY path that must stop the current
   * send/stream: user stop, double-submit retry, same-session interrupt,
   * channel abort, unmount. Safe to call when nothing is active — returns false
   * so callers can skip follow-up work.
   */
  abortStream(key: string, sessionId?: string | null): boolean {
    let affected = false;

    if ((this.sendCount.get(key) ?? 0) > 0) {
      this.sendCount.set(key, 0);
      affected = true;
    }

    const bufKey = sessionId ?? key;
    if (this.actBuffers.delete(bufKey)) affected = true;

    if (this.getPhase(key) === 'streaming') {
      this.phase.set(key, 'ready');
      this.phaseSession.delete(key);
      affected = true;
    }

    if (sessionId) {
      const had = this.streamingSessions.get(key)?.has(sessionId) ?? false;
      this.removeStreamSession(key, sessionId);
      if (had) affected = true;
    } else if (this.streamingSessions.delete(key)) {
      affected = true;
    }

    return affected;
  }

  // ── Buffer reads ──

  /** The messages to render for this conversation (a projection of `view`). */
  getMessages(key: string): ChatMsg[] | undefined {
    return this.buffers.get(this.viewBufferIdFor(key));
  }

  /** Read a SPECIFIC buffer by id (no view resolution). The rAF flush uses this
   *  so it never re-resolves the pointer to a buffer it did not write. */
  getBuffer(id: string): ChatMsg[] | undefined {
    return this.buffers.get(id);
  }

  getActivities(bufKey: string): ActivityStep[] {
    return this.actBuffers.get(bufKey) ?? [];
  }

  deleteBuffer(id: string): void {
    this.buffers.delete(id);
    this.windowBounds.delete(id);
  }

  // ── Internal ──

  /** The buffer id the pointer of `key` shows. Unpinned session-scoped key =
   *  the NEW_CHAT placeholder ("no session selected yet"). One definition, used
   *  by BOTH the write resolver and the read projection, so a write and the
   *  subsequent read can never disagree about which buffer is on screen. */
  private viewBufferIdFor(key: string): string {
    if (!isSessionScopedConvKey(key)) return key;
    return this.view.get(key) ?? ConversationBufferManager.NEW_CHAT_ID;
  }

  private viewBufferId(): string {
    return this.viewBufferIdFor(this.currentConvKey);
  }

  /**
   * Buffers that must NEVER be destroyed by eviction — the single enforcement
   * point of the invariant "a live stream always has its buffer". Two families:
   *  1. every buffer some conversation's view points at (what the user sees);
   *  2. every buffer with a stream in flight, INCLUDING the pre-registration
   *     window (phase flipped by beginStream before session_start lands the
   *     mark) — a background tab's stream is exactly as live as the viewed one.
   * Evicting a live background buffer is the same bug as resetConv deleting it:
   * the owning SSE keeps writing into a void. Both eviction paths consult this
   * one predicate; neither may invent its own keep-set.
   */
  private protectedBufferIds(): Set<string> {
    const ids = new Set<string>(this.view.values());
    ids.add(this.viewBufferId());
    for (const set of this.streamingSessions.values()) {
      for (const sid of set) ids.add(sid);
    }
    for (const [key, ph] of this.phase) {
      if (ph === 'streaming' && !this.streamingSessions.get(key)?.size) {
        ids.add(ConversationBufferManager.NEW_CHAT_ID);
        ids.add(this.view.get(key) ?? key);
      }
    }
    return ids;
  }

  private evictIfNeeded(currentId: string): void {
    if (this.buffers.size <= ConversationBufferManager.MAX_BUFFERS) return;
    const keep = this.protectedBufferIds();
    keep.add(currentId);
    for (const k of [...this.buffers.keys()]) {
      if (this.buffers.size <= ConversationBufferManager.MAX_BUFFERS) break;
      if (keep.has(k)) continue;
      this.deleteBuffer(k);
      this.actBuffers.delete(k);
    }
  }

  /** Track a buffer write for LRU eviction (oldest first, protected buffers kept). */
  touchBuffer(id: string): void {
    const idx = this.bufferOrder.indexOf(id);
    if (idx !== -1) this.bufferOrder.splice(idx, 1);
    this.bufferOrder.push(id);

    while (this.bufferOrder.length > ConversationBufferManager.MAX_BUFFERS) {
      const oldest = this.bufferOrder.shift()!;
      if (this.protectedBufferIds().has(oldest)) {
        this.bufferOrder.push(oldest);
        break;
      }
      this.deleteBuffer(oldest);
      this.actBuffers.delete(oldest);
    }
  }
}
