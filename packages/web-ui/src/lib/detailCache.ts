/**
 * 详情弹窗按实体 SWR 缓存（req_5f1e0030464b0c632830c1b1 · P1-1）。
 *
 * 背景：《Work Tasks 页面性能问题分析报告》实测「关闭再重开同一详情弹窗 =
 * 12 请求 + 311/162/122ms 长任务」。根因是 api.ts 只有 3s TTL 的并发去重，
 * 没有按实体的数据缓存。本模块提供按实体 key（`/tasks/<id>/…`、
 * `/requirements/<id>/…`、`/workflows/…`）的 stale-while-revalidate 存储：
 *
 * - `swrRead` 永远先出缓存（stale 也出），`fresh` 告诉调用方是否需要后台刷新；
 * - `swrWrite` 在每次网络成功后写入；
 * - 失效**不自建事件通道**——挂接 `api.ts` 的 `invalidateApiCache`，于是 WS
 *   `task:update` / `markus:data-changed` / 各 mutation 的既有失效点自动生效
 *   （同一事实一个写者，不造第二个失效入口）；
 * - TTL 30s：重开弹窗（秒级）恒命中 fresh；超过 TTL 先出缓存再后台刷新。
 */

export const DETAIL_CACHE_TTL_MS = 30_000;

interface CacheEntry {
  data: unknown;
  ts: number;
}

const store = new Map<string, CacheEntry>();

/**
 * 读缓存。命中即返回（含 stale 条目——SWR 的「先出旧数据」）；
 * `fresh` = 写入后未超过 DETAIL_CACHE_TTL_MS。未命中返回 undefined。
 */
export function swrRead<T>(key: string, now: number = Date.now()): { data: T; fresh: boolean } | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  return { data: entry.data as T, fresh: now - entry.ts < DETAIL_CACHE_TTL_MS };
}

/** 网络成功后写入（时间戳取 now，测试可注入）。 */
export function swrWrite<T>(key: string, data: T, now: number = Date.now()): void {
  store.set(key, { data, ts: now });
}

/**
 * 按前缀失效；无参 = 清空全部。与 `invalidateApiCache` 同语义，
 * 由 api.ts 在同一处调用（不另开失效通道）。
 */
export function swrInvalidate(prefix?: string): void {
  if (!prefix) { store.clear(); return; }
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

/** 测试/诊断用。 */
export function swrClear(): void { store.clear(); }
export function swrSize(): number { return store.size; }
export function swrKeys(): string[] { return [...store.keys()]; }