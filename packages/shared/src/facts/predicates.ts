/**
 * Facts layer — the **closed set** of predicates (C9-A).
 *
 * A predicate is a contract, not data: adding one means writing a schema, a
 * meaning, and a statement of who may assert it. So it lives in code where a
 * reviewer sees it at compile time, not in a runtime-registered table.
 *
 * There is deliberately no `custom.*` escape hatch and no registration entry
 * point. A closed set is the only thing on this path that prevents
 * "structure inferred from payload": opening the set just turns prose into
 * JSON key names.
 */

import { NOTEBOOK_MAX_CHARS_PER_ENTRY } from '../limits.js';

export type FactSubjectKind =
  | 'task'
  | 'requirement'
  | 'agent'
  | 'deliverable'
  | 'work_unit'
  | 'team'
  | 'org';

/**
 * Who is allowed to assert a predicate. Advisory at the tool layer, enforced by review/prompt.
 * T9 起与族策略共用词表：executor/reviewer/verifier/any 是旧词，owner-agent/team-member/review-gate
 * 是族策略词 —— 两者都保留，避免为了词表统一而重写五个既有谓词。
 */
export type FactAssertorRole =
  | 'executor'
  | 'reviewer'
  | 'verifier'
  | 'any'
  | 'owner-agent'
  | 'team-member'
  | 'review-gate';

// ─── T9 6a：谓词族策略（数据，不是 if-else） ────────────────────────────────
//
// 一张结论表要支撑「知识 / 笔记本 / 观察 / 团队结论 / 卡证据」五种场景，靠的不是
// 五套机制，而是**每族一行策略**：谁可写 / 证据是否必填 / 是否需第二核验 /
// TTL / visibility / 默认注入模式。新增场景 = 加一行，不是加一条路径。
//
// 策略住在这里（编译期可见、评审可见），而不是散在 runtime 的 if 里 —— 这是
// 「结构从数据出发」的反面要求：结构只允许来自这张表。

export type FactFamily =
  | 'agent.focus'
  | 'agent.procedure'
  | 'agent.conclusion'
  | 'team'
  | 'org'
  | 'task'
  | 'requirement';

export type FactVisibility = 'private' | 'team' | 'org';

/**
 * 可见性策略表 —— D1 第 6 步：三视图（注入 / REST / web-ui）共用**同一张表**。
 *
 * 为什么只有一维 `audience`：谁能读、谁能被注入、谁能在 web-ui 看见，是**同一个读者
 * 集合**的三个面。拆成三个独立字段（injectable / webUiVisible）只会制造三处需要同步
 * 维护的恒定值 —— 恒定值字段一律删。真正的过滤在 `buildVisibilityPredicate`
 * （org-manager/fact-service.ts）一处执行，SQL 由本表派生。
 *
 * 为什么不加 `public`：单 org 部署下 `org` 已经等于「全员」，`public` 会是**没有读者**
 * 的不可达档位 —— 一个永远进不去的状态 = 一个没人能验证的语义，比缺一个档位更糟。
 * 若将来出现跨 org 读者，那是新增一维 scope，不是给这张表补一行。
 */
export type FactVisibilityAudience = 'self' | 'team' | 'org';

export interface FactVisibilityPolicy {
  visibility: FactVisibility;
  /** 读者集合：self = scope 内的 agent 自己；team = 同团队；org = 全员。 */
  audience: FactVisibilityAudience;
  /** 人读的一句话（审计页与文档共用，避免两处措辞漂移）。 */
  summary: string;
}

export const FACT_VISIBILITY_POLICIES: readonly FactVisibilityPolicy[] = [
  {
    visibility: 'private',
    audience: 'self',
    summary: '只有结论所属 agent 自己（scope=agent:自己）能读 / 被注入 / 在 web-ui 看见。',
  },
  {
    visibility: 'team',
    audience: 'team',
    summary: '同团队成员能读 / 被注入 / 在 web-ui 看见；历史行 scope_id="" 视为未记录归属（只可能来自迁移）。',
  },
  {
    visibility: 'org',
    audience: 'org',
    summary: '全组织成员都能读 / 被注入 / 在 web-ui 看见。',
  },
];

export function findVisibilityPolicy(visibility: FactVisibility): FactVisibilityPolicy {
  const found = FACT_VISIBILITY_POLICIES.find(p => p.visibility === visibility);
  if (!found) throw new Error(`unknown fact visibility: ${visibility}`);
  return found;
}

export type FactState = 'draft' | 'active' | 'superseded' | 'expired';

export type FactInjection = 'index' | 'pull' | 'prereq' | 'audit_only';

/**
 * 「当前行」谓词 —— 「一条事实此刻仍未失效」的**唯一** SQL 判据。
 *
 * 语义：未被取代（`superseded_by IS NULL`）且未被删除（`deleted_at IS NULL`）。
 * 删除是墓碑事件（C 缺陷：`retract` 只盖 `deleted_at`、保留 `superseded_by IS NULL`），
 * 所以两个条件缺一不可 —— 只看 `superseded_by` 会把墓碑行数成「当前」。
 *
 * **一个事实一个写者**：这条字面量只在这里定义一次。凡是 SQL 里要判「当前行」的地方
 * （唯一索引 `ux_facts_active` 的谓词 / `findActive` / `queryActive` 的 activeOnly /
 * 审计规则 #9）都必须引用它，禁止再抄一份字面量 —— 漏一处、或某处少一个 `AND`，
 * 判据就分叉，删掉的行会「活过来」或被审计误报。
 *
 * ⚠️ `sqlite-storage.ts` 的 `SCHEMA_SQL` 里那条建 `ux_facts_active` 的语句**保持旧谓词**
 * （只 `WHERE superseded_by IS NULL`）：旧库打开时 `deleted_at` 列还没经过 `ALTER` 补上，
 * 在那里写新谓词会 `no such column`。真正的当前行唯一索引在列迁移之后由升级块用它重建。
 */
export const CURRENT_FACT_ROW_PREDICATE = 'superseded_by IS NULL AND deleted_at IS NULL';

/** 谁可写：owner-agent = 只能写关于自己的（asserted_by 必须等于 subject_id）。 */
export type FactAssertorRule = 'owner-agent' | 'team-member' | 'review-gate' | 'any';

export interface FactFamilyPolicy {
  family: FactFamily;
  /** 谁可写。owner-agent 是唯一在存储层可结构校验的一条。 */
  assertor: FactAssertorRule;
  /** source_refs 是否必填（false = 建议：允许 `[]`，但仍是数组不是 NULL）。 */
  evidenceRequired: boolean;
  /** 是否需第二核验：写入即 draft，独立 fact_verify pass 后才 active。 */
  requiresSecondVerification: boolean;
  /** 默认 TTL（毫秒）；null = 不过期。 */
  ttlMs: number | null;
  visibility: FactVisibility;
  injection: FactInjection;
  summary: string;
}

/**
 * 七族策略表 —— **唯一**的准入事实源。
 *
 * 与设计稿 §5.6.2 逐行对应：
 *   agent.focus.*       本 agent / 无证据要求 / 96h / private / index
 *   agent.procedure.*   本 agent / 证据建议 / 无 TTL / private / index（标题行）
 *   agent.conclusion.*  本 agent / 证据必填 / 无 TTL / private / index（目录）
 *   team.* / org.*      成员 / 证据必填 / **第二核验** / 无 TTL / team|org / index
 *   task.*              评审闸自动 / 证据必填 / **第二核验** / 无 TTL / team / **prereq**（评审前置，不进目录）
 *   requirement.*       卡主 + acceptor / 证据必填 / **第二核验** / 无 TTL / team / index
 */
export const FACT_FAMILIES: readonly FactFamilyPolicy[] = [
  {
    family: 'agent.focus',
    assertor: 'owner-agent',
    evidenceRequired: false,
    requiresSecondVerification: false,
    ttlMs: 96 * 60 * 60 * 1000,
    visibility: 'private',
    injection: 'index',
    summary: 'Agent 当前的工作焦点（notebook）；96h 过期，只有自己看得到。',
  },
  {
    family: 'agent.procedure',
    assertor: 'owner-agent',
    evidenceRequired: false,
    requiresSecondVerification: false,
    ttlMs: null,
    visibility: 'private',
    injection: 'index',
    summary: 'Agent 的程序性知识（怎么做）；无 TTL，证据建议而非必填。',
  },
  {
    family: 'agent.conclusion',
    assertor: 'owner-agent',
    evidenceRequired: true,
    requiresSecondVerification: false,
    ttlMs: null,
    visibility: 'private',
    injection: 'index',
    summary: 'Agent 自己的结论（带证据）；无 TTL，只进自己的目录。',
  },
  {
    family: 'team',
    assertor: 'team-member',
    evidenceRequired: true,
    requiresSecondVerification: true,
    ttlMs: null,
    visibility: 'team',
    injection: 'index',
    summary: '团队级结论/教训；证据必填，需队友第二核验后才 active。',
  },
  {
    family: 'org',
    assertor: 'team-member',
    evidenceRequired: true,
    requiresSecondVerification: true,
    ttlMs: null,
    visibility: 'org',
    injection: 'index',
    summary: '组织级结论（跨团队）；证据必填，需第二核验后才 active。',
  },
  {
    family: 'task',
    assertor: 'review-gate',
    evidenceRequired: true,
    requiresSecondVerification: true,
    ttlMs: null,
    visibility: 'team',
    // T9b ⑥：`audit_only` → `prereq`。族策略原来写「不进提示词」，而 reviewer 读卡
    // 证据的路径（agent-manager 的评审前置注入）实际按 prereq 读 —— 同一行为两个
    // 说法（R1）。目录（index）仍不读 task 族，所以卡证据依旧不进每回合上下文；
    // 变化只在「提交/打回前的评审前置」这一处，draft 的证据也能被 reviewer 看到。
    injection: 'prereq',
    summary: '卡证据（完成证据 / 驳回理由）；评审闸自动落行，提交/打回前按 prereq 注入（reviewer 看得到未核验的 draft），不进每回合目录。',
  },
  {
    family: 'requirement',
    assertor: 'review-gate',
    evidenceRequired: true,
    requiresSecondVerification: true,
    ttlMs: null,
    visibility: 'team',
    injection: 'index',
    summary: '需求验收结论；证据必填，需第二核验。',
  },
];

export function findFactFamily(family: FactFamily): FactFamilyPolicy {
  const found = FACT_FAMILIES.find(f => f.family === family);
  if (!found) throw new Error(`unknown fact family: ${family}`);
  return found;
}

export interface FactValidationIssue {
  /** JSON-pointer-ish path into the value, e.g. `/evidence_refs/0`. */
  path: string;
  message: string;
}

export type FactValueValidation = { ok: true } | { ok: false; issue: FactValidationIssue };

export interface FactPredicateSpec {
  /** Dotted, stable, machine-readable name. The dictionary order is the prompt order. */
  predicate: string;
  /** 所属族 —— 策略（谁可写 / 证据 / 第二核验 / TTL / visibility / 注入）由族决定。 */
  family: FactFamily;
  /** Subject kinds this predicate can be asserted about. */
  subjectKinds: readonly FactSubjectKind[];
  /** One sentence a human reads in the docs and the model reads in the schema. */
  summary: string;
  /** Who may assert it (§4.2 of the execution plan). */
  assertor: FactAssertorRole;
  /** 覆盖族默认 TTL（毫秒）；省略 = 用族默认。 */
  ttlMs?: number;
  /** 覆盖族默认注入模式；省略 = 用族默认。prereq 类只能逐条声明。 */
  injection?: FactInjection;
  validate(value: unknown): FactValueValidation;
}

// ─── value validators ────────────────────────────────────────────────────────
//
// Hand-rolled on purpose: `@markus/shared` has zero runtime dependencies, and
// pulling a schema library in for six shapes would add a second source of truth
// for what "valid" means somewhere third-party.

function ok(): FactValueValidation {
  return { ok: true };
}

function fail(path: string, message: string): FactValueValidation {
  return { ok: false, issue: { path, message } };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireObject(value: unknown, allowed: readonly string[]): FactValueValidation {
  if (!isPlainObject(value)) return fail('', 'must be an object');
  const extra = Object.keys(value).filter(k => !allowed.includes(k));
  if (extra.length > 0) return fail(`/${extra[0]}`, `unknown field "${extra[0]}"`);
  return ok();
}

function nonEmptyString(v: unknown, path: string): FactValidationIssue | undefined {
  if (typeof v !== 'string') return { path, message: 'must be a non-empty string' };
  if (v.trim().length === 0) return { path, message: 'must be a non-empty string' };
  return undefined;
}

function stringArray(v: unknown, path: string, minItems: number): FactValidationIssue | undefined {
  if (!Array.isArray(v)) return { path, message: 'must be an array of strings' };
  if (v.length < minItems) return { path, message: `needs at least ${minItems} item(s)` };
  for (let i = 0; i < v.length; i += 1) {
    const issue = nonEmptyString(v[i], `${path}/${i}`);
    if (issue) return issue;
  }
  return undefined;
}

/** Shorthand: build a validator from required field checks, stopping at the first issue. */
function objectWith(
  allowed: readonly string[],
  required: readonly string[],
  check: (obj: Record<string, unknown>) => FactValidationIssue | undefined,
): (value: unknown) => FactValueValidation {
  return (value: unknown): FactValueValidation => {
    const shape = requireObject(value, allowed);
    if (!shape.ok) return shape;
    const obj = value as Record<string, unknown>;
    for (const field of required) {
      if (obj[field] === undefined) return fail(`/${field}`, 'is required');
    }
    const issue = check(obj);
    return issue ? { ok: false, issue } : ok();
  };
}

const validateCompletionEvidence = objectWith(
  ['summary', 'evidence_refs'],
  ['summary', 'evidence_refs'],
  obj => nonEmptyString(obj['summary'], '/summary') ?? stringArray(obj['evidence_refs'], '/evidence_refs', 1),
);

const validateRejectionReason = objectWith(
  ['reason', 'blocking_refs'],
  ['reason', 'blocking_refs'],
  obj => nonEmptyString(obj['reason'], '/reason') ?? stringArray(obj['blocking_refs'], '/blocking_refs', 0),
);

const validateAcceptanceMet = objectWith(
  ['criteria_id', 'met', 'note'],
  ['criteria_id', 'met'],
  obj => {
    const idIssue = nonEmptyString(obj['criteria_id'], '/criteria_id');
    if (idIssue) return idIssue;
    if (typeof obj['met'] !== 'boolean') return { path: '/met', message: 'must be a boolean' };
    if (obj['note'] !== undefined && typeof obj['note'] !== 'string') {
      return { path: '/note', message: 'must be a string' };
    }
    return undefined;
  },
);

const DEFECT_CLASSES = ['R1', 'R2', 'R3', 'R4'] as const;
const validateDefectClass = objectWith(
  ['class', 'instances'],
  ['class', 'instances'],
  obj => {
    if (!DEFECT_CLASSES.includes(obj['class'] as (typeof DEFECT_CLASSES)[number])) {
      return { path: '/class', message: `must be one of ${DEFECT_CLASSES.join('|')}` };
    }
    return stringArray(obj['instances'], '/instances', 0);
  },
);

const validateCapabilityClaim = objectWith(
  ['capability', 'evidence_refs'],
  ['capability', 'evidence_refs'],
  obj => nonEmptyString(obj['capability'], '/capability') ?? stringArray(obj['evidence_refs'], '/evidence_refs', 0),
);

// ─── the closed set ──────────────────────────────────────────────────────────

const ALL_SUBJECTS: readonly FactSubjectKind[] = [
  'task',
  'requirement',
  'agent',
  'deliverable',
  'work_unit',
  'team',
  'org',
];

/** 开放族的谓词形状：`<prefix><slug>`，slug 是确定性标题（不得含空白）。 */
const SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,60}$/u;

/** 一篇 prose 段（procedure / conclusion / focus）的合法值：非空、有上限。 */
function validateProse(maxChars: number): (value: unknown) => FactValueValidation {
  return (value: unknown): FactValueValidation => {
    const issue = nonEmptyString(value, '');
    if (issue) return { ok: false, issue };
    const text = value as string;
    if (text.length > maxChars) {
      return fail('', `prose exceeds ${maxChars} chars (got ${text.length}); split it into named claims instead of one blob`);
    }
    return ok();
  };
}

export const FACT_PREDICATES: readonly FactPredicateSpec[] = [
  {
    predicate: 'task.completion_evidence',
    family: 'task',
    subjectKinds: ['task'],
    summary: 'What this piece of work proved, and the evidence it points at.',
    assertor: 'executor',
    validate: validateCompletionEvidence,
  },
  {
    predicate: 'task.rejection_reason',
    family: 'task',
    subjectKinds: ['task'],
    summary: 'The structured reason a reviewer sent the work back (not prose).',
    assertor: 'reviewer',
    validate: validateRejectionReason,
  },
  // T10 的 prereq 注入读这两条：提交评审前必须先看到「验收形态」，
  // 改共享基础设施前必须先看到「规范 id」。T9b 起 task 族默认值也是 `prereq`
  // （卡证据在评审前置可见），这里显式声明只是让这条谓词在表里自解释，
  // 与族默认一致而不是一个例外。目录（index）仍不读 task 族。
  {
    predicate: 'task.acceptance',
    family: 'task',
    subjectKinds: ['task'],
    summary: 'What "accepted" means for this task family — injected before task_submit_review.',
    assertor: 'reviewer',
    injection: 'prereq',
    validate: validateProse(4000),
  },
  {
    predicate: 'requirement.acceptance_met',
    family: 'requirement',
    subjectKinds: ['requirement'],
    summary: 'Whether one named acceptance criterion is met.',
    assertor: 'reviewer',
    validate: validateAcceptanceMet,
  },
  {
    predicate: 'work.defect_class',
    family: 'team',
    subjectKinds: ALL_SUBJECTS,
    summary: 'Which root-cause class (R1–R4) a defect belongs to.',
    assertor: 'any',
    validate: validateDefectClass,
  },
  {
    predicate: 'agent.capability_claim',
    family: 'agent.conclusion',
    subjectKinds: ['agent'],
    summary: 'A capability the agent claims, with the evidence for it.',
    assertor: 'any',
    validate: validateCapabilityClaim,
  },
  {
    predicate: 'team.canonical_ids',
    family: 'team',
    subjectKinds: ALL_SUBJECTS,
    summary: 'The canonical ids / names a change to shared infrastructure must use — injected before touching shared infra.',
    assertor: 'team-member',
    injection: 'prereq',
    validate: validateProse(4000),
  },
];
/** The names, in dictionary order — the one list gates and prompts read. */
export const FACT_PREDICATE_NAMES: readonly string[] = FACT_PREDICATES
  .map(p => p.predicate)
  .sort();

// ─── 开放族：一个族 = 一条前缀 + 一条策略，谓词名 = 前缀 + slug ─────────────────
//
// 「未登记谓词一律拒绝写入」的准确含义：**族**是闭集（人写死在这张表里），
// 族内的名字由持有者按 slug 命名（knowledge.md 的段名、团队关键词映射的键）。
// 打开族内的名字是必要的（章节名是数据，不是代码），打开族本身则不允许 ——
// 否则这张万能表会变成垃圾场（设计稿 §5.6.6 第 3 条）。

export interface FactOpenFamily {
  family: FactFamily;
  /** 谓词名必须以此开头（含尾点）。 */
  prefix: string;
  subjectKinds: readonly FactSubjectKind[];
  /** 建议的最长正文长度（字符）。 */
  maxChars: number;
  summary: string;
}

export const FACT_OPEN_FAMILIES: readonly FactOpenFamily[] = [
  {
    family: 'agent.focus',
    prefix: 'agent.focus.',
    subjectKinds: ['agent'],
    // R13-T3: notebook 条目最长 NOTEBOOK_MAX_CHARS_PER_ENTRY（6000）字符。2000 是
    // 「族还没有写者」时代的占位 —— 写者落地后上限与条目上限对齐：写口按 6000
    // 截断，校验器不再按 2000 拒收合法条目。
    maxChars: NOTEBOOK_MAX_CHARS_PER_ENTRY,
    summary: 'Agent 的工作焦点条目（notebook 视图的数据源）。',
  },
  {
    family: 'agent.procedure',
    prefix: 'agent.procedure.',
    subjectKinds: ['agent'],
    // knowledge.md 的段可以很长（实测最长文件 23 KB）；上限只防 MB 级 blob，
    // 不用于「压缩知识」——压缩知识是拆分章节，不是拒收数据。
    maxChars: 32000,
    summary: 'Agent 的程序性知识（knowledge.md 的 pages）。',
  },
  {
    family: 'agent.conclusion',
    prefix: 'agent.conclusion.',
    subjectKinds: ['agent'],
    maxChars: 32000,
    summary: 'Agent 自己的结论（knowledge.md 的 pages）。',
  },
  {
    family: 'team',
    prefix: 'team.',
    subjectKinds: ALL_SUBJECTS,
    maxChars: 32000,
    summary: '团队级结论 / 教训 / 关键词映射。',
  },
  {
    family: 'org',
    prefix: 'org.',
    subjectKinds: ALL_SUBJECTS,
    maxChars: 32000,
    summary: '组织级结论（跨团队共享）。',
  },
];

/** 一个谓词解析后的完整形状：策略来自族，可选逐条覆盖 TTL / 注入。 */
export interface ResolvedFactPredicate {
  predicate: string;
  family: FactFamily;
  policy: FactFamilyPolicy;
  subjectKinds: readonly FactSubjectKind[];
  /** 有具体 schema 的谓词才有；开放族的正文只校验“非空 + 长度上限”。 */
  spec?: FactPredicateSpec;
  ttlMs: number | null;
  visibility: FactVisibility;
  injection: FactInjection;
  validator: (value: unknown) => FactValueValidation;
}

function resolveOpenFamily(predicate: string): { open: FactOpenFamily; slug: string } | undefined {
  let best: { open: FactOpenFamily; slug: string } | undefined;
  for (const open of FACT_OPEN_FAMILIES) {
    if (!predicate.startsWith(open.prefix)) continue;
    const slug = predicate.slice(open.prefix.length);
    if (!SLUG_RE.test(slug)) continue;
    // 最长前缀优先（将来若加一层 agent.focus.sub.* 也能正确归属）。
    if (!best || open.prefix.length > best.open.prefix.length) best = { open, slug };
  }
  return best;
}

export function findFactPredicate(predicate: string): FactPredicateSpec | undefined {
  return FACT_PREDICATES.find(p => p.predicate === predicate);
}

/**
 * 解析一个谓词 —— **唯一的准入点**。
 *
 * 返回 undefined 就是「未登记」：写入方必须拒绝并给出可行动错误。
 */
export function resolveFactPredicate(predicate: string): ResolvedFactPredicate | undefined {
  const spec = findFactPredicate(predicate);
  if (spec) {
    const policy = findFactFamily(spec.family);
    return {
      predicate,
      family: spec.family,
      policy,
      subjectKinds: spec.subjectKinds,
      spec,
      ttlMs: spec.ttlMs ?? policy.ttlMs,
      visibility: policy.visibility,
      injection: spec.injection ?? policy.injection,
      validator: spec.validate,
    };
  }
  const open = resolveOpenFamily(predicate);
  if (open) {
    const policy = findFactFamily(open.open.family);
    return {
      predicate,
      family: open.open.family,
      policy,
      subjectKinds: open.open.subjectKinds,
      ttlMs: policy.ttlMs,
      visibility: policy.visibility,
      injection: policy.injection,
      validator: validateProse(open.open.maxChars),
    };
  }
  return undefined;
}

/** 给 unknown_predicate 用：一个谓词是否登记在闭集里（含开放族形状）。 */
export function isRegisteredPredicate(predicate: string): boolean {
  return resolveFactPredicate(predicate) !== undefined;
}

/** Validate a value against its predicate's schema. Unknown predicate ⇒ `unknown_predicate`. */
export function validateFactValue(
  predicate: string,
  value: unknown,
): FactValueValidation & { reason?: 'unknown_predicate' } {
  const resolved = resolveFactPredicate(predicate);
  if (!resolved) return { ok: false, reason: 'unknown_predicate', issue: { path: '', message: 'unknown predicate' } };
  return resolved.validator(value);
}

/**
 * The nearest legal predicates, for the actionable half of an `unknown_predicate`
 * rejection. Deterministic (same input ⇒ same list) so a test can assert it.
 *
 * Ranking: same last segment (`*.completion_evidence`) first, then same first
 * segment (`task.*`), then the rest, each group in dictionary order.
 */
export function nearestFactPredicates(predicate: string, limit = 3): string[] {
  const wanted = predicate.toLowerCase();
  const first = (p: string) => p.slice(0, p.indexOf('.'));
  const last = (p: string) => p.slice(p.lastIndexOf('.') + 1);
  const wantedFirst = wanted.includes('.') ? first(wanted) : '';
  const wantedLast = wanted.includes('.') ? last(wanted) : wanted;
  // 候选包含开放族形状（`agent.procedure.*`）：拒绝信息必须告诉模型
  // 「这一族存在，你可以用一个 slug 落进去」，否则它只会换一个猜中的名字。
  const candidates = [...FACT_PREDICATE_NAMES, ...FACT_OPEN_FAMILIES.map(o => `${o.prefix}*`)];
  const scored = candidates.map(name => {
    let score = 3;
    const nameLast = last(name);
    if (nameLast === wantedLast) score = 0;
    // T9 6a：先比末段（含前缀关系），再比族前缀 —— 否则 “task.completion_evidenc”
    // 会先推荐同族的 task.acceptance（同为 prefix 命中但 alphabetic 更早），
    // 拒绝信息就不再「可行动」了。
    else if (nameLast.startsWith(wantedLast) || wantedLast.startsWith(nameLast)) score = 0;
    else if (wantedFirst && first(name) === wantedFirst) score = 2;
    else if (name.includes(wantedLast) || wantedLast.includes(nameLast)) score = 3;
    return { name, score };
  });
  return scored
    .sort((a, b) => (a.score - b.score) || a.name.localeCompare(b.name))
    .slice(0, Math.max(0, limit))
    .map(s => s.name);
}

/** 族的白话摘要，供拒绝信息与文档引用。 */
export function describeFamily(family: FactFamily): string {
  const p = findFactFamily(family);
  const ttl = p.ttlMs === null ? '无 TTL' : `${Math.round(p.ttlMs / 3_600_000)}h`;
  return (
    `${family}: assertor=${p.assertor} evidence=${p.evidenceRequired ? 'required' : 'optional'} ` +
    `second_verification=${p.requiresSecondVerification ? 'required' : 'no'} ttl=${ttl} ` +
    `visibility=${p.visibility} injection=${p.injection}`
  );
}

