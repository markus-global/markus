/**
 * R13-T3 — focus-facts：唯一写口 + 唯一执行点 + 迁移三门禁。
 *
 * 锁的行为（卡面 8 条断言）：
 *   · 写侧：upsertFocusEntry 是唯一写口；行级 ttl（agent 96h / system 24h）同族不新增族；
 *     值变更 ⇒ supersede 单当前行；值未变 ⇒ 零新行（幂等）。
 *   · 读侧：queryFocusEntries 是唯一查询函数；显示名从 sourceRef 还原；updatedAt desc。
 *   · 执行点：cap（agent 4 / 总量 16）/ evict（oldest-first）/ TTL 过期在这里算，
 *     被移除的行 tombstone 化（retract）—— pruneNotebookEntries 同一算法。
 *   · 渲染导出：renderFocusNotebook 从 facts 渲染 NOTEBOOK.md，parse 回读一致。
 *   · 迁移三门禁：条目数一致 / 幂等重跑 / 0 正文拒绝 / 写口拒收不标 / 碰撞后缀 /
 *     时钟回填（过期按原时钟，渲染不含）。
 *
 * 证伪锚点：M1（退回写 md 不写 facts）⇒「行数 > 0」「渲染导出」「迁移落地」必红；
 * M2（摘读侧 enforce）⇒ cap 锁必红。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NOTEBOOK_MAX_CHARS_PER_ENTRY,
  NOTEBOOK_TTL_MS_AGENT,
  NOTEBOOK_TTL_MS_SYSTEM,
} from '@markus/shared';
import type {
  FactAssertInput,
  FactQuery,
  FactRecord,
  FactRetractInput,
  FactSupersedeInput,
  FactWriteResult,
} from '../src/facts/fact-service.js';
import {
  FOCUS_MIGRATION_MARKER,
  FOCUS_PREDICATE_PREFIX,
  clearFocusEntries,
  focusMarkerPath,
  focusPredicateFor,
  isFocusMigrationDone,
  managedFromTtlMs,
  migrateNotebookFromMarkdown,
  queryFocusEntries,
  removeFocusEntry,
  renderFocusNotebook,
  upsertFocusEntry,
  type FocusFactsBinding,
  type FocusFactsWriter,
} from '../src/memory/focus-facts.js';
import { parseNotebook } from '../src/memory/store.js';

// ─── fake writer（port 级 L2 夹具：墓碑 / supersede / TTL 过滤语义与真库同形） ───

interface FakeRow {
  id: string;
  subjectKind: string;
  subjectId: string;
  predicate: string;
  value: unknown;
  workUnitRef: string;
  assertedBy: string;
  sourceRefs: string[];
  createdAt: string;
  ttlMs: number | null;
  supersededBy?: string;
  deletedAt?: string;
}

class FakeFacts implements FocusFactsWriter {
  readonly rows: FakeRow[] = [];
  private seq = 0;
  rejectAll = false;

  private nowIso(): string { return new Date().toISOString(); }
  private current(): FakeRow[] { return this.rows.filter(r => !r.supersededBy && !r.deletedAt); }

  private push(input: FactAssertInput, forcedAt?: string): FakeRow {
    this.seq += 1;
    const row: FakeRow = {
      id: `fact_${this.seq}`,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      predicate: input.predicate,
      value: input.value,
      workUnitRef: input.workUnitRef,
      assertedBy: input.assertedBy,
      sourceRefs: [...input.sourceRefs],
      createdAt: forcedAt && forcedAt.trim().length > 0 ? forcedAt : this.nowIso(),
      ttlMs: input.ttlMs ?? null,
    };
    this.rows.push(row);
    return row;
  }

  private toRecord(row: FakeRow): FactRecord {
    return {
      id: row.id,
      subjectKind: row.subjectKind as FactRecord['subjectKind'],
      subjectId: row.subjectId,
      predicate: row.predicate,
      value: row.value,
      workUnitRef: row.workUnitRef,
      assertedBy: row.assertedBy,
      sourceRefs: row.sourceRefs,
      confidence: 1,
      createdAt: row.createdAt,
      state: 'active',
      ttlMs: row.ttlMs,
    };
  }

  assert(input: FactAssertInput): FactWriteResult {
    if (this.rejectAll) return { status: 'rejected', code: 'schema_violation', message: 'fake rejection' };
    const active = this.current().find(r => r.predicate === input.predicate);
    if (active) return { status: 'rejected', code: 'must_supersede', message: `exists ${active.id}` };
    // 与真库同形：insert 尊重 input.createdAt 回填时钟（R13-T3 迁移用）。
    return { status: 'asserted', fact: this.toRecord(this.push(input, input.createdAt)) };
  }

  supersede(input: FactSupersedeInput): FactWriteResult {
    if (this.rejectAll) return { status: 'rejected', code: 'schema_violation', message: 'fake rejection' };
    const old = this.rows.find(r => r.id === input.supersededFactId && !r.supersededBy && !r.deletedAt);
    if (!old) return { status: 'rejected', code: 'not_found', message: 'not current' };
    const fresh = this.toRecord(this.push(input, input.createdAt));
    old.supersededBy = fresh.id;
    return { status: 'asserted', fact: fresh };
  }

  retract(input: FactRetractInput): FactWriteResult {
    const row = this.rows.find(r => r.id === input.factId && !r.deletedAt);
    if (!row) return { status: 'rejected', code: 'not_found', message: 'gone' };
    row.deletedAt = this.nowIso();
    return { status: 'asserted', fact: this.toRecord(row) };
  }

  queryActive(query: FactQuery): FactRecord[] {
    const now = Date.now();
    let out = this.current().filter(r => {
      if (query.predicate && r.predicate !== query.predicate) return false;
      if (query.predicatePrefix && !r.predicate.startsWith(query.predicatePrefix)) return false;
      if (query.subjectId && r.subjectId !== query.subjectId) return false;
      if (query.subjectKind && r.subjectKind !== query.subjectKind) return false;
      if (query.includeExpired !== true && r.ttlMs != null && Date.parse(r.createdAt) + r.ttlMs <= now) return false;
      return true;
    });
    if (query.orderBy === 'created_at_desc') {
      out = [...out].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }
    if (typeof query.limit === 'number') out = out.slice(0, query.limit);
    return out.map(r => this.toRecord(r));
  }
}

function makeBinding(facts: FakeFacts, dataDir: string, subjectId = 'agt_test'): FocusFactsBinding {
  return { facts, subjectId, dataDir };
}
function tempDir(): string { return mkdtempSync(join(tmpdir(), 'focus-facts-')); }

/** serializeNotebook 同形夹具：`## key` + updated/managed 注释 + 正文。 */
function mdFixture(entries: Array<{ key: string; text: string; managed?: 'agent' | 'system'; updatedAt?: number }>): string {
  const sections = ['# Notebook', ''];
  for (const e of entries) {
    sections.push(`## ${e.key}`);
    sections.push(`<!-- updated: ${new Date(e.updatedAt ?? Date.now()).toISOString()} -->`);
    sections.push(`<!-- managed: ${e.managed ?? 'agent'} -->`);
    sections.push(e.text);
    sections.push('');
  }
  return sections.join('\n');
}

const H = 3_600_000;

describe('focus-facts — 写口（子任务② / 验收①：agent.focus.* 行数 > 0）', () => {
  it('upsertFocusEntry 落行：谓词 / 行级 ttl / 正文 / sourceRef / assertedBy 全部正确', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    const res = upsertFocusEntry(binding, 'current-priorities', 'three things');
    expect(res.status).toBe('updated');
    expect(res.key).toBe('current-priorities');
    expect(facts.rows.length).toBe(1);
    const row = facts.rows[0]!;
    expect(row.predicate.startsWith(FOCUS_PREDICATE_PREFIX)).toBe(true);
    expect(row.ttlMs).toBe(NOTEBOOK_TTL_MS_AGENT);
    expect(row.value).toBe('three things');
    expect(row.sourceRefs).toEqual(['notebook.md#current-priorities']);
    expect(row.assertedBy).toBe('agt_test');
    expect(row.subjectId).toBe('agt_test');
  });

  it('system 条目 = 行级 24h ttl，agent 条目 = 96h —— 同族，不新增族', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    upsertFocusEntry(binding, 'sys-entry', 'legacy state', { managed: 'system' });
    upsertFocusEntry(binding, 'agt-entry', 'working note');
    const sys = facts.rows.find(r => r.predicate.endsWith('sys-entry'))!;
    const agt = facts.rows.find(r => r.predicate.endsWith('agt-entry'))!;
    expect(sys.ttlMs).toBe(NOTEBOOK_TTL_MS_SYSTEM);
    expect(agt.ttlMs).toBe(NOTEBOOK_TTL_MS_AGENT);
    expect(sys.predicate.startsWith(FOCUS_PREDICATE_PREFIX)).toBe(true);
    expect(agt.predicate.startsWith(FOCUS_PREDICATE_PREFIX)).toBe(true);
    expect(managedFromTtlMs(sys.ttlMs)).toBe('system');
    expect(managedFromTtlMs(agt.ttlMs)).toBe('agent');
    expect(managedFromTtlMs(null)).toBe('agent');
  });

  it('条目按 NOTEBOOK_MAX_CHARS_PER_ENTRY 截断', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    upsertFocusEntry(binding, 'k', 'x'.repeat(NOTEBOOK_MAX_CHARS_PER_ENTRY + 1000));
    expect(String(facts.rows[0]!.value).length).toBe(NOTEBOOK_MAX_CHARS_PER_ENTRY);
  });

  it('重复 upsert：值变 ⇒ supersede 单当前行；值未变 ⇒ 零新行（幂等）', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    upsertFocusEntry(binding, 'k', 'v1');
    upsertFocusEntry(binding, 'k', 'v2');
    expect(facts.rows.length).toBe(2);
    expect(facts.rows.filter(r => !r.supersededBy && !r.deletedAt).length).toBe(1);
    expect(String(facts.rows[1]!.value)).toBe('v2');
    upsertFocusEntry(binding, 'k', 'v2');
    expect(facts.rows.length).toBe(2);
  });
});

describe('focus-facts — 谓词映射', () => {
  it('CJK / emoji+空格 key 产出合法 slug；纯符号兜底 entry；长度有界', () => {
    expect(focusPredicateFor('定价与计费方案设计原则')).toBe('agent.focus.定价与计费方案设计原则');
    expect(focusPredicateFor('✅ 修复完成：摘要锚点（3a745f00）').startsWith('agent.focus.')).toBe(true);
    expect(focusPredicateFor('✅✅✅')).toBe('agent.focus.entry');
    expect(focusPredicateFor('x'.repeat(200)).length).toBeLessThanOrEqual(FOCUS_PREDICATE_PREFIX.length + 61);
  });
});

describe('focus-facts — 读侧 + 唯一执行点（子任务③④）', () => {
  it('queryFocusEntries：显示名从 sourceRef 还原，updatedAt desc 排序', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    const now = Date.now();
    upsertFocusEntry(binding, 'old-key', 'old', { createdAt: new Date(now - 3 * H).toISOString() });
    upsertFocusEntry(binding, 'new-key', 'new', { createdAt: new Date(now).toISOString() });
    upsertFocusEntry(binding, 'mid-key', 'mid', { createdAt: new Date(now - 1 * H).toISOString() });
    const entries = queryFocusEntries(binding);
    expect(entries.map(e => e.key)).toEqual(['new-key', 'mid-key', 'old-key']);
    expect(entries[0]!.text).toBe('new');
  });

  it('agent cap：5 条留 4 条，最旧被墓碑化（pruneNotebookEntries 同一算法）', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    const now = Date.now();
    for (let i = 1; i <= 5; i += 1) {
      upsertFocusEntry(binding, `k${i}`, `body ${i}`, { createdAt: new Date(now - (6 - i) * H).toISOString() });
    }
    const entries = queryFocusEntries(binding);
    expect(entries.length).toBe(4);
    expect(entries.some(e => e.key === 'k1')).toBe(false);
    expect(entries.every(e => e.key !== 'k1')).toBe(true);
    const tombstoned = facts.rows.filter(r => r.deletedAt);
    expect(tombstoned.length).toBe(1);
    expect(tombstoned[0]!.predicate).toContain('k1');
  });

  it('总量 cap 16：17 条 system 留 16 条（oldest-first 逐出）', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    const now = Date.now();
    for (let i = 1; i <= 17; i += 1) {
      upsertFocusEntry(binding, `s${String(i).padStart(2, '0')}`, `body ${i}`, {
        managed: 'system',
        createdAt: new Date(now - (18 - i) * H).toISOString(),
      });
    }
    const entries = queryFocusEntries(binding);
    expect(entries.length).toBe(16);
    expect(entries.some(e => e.key === 's01')).toBe(false);
  });

  it('TTL：97h 老 agent 行 / 25h 老 system 行过期 ⇒ 执行点移除并墓碑化', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    const now = Date.now();
    upsertFocusEntry(binding, 'stale-agent', 'old', { createdAt: new Date(now - 97 * H).toISOString() });
    upsertFocusEntry(binding, 'stale-system', 'older', { managed: 'system', createdAt: new Date(now - 25 * H).toISOString() });
    upsertFocusEntry(binding, 'fresh', 'current', { createdAt: new Date(now).toISOString() });
    const entries = queryFocusEntries(binding);
    expect(entries.map(e => e.key)).toEqual(['fresh']);
    expect(facts.rows.filter(r => r.deletedAt).length).toBe(2);
  });

  it('执行点幂等：第二次查询同结果、零额外墓碑', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    const now = Date.now();
    for (let i = 1; i <= 5; i += 1) {
      upsertFocusEntry(binding, `k${i}`, `body ${i}`, { createdAt: new Date(now - (6 - i) * H).toISOString() });
    }
    const first = queryFocusEntries(binding);
    const tombstones = facts.rows.filter(r => r.deletedAt).length;
    const second = queryFocusEntries(binding);
    expect(second.map(e => e.key)).toEqual(first.map(e => e.key));
    expect(facts.rows.filter(r => r.deletedAt).length).toBe(tombstones);
  });
});

describe('focus-facts — remove / clear', () => {
  it('remove 按 key = 墓碑；再 remove = 0；clear = 逐行墓碑', () => {
    const facts = new FakeFacts();
    const binding = makeBinding(facts, tempDir());
    upsertFocusEntry(binding, 'a', 'body a');
    upsertFocusEntry(binding, 'b', 'body b');
    expect(removeFocusEntry(binding, 'a').removed).toBe(1);
    expect(removeFocusEntry(binding, 'a').removed).toBe(0);
    expect(queryFocusEntries(binding).map(e => e.key)).toEqual(['b']);
    expect(clearFocusEntries(binding).removed).toBe(1);
    expect(queryFocusEntries(binding).length).toBe(0);
  });
});

describe('focus-facts — 渲染导出（子任务⑦ / 验收②：NOTEBOOK.md 由 facts 渲染）', () => {
  it('renderFocusNotebook 从 facts 渲染：md 可 parse 回读，managed 注释在', () => {
    const facts = new FakeFacts();
    const dir = tempDir();
    const binding = makeBinding(facts, dir);
    upsertFocusEntry(binding, 'note-a', 'body a');
    upsertFocusEntry(binding, 'sys-note', 'body s', { managed: 'system' });
    const rendered = renderFocusNotebook(binding);
    expect(rendered).toBe(2);
    const md = readFileSync(join(dir, 'NOTEBOOK.md'), 'utf8');
    expect(md).toContain('<!-- managed: system -->');
    const back = parseNotebook(md);
    expect([...back.keys()].sort()).toEqual(['note-a', 'sys-note']);
    expect(back.get('note-a')!.text).toBe('body a');
    expect(back.get('sys-note')!.managed).toBe('system');
  });
});

describe('focus-facts — 迁移三门禁（子任务⑥）', () => {
  it('happy path：条数一致（entriesIn == rowsLanded）、marker 落地、md 重渲染', () => {
    const facts = new FakeFacts();
    const dir = tempDir();
    writeFileSync(join(dir, 'NOTEBOOK.md'), mdFixture([
      { key: 'one', text: 'body one' },
      { key: 'two', text: 'body two' },
      { key: 'sys', text: 'body sys', managed: 'system' },
    ]));
    const binding = makeBinding(facts, dir);
    const r = migrateNotebookFromMarkdown(binding);
    expect(r.ok).toBe(true);
    expect(r.alreadyMigrated).toBe(false);
    expect(r.entriesIn).toBe(3);
    expect(r.rowsLanded).toBe(3);
    expect(r.renderedEntries).toBe(3);
    expect(r.failures).toEqual([]);
    expect(isFocusMigrationDone(dir)).toBe(true);
    expect(existsSync(focusMarkerPath(dir))).toBe(true);
    expect(parseNotebook(readFileSync(join(dir, 'NOTEBOOK.md'), 'utf8')).size).toBe(3);
  });

  it('重跑幂等：alreadyMigrated、零新行', () => {
    const facts = new FakeFacts();
    const dir = tempDir();
    writeFileSync(join(dir, 'NOTEBOOK.md'), mdFixture([{ key: 'one', text: 'body one' }]));
    const binding = makeBinding(facts, dir);
    migrateNotebookFromMarkdown(binding);
    const rowsAfterFirst = facts.rows.length;
    const r2 = migrateNotebookFromMarkdown(binding);
    expect(r2.ok).toBe(true);
    expect(r2.alreadyMigrated).toBe(true);
    expect(r2.rowsLanded).toBe(0);
    expect(facts.rows.length).toBe(rowsAfterFirst);
    expect(existsSync(focusMarkerPath(dir))).toBe(true);
  });

  it('门禁②：有正文但 0 条可解析 ⇒ 拒绝覆盖、无 marker、md 字节不变', () => {
    const facts = new FakeFacts();
    const dir = tempDir();
    const body = 'just prose without any ## section headings at all';
    writeFileSync(join(dir, 'NOTEBOOK.md'), body);
    const binding = makeBinding(facts, dir);
    const r = migrateNotebookFromMarkdown(binding);
    expect(r.ok).toBe(false);
    expect(r.failures.length).toBeGreaterThan(0);
    expect(isFocusMigrationDone(dir)).toBe(false);
    expect(facts.rows.length).toBe(0);
    expect(readFileSync(join(dir, 'NOTEBOOK.md'), 'utf8')).toBe(body);
  });

  it('门禁③：写口拒收 ⇒ failures 非空、无 marker、md 未动', () => {
    const facts = new FakeFacts();
    facts.rejectAll = true;
    const dir = tempDir();
    const md = mdFixture([{ key: 'one', text: 'body one' }]);
    writeFileSync(join(dir, 'NOTEBOOK.md'), md);
    const binding = makeBinding(facts, dir);
    const r = migrateNotebookFromMarkdown(binding);
    expect(r.ok).toBe(false);
    expect(r.failures.length).toBeGreaterThan(0);
    expect(isFocusMigrationDone(dir)).toBe(false);
    expect(readFileSync(join(dir, 'NOTEBOOK.md'), 'utf8')).toBe(md);
  });

  it('slug 碰撞：Foo / foo 共存（谓词加后缀，两个显示名都可见）', () => {
    const facts = new FakeFacts();
    const dir = tempDir();
    writeFileSync(join(dir, 'NOTEBOOK.md'), mdFixture([
      { key: 'Foo', text: 'upper body' },
      { key: 'foo', text: 'lower body' },
    ]));
    const binding = makeBinding(facts, dir);
    const r = migrateNotebookFromMarkdown(binding);
    expect(r.ok).toBe(true);
    expect(r.rowsLanded).toBe(2);
    const predicates = new Set(facts.rows.map(row => row.predicate));
    expect(predicates.size).toBe(2);
    const keys = queryFocusEntries(binding).map(e => e.key).sort();
    expect(keys).toEqual(['Foo', 'foo']);
  });

  it('时钟回填：97h 老条目落地后按原时钟过期 —— rowsLanded 计入、渲染不含、createdAt 保留', () => {
    const facts = new FakeFacts();
    const dir = tempDir();
    const old = Date.now() - 97 * H;
    writeFileSync(join(dir, 'NOTEBOOK.md'), mdFixture([{ key: 'stale', text: 'old body', updatedAt: old }]));
    const binding = makeBinding(facts, dir);
    const r = migrateNotebookFromMarkdown(binding);
    expect(r.ok).toBe(true);
    expect(r.entriesIn).toBe(1);
    expect(r.rowsLanded).toBe(1);
    expect(r.renderedEntries).toBe(0);
    const row = facts.rows[0]!;
    expect(Math.abs(Date.parse(row.createdAt) - old)).toBeLessThan(2000);
    expect(row.deletedAt).toBeTruthy();
    expect(readFileSync(join(dir, 'NOTEBOOK.md'), 'utf8')).toContain('# Notebook');
  });
});