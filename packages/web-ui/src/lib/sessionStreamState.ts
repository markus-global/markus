/**
 * sessionStreamState — 「某个会话此刻是否正在输出」的**唯一**客户端权威。
 *
 * ## 为什么需要它
 *
 * 这个事实由**服务端**拥有（`ActiveStreamRegistry`），但客户端此前用一堆本地派生量
 * 去**近似**它，彼此寿命不同：
 *   · `sending`（视图级，切 tab 就变）
 *   · `streamingVisual`（带 400ms 最短展示闩）
 *   · `hasStreamingTail(messages)`（依赖已被合并过的显示缓冲，可能带过期 `isStreaming`）
 *   · `getStreamSession()`（其实是**传输附着**登记簿，不是回合存活性）
 * 于是同一瞬间会出现「顶部说工作中、侧栏说空闲」「tab 圆点消失但仍在下文」这类矛盾。
 *
 * ## 契约（单一写者 + 权威否决派生）
 *
 * 写入口只有三个，且共用一套排序规则：
 *   1. `applyServerState`   —— WS 推送（权威，延迟 ~0）
 *   2. `reconcileFromServer` —— 分钟级批量轮询兜底（同样是**服务端**口径）
 *   3. `applyLocalOptimistic` —— 本端发送/停止的即时反馈（**只是提示**）
 *
 *   · 服务端事件按**服务端时间**排序：晚到的旧事件不得覆盖新状态；
 *   · 服务端状态**始终**压过本地乐观提示（权威可否决派生）；
 *   · 只有**真实变化**才通知订阅者。
 *
 * 目的：让「传输登记簿被当成存活性权威」这类误用在**结构上不可能**。
 */

import { useSyncExternalStore } from 'react';

export interface SessionStreamEntry {
  agentId: string;
  streaming: boolean;
  /** 这条状态的来源。`local` 只是提示，随时可被 `server` 覆盖。 */
  source: 'server' | 'local';
  /**
   * 已知的**服务端时间线标记**（毫秒）。
   *
   * 只与服务端时间比较（“晚到的旧事件不得覆盖新状态”）；本地写入**保留**上一次
   * 已知值，绝不伪造服务端时间。0 = 还没见过服务端时间。
   */
  serverAt: number;
  /** 全局写入序号（单调递增）。说明“谁后写”，代替拿本机时钟与服务端时钟比大小。 */
  writeSeq: number;
  /** 本机写入时刻（**仅**用于本地条目的 TTL 回收：本机时钟只与本机时钟比）。 */
  writtenAtLocal: number;
  /**
   * 服务端权威：这一回合正在写的那条 assistant 消息 id（不在流时为空）。
   *
   * 有了它，「在不在生成」与「哪个气泡在生成」出自**同一个事件**，客户端不必再
   * 从每行消息自带的 payload 副本去猜第二个问题。猜错的后果是：一个陈旧信号就能
   * 让某个气泡永远转圈。
   */
  assistantMessageId: string | null;
}

/** 已结束的条目保留多久（仅为让陈旧事件可判断；到点回收，避免无界增长）。 */
const ENTRY_TTL_MS = 10 * 60_000;

/**
 * 一次写入的裁决（纯函数，无副作用）。
 *
 * **唯一可比较的全序只在同一时钟域内**：
 *   · 服务端 vs 服务端 → 比 `serverAt`（服务端信封时间）；晚到的旧事件丢弃；
 *   · 本地写 → 无条件生效（用户当下的意图），不参与与服务端时钟的大小比较；
 *   · 服务端晚于本地到达 → 生效（权威可否决派生）。
 *
 * 入参 `prev` 只需带 `serverAt`，所以本地条目上“保留的已知服务端时间线标记”
 * 也能当作陈旧事件的基准 —— 中间夹一次本地写，旧推送依然会被丢弃。
 */
export function decideStreamStateWrite(
  prev: Pick<SessionStreamEntry, 'serverAt'> | undefined,
  source: 'server' | 'local',
  serverAt: number,
): 'apply' | 'drop-stale-server' {
  if (!prev) return 'apply';
  if (source === 'server' && prev.serverAt > serverAt) return 'drop-stale-server';
  return 'apply';
}

export class SessionStreamState {
  private bySession = new Map<string, SessionStreamEntry>();
  private listeners = new Set<() => void>();
  private _revision = 0;
  private _writeSeq = 0;

  // 稳定引用：useSyncExternalStore 要求 subscribe / getSnapshot 身份不变。
  getRevision = (): number => this._revision;
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };

  /** 服务端推送：权威写入。`at` 必须是**服务端信封时间**（与本地时钟无关）。 */
  applyServerState(
    agentId: string,
    sessionId: string,
    streaming: boolean,
    at = Date.now(),
    assistantMessageId?: string | null,
  ): void {
    const prev = this.bySession.get(sessionId);
    if (decideStreamStateWrite(prev, 'server', at) === 'drop-stale-server') return;
    const nextId = assistantMessageId ?? null;
    const changed = !prev
      || prev.streaming !== streaming
      || prev.assistantMessageId !== nextId;
    this.bySession.set(sessionId, {
      agentId,
      streaming,
      source: 'server',
      serverAt: at,
      writeSeq: ++this._writeSeq,
      writtenAtLocal: Date.now(),
      assistantMessageId: nextId,
    });
    if (changed) this.bump();
  }

  /** 批量轮询兜底：同样是服务端口径，走同一套规则。 */
  reconcileFromServer(agentId: string, streamingBySession: Record<string, boolean>, at = Date.now()): void {
    for (const [sessionId, streaming] of Object.entries(streamingBySession)) {
      this.applyServerState(agentId, sessionId, streaming, at);
    }
  }

  /**
   * 本端乐观提示（发送 / 显式停止的即时反馈）。
   *
   * 排序规则与服务器事件一致：**按时间**，不是按来源。旧的实现是「只要已有服务端
   * 条目就一律拒绝本地写入」，这条规则把**同一个会话的上一回合终态**（服务端
   * `streaming:false`）当成了对本回合的裁决 —— 于是第二次发送之后，直到服务端
   * 推送新的 `streaming:true` 之前，`liveStreamForView` 一直是 false：
   *  · 气泡拿不到「在途」身份（画不出 ActivityIndicator），
   *  · 但同时又不是终态 → 渲染成一个**只有按钮没有正文的空气泡**。
   * 这就是「刚发完消息，看到一个空白气泡，过一会才变成输出中/正文」的机制。
   *
   * 新规则（W42-4 时钟域）：本地写**无条件生效**（它是用户当下的意图，与谁更新
   * 无关）；服务端随后到达的事件依旧压过它 —— 权威仍可否决派生。
   *
   * 为什么不再拿本机时钟比较：`Date.now()`（本机）与服务端信封时间戳是**两个
   * 时钟域**。本机慢几秒，`prev.at >= at` 就把刚发出的消息判成“旧”而丢弃 →
   * 气泡既不在途也非终态 → 只有按钮没有正文的空气泡。排序只对**同域**成立：
   * 服务端 vs 服务端用服务端时间（见 {@link decideStreamStateWrite}），本地写之间用
   * 写入序号（`writeSeq`）。
   */
  applyLocalOptimistic(
    agentId: string,
    sessionId: string,
    streaming: boolean,
    assistantMessageId?: string | null,
  ): void {
    const prev = this.bySession.get(sessionId);
    // 显式传入的 id 优先（本端刚创建的新气泡 id）；undefined = 保留上一次已知的。
    const nextId = assistantMessageId !== undefined
      ? assistantMessageId
      : (prev?.assistantMessageId ?? null);
    const changed = !prev
      || prev.streaming !== streaming
      || prev.assistantMessageId !== nextId;
    this.bySession.set(sessionId, {
      agentId,
      streaming,
      source: 'local',
      // 本地写不伪造服务端时间：保留已知时间线标记，本地域内只记写入序号/时刻。
      serverAt: prev?.serverAt ?? 0,
      writeSeq: ++this._writeSeq,
      writtenAtLocal: Date.now(),
      // Owner 2026-12-22 打断 bug：上一回合的 assistantMessageId 若不换新，新回合
      // 的乐观在途期里 liveBubbleId() 仍指旧气泡 → shouldPaintStreamingBubble 只给
      // 旧气泡画「输出中」，新气泡没有任何流式效果。调用方必须传本回合的新气泡 id。
      assistantMessageId: nextId,
    });
    if (changed) this.bump();
  }

  isStreaming(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    return this.bySession.get(sessionId)?.streaming ?? false;
  }

  /**
   * **服务端确认**该会话正在输出（本地乐观提示不算）。
   *
   * 为什么必须要这个与 {@link isStreaming} 分开的读法：`isStreaming` 把“本地乐观”
   * 也算作在跑（发完消息立刻就看到“输出中”，体验需要如此）。但**基于它做打断
   * 决策**等于让本地提示当权威 —— 发送 → `applyLocalOptimistic(true)` → 下一次发送
   * 读到“在跑” → abort 自己刚起的流。
   *
   * 所以：**渲染可以用 `isStreaming`，决策只能用本方法。** 判据：本地提示只描述
   * “我请求了”，描述不了“它真的在跑”。问不到权威 → 返回 false（宁可不打断）。
   */
  isServerConfirmedStreaming(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false;
    const e = this.bySession.get(sessionId);
    return !!e && e.source === 'server' && e.streaming;
  }

  /**
   * 「此刻唯一那个活着的 assistant 气泡」的 id。
   *
   * 一个回合最多只有一个在飞的 assistant 消息，所以答案**只能是一个 id**，
   * 而不是「每条消息自带的 isStreaming」。没在流的时候返回 null —— 这就是
   * 「没有活跃回合 ⇒ 不可能有活跃气泡」这条不变量的执行点。
   */
  liveBubbleId(sessionId: string | null | undefined): string | null {
    if (!sessionId) return null;
    const e = this.bySession.get(sessionId);
    if (!e || !e.streaming) return null;
    return e.assistantMessageId;
  }

  /** 该 agent 名下**任一**会话在输出 —— 顶部状态徽章与侧栏共用的口径。 */
  isAgentStreaming(agentId: string | null | undefined): boolean {
    if (!agentId) return false;
    for (const e of this.bySession.values()) {
      if (e.agentId === agentId && e.streaming) return true;
    }
    return false;
  }

  /**
   * 需要**整个集合**的渲染点（如团队侧栏）用。这是派生视图，不是另一份真值 ——
   * 写入仍只能经上面三个入口。
   */
  streamingAgentIds(): Set<string> {
    const out = new Set<string>();
    for (const e of this.bySession.values()) if (e.streaming) out.add(e.agentId);
    return out;
  }

  /**
   * 只读投影：所有会话当前条目（含 sessionId）。
   *
   * 给「需要跨会话比较前后两帧」的派生消费者用 —— 目前是提示音（回合结束要响一声）。
   * 它是**读**的视图，不是第二个真值：写入仍然只能经上面三个入口。
   */
  entriesSnapshot(): Array<SessionStreamEntry & { sessionId: string }> {
    return [...this.bySession].map(([sessionId, e]) => ({ sessionId, ...e }));
  }

  /**
   * 回收已结束的旧条目（有界增长）。仍在流的条目一律保留。
   *
   * `now` 是**本机时钟**，所以只能与 `writtenAtLocal`（本机写入时刻）比 ——
   * 绝不能拿它去和服务端的 `serverAt` 做差（本机落后时条目永不回收，领先时
   * 立刻被清）。
   */
  prune(now = Date.now(), maxAgeMs = ENTRY_TTL_MS): void {
    for (const [sessionId, e] of this.bySession) {
      if (!e.streaming && now - e.writtenAtLocal > maxAgeMs) this.bySession.delete(sessionId);
    }
  }

  private bump(): void {
    this._revision += 1;
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        /* 订阅者异常不得影响其他订阅者或状态本身 */
      }
    }
  }
}

export const sessionStreamState = new SessionStreamState();

/**
 * 订阅**任意**会话的存活性变化。返回值（revision）无需使用 —— 调用它本身就让组件在
 * 任何存活性变化时重渲染，供「需要按需读取多个会话」的渲染点使用（如 session tab 栏）。
 */
export function useSessionStreamRevision(): number {
  return useSyncExternalStore(sessionStreamState.subscribe, sessionStreamState.getRevision, sessionStreamState.getRevision);
}

/** 该会话是否在输出（订阅式读取）。 */
export function useSessionStreaming(sessionId: string | null | undefined): boolean {
  useSyncExternalStore(sessionStreamState.subscribe, sessionStreamState.getRevision, sessionStreamState.getRevision);
  return sessionStreamState.isStreaming(sessionId);
}

/** 该 agent 名下是否有会话在输出（订阅式读取）—— 顶部徽章与侧栏同源。 */
export function useAgentSessionStreaming(agentId: string | null | undefined): boolean {
  useSyncExternalStore(sessionStreamState.subscribe, sessionStreamState.getRevision, sessionStreamState.getRevision);
  return sessionStreamState.isAgentStreaming(agentId);
}
