/**
 * Board 身份保持合并（req_5f1e0030464b0c632830c1b1 · P1-3）。
 *
 * 背景：taskboard payload 2.15MB / 211 行，每次 WS 事件 / 45s 轮询 /
 * `markus:data-changed` 都全量重拉并 `setBoard` 整对象替换 ⇒ 所有列、所有行
 * 重渲染（tab 切换 182ms 长任务的渲染侧根因）。
 *
 * 修法两半，缺一不可：
 * 1. 本模块——`mergeBoardPreservingIdentity`：id + updatedAt 未变的行**复用旧
 *    对象引用**，变了/新增的行取服务器新对象；桶集合跟随服务器形状。
 * 2. 渲染侧——kanban 卡片提成为 `React.memo` 组件（props = 单行数据 + 已解析
 *    的原始值），于是「未变行不重渲」成立。
 *
 * `preserveListIdentity` 是同一思路的列表版：整表签名一致时保留旧数组引用
 * （agents / requirements 轮询重拉但内容未变 ⇒ 下游 useMemo / memo 全部跳过）。
 */

/** 行身份签名：id + updatedAt。updatedAt 是服务端变更时间的唯一口径。 */
export function rowSignature(row: { id: string; updatedAt?: string }): string {
  return `${row.id}|${row.updatedAt ?? ''}`;
}

/**
 * 身份保持合并：next 的每行若与 prev 同桶同行（id+updatedAt 相同）则复用 prev
 * 的对象引用；否则取 next 的新对象。桶以 next 为准（新增桶加入、消失桶移除）。
 * 跨桶移动的行（status 变更）在旧桶找不到 ⇒ 自然取新对象、重渲一次——正确。
 */
export function mergeBoardPreservingIdentity<T extends { id: string; updatedAt?: string }>(
  prev: Record<string, T[]>,
  next: Record<string, T[]>,
): Record<string, T[]> {
  const out: Record<string, T[]> = {};
  for (const status of Object.keys(next)) {
    const nextRows = next[status] ?? [];
    const prevRows = prev[status];
    if (!prevRows) { out[status] = nextRows; continue; }
    const prevById = new Map(prevRows.map(r => [r.id, r]));
    out[status] = nextRows.map(row => {
      const old = prevById.get(row.id);
      return old && old.updatedAt === row.updatedAt ? old : row;
    });
  }
  return out;
}

/**
 * 列表身份保持：prev 与 next 长度相同且逐行签名一致 ⇒ 返回 prev（旧引用）；
 * 否则返回 next。用于 agents / requirements 这类「轮询重拉但多数时候没变」的列表。
 */
export function preserveListIdentity<T>(
  prev: T[],
  next: T[],
  signature: (row: T) => string,
): T[] {
  if (prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    if (signature(prev[i]) !== signature(next[i])) return next;
  }
  return prev;
}