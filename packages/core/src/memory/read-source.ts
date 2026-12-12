/**
 * 记忆**读源** —— T10b：core 侧记忆检索的唯一入口（R2 收口）。
 *
 * 背景（实测，2026-12-10）：`MemoryStore` 曾有**三个同池读口** ——
 * `getObservations()` / `getEntries(type)` / `search(query)`。三者读同一个
 * `this.entries`（observations.json 载入直接 push 进去），于是同一批观察条目
 * 有三种读法、三处过滤、三种排序；`search()` 还额外把 knowledge.md 的策展段、
 * 知识归档、观察归档混进同一结果集（四个介质一个返回值）。这就是 R2。
 *
 * 本文件把「读记忆」收成一个契约：
 *   `MemoryReadSource.read(query) -> MemoryReadEntry[]`
 * 每条结果必须带 `provenance`（`curated` | `observation` | `claims`），
 * 让「这条记忆从哪来」变成**数据字段**，而不是调用方按 id 前缀猜。
 *
 * 两个实现：
 *   · `ClaimsMemoryReadSource` —— 生产形态。读**结论表**（`FactService` port，
 *     T9 契约 `FactRecord` + `queryActive`），把 `agent.procedure.*` /
 *     `agent.conclusion.*` 投影成 `curated`、`agent.focus.*` 投影成 `observation`。
 *     这正是设计稿 §5.6.3「一个结论表 + 三个派生视图」的读侧：knowledge 与
 *     observations 都是投影，不再是独立存储。
 *   · 遗留池实现（在 `MemoryStore` 内，`readLegacyMemory`）—— 未接 claims 的部署
 *     （或 claims 尚未迁移完）继续读 observations.json / knowledge.md，同样带
 *     `provenance`，行为与旧的三个读口逐条等价。**不是第三个读口**：它是同一个
 *     `readMemory()` 在无 claims 时的实现分支。
 */

import {
  // 打分与分词只有一处实现（`@markus/shared` 的 taxonomy）——两个读源共用它，
  // 否则同一 query 在两个读源上名次不同，就是「同一问题两个答案」换了个地方。
  tokenizeSearchQuery,
  scoreKeywordHaystack,
} from '@markus/shared';
import type { FactRecord, FactService } from '../facts/fact-service.js';
import type { MemoryEntry } from './types.js';

/** 一条记忆的来源。闭集：新增来源 = 改契约，不是加字符串。 */
export type MemoryProvenance = 'curated' | 'observation' | 'claims';

export interface MemoryReadEntry {
  /** 稳定身份：claims 行 = fact id；遗留池 = entry id（curated 段为 `curated_<slug>`）。 */
  id: string;
  provenance: MemoryProvenance;
  /** 读给模型看的那段文本（claims 行 = value 的字符串/JSON 渲染）。 */
  content: string;
  /**
   * 断言/写入时间（ISO）。`null` = 该来源**没有单一时间**（curated 段等）——
   * 诚实缺席，不是空串（空串会被 UI 读成 `Invalid Date`）。
   */
  timestamp: string | null;
  /**
   * 行状态。闭集三值：claims 行 = `active` | `draft`；非 claims 行（curated 段 /
   * 观察归档 / 遗留池）= `null`（这个概念不适用，不是「未知」、不是「已过期」）。
   */
  state: 'active' | 'draft' | null;
  tags?: string[];
  /** claims 行才有：谓词（`agent.focus.obs-…` 等）。 */
  predicate?: string;
  /** 关键词命中分（遗留池与 claims 共用同一打分函数）。 */
  score?: number;
}

export interface MemoryReadQuery {
  /** 关键词；空/缺省 = 取最近。分词与打分在 `@markus/shared` 的 taxonomy 里（唯一实现）。 */
  text?: string;
  /** 只看这些来源。缺省 = 全部（由读源自身决定它有哪些来源）。 */
  provenance?: MemoryProvenance[];
  /** ≤ 条数。缺省 10。 */
  limit?: number;
  /** 标签过滤（遗留池用 metadata.tags；claims 行没有标签，会被如实过滤掉）。 */
  tag?: string;
  /**
   * 行状态过滤（只有 claims 读源有意义）。
   * **缺省 `['active']`** —— fail-closed：draft（未被判断过的观察）必须显式索取。
   * 反向（缺省不限）会让任何漏传的调用方把 draft 行灌进检索结果/上下文；
   * T9 的 draft 观察有 2000+ 条，这不是假想风险。
   */
  states?: Array<'active' | 'draft'>;
}

export interface MemoryReadSource {
  /** 读源种类 —— 供 `memory_stats`/健康横幅如实报告，不猜。 */
  readonly kind: 'claims' | 'legacy-observations';
  read(query: MemoryReadQuery): MemoryReadEntry[];
}

/** 谓词 → 来源。**唯一**映射处：加族就加一行，不在调用方写 if。 */
export function provenanceOfPredicate(predicate: string): MemoryProvenance {
  if (predicate.startsWith('agent.focus.')) return 'observation';
  if (predicate.startsWith('agent.procedure.')) return 'curated';
  if (predicate.startsWith('agent.conclusion.')) return 'curated';
  return 'claims';
}

/** claims 行的 `value` → 读给模型的文本。字符串原样，其余稳定 JSON。 */
export function contentOfFact(fact: FactRecord): string {
  if (typeof fact.value === 'string') return fact.value;
  try {
    return JSON.stringify(fact.value ?? null);
  } catch {
    return String(fact.value);
  }
}

/** claims 读源一次的取数窗口（端口上限 1000）。取数完整，截断只发生在这里的 `limit`。 */
export const CLAIMS_MEMORY_READ_WINDOW = 1000;

export interface ClaimsReadSourceDeps {
  facts: FactService;
  agentId: string;
  /**
   * 读者可见范围。**运行时注入、模型不可见**（T10 C1-b）：`queryActive` 只在传了
   * viewer 时过滤 private 行，漏传等于「能读全组织 private」。
   * 用 thunk：teamId 可能在运行期变化，读者范围必须按当次读取求值。
   */
  viewer: () => { agentId: string; teamIds: string[]; orgId?: string };
}

/**
 * 结论表读源（生产形态）。
 *
 * 只读 `agent` 主体的行 —— 记忆是「本 agent 的知识/观察」，不是团队结论目录；
 * 团队/组织结论由 `[CLAIMS:]` 目录与 `fact_query` 负责，不在这里重复注入。
 */
export class ClaimsMemoryReadSource implements MemoryReadSource {
  readonly kind = 'claims' as const;

  constructor(private readonly deps: ClaimsReadSourceDeps) {}

  read(query: MemoryReadQuery = {}): MemoryReadEntry[] {
    const viewer = this.deps.viewer();
    if (!viewer || typeof viewer.agentId !== 'string' || viewer.agentId.trim() === '') {
      // fail-closed：没有读者就没有可见性过滤，那等于把 private 行当公开读。
      throw new Error('ClaimsMemoryReadSource requires a viewer.agentId (runtime-injected, never model-supplied)');
    }
    const states = query.states ?? ['active'];
    const rows = this.deps.facts.queryActive({
      subjectKind: 'agent',
      subjectId: this.deps.agentId,
      predicatePrefix: 'agent.',
      states: [...states],
      // `created_at_desc` 缺省会把候选集截成「字母序前 N」再排序（T9 端口语义）。
      orderBy: 'created_at_desc',
      limit: CLAIMS_MEMORY_READ_WINDOW,
      viewer,
    });
    const entries = rankClaimsRows(rows, query);
    // D1 第 6 步：`memory_search` 命中 = 一次「拉取」。只在**真检索**（有 text）时计数；
    // 纯列举（/memory 面板、无 text 的 list）不算「命中」。可选方法：未接计数的部署不受影响。
    if (typeof query.text === 'string' && query.text.trim() !== '' && entries.length > 0) {
      this.deps.facts.recordFactPull?.(entries.map(e => e.id), 'search');
    }
    return entries;
  }
}

/**
 * 排序与过滤 —— 与遗留池**共用**同一个打分函数（`rankByText`），否则两个读源
 * 会对同一 query 给出不同名次，「同一问题两个答案」只是换了个地方。
 */
function rankClaimsRows(rows: FactRecord[], query: MemoryReadQuery): MemoryReadEntry[] {
  const limit = normalizeLimit(query.limit);
  const entries: MemoryReadEntry[] = [];
  for (const row of rows) {
    const provenance = provenanceOfPredicate(row.predicate);
    if (query.provenance && query.provenance.length > 0 && !query.provenance.includes(provenance)) continue;
    // 本读源只向端口索取 active|draft（`MemoryReadQuery.states` 缺省 `['active']`）。
    // 到达映射的其它值只可能是「toRecord 漏映射」或「调用方放宽了值域」⇒ 必须响，
    // 不得静默压成 null（null 的语义是「不是 claims 行」，不是「未知 / 已过期」）。
    const state = claimsRowState(row);
    entries.push({
      id: row.id,
      provenance,
      content: contentOfFact(row),
      timestamp: row.createdAt,
      state,
      predicate: row.predicate,
    });
  }
  // claims 行没有 metadata.tags —— 传了 tag 就是「本读源没有这个能力」，如实回空。
  if (query.tag) return [];
  return rankByText(entries, query.text, limit);
}

/**
 * 关键词排序（唯一实现）。`text` 为空 = 按时间倒序取最近 `limit` 条。
 * 打分函数来自 `@markus/shared` 的 taxonomy，与遗留池同源。
 */
export function rankByText<T extends { content: string; timestamp: string | null; score?: number }>(
  entries: T[],
  text: string | undefined,
  limit: number,
): T[] {
  const trimmed = (text ?? '').trim();
  if (trimmed === '') {
    return [...entries]
      .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))
      .slice(0, limit);
  }
  const tokens = tokenizeSearchQuery(trimmed);
  if (tokens.length === 0) return [];
  const fullLower = trimmed.toLowerCase();
  const scored = entries
    .map((entry) => ({ entry, score: scoreKeywordHaystack(entry.content, tokens, fullLower) }))
    .filter((row) => row.score > 0)
    // 排序兜底：`?? ''` **只用于比较内部，不进入输出载荷**（输出里的空串是另一层的事）。
    // `null.localeCompare` 会抛 TypeError ⇒ 两侧都归一成空串再比较。
    .sort((a, b) => b.score - a.score || (a.entry.timestamp ?? '').localeCompare(b.entry.timestamp ?? ''));
  return scored.slice(0, limit).map((row) => ({ ...row.entry, score: row.score }));
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return 10;
  return Math.min(Math.floor(limit), 200);
}

/**
 * claims 行的 `state` → 读契约三值里的两值。
 *
 * 本读源只索取 `active` | `draft`（见 `MemoryReadQuery.states`）；到达映射的其它值
 * 只可能是两种事故：`toRecord` 漏映射（`FactRecord.state` 是可选字段）或调用方把
 * `states` 放宽到了 superseded/expired。**两种都必须响** —— 静默压成 `null` 会把
 * 「概念不适用」这个语义借给一个「未知 / 已过期」的行，消费方再也分不出。
 */
function claimsRowState(row: FactRecord): 'active' | 'draft' {
  const state = row.state;
  if (state !== 'active' && state !== 'draft') {
    throw new Error(
      `ClaimsMemoryReadSource: fact ${row.id} has state=${String(state)}; ` +
      "claims rows may only carry 'active' | 'draft' on the memory read contract " +
      '(null means "not a claims row", never "unknown")',
    );
  }
  return state;
}

/** 遗留池条目 → 读结果。curated 段与归档条目由 `MemoryStore` 打来源后传入。 */
export function toReadEntry(
  entry: MemoryEntry,
  provenance: MemoryProvenance,
): MemoryReadEntry {
  const tags = Array.isArray(entry.metadata?.tags) ? (entry.metadata!.tags as string[]) : undefined;
  return {
    id: entry.id,
    provenance,
    content: entry.content ?? '',
    // 唯一归一点：`MemoryEntry.timestamp` 是 required `string`，空串是**值**不是缺失
    // （`'' ?? null === ''`）⇒ 用显式判定把「无单一时间」表达成 `null`，不是空串；
    // 也不写 `||`（结果等价但把判断藏进真值表）。
    timestamp: entry.timestamp === '' ? null : entry.timestamp,
    // 非 claims 行（curated 段 / 观察归档 / 遗留池）：行状态这个概念不适用。
    state: null,
    ...(tags ? { tags } : {}),
  };
}
