/**
 * `[CLAIMS:]` 目录的**查询**面（T10 item 1）。渲染在 `facts-block.ts`，选序在这里。
 *
 * 为什么抽出来：查询形状以前写在 `agent-manager` 的 provider 闭包里，于是验收只能
 * 「复制一份形状」再断言，等于测试跟着实现走。抽成纯函数以后，端到端验收（L2）可以
 * 拿**真的** `FactService` 跑这一份函数，测的是产品代码本身。
 *
 * 选序两层，**跨层不重排**：
 *   T1 = 本回合 subject 的 index 行（`orderBy: created_at_asc`，最老优先）
 *   T2 = viewer 可见的其余 index 行（同序，`excludeSubject` 排除 T1 的主体）
 *
 * 三条不可省的参数：
 *  · `states: ['active']` —— 缺省方向是 `['active']`，但这里**显式**传：目录语义是
 *    「当前结论」，而「靠缺省值表达意图」正是 R2 要杀的东西。
 *  · `injections: ['index']` —— task 族策略是 `prereq`，卡证据不进每回合目录。传
 *    **非空字面量**：`injections: []` 在端口上等于「不过滤」（实测），空数组是第二义。
 *  · `excludeSubject` —— 走同一条 WHERE 排除，而不是「多取一条再在内存丢掉」：正确性
 *    不得依赖窗口常数 L（内存丢弃式实现下，被占位的窗口会让页面静默变短）。
 *
 * 窗口故意比块宽（`window > maxRows`），否则 T1 会把 T2 挤空；`truncated` 只在
 * **窗口本身被填满**时为真，它和「块内省略了几行」是两件事。
 */
import type { FactQuery, FactRecord, FactService } from './fact-service.js';

/** 读者可见性。由运行时按回合上下文注入，模型侧不可见。 */
export interface ClaimsViewer {
  agentId: string;
  teamIds: string[];
  orgId?: string;
}

export interface ClaimsDirectoryQueryOptions {
  /** 本回合正在做的 task（`null`/`undefined` = 没有主体，T1 为空）。 */
  taskId?: string;
  viewer: ClaimsViewer;
  /** 两次查询各自的取数上限（SQL 侧窗口）。 */
  window: number;
}

export interface ClaimsDirectoryQueries {
  /** T1：本回合 subject 的 index 行。没有主体时为 `undefined`（不发查询）。 */
  first?: FactQuery;
  /** T2：其余可见 index 行，排除 T1 的主体。 */
  rest: FactQuery;
}

/** 纯构造：同样的输入给同样的两个查询（测试可以直接断言形状）。 */
export function buildClaimsDirectoryQueries(opts: ClaimsDirectoryQueryOptions): ClaimsDirectoryQueries {
  const { taskId, viewer, window } = opts;
  const first: FactQuery | undefined = taskId
    ? {
        subjectKind: 'task',
        subjectId: taskId,
        states: ['active'],
        injections: ['index'],
        orderBy: 'created_at_asc',
        limit: window,
        viewer,
      }
    : undefined;
  const rest: FactQuery = {
    states: ['active'],
    injections: ['index'],
    orderBy: 'created_at_asc',
    limit: window,
    ...(taskId ? { excludeSubject: { kind: 'task' as const, id: taskId } } : {}),
    viewer,
  };
  return { first, rest };
}

export interface ClaimsDirectoryResult {
  rows: FactRecord[];
  /** 合并后仍多于块容量 ⇒ 窗口之外还有行（**不是**「总共还有 N 条」）。 */
  truncated: boolean;
}

export interface ClaimsDirectoryOptions extends ClaimsDirectoryQueryOptions {
  /** 块容量（渲染层行上限）；合并结果按 T1→T2 序截到这里。 */
  maxRows: number;
}

/**
 * 发查询、按 T1→T2 序去重、截到 `maxRows`。
 *
 * 去重是**防御**而非协议：`excludeSubject` 正常工作时两层不相交；但没有它时，T1 的行
 * 会同时出现在 T2（同一 id 渲染两遍 = 在 20 行预算里白吃一行）。
 */
export function queryClaimsDirectory(facts: FactService, opts: ClaimsDirectoryOptions): ClaimsDirectoryResult {
  const { first, rest } = buildClaimsDirectoryQueries(opts);
  const t1 = first ? facts.queryActive(first) : [];
  const t2 = facts.queryActive(rest);

  const seen = new Set<string>();
  const merged: FactRecord[] = [];
  for (const row of [...t1, ...t2]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  // ⚠ 本函数**不记拉取计数**：它是查询面（L2 验收与 `scripts/l2-claims-directory*` 也调它），
  // 写计数会把「查询一次」变成一次假注入。唯一写入点是装配点 `agent-manager` 的
  // `recordInjection`（第 6 步 B1：同一注入曾在这两处各记一次 ⇒ 一次渲染记 2 次）。
  const rows = merged.slice(0, opts.maxRows);
  return { rows, truncated: merged.length > opts.maxRows };
}
