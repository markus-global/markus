/**
 * FactService — the **only** SQL writer of `facts` (C9-A).
 *
 * Invariant, machine-checked by `scripts/architecture-guard.mjs`
 * (`facts-single-writer`): the facts write statements appear in this file and
 * nowhere else under packages/<pkg>/src. A second write path is a CI failure,
 * not a review comment.
 *
 * Division of labour with the DB:
 *   · the DB guards *shape* — immutability (`facts_no_rewrite`) and mandatory
 *     provenance (`facts_require_provenance`) hold even for a future writer that
 *     forgets to validate;
 *   · this service guards *meaning* — closed predicate set, value schema,
 *     no self-verification, and "replacing a conclusion is its own decision"
 *     (`must_supersede` instead of a silent overwrite).
 *
 * Every rejection is actionable: a model that gets `unknown_predicate` back
 * receives the nearest legal names, and `schema_violation` names the JSON path.
 * Silence would leave it guessing, which is what produced prose-as-record.
 */
import {
  FACT_PREDICATES,
  FACT_VISIBILITY_POLICIES,
  CURRENT_FACT_ROW_PREDICATE,
  describeFamily,
  generateId,
  nearestFactPredicates,
  resolveFactPredicate,
  type FactInjection,
  type FactState,
  type FactSubjectKind,
  type FactVisibility,
  type ResolvedFactPredicate,
} from '@markus/shared';
import type {
  FactAssertInput,
  FactPullCount,
  FactPullKind,
  FactQuery,
  FactRecord,
  FactRetractInput,
  FactService,
  FactSupersedeInput,
  FactVerification,
  FactVerifyInput,
  FactWriteResult,
} from '@markus/core';

/** Minimal structural view of the SQLite handle — no dependency on the driver type. */
export interface FactDb {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes?: number | bigint };
  };
  exec(sql: string): void;
}

export interface FactServiceOptions {
  /** Clock injection: deterministic `created_at` in tests, one source in production. */
  now?: () => string;
}

interface FactRow {
  id: string;
  subject_kind: string;
  subject_id: string;
  predicate: string;
  value_json: string;
  work_unit_ref: string;
  asserted_by: string;
  source_refs_json: string;
  verification_json: string | null;
  confidence: number | string;
  created_at: string;
  superseded_by: string | null;
  superseded_at: string | null;
  scope_kind: string | null;
  scope_id: string | null;
  visibility: string | null;
  state: string | null;
  ttl_ms: number | string | null;
  injection: string | null;
  deleted_at: string | null;
}

const SUBJECT_KINDS: readonly FactSubjectKind[] = [
  'task',
  'requirement',
  'agent',
  'deliverable',
  'work_unit',
  'team',
  'org',
];

function trimmed(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null || raw === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    // A corrupt cell must not take down a prompt build or a tool call; the
    // caller sees the raw text instead of a fabricated empty value.
    return fallback;
  }
}

// ─── 读口归一化（T9b ③）：过滤型参数只有一个入口，非法值一律抛错 ────────────
//
// 为什么是「抛错」而不是「夹到合法范围」：`limit: 0` 过去被 `Math.max(1, …)` 静默
// 改成 1 行（比截断更危险 —— 调用方以为拿到了全量），`states: []` 过去被
// `if (states.length > 0)` 静默跳过（= 不限状态，把一个「什么都没选」读成「全都要」）。
// 两者都是 fail-open：越不写越宽。归一化在这里一处完成，调用方不可能各写一份。

/** 读口参数非法。`code` 稳定，供工具层原样回给模型。 */
export class InvalidFactQueryError extends Error {
  readonly code = 'invalid_query' as const;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFactQueryError';
  }
}

const FACT_QUERY_ORDER_BY = ['predicate_asc', 'created_at_desc', 'created_at_asc'] as const;
export type FactQueryOrderBy = (typeof FACT_QUERY_ORDER_BY)[number];

const FACT_QUERY_STATES: readonly FactState[] = ['draft', 'active', 'superseded', 'expired'];
const FACT_QUERY_INJECTIONS: readonly FactInjection[] = ['index', 'pull', 'prereq', 'audit_only'];

/**
 * 排序值 → SQL。`Record<…>` 而不是 `if/else + 兜底`：漏一个成员就是 `tsc` 报错，
 * 而不是静默落进字典序（那会让「最近/最老 N」变成「字母序前 N」）。
 */
const FACT_QUERY_ORDER_SQL: Record<FactQueryOrderBy, string> = {
  predicate_asc: 'predicate ASC, created_at ASC',
  created_at_desc: 'created_at DESC, predicate ASC',
  created_at_asc: 'created_at ASC, predicate ASC',
};

/** 归一化后的读口参数 —— queryActive 只认这个形状，不再看原始 query。 */
interface NormalizedFactQuery {
  states: FactState[];
  injections?: FactInjection[];
  orderBy: FactQueryOrderBy;
  limit: number;
  excludeSubject?: { kind: FactSubjectKind; id: string };
  viewer?: { agentId: string; teamIds: string[] };
}

function nonEmptyList<T>(name: string, value: unknown, allowed: readonly T[]): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new InvalidFactQueryError(
      `${name} must be a non-empty array of ${allowed.join('|')} — omit it to keep the default. ` +
        'An empty array is not "no filter": it is an unanswerable question, and reading it as "all" would widen what you can see.',
    );
  }
  for (const v of value) {
    if (!allowed.includes(v as T)) {
      throw new InvalidFactQueryError(
        `${name} may only contain ${allowed.join('|')} (got ${JSON.stringify(v)}).`,
      );
    }
  }
  return value as T[];
}

function normalizeFactQuery(query: FactQuery): NormalizedFactQuery {
  if (query.limit !== undefined) {
    const n = query.limit as unknown;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 1000) {
      throw new InvalidFactQueryError(
        `limit must be an integer between 1 and 1000 (got ${JSON.stringify(n)}). ` +
          'Omit it for the default 200; there is no "0 = everything" value — narrow the predicate instead.',
      );
    }
  }
  const states = nonEmptyList('states', query.states, FACT_QUERY_STATES) ?? ['active'];
  const injections = nonEmptyList('injections', query.injections, FACT_QUERY_INJECTIONS);

  const orderBy = query.orderBy ?? 'predicate_asc';
  if (!FACT_QUERY_ORDER_BY.includes(orderBy)) {
    throw new InvalidFactQueryError(
      `orderBy must be one of ${FACT_QUERY_ORDER_BY.join('|')} (got ${JSON.stringify(orderBy)}).`,
    );
  }

  let viewer: NormalizedFactQuery['viewer'];
  if (query.viewer !== undefined) {
    const agentId = trimmed(query.viewer.agentId);
    if (agentId.length === 0) {
      throw new InvalidFactQueryError(
        'viewer.agentId must be non-empty — an empty viewer silently stops filtering private rows ' +
          '(it reads as "show me everyone\'s"), which is the opposite of a visibility filter.',
      );
    }
    const teamIds = query.viewer.teamIds;
    if (!Array.isArray(teamIds)) {
      throw new InvalidFactQueryError('viewer.teamIds must be an array (pass [] when the viewer is in no team).');
    }
    for (const t of teamIds) {
      if (trimmed(t).length === 0) {
        throw new InvalidFactQueryError(
          'viewer.teamIds must not contain empty strings — an empty team id matches every team-scoped row.',
        );
      }
    }
    viewer = { agentId, teamIds: teamIds.map(t => t.trim()) };
  }

  let excludeSubject: NormalizedFactQuery['excludeSubject'];
  if (query.excludeSubject !== undefined) {
    const kind = query.excludeSubject.kind;
    const id = trimmed(query.excludeSubject.id);
    if (!SUBJECT_KINDS.includes(kind)) {
      throw new InvalidFactQueryError(
        `excludeSubject.kind must be one of ${SUBJECT_KINDS.join('|')} (got ${JSON.stringify(kind)}).`,
      );
    }
    if (id.length === 0) {
      throw new InvalidFactQueryError(
        'excludeSubject.id must be non-empty — an empty id excludes nothing and would read as "no filter".',
      );
    }
    excludeSubject = { kind, id };
  }

  return {
    states,
    ...(injections !== undefined ? { injections } : {}),
    orderBy,
    limit: query.limit ?? 200,
    ...(excludeSubject !== undefined ? { excludeSubject } : {}),
    ...(viewer !== undefined ? { viewer } : {}),
  };
}

/**
 * 可见性谓词 —— **唯一执行点**（D1 第 6 步）。
 *
 * SQL 由 `FACT_VISIBILITY_POLICIES`（@markus/shared）派生：加一档可见性 = 加一行策略，
 * 不是在这里加一个 OR。注入层（`[CLAIMS:]`）/ REST 层（`/api/facts`、`/memory`）/
 * web-ui 层都经 `queryActive(viewer)` 走到这里，各自**不写**过滤 if。
 *
 * 参数与 policy 表同序生成（clause 与 params 成对 push），调用方不得重排。
 */
export function buildVisibilityPredicate(viewer: {
  agentId: string;
  teamIds: string[];
}): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const policy of FACT_VISIBILITY_POLICIES) {
    switch (policy.audience) {
      case 'self':
        clauses.push(`(visibility = '${policy.visibility}' AND scope_kind = 'agent' AND scope_id = ?)`);
        params.push(viewer.agentId);
        break;
      case 'team': {
        const teamIds = viewer.teamIds;
        const teamClause =
          teamIds.length > 0 ? ` OR (scope_kind = 'team' AND scope_id IN (${teamIds.map(() => '?').join(',')}))` : '';
        clauses.push(`(visibility = '${policy.visibility}' AND (scope_id = ''${teamClause}))`);
        params.push(...teamIds);
        break;
      }
      case 'org':
        clauses.push(`visibility = '${policy.visibility}'`);
        break;
    }
  }
  return { sql: `(${clauses.join(' OR ')})`, params };
}

export class SqliteFactService implements FactService {
  private readonly now: () => string;

  constructor(
    private readonly db: FactDb,
    opts: FactServiceOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  // ─── write ────────────────────────────────────────────────────────────────

  assert(input: FactAssertInput): FactWriteResult {
    const checked = this.validate(input);
    if (checked) return checked;

    const active = this.findActive(input.subjectKind, input.subjectId, input.predicate);
    if (active) {
      return {
        status: 'rejected',
        code: 'must_supersede',
        message:
          `An active fact already states this predicate for this subject (${active.id}). ` +
          'Replacing a conclusion is its own decision: call fact_supersede with the new value and a reason.',
        existingFactId: active.id,
      };
    }

    const fact = this.insert(input);
    return { status: 'asserted', fact };
  }

  /**
   * 写一条 **draft** 结论（未判断的观察）—— 导入/观察专用。
   *
   * 为什么需要一个单独的方法而不是给 assert() 加一个 draft 标志：状态是**策略**的
   * 产物，不是 payload 的一部分。允许调用方传 state，当天就会有人传 active 绕过第二核验。
   * 这个方法只能写 draft，写不了别的；它写在同一个文件里，所以写者仍然只有一个。
   *
   * draft 不进目录（只有断言者自己看得到），要进结论表必须经 verify（第二核验）。
   */
  assertDraft(input: FactAssertInput & { createdAt?: string }): FactWriteResult {
    const checked = this.validate(input);
    if (checked) return checked;
    const active = this.findActive(input.subjectKind, input.subjectId, input.predicate);
    if (active) {
      return {
        status: 'rejected',
        code: 'must_supersede',
        message:
          `An active or draft fact already states this predicate for this subject (${active.id}). ` +
          'Replacing a conclusion is its own decision: call fact_supersede with the new value and a reason.',
        existingFactId: active.id,
      };
    }
    const fact = this.insert(input, undefined, input.createdAt, 'draft');
    return { status: 'asserted', fact };
  }

  supersede(input: FactSupersedeInput): FactWriteResult {
    const checked = this.validate(input);
    if (checked) return checked;
    if (trimmed(input.reason).length === 0) {
      return {
        status: 'rejected',
        code: 'schema_violation',
        path: '/reason',
        message: 'fact_supersede needs a non-empty reason: history must stay explainable.',
      };
    }

    const old = this.getById(input.supersededFactId);
    if (!old) {
      return {
        status: 'rejected',
        code: 'not_found',
        message: `No fact with id ${input.supersededFactId}.`,
      };
    }
    if (old.supersededBy) {
      return {
        status: 'rejected',
        code: 'must_supersede',
        message: `Fact ${old.id} was already superseded by ${old.supersededBy}; supersede that one instead.`,
        existingFactId: old.supersededBy,
      };
    }
    // DEF-2（2026-12-26 真机事故）：墓碑行（deleted_at 非空）不在 ux_facts_active
    // 索引内 —— supersede 它时旧行「脱不脱索引」根本不影响判定，新行 INSERT 撞的是
    // 同 triple 的**另一条 active 行**（唯一索引每 triple 只容一行），报裸的
    // "UNIQUE constraint failed"。守卫在此拒绝并指认当前行；历史已闭合，不再改写。
    if (old.deletedAt) {
      const current = this.findActive(old.subjectKind, old.subjectId, old.predicate);
      return {
        status: 'rejected',
        code: 'not_found',
        message:
          `Fact ${old.id} is deleted (deleted_at ${old.deletedAt}); its history is closed. ` +
          (current
            ? `Supersede the current fact for this subject+predicate instead — ${current.id}.`
            : 'Nothing current remains to supersede — assert a new fact instead.'),
        ...(current ? { existingFactId: current.id } : {}),
      };
    }
    if (
      old.subjectKind !== input.subjectKind ||
      old.subjectId !== input.subjectId ||
      old.predicate !== input.predicate
    ) {
      return {
        status: 'rejected',
        code: 'invalid_subject',
        message:
          `Fact ${old.id} is ${old.subjectKind}:${old.subjectId} ${old.predicate}; ` +
          'a supersede must state the same subject and predicate (a different one is a new fact).',
      };
    }

    // Mark-then-insert inside ONE transaction: a two-step API guarantees someone
    // does only one half. FK checks are deferred to COMMIT because the new id
    // does not exist yet at the moment the old row points at it.
    const newId = generateId('fact');
    // R13-T3: supersede 尊重调用方回填时钟（迁移重跑保留原 updatedAt，不重置时钟）；
    // 常规写入不传 createdAt ⇒ now()。
    const at = input.createdAt !== undefined && input.createdAt.trim().length > 0 ? input.createdAt : this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      // 取代 = 标记旧行（superseded_by + state）与插入新行在同一个事务里。
      // state 只沿 draft→superseded / active→superseded 走（库里 facts_state_transition 守）。
      this.db
        .prepare("UPDATE facts SET superseded_by = ?, superseded_at = ?, state = 'superseded' WHERE id = ?")
        .run(newId, at, old.id);
      const fact = this.insert(input, newId, at);
      this.db.exec('COMMIT');
      return { status: 'asserted', fact };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite may already have rolled back (RAISE(ROLLBACK)); the insert error is the one to report.
      }
      throw err;
    }
  }

  /**
   * 删除一条事实 = **墓碑事件**（C 缺陷 2026-12-12）。
   *
   * 为什么不走 `supersede(value:'')`：一篇 prose 段（agent.procedure.* / agent.conclusion.*）
   * 的 `validateProse` 拒绝空正文 —— 那是对的（空结论不是结论，`fact_assert` 也必须拒）。
   * 但「删除」不是写一条空结论，它是**删除事件**：行保留、value 不变、只置生命周期列。
   *
   * 单事务一条 UPDATE。facts_no_rewrite 不触发（value/predicate/主体/身份列都没动）；
   * `facts_state_transition` 允许 active|draft → superseded。写完这一行就退出「当前行」
   * （`deleted_at IS NULL` 是当前行的判据之一），但仍在历史里（`activeOnly:false` 可枚举）。
   */
  retract(input: FactRetractInput): FactWriteResult {
    if (trimmed(input.reason).length === 0) {
      return {
        status: 'rejected',
        code: 'missing_provenance',
        message: 'A deletion must say why — a tombstone with no reason is an untraceable disappearance.',
      };
    }
    const fact = this.getById(input.factId);
    if (!fact) {
      return {
        status: 'rejected',
        code: 'not_found',
        message: `No fact with id ${input.factId}. Use fact_query to find the fact you mean.`,
      };
    }
    if (fact.supersededBy) {
      return {
        status: 'rejected',
        code: 'not_found',
        message:
          `Fact ${fact.id} was already superseded by ${fact.supersededBy}. Its history is closed; ` +
          'delete the current fact instead.',
        existingFactId: fact.supersededBy,
      };
    }
    if (fact.deletedAt) {
      return {
        status: 'rejected',
        code: 'not_found',
        message: `Fact ${fact.id} is already deleted (deleted_at ${fact.deletedAt}).`,
        existingFactId: fact.id,
      };
    }

    const at = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          "UPDATE facts SET state = 'superseded', superseded_at = ?, deleted_at = ? " +
            `WHERE id = ? AND ${CURRENT_FACT_ROW_PREDICATE}`,
        )
        .run(at, at, fact.id);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite may already have rolled back (RAISE(ROLLBACK)); the original error is the one to report.
      }
      throw err;
    }
    // Read back so callers see the tombstone exactly as stored (one writer, one clock).
    const updated = this.getById(fact.id)!;
    return { status: 'asserted', fact: updated };
  }

  // ─── verify (C9-E) ───────────────────────────────────────────────────────

  /**
   * Record an independent verdict on an existing fact.
   *
   * Writes **one column**: `verification_json`. Everything the verdict judges —
   * value, predicate, subject, identity — is left alone, so a verifier can never
   * become a second writer of the conclusion (the `facts_no_rewrite` trigger would
   * abort such an update anyway).
   *
   * Write-once is deliberate: flipping a verdict in place would make one column two
   * writers over time. A changed verdict is a changed claim -> supersede the claim
   * (the new row starts unverified) and judge that.
   */
  verify(input: FactVerifyInput): FactWriteResult {
    const fact = this.getById(input.factId);
    if (!fact) {
      return {
        status: 'rejected',
        code: 'not_found',
        message: `No fact with id ${input.factId}. Use fact_query to find the active fact for this subject and predicate.`,
      };
    }
    if (fact.supersededBy) {
      return {
        status: 'rejected',
        code: 'must_supersede',
        message:
          `Fact ${fact.id} was superseded by ${fact.supersededBy}. A superseded claim keeps the verdict ` +
          'it had; verify the current row instead — use fact_query to find the active row for this subject and predicate.',
        existingFactId: fact.supersededBy,
      };
    }

    if (trimmed(input.verifiedBy).length === 0 || trimmed(input.workUnitRef).length === 0) {
      return {
        status: 'rejected',
        code: 'missing_provenance',
        message:
          'A verdict needs identity: verified_by and the verifier turn work_unit_ref ' +
          '(this turn is not bound to a WorkUnit). Empty is an error, not a default.',
      };
    }

    // The load-bearing check: producer != confirmer.
    if (trimmed(input.verifiedBy) === fact.assertedBy) {
      return {
        status: 'rejected',
        code: 'self_verification_forbidden',
        message:
          `Agent ${fact.assertedBy} asserted this fact, so it cannot verify it. ` +
          'Verification must come from a different agent (producer != confirmer): the task reviewer, ' +
          'or an agent designated by the owning team manager for cross-team work.',
      };
    }

    if (input.result !== 'pass' && input.result !== 'fail') {
      return {
        status: 'rejected',
        code: 'schema_violation',
        path: '/result',
        message: 'verification.result must be "pass" or "fail".',
      };
    }

    const evidenceRefs = (Array.isArray(input.evidenceRefs) ? input.evidenceRefs : [])
      .filter(r => trimmed(r).length > 0);
    if (evidenceRefs.length === 0) {
      return {
        status: 'rejected',
        code: 'schema_violation',
        path: '/evidence_refs',
        message:
          `A ${input.result} verdict needs at least one evidence_ref (comment / deliverable / decision id, or a path). ` +
          'A verdict with no pointer is the same unfalsifiable claim as prose.',
      };
    }

    if (fact.verification) {
      return {
        status: 'rejected',
        code: 'already_verified',
        message:
          `Fact ${fact.id} already carries a verdict (${fact.verification.result} by ${fact.verification.verified_by}). ` +
          'A changed verdict is a changed claim: supersede the claim with new evidence (fact_supersede), ' +
          'then verify the new row.',
        existingFactId: fact.id,
      };
    }

    const verification: FactVerification = {
      result: input.result,
      verified_by: trimmed(input.verifiedBy),
      evidence_refs: evidenceRefs,
      verified_at: this.now(),
      work_unit_ref: trimmed(input.workUnitRef),
    };

    // 一条 UPDATE 写两件事：verdict 与「draft → active」的状态推进。
    // 第二核验的语义就落地在这一行上：pass 之后行才进目录；fail 保持 draft，
    // 要改变结论只能 supersede（写入者仍然是同一个 FactService）。
    this.db
      .prepare(
        "UPDATE facts SET verification_json = ?, " +
          "state = CASE WHEN state = 'draft' AND ? = 'pass' THEN 'active' ELSE state END " +
          'WHERE id = ?',
      )
      .run(JSON.stringify(verification), input.result, fact.id);

    const updated = this.getById(fact.id);
    if (!updated) throw new Error(`fact ${fact.id} vanished right after verify`);
    return { status: 'asserted', fact: updated };
  }

  // ─── read ─────────────────────────────────────────────────────────────────

  queryActive(query: FactQuery): FactRecord[] {
    // 归一化只有一个入口：非法过滤参数在这里抛 `InvalidFactQueryError`，
    // 下面的 SQL 构造只认归一化结果（不存在「某个调用方自己夹一下」的分支）。
    const norm = normalizeFactQuery(query);
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.factId !== undefined) {
      where.push('id = ?');
      params.push(query.factId);
    }
    if (query.subjectKind !== undefined) {
      where.push('subject_kind = ?');
      params.push(query.subjectKind);
    }
    if (query.subjectId !== undefined) {
      where.push('subject_id = ?');
      params.push(query.subjectId);
    }
    if (query.predicate !== undefined) {
      where.push('predicate = ?');
      params.push(query.predicate);
    }
    if (query.predicatePrefix !== undefined) {
      where.push('predicate LIKE ?');
      params.push(`${query.predicatePrefix}%`);
    }
    // C 缺陷（2026-12-12）：删除 = 墓碑事件（deleted_at）。「当前行」= 未被取代 且 未删除。
    if (query.activeOnly !== false) where.push(CURRENT_FACT_ROW_PREDICATE);
    // ─── T9 6a：目录（index）的读过滤器 —— 只在 SQL 构造这一处定义 ──────────
    //
    // 缺省 **fail-closed**：不传 states 就只读 `active`（= 当前结论）。
    // 反向（缺省不限状态）会让任何漏传 states 的调用方把 draft（没被判断过的观察）
    // 与 superseded/expired（历史）灌进上下文 —— 迁移落了 2481 条 draft 观察 +
    // 82 行 draft 遗留谓词，漏一次就是一次泄漏。要历史/草稿就显式索取。
    // T9b ③：states / injections 的空数组在归一化处已经抛错 —— 这里不再有
    // `length > 0` 的守门（那条守门正是把「什么都没选」读成「全都要」的地方）。
    where.push(`state IN (${norm.states.map(() => '?').join(',')})`);
    params.push(...norm.states);
    if (norm.injections) {
      where.push(`injection IN (${norm.injections.map(() => '?').join(',')})`);
      params.push(...norm.injections);
    }
    if (norm.excludeSubject) {
      // T9b ②：排除走同一条 WHERE，不靠「多取一条再内存丢弃」——
      // 正确性因此不依赖窗口常数 L。
      where.push('NOT (subject_kind = ? AND subject_id = ?)');
      params.push(norm.excludeSubject.kind, norm.excludeSubject.id);
    }
    if (norm.viewer) {
      // 可见性过滤的**唯一执行点**：SQL 由 `FACT_VISIBILITY_POLICIES` 派生，三视图
      // （注入 / REST / web-ui）都经 queryActive 走到这里。加一档可见性 = 加一行策略，
      // 不是在这里加一条 OR —— 否则「谁能读」会有第二个定义。
      const pred = buildVisibilityPredicate(norm.viewer);
      where.push(pred.sql);
      params.push(...pred.params);
    }
    if (query.includeExpired !== true) {
      // TTL 派生存：active 但已过期 ⇒ 不进结果。没有扫描器，也不丢一个「已过期」标记。
      where.push(
        `NOT (state = 'active' AND ttl_ms IS NOT NULL
           AND (JULIANDAY(created_at) + (ttl_ms / 86400000.0)) <= JULIANDAY(?))`,
      );
      params.push(this.now());
    }
    if (query.createdAfter !== undefined) {
      where.push('created_at >= ?');
      params.push(query.createdAfter);
    }
    if (query.createdBefore !== undefined) {
      where.push('created_at <= ?');
      params.push(query.createdBefore);
    }
    const limit = norm.limit;
    // 排序白名单（穷举 Record，不拼字符串、不设 default 桶）：LIMIT 发生在 SQL 里，
    // 先按字母序截断再在内存排序拿到的是「字母序前 N」而不是「最近 / 最老 N」
    // —— 目录选序必须让 DB 先按时间排。
    const orderSql = FACT_QUERY_ORDER_SQL[norm.orderBy];
    const sql =
      `SELECT * FROM facts` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY ${orderSql} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as FactRow[];
    return rows.map(r => this.toRecord(r));
  }

  // ─── 拉取计数（D1 第 6 步） ──────────────────────────────────────────────

  /**
   * 拉取计数 —— **唯一写者**。一条结论被注入 prompt / 被 memory_search 命中时 +1。
   *
   * 为什么落在独立表而不是 `facts` 上的聚合列：结论表由触发器 `facts_no_rewrite`
   * 守着不可改写；把计数器写进那一行就是给不可变表开一个可变洞。独立表 + UPSERT，
   * 计数器自己的写者只有这一个方法。
   */
  recordFactPull(factIds: readonly string[], kind: FactPullKind): void {
    if (factIds.length === 0) return;
    const now = this.now();
    const stmt = this.db.prepare(
      `INSERT INTO fact_pull_counts (fact_id, kind, count, last_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(fact_id, kind) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
    );
    // 一次注入 = 一次事务：要么整批 +1，要么一条都不动。
    for (const id of new Set(factIds)) stmt.run(id, kind, now);
  }

  /** 读回拉取计数（admin / REST / 测试断言）。 */
  queryPullCounts(filter: { factIds?: readonly string[]; kind?: FactPullKind } = {}): FactPullCount[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.factIds) {
      if (filter.factIds.length === 0) return [];
      where.push(`fact_id IN (${filter.factIds.map(() => '?').join(',')})`);
      params.push(...filter.factIds);
    }
    if (filter.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    const sql =
      `SELECT fact_id, kind, count, last_at FROM fact_pull_counts` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY count DESC, last_at DESC`;
    const rows = this.db.prepare(sql).all(...params) as Array<{
      fact_id: string;
      kind: FactPullKind;
      count: number;
      last_at: string;
    }>;
    return rows.map(r => ({ factId: r.fact_id, kind: r.kind, count: r.count, lastAt: r.last_at }));
  }

  // ─── internals ────────────────────────────────────────────────────────────

  /**
   * All meaning-level checks, in the order that gives the most actionable error.
   *
   * T9 6a：准入不再是「一个 if 闭集」而是**族策略表**（`@markus/shared`）：
   * 谓词是否登记、主体是否合法、值形状、证据是否必填、是否只能写自己。
   * 策略从数据来，所以新增一个场景 = 加一行族策略，不是在这里加分支。
   */
  private validate(
    input: FactAssertInput,
  ): (FactWriteResult & { code: string }) | undefined {
    if (!SUBJECT_KINDS.includes(input.subjectKind)) {
      return {
        status: 'rejected',
        code: 'invalid_subject',
        message: `Unknown subject kind "${input.subjectKind}". Legal: ${SUBJECT_KINDS.join(', ')}.`,
      };
    }
    if (trimmed(input.subjectId).length === 0) {
      return {
        status: 'rejected',
        code: 'invalid_subject',
        message: 'subject_id is required — a fact about nothing cannot be superseded or queried.',
      };
    }

    const resolved = resolveFactPredicate(input.predicate);
    if (!resolved) {
      return {
        status: 'rejected',
        code: 'unknown_predicate',
        message:
          `Unknown predicate "${input.predicate}". Predicates are a closed set of FAMILIES — ` +
          `nearest legal: ${nearestFactPredicates(input.predicate).join(', ')}. ` +
          'Names ending in .* are open families: pick the family and a slug (e.g. agent.procedure.<section>).',
        allowed: nearestFactPredicates(input.predicate),
      };
    }
    if (!resolved.subjectKinds.includes(input.subjectKind)) {
      return {
        status: 'rejected',
        code: 'invalid_subject',
        message: `${resolved.predicate} applies to ${resolved.subjectKinds.join('|')}, not ${input.subjectKind}.`,
      };
    }

    const valueCheck = resolved.validator(input.value);
    if (!valueCheck.ok) {
      return {
        status: 'rejected',
        code: 'schema_violation',
        path: valueCheck.issue.path,
        message: `${resolved.predicate}${valueCheck.issue.path || ''}: ${valueCheck.issue.message} (${describeFamily(resolved.family)})`,
      };
    }

    // 行级 TTL（R13-T3）：只许收窄 —— 可以缩短族策略，不能放大。
    // 写口传层级 ttl（agent.focus 96h / system 24h）；校验器保证它不越过族策略，
    // 否则「策略」就不再是策略。
    if (input.ttlMs !== undefined && input.ttlMs !== null) {
      if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/ttl_ms',
          message: `ttl_ms must be a positive integer number of milliseconds (got ${input.ttlMs}).`,
        };
      }
      if (resolved.ttlMs !== null && input.ttlMs > resolved.ttlMs) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/ttl_ms',
          message: `ttl_ms ${input.ttlMs} exceeds the family ceiling ${resolved.ttlMs} — a row-level ttl may narrow the family policy, never widen it.`,
        };
      }
    }
    // 时钟覆盖（仅迁移/导入）：必须是可解析的时间戳。
    if (
      input.createdAt !== undefined &&
      input.createdAt !== null &&
      input.createdAt.trim().length > 0 &&
      Number.isNaN(Date.parse(input.createdAt))
    ) {
      return {
        status: 'rejected',
        code: 'schema_violation',
        path: '/created_at',
        message: `created_at "${input.createdAt}" is not a valid ISO timestamp.`,
      };
    }

    // 证据：族策略说必填就必须有指针；说建议则允许空数组，但不允许「不是数组」。
    const evidenceRefs = (Array.isArray(input.sourceRefs) ? input.sourceRefs : [])
      .filter(r => trimmed(r).length > 0);
    if (!Array.isArray(input.sourceRefs)) {
      return {
        status: 'rejected',
        code: 'missing_provenance',
        message: 'source_refs must be an array (possibly empty for evidence-optional families).',
      };
    }
    if (
      trimmed(input.workUnitRef).length === 0 ||
      trimmed(input.assertedBy).length === 0 ||
      (resolved.policy.evidenceRequired && evidenceRefs.length === 0)
    ) {
      return {
        status: 'rejected',
        code: 'missing_provenance',
        message:
          (resolved.policy.evidenceRequired
            ? `${resolved.family} requires evidence: at least one source_ref (${describeFamily(resolved.family)}). `
            : '') +
          'A fact needs identity: work_unit_ref (this turn is not bound to a WorkUnit), ' +
          'asserted_by' +
          (resolved.policy.evidenceRequired ? ', and at least one source_ref' : '') +
          '. Empty is an error, not a default.',
      };
    }

    // 「谁可写」里唯一结构可校验的一条：owner-agent 族只能写关于自己的结论。
    // team-member / review-gate 需要在调用层靠 membership/角色，存储层不伪造一份成员表。
    if (resolved.policy.assertor === 'owner-agent') {
      if (input.subjectKind !== 'agent' || trimmed(input.assertedBy) !== trimmed(input.subjectId)) {
        return {
          status: 'rejected',
          code: 'invalid_subject',
          message:
            `${resolved.family} is owner-only: asserted_by must equal the agent subject_id ` +
            `(got asserted_by=${trimmed(input.assertedBy)}, subject=${input.subjectKind}:${trimmed(input.subjectId)}).`,
        };
      }
    }

    // 可见性收口（写侧，不用时间/时钟口径）：visibility='team' 的行必须说清
    // 「哪个 team 拥有它」。scope_id 为空的 team 行，读侧会把它当作迁移历史行而
    // 对所有人开放（豁免是为了已存数据），于是新写的团队 draft 就成了全组织可读。
    const scope = this.resolveScope(input, resolved);
    if (resolved.visibility === 'team' && scope.scopeId === '') {
      return {
        status: 'rejected',
        code: 'missing_scope',
        message:
          `${resolved.predicate} is team-visible, so it must say which team owns it: pass ` +
          'scope_id (the owning team id, or the agent/team subject id). An empty scope would make ' +
          'a team claim readable by every team — the migration exemption exists for historical rows only.',
        path: '/scope_id',
      };
    }

    // ─── 内联核验（评审闸自证）：与 verify() 共用同一组语义检查 ─────────────
    //
    // 两层证据必须分清：
    //   · row 级 source_refs（上面的 evidenceRequired 闸）说明「这条结论从哪来」；
    //   · verification.evidence_refs 说明「这个裁决可被什么复核」。
    // 只查前者不查后者 ⇒ 可以写一条「无 pointer 的 pass」；而 state 派生只看
    // verification 是否存在 ⇒ 该行直接 active，绕过第二核验要求。两者都要。
    //
    // verified_at / work_unit_ref 不属于调用方：
    //   · verified_at 是写者的时钟（一个列只有一个打戳点，insert 负责）；
    //   · work_unit_ref 是 verifier 的回合，assert 那一刻不可知；用 row 的回合顶替
    //     就是伪造。白名单外的键一律拒，而不是静默忽略（静默忽略 = 让调用方以为生效）。
    if (input.verification !== undefined && input.verification !== null) {
      const rawVerification = input.verification as unknown;
      if (typeof rawVerification !== 'object' || Array.isArray(rawVerification)) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/verification',
          message: 'verification must be an object {result, verified_by, evidence_refs}.',
        };
      }
      const v = rawVerification as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(v, 'verified_at')) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/verification/verified_at',
          message:
            'verified_at is stamped by the writer, not supplied by the caller: one column has one clock. ' +
            'Remove it from the payload — the store sets it at write time.',
        };
      }
      if (Object.prototype.hasOwnProperty.call(v, 'work_unit_ref')) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/verification/work_unit_ref',
          message:
            "work_unit_ref of a verdict is the verifier's turn, which is unknowable at assert time; " +
            "copying this row's turn would be a forgery. Remove it — the column stays empty on this path by design.",
        };
      }
      const allowedVerificationKeys = ['result', 'verified_by', 'evidence_refs'];
      const unknownVerificationKey = Object.keys(v).find(k => !allowedVerificationKeys.includes(k));
      if (unknownVerificationKey !== undefined) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: `/verification/${unknownVerificationKey}`,
          message:
            `Unknown verification field "${unknownVerificationKey}". A verdict carries exactly ` +
            '{result, verified_by, evidence_refs} — nothing else is written.',
        };
      }

      const inlineVerifiedBy = trimmed(v['verified_by']);
      if (inlineVerifiedBy.length === 0) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/verification/verified_by',
          message: 'verification.verified_by is required: a verdict needs an identity (producer ≠ confirmer).',
        };
      }
      if (inlineVerifiedBy === trimmed(input.assertedBy)) {
        return {
          status: 'rejected',
          code: 'self_verification_forbidden',
          message:
            'The assertor cannot verify its own fact. Verification must come from a different agent ' +
            '(producer ≠ confirmer).',
        };
      }
      if (v['result'] !== 'pass' && v['result'] !== 'fail') {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/verification/result',
          message: 'verification.result must be "pass" or "fail".',
        };
      }
      const verdictEvidence = (Array.isArray(v['evidence_refs']) ? v['evidence_refs'] : [])
        .filter(r => trimmed(r).length > 0);
      if (verdictEvidence.length === 0) {
        return {
          status: 'rejected',
          code: 'schema_violation',
          path: '/verification/evidence_refs',
          message:
            `A ${String(v['result'])} verdict needs at least one pointer under verification.evidence_refs ` +
            '(comment / deliverable / decision id, or a path). This is separate from the row-level source_refs: ' +
            'a verdict with no pointer is the same unfalsifiable claim as prose.',
        };
      }
    }

    return undefined;
  }

  private insert(
    input: FactAssertInput,
    forcedId?: string,
    forcedAt?: string,
    forcedState?: FactState,
  ): FactRecord {
    const resolved = resolveFactPredicate(input.predicate);
    if (!resolved) throw new Error(`fact insert without a registered predicate: ${input.predicate}`);
    const id = forcedId ?? generateId('fact');
    // 时钟一个列、三种出处、单点仲裁：forcedAt（supersede 事务）> 调用方回填时钟
    // （迁移导入，R13-T3）> now。回填时钟只来自 input —— validate 已验过格式。
    const backfill =
      input.createdAt !== undefined && input.createdAt !== null && input.createdAt.trim().length > 0
        ? input.createdAt
        : undefined;
    const createdAt = forcedAt ?? backfill ?? this.now();
    // verified_at 归写者：调用方既不能供（validate 拒），也不会被静默丢失 ——
    // 内联核验与 verify() 两个入口由同一处打戳，一个列只有一个时钟来源。
    // work_unit_ref 不补：那是 verifier 的回合，assert 这一刻不可知；留空是诚实，
    // 拿 row 的回合顶替就是伪造。
    const verification: FactVerification | undefined = input.verification
      ? { ...input.verification, verified_at: forcedAt ?? this.now() }
      : undefined;

    // 作用域/状态/可见性/注入/TTL 全部从**族策略**落下，不让 payload 指定。
    const scope = this.resolveScope(input, resolved);
    const scopeKind = scope.scopeKind;
    const scopeId = scope.scopeId;
    // 需第二核验的族：写入即 draft，独立 fact_verify pass 后才 active。
    // 已经带上 verification 的行（极少：评审闸自证）直接 active —— 它已经有第二人。
    const state: FactState =
      forcedState ??
      (resolved.policy.requiresSecondVerification && !verification ? 'draft' : 'active');
    const sourceRefs = (Array.isArray(input.sourceRefs) ? input.sourceRefs : [])
      .map(r => trimmed(r))
      .filter(r => r.length > 0);

    this.db
      .prepare(
        `INSERT INTO facts
           (id, subject_kind, subject_id, predicate, value_json, work_unit_ref,
            asserted_by, source_refs_json, verification_json, confidence, created_at,
            scope_kind, scope_id, visibility, state, ttl_ms, injection)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.subjectKind,
        input.subjectId,
        input.predicate,
        JSON.stringify(input.value),
        trimmed(input.workUnitRef),
        trimmed(input.assertedBy),
        JSON.stringify(sourceRefs),
        verification ? JSON.stringify(verification) : null,
        typeof input.confidence === 'number' ? input.confidence : 1.0,
        createdAt,
        scopeKind,
        scopeId,
        resolved.visibility,
        state,
        // 行级 ttl（R13-T3）：validate 已保证只许收窄（≤ 族策略）。
        input.ttlMs !== undefined && input.ttlMs !== null ? input.ttlMs : resolved.ttlMs,
        resolved.injection,
      );
    const row = this.getById(id);
    if (!row) throw new Error(`fact ${id} vanished right after insert`);
    return row;
  }

  /**
   * 作用域派生（写侧唯一一处；validate 与 insert 共用，避免两份口径）。
   *
   * 语义：「谁拥有它」。存储层不知道成员关系，所以**只允许两种不靠外部映射的派生**：
   *   · private 族 → `agent:<subject_id>`（本 agent 拥有自己的知识）；
   *   · 主体就是 team 本身 → `team:<subject_id>`；
   *   · 审计行（review-gate 族）→ scope 就是它的主体行（audit_only，读路径不传 viewer）；
   *   · org 可见 → `agent:<asserted_by>`（谁写的谁拥有；可见范围由 visibility 决定）。
   * 其余（team 可见 + 非 agent/team 主体）必须**显式给 scope_id**（团队 id）。
   * 编一个 scope 就是伪造可见性，所以宁可拒：validate 用空 scopeId 报 `missing_scope`。
   */
  private resolveScope(
    input: FactAssertInput,
    resolved: ResolvedFactPredicate,
  ): { scopeKind: 'agent' | 'team' | 'org'; scopeId: string } {
    const subjectId = trimmed(input.subjectId);
    const explicitId = trimmed(input.scopeId ?? '');
    if (input.scopeKind) {
      return { scopeKind: input.scopeKind, scopeId: explicitId || subjectId };
    }
    if (explicitId) {
      // agent 主体 + 显式给的不是自己 ⇒ 它指的是一个团队 id（team 族断言 agent 结论的写法）。
      const kind: 'agent' | 'team' =
        input.subjectKind === 'agent' && explicitId === subjectId ? 'agent' : 'team';
      return { scopeKind: kind, scopeId: explicitId };
    }
    if (resolved.visibility === 'private') return { scopeKind: 'agent', scopeId: subjectId };
    if (input.subjectKind === 'team') return { scopeKind: 'team', scopeId: subjectId };
    if (resolved.policy.assertor === 'review-gate') return { scopeKind: 'team', scopeId: subjectId };
    if (resolved.visibility === 'org') {
      return { scopeKind: 'agent', scopeId: trimmed(input.assertedBy) || subjectId };
    }
    return { scopeKind: 'team', scopeId: '' };
  }

  private findActive(
    subjectKind: FactSubjectKind,
    subjectId: string,
    predicate: string,
  ): FactRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM facts
          WHERE subject_kind = ? AND subject_id = ? AND predicate = ? AND ${CURRENT_FACT_ROW_PREDICATE}`,
      )
      .get(subjectKind, subjectId, predicate) as FactRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  private getById(id: string): FactRecord | undefined {
    const row = this.db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as FactRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  private toRecord(row: FactRow): FactRecord {
    const verification = parseJson<FactVerification | null>(row.verification_json, null);
    return {
      id: row.id,
      subjectKind: row.subject_kind as FactSubjectKind,
      subjectId: row.subject_id,
      predicate: row.predicate,
      value: parseJson<unknown>(row.value_json, row.value_json),
      workUnitRef: row.work_unit_ref,
      assertedBy: row.asserted_by,
      sourceRefs: parseJson<string[]>(row.source_refs_json, []),
      verification: verification ?? undefined,
      confidence: Number(row.confidence),
      createdAt: row.created_at,
      supersededBy: row.superseded_by ?? undefined,
      supersededAt: row.superseded_at ?? undefined,
      deletedAt: row.deleted_at ?? undefined,
      scopeKind: (row.scope_kind as 'agent' | 'team' | 'org' | null) ?? undefined,
      scopeId: row.scope_id ?? undefined,
      visibility: (row.visibility as FactVisibility | null) ?? undefined,
      state: (row.state as FactState | null) ?? undefined,
      ttlMs: row.ttl_ms === null || row.ttl_ms === undefined ? null : Number(row.ttl_ms),
      injection: (row.injection as FactInjection | null) ?? undefined,
      expired: this.isExpired(row),
    };
  }

  /** 派生：active + TTL 已到 = 过期。只读，不写列（不引入第二个 state 写者）。 */
  private isExpired(row: FactRow): boolean {
    if (row.state !== 'active' || row.ttl_ms === null || row.ttl_ms === undefined) return false;
    const created = Date.parse(row.created_at);
    if (Number.isNaN(created)) return false;
    return created + Number(row.ttl_ms) <= Date.parse(this.now());
  }
}

/** The closed set, re-exported so gate/injection code reads ONE list. */
export const FACT_PREDICATE_LIST: readonly string[] = FACT_PREDICATES.map(p => p.predicate);
