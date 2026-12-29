import { api, invalidateApiCache, type NotificationInfo } from '../api.ts';

/**
 * 「点开一条通知 = 读过它」的**唯一实现**。
 *
 * 为什么必须收成一个函数（2026-11-04 Owner 实测）：同一个动作（点通知）此前有三套语义 ——
 *   · 概览右栏「重要」：标已读 + 派发变更事件，再跳转；
 *   · 概览「历史」弹窗：**只跳转，从不标已读** → 点完任务待评审跳到 Work，回到概览仍是未读；
 *   · 通知铃铛：标已读 + 派发变更事件。
 * 三份实现，错了那份没人发现，因为每份单看都「有道理」。
 *
 * 一个例外必须保留：`agent_report` 不在这里标已读 —— 它要在 Chat 里显示「知道了」确认卡，
 * 提前标已读会把那张卡抹掉，等于吞掉一次确认。这条规则原先只写在两个调用点里，
 * 现在只写在这里。
 */
/**
 * 这条通知能否「点开即读」？——**与铃铛逐字对齐的唯一判据**。
 *
 * 我曾在这里写成「只要是 agent_report 就不标已读」，结果把一类通知变成**永远未读**：
 * agent_report 里带 `actionType='navigate'` 的（如「需求已批准，但三张卡还在 pending」）
 * 根本不在 Chat 生成确认卡，铃铛一直是正常标已读的；我那条简化规则把它们全跳过了。
 * 同一规则写两遍，第二遍就一定漂——这就是实例。
 *
 * 铃铛的原规则（NotificationBell.deferReadForChatAck）：
 *   agent_report 且非积分耗尽/非模板更新，且（open_chat 或 有 agentId 且 actionType 不是 navigate）
 * 只有这种「纯聊天报告」才需要把未读留着，好让 Chat 里的「知道了」卡不消失。
 */
export function shouldDeferReadForChatAck(n: NotificationInfo): boolean {
  const m = (n.metadata ?? {}) as Record<string, unknown>;
  return (
    n.type === 'agent_report'
    && !m['creditExhausted']
    && !m['templateUpdates']
    && (n.actionType === 'open_chat' || (Boolean(m['agentId']) && n.actionType !== 'navigate'))
  );
}

export function markNotificationRead(n: NotificationInfo): void {
  if (n.read || shouldDeferReadForChatAck(n)) return;
  api.notifications.markRead(n.id).catch(() => undefined);
  // 让所有「未读数 / 未读点」的持有者重新取数：它们分布在概览、铃铛、历史弹窗三处，
  // 各自持有自己的副本，没有事件就只能靠重新挂载才刷新。
  window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
}

/** 一条通知指向的实体键（用于「同一条事实的多条通知一起标已读」）。 */
function entityKey(n: NotificationInfo): string | null {
  const m = (n.metadata ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const task = s(m['taskId']);
  const req = s(m['requirementId']);
  if (task) return `task:${task}`;
  if (req) return `req:${req}`;
  return null;
}

/**
 * 点开一条通知：它自己 + **同一任务/需求的其它未读通知**一起标已读，返回被标已读的 id 集合。
 *
 * 为什么必须连坐（铃铛早就是这么做的，历史弹窗漏了）：同一件事会先后发多条通知
 * （建卡 / 进 review / 批准），它们指向同一个 taskId。只标点中的那一条，剩下几条
 * 继续顶着未读——用户点完了、徽标还在，只能挨个再点一次。
 *
 * 不按标题/正文匹配（那是载荷匹配），只看 metadata 里的实体 id。
 */
export function markNotificationThreadRead(
  n: NotificationInfo,
  all: readonly NotificationInfo[],
): Set<string> {
  const marked = new Set<string>();
  const key = entityKey(n);
  const targets = key
    ? all.filter(x => !x.read && entityKey(x) === key)
    : [n];
  for (const x of targets) {
    if (x.read || shouldDeferReadForChatAck(x)) continue;
    marked.add(x.id);
  }
  if (!n.read && !shouldDeferReadForChatAck(n)) marked.add(n.id);
  for (const id of marked) api.notifications.markRead(id).catch(() => undefined);
  if (marked.size > 0) window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
  return marked;
}

/**
 * 「全部标记为已读」的**唯一实现**（铃铛与概览历史弹窗共用）。
 *
 * 为什么必须是函数而不是各 UI 自己调接口：同一个动作此前只有铃铛有实现，弹窗没有 ——
 * 于是同一个语义在仓库里只有一个写者、却有两个读者，迟早分叉。
 *
 * 与被逐条标已读的关系：
 *  · 逐条（`markNotificationRead` / `markNotificationThreadRead`）是**隐式**读 ——
 *    用户只是点开了一条，所以必须尊重 `shouldDeferReadForChatAck`（留着 Chat 里
 *    的「知道了」确认卡）；
 *  · 本函数是**显式**的批量指令 —— 用户当面要求「全部标为已读」，语义就是清空。
 *    因此它调服务端那一个批量写入口，而不受 defer 规则约束（否则按钮点了、数字不动，
 *    正是卡面禁止的假闭环）。
 *
 * 失败**不吞**：抛回调用方，让它渲染可见的错误。批量清未读失败却只留下一个安静的数字，
 * 等于让用户以为自己已经读完了。
 */
export async function markAllNotificationsRead(userId: string): Promise<number> {
  const res = await api.notifications.markAllRead(userId);
  invalidateApiCache('/notifications');
  // 未读数在概览、铃铛、历史弹窗各有一份副本：没有这个事件，它们只会各说各话。
  window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
  return res?.count ?? 0;
}

/**
 * 把**指定一组**未读通知标为已读 —— 例如概览待办弹窗「未读消息 · 任务通知」的
 * 「全部标为已读」按钮（Owner 2026-12-29：task 相关的要能一键已读）。
 *
 * 与 `markAllNotificationsRead` 的区别：那个是「清空全部未读」（服务端批量入口，userId
 * 全量）；这里只标给定的 id —— **不碰 agent 单独发的消息**（那些要用户自己看过再点掉）。
 * 调用方负责先用 `shouldDeferReadForChatAck` 过滤掉需要保留「知道了」确认卡的通知。
 *
 * 全部失败时抛错（由调用方渲染可见的失败态 + 重试），不静默吞掉；部分成功按实际成功数返回。
 */
export async function markNotificationsRead(ids: readonly string[]): Promise<number> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return 0;
  const results = await Promise.allSettled(unique.map(id => api.notifications.markRead(id)));
  const ok = results.filter(r => r.status === 'fulfilled').length;
  invalidateApiCache('/notifications');
  if (ok > 0) window.dispatchEvent(new CustomEvent('markus:notifications-changed'));
  if (ok === 0) throw new Error('markNotificationsRead: all requests failed');
  return ok;
}
