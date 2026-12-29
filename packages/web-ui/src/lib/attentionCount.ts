/**
 * 「概览待办数」的唯一发布/订阅通道。
 *
 * 背景（Owner 2026-11-02 发现）：同一件事曾有三个口径 ——
 *   · 桌面侧栏「概览」徽标：未读通知 + 待批审批
 *   · 概览行动台：待批审批 + 阻塞异常 + 等你回话
 *   · 移动端底栏「概览」徽标：**只算未读通知**
 * 结果是移动端永远不显示数字（用户通知全读完了，待批在审批表里，不在通知里）。
 *
 * 现在只有一个计算点：App 根部常驻的 `useAttentionBadge`（lib/useAttentionBadge.ts）。
 * 它走唯一派生算完就发布，侧栏与底栏只订阅、不自己算 —— 与当前停在哪个页面无关
 * （Owner 2026-11-20：此前只在概览页激活时发布，停在别的页角标就冻结）。
 * 想加一类待办，只需要改派生那一处。
 *
 * 为什么用 localStorage 存一份：应用可以直接深链到 Team/Work 页，
 * 那时概览还没挂载，徽标至少要显示上一次已知的数字，而不是闪成 0。
 */

const STORAGE_KEY = 'markus_attention_count';
const EVENT = 'markus:attention-count';

/**
 * 「上次看过概览待办」的时刻。
 *
 * 只用于把**新到的**事项标出来（行首竖条 +「新」）。故意放本地：它是「我看过没有」
 * 的个人视图，不是服务端事实；跨设备各记各的比伪造一个共享真相更诚实。
 */
const LAST_SEEN_KEY = 'markus_attention_last_seen';

export function readAttentionLastSeen(): string | null {
  try {
    return localStorage.getItem(LAST_SEEN_KEY);
  } catch {
    return null;
  }
}

export function writeAttentionLastSeen(iso: string): void {
  try {
    localStorage.setItem(LAST_SEEN_KEY, iso);
  } catch {
    /* 隐私模式下不可用：退化为「本次不标新」，不影响待办本身 */
  }
}

export function publishAttentionCount(count: number): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(count));
  } catch {
    /* 隐私模式下 localStorage 可能不可用 —— 事件仍然有效 */
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { count } }));
}

export function readAttentionCount(): number {
  return readNum(STORAGE_KEY) + readNum(UNREAD_KEY);
}

/**
 * 侧栏「概览」角标的**唯一**文案口径：显示具体数字，不做 `9+` / `99+` 缩写
 * （Owner 2026-12-29：「概览在侧边栏的消息数量，不要显示 9+，要显示具体的数字」）。
 * 收起态（L0 图标栏）与展开态共用这一个函数 —— 两处各写一个三元就会漂。
 */
export function noticeBadgeText(count: number): string {
  return String(Math.max(0, Math.floor(count)));
}

/**
 * 未读通知数单独存一份，但**对外是同一个数字**（Owner 2026-11-04：未读也要算进去）。
 *
 * 为什么分开存、合并读：两个来源确实不同（待办=要你动手，未读=还没读的消息），
 * 但用户看到的徽标就一个。分开存保证两边各自更新时不会互相覆盖；
 * 合并只发生在 readAttentionCount 这一个出口。
 */
const UNREAD_KEY = 'markus_unread_count';

function readNum(key: string): number {
  try {
    const raw = localStorage.getItem(key);
    const n = raw === null ? 0 : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** 未读数变化时调用（概览右栏每次取完通知都会调）。 */
export function publishUnreadCount(count: number): void {
  try {
    localStorage.setItem(UNREAD_KEY, String(Math.max(0, count)));
  } catch {
    /* 隐私模式下 localStorage 不可用 —— 事件仍然有效 */
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { count: readAttentionCount() } }));
}

export function subscribeAttentionCount(cb: (count: number) => void): () => void {
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<{ count?: number }>).detail;
    cb(typeof detail?.count === 'number' ? detail.count : readAttentionCount());
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
