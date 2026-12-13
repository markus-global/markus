/**
 * Facts layer — the **port** (C9-A).
 *
 * `@markus/core` only ever knows this interface. The single SQL writer lives in
 * `packages/org-manager/src/fact-service.ts`; keeping the port here is what lets
 * a caller be type-checked without importing a database.
 *
 * Why a port and not "just call the repo": the invariant is *one writer for the
 * facts table* in the whole repo. A port that has exactly one implementation
 * makes that a compile-time fact for every caller, and the architecture guard
 * makes it a CI fact as well.
 *
 * (This comment deliberately avoids quoting the write statements: the
 * acceptance check is a literal grep for them, and it must match exactly one
 * file — the implementation. A doc line that quotes the statement would make a
 * mechanical rule report two.)
 */
import type {
  FactInjection,
  FactState,
  FactSubjectKind,
  FactVisibility,
} from '@markus/shared';

/** Verification is a fact about a fact; the assertor may not be its own verifier. */
export interface FactVerification {
  result: 'pass' | 'fail';
  /** Agent (or human user) id of the verifier. `asserted_by` of the same row must differ. */
  verified_by: string;
  /**
   * Pointers that make the verdict checkable. Required for `pass` AND `fail` by
   * C9-E: a verdict without a pointer is the same unfalsifiable claim as prose.
   */
  evidence_refs?: string[];
  /** When the verdict was recorded (ISO, from the writer's single clock). */
  verified_at?: string;
  /** The verifier's turn identity — so the audit page can answer "in which turn". */
  work_unit_ref?: string;
}

export interface FactRecord {
  id: string;
  subjectKind: FactSubjectKind;
  subjectId: string;
  predicate: string;
  /** Parsed `value_json`, validated by the predicate's schema at assert time. */
  value: unknown;
  workUnitRef: string;
  assertedBy: string;
  sourceRefs: string[];
  verification?: FactVerification;
  confidence: number;
  createdAt: string;
  /** Non-null ⇒ this row is history; `supersededAt` records when it stopped being current. */
  supersededBy?: string;
  supersededAt?: string;
  /**
   * C 缺陷（2026-12-12）：删除 = **墓碑事件**（deletedAt 置值），不是「supersede 成空正文」。
   * 行保留、value 不变（历史仍可解释）；「当前行」= 无 supersededBy 且 无 deletedAt。
   */
  deletedAt?: string;
  // ─── T9 6a：结论表策略列（从族策略落下） ────────────────────────────────
  /** 谁拥有它：agent / team / org。agent 主体的结论 scope=agent:subject_id。 */
  scopeKind?: 'agent' | 'team' | 'org';
  scopeId?: string;
  /** 可见范围。private 只有 scope 内可见；team 只给同 team；org 全组织。 */
  visibility?: FactVisibility;
  /**
   * 行状态。写入时由族策略决定（需第二核验的族即 draft）；读取时 TTL 过期的
   * active 行会**派生成 expired**（不落列 —— 一个表不需要一个扫描器也能诚实）。
   */
  state?: FactState;
  ttlMs?: number | null;
  injection?: FactInjection;
  /** 派生读数：ttl 到期。仅当 state 原本为 active 时才为真。 */
  expired?: boolean;
}

export interface FactAssertInput {
  subjectKind: FactSubjectKind;
  subjectId: string;
  predicate: string;
  value: unknown;
  /**
   * The turn's WorkUnit ref. Comes from `AgentToolContext.turnWorkUnitRef()`
   * (C8 identity chain) — never re-derived from a payload. Empty ⇒ rejected.
   */
  workUnitRef: string;
  assertedBy: string;
  /** Evidence pointers (comment / deliverable / decision ids). Empty ⇒ rejected. */
  sourceRefs: string[];
  verification?: FactVerification;
  confidence?: number;
  /**
   * 可选作用域。不传时由主体推导：agent 主体 ⇒ agent:subject_id；其余 ⇒ team:''
   * （历史行没有记录归属团队 —— 如实说不知道）。visibility / injection / ttl 不在这里：
   * 那是**族策略**，不能由调用方的 payload 指定（否则策略就不是数据了）。
   */
  scopeKind?: 'agent' | 'team' | 'org';
  /**
   * 行级 TTL 覆盖（R13-T3）—— **只许收窄**：必须 ≤ 族策略的 ttlMs。
   * `agent.focus.*` 的 agent 条目（96h）与 system 条目（24h）同族，层级差由这个
   * 行级列表达，不新增族。不传 ⇒ 族策略。
   */
  ttlMs?: number | null;
  /**
   * 时钟覆盖（仅迁移/导入）：回填行保留原 `createdAt`，TTL 过期按原时钟算 ——
   * 迁移重跑不重置时钟。常规写入不传：时钟归写者。
   */
  createdAt?: string;
  scopeId?: string;
}

export interface FactSupersedeInput extends FactAssertInput {
  /** The fact being replaced. Must exist and still be active. */
  supersededFactId: string;
  /** Why the old conclusion no longer holds (goes into the new fact's provenance). */
  reason: string;
}

/**
 * C 缺陷（2026-12-12）：删除一条事实。**不是** supersede(value:'') ——
 * 墓碑是「删除事件」（deletedAt 时间戳），不是一条正文为空的 prose 事实。
 * value/谓词/主体一概不动（facts_no_rewrite 守卫），只写生命周期列。
 */
export interface FactRetractInput {
  /** The fact being deleted. Must exist and still be current (not already superseded/deleted). */
  factId: string;
  /** Why it is being removed — the tombstone's only human-readable trace. */
  reason: string;
}

/**
 * A verdict on somebody else's fact (C9-E).
 *
 * Deliberately NOT `FactAssertInput`: a verification writes exactly one column
 * (`verification_json`) and must never be able to carry a value, a predicate or a
 * subject. Two different shapes make "a verdict cannot rewrite the claim" a type
 * fact instead of a review note.
 */
export interface FactVerifyInput {
  /** The fact being judged. Must exist and still be active. */
  factId: string;
  result: 'pass' | 'fail';
  /** Who judges it. Equal to the fact's `asserted_by` ⇒ rejected. */
  verifiedBy: string;
  /** At least one pointer. Empty ⇒ rejected (`schema_violation` at `/evidence_refs`). */
  evidenceRefs: string[];
  /** The verifier's turn identity (C8 chain). Empty ⇒ `missing_provenance`. */
  workUnitRef: string;
}

export type FactRejectionCode =
  | 'unknown_predicate'
  | 'schema_violation'
  | 'missing_provenance'
  | 'self_verification_forbidden'
  | 'must_supersede'
  | 'not_found'
  | 'disabled'
  | 'invalid_subject'
  /** A verdict already exists on this fact; a changed verdict is a changed claim. */
  | 'already_verified'
  /** team/org 可见的行缺 scope_id：可见范围会退化成「全组织」，故拒绝写入。 */
  | 'missing_scope';

export interface FactRejected {
  status: 'rejected';
  code: FactRejectionCode;
  /** Actionable text — the model must be able to fix the call from this alone. */
  message: string;
  /** For `unknown_predicate`: the nearest legal predicates. */
  allowed?: string[];
  /** For `schema_violation`: the failing path, e.g. `/evidence_refs/0`. */
  path?: string;
  /** For `must_supersede` / `not_found`: the row that already exists. */
  existingFactId?: string;
}

export interface FactAsserted {
  status: 'asserted';
  fact: FactRecord;
}

export type FactWriteResult = FactAsserted | FactRejected;

export interface FactQuery {
  subjectKind?: FactSubjectKind;
  subjectId?: string;
  /** Exact predicate match. */
  predicate?: string;
  /** Structured prefix match, e.g. `task.` — not a semantic search. */
  predicatePrefix?: string;
  /** Fetch one row by id (still subject to the `activeOnly` rule). */
  factId?: string;
  /** Default true: only current rows. `false` returns superseded history too. */
  activeOnly?: boolean;
  /** Inclusive lower bound on `created_at` (ISO). Used by the audit page's time filter. */
  createdAfter?: string;
  /** Inclusive upper bound on `created_at` (ISO). */
  createdBefore?: string;
  limit?: number;
  // ─── T9 6a：结论目录（index）的读过滤器 —— 过滤只在这一个方法里定义 ────────
  /**
   * 只看这些状态。**缺省 = `['active']`**（fail-closed）：目录语义是「当前结论」，
   * draft（没被判断过的观察）/ superseded（历史）/ expired 必须显式索取才返回。
   * 反向（缺省不限状态）会让任何漏传的调用方把「可查不可见」的行灌进上下文。
   * 要全状态（审计页）就显式传四项。
   */
  states?: FactState[];
  /**
   * 排序。缺省 `predicate_asc`（字典序，审计页与既有读口的稳定序）。
   *
   * 目录「最近优先」用 `created_at_desc`，「**最老优先**」用 `created_at_asc`。
   * 为什么必须是 SQL 侧序而不是本地排序：`LIMIT` 发生在 SQL 里，先按字母序截断再
   * 在内存排序，拿到的是「字母序前 N」而不是「最近 / 最老 N」。三值以外一律抛错
   * （白名单，不拼字符串）。
   */
  orderBy?: 'predicate_asc' | 'created_at_desc' | 'created_at_asc';
  /** 只看这些注入模式（例如 ['index'] 给每回合目录；['prereq'] 给动作前）。 */
  injections?: FactInjection[];
  /**
   * 读者的可见范围过滤器。不传 = 不做可见性过滤（审计页 / 内部派生用）。
   * teamIds 由调用方解析（core 知道成员关系，storage 不知道）。
   */
  viewer?: { agentId: string; teamIds: string[]; orgId?: string };
  /** 默认 false：TTL 过期的 active 行**不进**结果（过期就该消失）。 */
  includeExpired?: boolean;
  /**
   * 排除一个主体（例如读「同族的其他结论」时不再复述自己的行）。
   *
   * 只留在 port 内，**不进模型入参** —— 它是收窄而不是宽化，但「宽化」与「收窄」
   * 两件事都不该由模型指定。实现必须走同一条 WHERE
   * （`NOT (subject_kind = ? AND subject_id = ?)`），而不是「多取一条再在内存里丢掉」：
   * 正确性不得依赖窗口常数 L。kind 必须 ∈ SUBJECT_KINDS、id 必须非空，否则抛错
   * （不静默退化成「不排除」）。
   */
  excludeSubject?: { kind: FactSubjectKind; id: string };
}

export interface FactService {
  assert(input: FactAssertInput): FactWriteResult;
  /** One call = "assert the new + mark the old". Never two steps. */
  supersede(input: FactSupersedeInput): FactWriteResult;
  /**
   * One call = delete the fact (tombstone event: state→superseded + deletedAt).
   * Value is left intact so history stays explainable; no empty-body row is written.
   */
  retract(input: FactRetractInput): FactWriteResult;
  /**
   * Record an independent verdict on an existing fact (C9-E).
   *
   * Writes only `verification_json`: the claim it judges is untouched, so a verdict
   * can never become a second writer of the conclusion.
   */
  verify(input: FactVerifyInput): FactWriteResult;
  /** Exact matching only. No fuzzy / semantic search on the fact layer. */
  queryActive(query: FactQuery): FactRecord[];
  /**
   * 拉取计数（D1 第 6 步）：一条结论被**注入 prompt** 或被 **memory_search 命中** 时 +1。
   *
   * 唯一写者（本方法）。读点两处：注入装配（`[CLAIMS:]` 目录）与 memory 读源
   * （`ClaimsMemoryReadSource.read`）。计数器独立于 `facts`（结论表不可改写），
   * 所以落在单独的 `fact_pull_counts` 表，而不是 facts 上的聚合列。
   *
   * 可选：这是**观测指标**，不是准入闸 —— 未实现的部署保持旧行为（不计数），
   * 不会让读路径失败。生产 `SqliteFactService` 恒实现它。
   */
  recordFactPull?(factIds: readonly string[], kind: FactPullKind): void;
  /** 读回拉取计数（admin / REST 查询面；也供测试断言）。 */
  queryPullCounts?(filter?: { factIds?: readonly string[]; kind?: FactPullKind }): FactPullCount[];
}

/** 拉取计数的两类读点：注入 prompt / 被 memory_search 命中。 */
export type FactPullKind = 'inject' | 'search';

/** 一条事实在某一读点上的累计拉取次数。 */
export interface FactPullCount {
  factId: string;
  kind: FactPullKind;
  count: number;
  lastAt: string;
}

/** Compact one-line JSON rendering used by the prompt block (stable key order). */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}
