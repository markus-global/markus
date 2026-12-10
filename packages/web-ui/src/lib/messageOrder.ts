/**
 * messageOrder — 「一条新消息插在哪里」的**唯一**事实源。
 *
 * ## 为什么需要它（W42-4）
 *
 * 消息时间戳来自两个时钟域：
 *   · **服务端**：DB 行 / WS 行的 `createdAt`（服务端时钟）；
 *   · **本机**：乐观气泡（刚发出的用户消息、刚铸造的 agent 占位气泡）的
 *     `rawCreatedAt`，来自 `new Date()`（本机时钟）。
 *
 * 旧实现把两者放进**同一个全序**比较（`Date.parse(a.rawCreatedAt)` 互相插队）。
 * 本机时钟只要与服务器差几秒，就会把乐观行插到服务端行之间 —— 用户看到自己的
 * 新消息出现在上一条回复之上、或回复出现在自己提问之前。
 *
 * ## 规则（三条，别再加第四条）
 *
 * 1. **显式时钟域**：`optimistic: true` = 本机时钟铸造，绝不按时间与服务端行比较。
 *    「它是不是新消息」不靠时间戳猜，靠这个显式标记（缺字段推断语义是两个事实源）。
 * 2. **服务端段内部**：仍按 `rawCreatedAt` 排序（同一时钟域内的全序是合法的）。
 * 3. **本地尾段**：乐观行一律排在服务端段之后，行与行之间只认**到达顺序**
 *    （同刻 / 乱序 / 时钟偏移都不改变它们的相对位置）。服务端行不得跨过本地尾段。
 *
 * 纯函数、无副作用，便于把「时钟不能混用」固化成回归测试。
 */

import type { ChatMsg } from '../pages/ChatHelpers.ts';

/** 一条消息的时间戳属于哪个时钟域。 */
export type MsgClock = 'server' | 'local';

/** 显式判据：`optimistic: true` → 本机时钟；其余 → 服务端时钟。 */
export function msgClock(msg: ChatMsg): MsgClock {
  return msg.optimistic ? 'local' : 'server';
}

/**
 * 新消息应插入的下标。
 *
 * - 乐观行（local）→ 数组末尾（服务端段之后），保持到达顺序；
 * - 服务端行 → 在**服务端段**内按时间定位；扫描到第一条本地行即停，
 *   绝不越过本地尾段。
 * - 时间戳缺失 / 无法解析 → 追加到末尾（与旧行为一致：append-like）。
 */
export function insertionIndex(msgs: readonly ChatMsg[], msg: ChatMsg): number {
  // 本地行永远进本地尾段：末尾。
  if (msgClock(msg) === 'local') return msgs.length;
  const t = msg.rawCreatedAt ? Date.parse(msg.rawCreatedAt) : NaN;
  if (!Number.isFinite(t)) return msgs.length;
  // 服务端段 = 到第一条本地行为止的前缀（insertMsgOrdered 只在该前缀内按时间插入，
  // 所以这条不变量由本模块自己维持）。服务端行**绝不**落到本地尾段之后。
  const firstLocal = msgs.findIndex(m => msgClock(m) === 'local');
  let i = firstLocal === -1 ? msgs.length : firstLocal;
  while (i > 0) {
    const prev = msgs[i - 1]!;
    const pt = prev.rawCreatedAt ? Date.parse(prev.rawCreatedAt) : NaN;
    // 缺失时间的服务端行视作「更早的未知」：新消息落在它之后。
    if (!Number.isFinite(pt) || pt <= t) break;
    i--;
  }
  return i;
}

/**
 * 把 `msg` 按上面三条规则插入 `msgs`。幂等：同 id 已存在 → 原数组原样返回
 * （返回同一引用，调用方可用引用判等跳过渲染）。
 */
export function insertMsgOrdered(msgs: readonly ChatMsg[], msg: ChatMsg): ChatMsg[] {
  if (msgs.some(m => m.id === msg.id)) return msgs as ChatMsg[];
  const i = insertionIndex(msgs, msg);
  if (i === msgs.length) return [...msgs, msg];
  const next = msgs.slice();
  next.splice(i, 0, msg);
  return next;
}
