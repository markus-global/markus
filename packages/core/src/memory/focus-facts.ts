/**
 * R13-T3 — NOTEBOOK.md → agent.focus.* ：唯一写口 + 唯一不变量执行点。
 *
 * 本模块之前，NOTEBOOK.md 是一个有自有写者的独立介质（agent.ts writeNotebookEntry →
 * workingMemory Map → 防抖序列化落盘），而 `agent.focus.*` 族全仓 **0 行** —— 族策略
 * 行在（predicates.ts FACT_FAMILIES）、读侧投影在（read-source.ts）、渲染闸在
 * （facts-block.ts），但没有人写。契约（卡面 8 条断言）要求三合一：
 *
 *   · 写口   —— `upsertFocusEntry` / `removeFocusEntry` / `clearFocusEntries`。
 *     notebook_upsert、notebook_clear、memory_curate(notebook.*)、migrateRetiredStateFile、
 *     存量迁移全部经此落行；**没有第二个写入口**。
 *   · 读侧   —— `queryFocusEntries` 是唯一查询函数。`## Notebook` 注入、
 *     notebook_read（getWorkingMemorySnapshot）、分身快照三处读侧共用。
 *   · 执行点 —— `enforceFocusInvariants` 在 queryFocusEntries 内运行：cap/evict/TTL
 *     只在这里算，渲染层不再算一遍。算法复用 `pruneNotebookEntries` —— 语义换位置，
 *     不消失（notebook-lifecycle.test.ts 锁的行为在 facts 层逐条重演）。
 *   · NOTEBOOK.md —— 降为只读派生导出：`renderFocusNotebook` 渲染写盘是它的唯一
 *     写者；直写仍被 write-guard 拒（单写者条款不动）。
 *
 * 行级 ttl：agent 条目 96h / system 条目 24h（`notebookTtlMs` 唯一定义点），同族
 * （agent.focus.<slug>）—— 层级差由 `FactAssertInput.ttlMs` 行级列表达，不新增族；
 * `managed` 由 ttl 经单一函数 `managedFromTtlMs` 派生，没有第二个判定。
 *
 * 显示名：谓词尾段 = slug（内部名，大小写/标点/emoji 被抹平）；原 key 从
 * `sourceRefs[0] = "notebook.md#<key>"` 还原 —— 与 knowledge.md 的
 * `manual:knowledge.md#<section>` 同一条规则：谓词尾段是内部名，不是显示名。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NOTEBOOK_MAX_CHARS_PER_ENTRY } from '@markus/shared';
import type {
  FactAssertInput,
  FactQuery,
  FactRecord,
  FactRetractInput,
  FactSupersedeInput,
  FactWriteResult,
} from '../facts/fact-service.js';
import { slugifyHeading } from './knowledge-view.js';
import {
  normalizeNotebookKey,
  notebookTtlMs,
  parseNotebook,
  pruneNotebookEntries,
  saveNotebook,
  type NotebookEntry,
  type NotebookEntryManaged,
} from './store.js';

// ─── 常量 ────────────────────────────────────────────────────────────────────

/** 迁移 marker：只在「全部行落地 + 渲染回读对账通过」后写（门禁①）。 */
export const FOCUS_MIGRATION_MARKER = '.notebook-facts-migrated';
/** agent.focus.* 开放族谓词前缀（= predicates.ts FACT_OPEN_FAMILIES）。 */
export const FOCUS_PREDICATE_PREFIX = 'agent.focus.';
/** 显示名还原源：sourceRefs[0] = "notebook.md#<原 key>"。 */
const FOCUS_SOURCE_PREFIX = 'notebook.md#';
/** workUnitRef 出处（与 knowledge-facts 的 'memory:knowledge.md' 同形）。 */
const FOCUS_WORK_UNIT_REF = 'notebook:NOTEBOOK.md';
/** 查询上限：总量帽 16 + 余量；1000 只是失控保险丝。 */
const FOCUS_QUERY_LIMIT = 1000;
/** SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,60}$/u —— 首字符 + {0,60}。 */
const SLUG_MAX_LEN = 61;

// ─── 写者端口 ────────────────────────────────────────────────────────────────

/** 窄端口：focus-facts 只用 assert / supersede / retract / queryActive 四个方法。 */
export interface FocusFactsWriter {
  assert(input: FactAssertInput): FactWriteResult;
  supersede(input: FactSupersedeInput): FactWriteResult;
  retract(input: FactRetractInput): FactWriteResult;
  queryActive(query: FactQuery): FactRecord[];
}

export interface FocusFactsBinding {
  facts: FocusFactsWriter;
  /** agent 主体 id（行 subject_id；assertedBy 同为它 —— owner-agent 策略）。 */
  subjectId: string;
  /** agent 数据目录 —— NOTEBOOK.md 渲染导出 + 迁移 marker 落在这里。 */
  dataDir: string;
}

// ─── 层级派生 ────────────────────────────────────────────────────────────────

/**
 * ttl → managed 层级。**单一定义点**：行级 ttl 是唯一事实，managed 是它的投影 ——
 * 没有第二个判定（契约②）。比较基准走 `notebookTtlMs('system')`，与写侧同源。
 */
export function managedFromTtlMs(ttlMs: number | null | undefined): NotebookEntryManaged {
  return ttlMs === notebookTtlMs('system') ? 'system' : 'agent';
}

/** key → 谓词。slug 复用 slugifyHeading（CJK 标题已证）；纯符号 key 兜底 'entry'。 */
export function focusPredicateFor(key: string): string {
  let slug = slugifyHeading(normalizeNotebookKey(key));
  if (slug.length > SLUG_MAX_LEN) slug = slug.slice(0, SLUG_MAX_LEN).replace(/[-._]+$/, '');
  if (slug.length === 0) slug = 'entry';
  return `${FOCUS_PREDICATE_PREFIX}${slug}`;
}

/** 显示名：从 sourceRef 还原；缺失时用谓词尾段（宁可显示内部名，不可丢行）。 */
function displayKeyOf(row: FactRecord): string {
  const ref = row.sourceRefs?.[0];
  if (typeof ref === 'string' && ref.startsWith(FOCUS_SOURCE_PREFIX)) {
    const key = ref.slice(FOCUS_SOURCE_PREFIX.length).trim();
    if (key.length > 0) return key;
  }
  return row.predicate.slice(FOCUS_PREDICATE_PREFIX.length);
}

function queryFocusRows(binding: FocusFactsBinding, opts: { includeExpired?: boolean } = {}): FactRecord[] {
  return binding.facts.queryActive({
    subjectKind: 'agent',
    subjectId: binding.subjectId,
    predicatePrefix: FOCUS_PREDICATE_PREFIX,
    states: ['active'],
    includeExpired: opts.includeExpired === true,
    orderBy: 'created_at_desc',
    limit: FOCUS_QUERY_LIMIT,
  });
}

// ─── 条目视图 ────────────────────────────────────────────────────────────────

export interface FocusEntryView {
  key: string;
  text: string;
  updatedAt: number;
  managed: NotebookEntryManaged;
  /** facts 行 id —— evict/expiry retract 的把手。 */
  factId: string;
}

export interface FocusEnforceResult {
  entries: FocusEntryView[];
  /** 本次因 TTL 过期被移除的显示名（行已 retract 为墓碑）。 */
  expired: string[];
  /** 本次因 cap 被逐出的显示名（oldest-first，行已 retract 为墓碑）。 */
  evicted: string[];
}

/**
 * 唯一执行点：cap / evict / TTL 全部在这里算，渲染层不再算一遍（契约③）。
 *
 * TTL：行用 includeExpired=true 查出 —— 过期行必须被执行点**看见**并 retract 成
 * 墓碑，而不是被 queryActive 的缺省 TTL 过滤藏成不可见的孤儿行。
 * cap/evict：映射成 Map<factId, NotebookEntry> 后交给 `pruneNotebookEntries` ——
 * 与 notebook-lifecycle.test.ts 锁定的语义同一算法（换位置，不消失）。
 */
export function enforceFocusInvariants(
  binding: FocusFactsBinding,
  now: number = Date.now(),
): FocusEnforceResult {
  const rows = queryFocusRows(binding, { includeExpired: true });
  const map = new Map<string, NotebookEntry>();
  const keyByFactId = new Map<string, string>();
  for (const row of rows) {
    const factId = row.id;
    if (!factId) continue;
    map.set(factId, {
      text: typeof row.value === 'string' ? row.value : String(row.value ?? ''),
      updatedAt: Date.parse(row.createdAt) || now,
      managed: managedFromTtlMs(row.ttlMs),
    });
    keyByFactId.set(factId, displayKeyOf(row));
  }
  const pruned = pruneNotebookEntries(map, now);

  const expired: string[] = [];
  const evicted: string[] = [];
  for (const factId of pruned.expired) {
    expired.push(keyByFactId.get(factId) ?? factId);
    binding.facts.retract({
      factId,
      reason: 'focus ttl expired (notebook entry outlived its tier ttl; tombstone event)',
    });
  }
  for (const factId of pruned.evicted) {
    evicted.push(keyByFactId.get(factId) ?? factId);
    binding.facts.retract({
      factId,
      reason: 'focus cap eviction (oldest-first; the notebook is a bounded working set)',
    });
  }

  const entries: FocusEntryView[] = [];
  for (const [factId, entry] of map) {
    entries.push({
      key: keyByFactId.get(factId) ?? factId,
      text: entry.text,
      updatedAt: entry.updatedAt,
      managed: entry.managed,
      factId,
    });
  }
  // 与注入侧同一排序规则（最新在前，字节稳定）。
  entries.sort((a, b) => (b.updatedAt - a.updatedAt) || a.key.localeCompare(b.key));
  return { entries, expired, evicted };
}

/** 唯一查询函数：三处读侧（## Notebook 注入 / notebook_read / 分身快照）共用。 */
export function queryFocusEntries(binding: FocusFactsBinding): FocusEntryView[] {
  return enforceFocusInvariants(binding).entries;
}

// ─── 写口 ────────────────────────────────────────────────────────────────────

export interface FocusUpsertOptions {
  managed?: NotebookEntryManaged;
  /** 仅迁移：以 md 条目原更新时间回填 createdAt（TTL 过期按原时钟算）。 */
  createdAt?: string;
  /** 仅迁移：谓词覆盖（slug 碰撞后缀场景的对账把手）。 */
  predicate?: string;
  sourceRef?: string;
  /** supersede reason（迁移自带；常态写用默认）。 */
  reason?: string;
  /**
   * 写后是否立刻跑执行点。缺省 true（工具输出要能告知 agent 掉了什么）；
   * 迁移导入传 false —— 逐行对账必须先于任何 retract（过期行也是落地的行）。
   */
  enforce?: boolean;
}

export interface FocusUpsertResult {
  status: 'updated' | 'error';
  key: string;
  /** 与 writeNotebookEntry 返回同形：逗号拼接的 evicted 显示名。 */
  evicted?: string;
  expired?: string[];
  message?: string;
}

function focusPredicateForUnique(key: string, taken: Set<string>): string {
  const base = focusPredicateFor(key);
  if (!taken.has(base)) return base;
  // 两个不同 key 归一到同一谓词尾段 ⇒ 加后缀让两条都留住
  // （与迁移碰撞后缀同一规则；显示名从 sourceRef 还原）。
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/**
 * 唯一写口：notebook_upsert / notebook_clear / memory_curate(notebook.*) /
 * migrateRetiredStateFile / 存量迁移全部经此落行。
 *
 * 行级 ttl 由层级决定：agent 96h / system 24h（`notebookTtlMs` 唯一定义点）；
 * validate 只许收窄（≤ 族策略 96h）—— 层级差不放大族策略。
 */
export function upsertFocusEntry(
  binding: FocusFactsBinding,
  rawKey: string,
  content: string,
  opts: FocusUpsertOptions = {},
): FocusUpsertResult {
  const key = normalizeNotebookKey(rawKey);
  if (!key) return { status: 'error', key: '', message: 'key is required' };
  const truncated = content.slice(0, NOTEBOOK_MAX_CHARS_PER_ENTRY);
  const managed = opts.managed ?? 'agent';
  const ttlMs = notebookTtlMs(managed);

  const rows = queryFocusRows(binding, { includeExpired: true });
  const mine = rows.find(r => displayKeyOf(r) === key);
  const taken = new Set(rows.map(r => r.predicate));
  const predicate = opts.predicate ?? (mine ? mine.predicate : focusPredicateForUnique(key, taken));
  const existing = rows.find(r => r.predicate === predicate);
  const sourceRef = opts.sourceRef ?? `${FOCUS_SOURCE_PREFIX}${key}`;

  const base: FactAssertInput = {
    subjectKind: 'agent',
    subjectId: binding.subjectId,
    predicate,
    value: truncated,
    workUnitRef: FOCUS_WORK_UNIT_REF,
    assertedBy: binding.subjectId,
    sourceRefs: [sourceRef],
    ttlMs,
    ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
  };

  if (existing) {
    if (String(existing.value ?? '') === truncated) {
      // 值未变 ⇒ 不插新行、不重置时钟 —— 迁移重跑 / 重复 upsert 幂等。
    } else {
      const res = binding.facts.supersede({
        ...base,
        supersededFactId: existing.id,
        reason: opts.reason ?? 'notebook entry overwrite (notebook_upsert; NOTEBOOK.md is the derived export)',
      });
      if (res.status !== 'asserted') return { status: 'error', key, message: res.message };
    }
  } else {
    const res = binding.facts.assert(base);
    if (res.status !== 'asserted') return { status: 'error', key, message: res.message };
  }

  if (opts.enforce === false) return { status: 'updated', key };

  // 写后跑一次执行点：工具输出必须能告知 agent 掉了什么。
  const enforcement = enforceFocusInvariants(binding);
  return {
    status: 'updated',
    key,
    ...(enforcement.evicted.length > 0 ? { evicted: enforcement.evicted.join(', ') } : {}),
    ...(enforcement.expired.length > 0 ? { expired: enforcement.expired } : {}),
  };
}

/** 删一条 = 墓碑事件（retract），与 knowledge 段删除同律。 */
export function removeFocusEntry(binding: FocusFactsBinding, key: string): { removed: number } {
  const normalized = normalizeNotebookKey(key);
  if (!normalized) return { removed: 0 };
  const mine = queryFocusRows(binding, { includeExpired: true }).find(r => displayKeyOf(r) === normalized);
  if (!mine?.id) return { removed: 0 };
  const res = binding.facts.retract({
    factId: mine.id,
    reason: `notebook entry "${normalized}" removed (notebook_clear; tombstone event)`,
  });
  return { removed: res.status === 'asserted' ? 1 : 0 };
}

/** 清空 = 逐行墓碑（system 条目一并清 —— 与 legacy Map.clear() 同语义）。 */
export function clearFocusEntries(binding: FocusFactsBinding): { removed: number } {
  const rows = queryFocusRows(binding, { includeExpired: true });
  let removed = 0;
  for (const row of rows) {
    if (!row.id) continue;
    const res = binding.facts.retract({
      factId: row.id,
      reason: 'notebook cleared (notebook_clear; tombstone events)',
    });
    if (res.status === 'asserted') removed += 1;
  }
  return { removed };
}

// ─── 渲染导出 ────────────────────────────────────────────────────────────────

/**
 * facts → NOTEBOOK.md：渲染是这个文件的唯一写者（enforce → serialize → 落盘）。
 * 返回渲染条目数。
 */
export function renderFocusNotebook(binding: FocusFactsBinding): number {
  const { entries } = enforceFocusInvariants(binding);
  const map = new Map<string, NotebookEntry>();
  const used = new Set<string>();
  for (const e of entries) {
    let key = e.key;
    let n = 2;
    while (used.has(key)) { key = `${e.key} (${n})`; n += 1; } // 显示名碰撞 ⇒ 两段都留
    used.add(key);
    map.set(key, { text: e.text, updatedAt: e.updatedAt, managed: e.managed });
  }
  saveNotebook(binding.dataDir, map);
  return entries.length;
}

// ─── 存量迁移（三门禁） ──────────────────────────────────────────────────────

export interface FocusMigrationReadings {
  ok: boolean;
  alreadyMigrated: boolean;
  /** md 解析出的条目数。 */
  entriesIn: number;
  /** 落到 facts 的行数（含落地后按原时钟过期的条目）。 */
  rowsLanded: number;
  /** 渲染进 md 的条目数（过期后仍可见的）。 */
  renderedEntries: number;
  mdBytesBefore: number;
  mdBytesAfter: number;
  failures: string[];
}

export function focusMarkerPath(dataDir: string): string {
  return join(dataDir, FOCUS_MIGRATION_MARKER);
}

export function isFocusMigrationDone(dataDir: string): boolean {
  return existsSync(focusMarkerPath(dataDir));
}

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * 一次性幂等导入：存量 NOTEBOOK.md → agent.focus.* 行。三门禁（契约④）：
 *   ① marker 只在「全部行落地 + 渲染回读对账通过」后写；
 *   ② 解析出 0 条而文件有正文 ⇒ 拒绝覆盖（非典型/嵌套布局需要专道）；
 *   ③ 任一失败 ⇒ 不写 marker、不动 md —— 「未迁移」优于「半迁移」。
 *
 * 失败面：md 原样可读（读写侧 fail-closed 回 Map 路径，knowledge.md 先例）；
 * 成功面：md 被渲染覆盖（此后是只读派生导出）。
 */
export function migrateNotebookFromMarkdown(binding: FocusFactsBinding): FocusMigrationReadings {
  const file = join(binding.dataDir, 'NOTEBOOK.md');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const mdBytesBefore = Buffer.byteLength(before, 'utf8');
  const readings = (over: Partial<FocusMigrationReadings> = {}): FocusMigrationReadings => ({
    ok: false,
    alreadyMigrated: false,
    entriesIn: 0,
    rowsLanded: 0,
    renderedEntries: 0,
    mdBytesBefore,
    mdBytesAfter: mdBytesBefore,
    failures: [],
    ...over,
  });

  // 幂等：marker 在 ⇒ 已完成，不再导入。
  if (isFocusMigrationDone(binding.dataDir)) {
    return readings({ ok: true, alreadyMigrated: true });
  }
  // dataDir 尚不存在（新 agent 未落地）⇒ 无可导入，也不写 marker；首次写入/start 时重试。
  if (!existsSync(binding.dataDir)) {
    return readings({ ok: true });
  }

  const parsed = parseNotebook(before);

  // 门禁②：解析出 0 条但文件有正文 ⇒ 不迁、不标、不覆盖。
  const meaningfulBody = before.replace(/^#.*$/gm, '').replace(/<!--[\s\S]*?-->/g, '').trim();
  if (parsed.size === 0 && meaningfulBody.length > 0) {
    return readings({
      failures: [
        `parse yielded 0 entries but file has ${meaningfulBody.length} chars of body; refusing to overwrite (atypical layout needs a dedicated pass)`,
      ],
    });
  }

  const failures: string[] = [];
  let rowsLanded = 0;
  for (const [key, entry] of parsed) {
    if (entry.text.trim().length === 0) continue; // 空条目不占行（空正文不是结论）
    const res = upsertFocusEntry(binding, key, entry.text, {
      managed: entry.managed,
      sourceRef: `${FOCUS_SOURCE_PREFIX}${key}`,
      createdAt:
        Number.isFinite(entry.updatedAt) && entry.updatedAt > 0
          ? new Date(entry.updatedAt).toISOString()
          : undefined,
      reason: 'notebook facts migration (NOTEBOOK.md → agent.focus.*)',
      // 逐行对账先于任何 enforce/retract —— 过期行也是落地的行。
      enforce: false,
    });
    if (res.status === 'updated') rowsLanded += 1;
    else failures.push(`${key}: ${res.message ?? res.status}`);
  }

  // 门禁①上半：逐行对账 —— 每个非空条目必须有落地行且正文一致。
  const rows = queryFocusRows(binding, { includeExpired: true });
  for (const [key, entry] of parsed) {
    if (entry.text.trim().length === 0) continue;
    const row = rows.find(r => displayKeyOf(r) === key);
    if (!row) {
      failures.push(`reconcile: no landed row for "${key}"`);
      continue;
    }
    const landed = typeof row.value === 'string' ? row.value : String(row.value ?? '');
    const expected = entry.text.slice(0, NOTEBOOK_MAX_CHARS_PER_ENTRY);
    if (collapse(landed) !== collapse(expected)) failures.push(`reconcile: value mismatch for "${key}"`);
  }
  if (failures.length > 0) {
    return readings({ entriesIn: parsed.size, rowsLanded, failures });
  }

  // 门禁①下半：渲染 → 回读 —— 每个可见条目必须出现在 md 里。
  const renderedEntries = renderFocusNotebook(binding);
  const renderedText = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const renderedBack = parseNotebook(renderedText);
  for (const v of queryFocusEntries(binding)) {
    const rb = renderedBack.get(v.key);
    if (!rb || collapse(rb.text) !== collapse(v.text)) {
      failures.push(`render read-back mismatch: "${v.key}"`);
    }
  }
  if (failures.length > 0) {
    return readings({
      entriesIn: parsed.size,
      rowsLanded,
      renderedEntries,
      mdBytesAfter: Buffer.byteLength(renderedText, 'utf8'),
      failures,
    });
  }

  // 全部门禁通过 ⇒ 写 marker。
  try {
    writeFileSync(focusMarkerPath(binding.dataDir), `${new Date().toISOString()}\n`, 'utf8');
  } catch (err) {
    return readings({
      entriesIn: parsed.size,
      rowsLanded,
      renderedEntries,
      failures: [`marker write failed: ${String(err)}`],
    });
  }
  const after = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return readings({
    ok: true,
    alreadyMigrated: false,
    entriesIn: parsed.size,
    rowsLanded,
    renderedEntries,
    mdBytesAfter: Buffer.byteLength(after, 'utf8'),
  });
}