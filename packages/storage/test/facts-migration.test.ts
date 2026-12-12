/**
 * T9 6a · facts 五组策略列的**升级路径**（旧库 → 新库，真实 SQLite）
 *
 * 本文件回答三个问题，每个都必须由数据证明，而不是由注释声明：
 *   1. 旧库（没有 scope/state 等列）打开后，列真的被补上、旧行真的被回填；
 *   2. 回填的判据来自**谓词族策略表**而不是硬编码：登记的谓词 → active + 族默认
 *      injection；未登记的遗留谓词（dream 产物）→ draft + audit_only（不占结论表）；
 *   3. 幂等：第二次打开同一个库不补列、不重写任何一行。
 *
 * 判据：删掉 sqlite-storage.ts 里回填块里的任一 CASE / 或把 GUARDS 挪到 migrations
 * 之前，本文件必红（后者会直接 no such column）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openSqlite, closeSqlite } from '../src/sqlite-storage.js';

let tempDir: string;
let dbPath: string;

/** 旧世界的 facts 表：没有 T9 的六列，也没有新触发器。 */
const OLD_FACTS_SQL = `
CREATE TABLE facts (
  id               TEXT PRIMARY KEY,
  subject_kind     TEXT NOT NULL,
  subject_id       TEXT NOT NULL,
  predicate        TEXT NOT NULL,
  value_json       TEXT NOT NULL,
  work_unit_ref    TEXT NOT NULL,
  asserted_by      TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  verification_json TEXT,
  confidence       REAL NOT NULL DEFAULT 1.0,
  created_at       TEXT NOT NULL,
  superseded_by    TEXT REFERENCES facts(id),
  superseded_at    TEXT
);
CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL;
`;

function seedOldDb(rows: Array<[string, string, string, string, string]>): void {
  const raw = new DatabaseSync(dbPath);
  raw.exec(OLD_FACTS_SQL);
  const ins = raw.prepare(
    `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json,
       work_unit_ref, asserted_by, source_refs_json, created_at)
     VALUES (?, ?, ?, ?, ?, 'task:x:r1', ?, '["dlv_1"]', '2026-11-01T00:00:00.000Z')`,
  );
  for (const [id, kind, subject, predicate, assertedBy] of rows) {
    ins.run(id, kind, subject, predicate, '{"ok":true}', assertedBy);
  }
  raw.close();
}

const columns = (db: ReturnType<typeof openSqlite>) =>
  (db.prepare('PRAGMA table_info(facts)').all() as Array<{ name: string }>).map(c => c.name).sort();

const rowOf = (db: ReturnType<typeof openSqlite>, id: string) =>
  db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as Record<string, unknown>;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-facts-migrate-'));
  dbPath = join(tempDir, 'old.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('旧库升级', () => {
  it('adds the six policy columns and the claim guards to an existing facts table', () => {
    seedOldDb([]);
    const db = openSqlite(dbPath);
    expect(columns(db)).toEqual(
      expect.arrayContaining(['scope_kind', 'scope_id', 'visibility', 'state', 'ttl_ms', 'injection']),
    );
    const triggers = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'facts'").all() as Array<{
        name: string;
      }>
    ).map(t => t.name);
    expect(triggers).toEqual(
      expect.arrayContaining(['facts_require_claim_columns', 'facts_state_transition', 'facts_no_rewrite']),
    );
  });

  it('backfills registered predicates as active with their FAMILY default injection', () => {
    seedOldDb([
      ['f_task', 'task', 'tsk_1', 'task.completion_evidence', 'agt_a'],
      ['f_claim', 'agent', 'agt_a', 'agent.capability_claim', 'agt_a'],
    ]);
    const db = openSqlite(dbPath);

    const task = rowOf(db, 'f_task');
    expect(task['state']).toBe('active');
    // 策略来自 facts 族表（task 族 = prereq，T9b ⑥），不是在迁移里抄的一份清单
    expect(task['injection']).toBe('prereq');
    expect(task['visibility']).toBe('team');
    expect(task['scope_kind']).toBe('team');
    expect(task['scope_id']).toBe('');

    const claim = rowOf(db, 'f_claim');
    expect(claim['scope_kind']).toBe('agent');
    expect(claim['scope_id']).toBe('agt_a');
    expect(claim['injection']).toBe('index');
    expect(claim['ttl_ms']).toBeNull();
  });

  it('retires dream-artifact rows back to the dream pipeline; other unregistered predicates stay draft + audit_only', () => {
    // R13-T2 裁定 = 退回 dream 流水：写者机制已随 C9-E 整体删除、零读点，draft 的 dream
    // 行退出结论表（facts_delete_audit 逐行留痕）；其它未登记谓词的回填兜底不变。
    seedOldDb([
      ['f_dream', 'agent', 'agt_a', 'memory.consolidation_suggestion', 'agt_a'],
      ['f_other', 'agent', 'agt_a', 'memory.future_thing', 'agt_a'],
    ]);
    const db = openSqlite(dbPath);
    // dream 行已退回：表里不再有它，且 audit_logs 留有删除痕迹（含载荷）。
    expect(rowOf(db, 'f_dream')).toBeUndefined();
    const audit = db
      .prepare("SELECT metadata FROM audit_logs WHERE event_type = 'row_deleted' AND details = 'facts:f_dream'")
      .get() as { metadata: string } | undefined;
    expect(audit).toBeDefined();
    const meta = JSON.parse(audit!.metadata);
    expect(meta['predicate']).toBe('memory.consolidation_suggestion');
    expect(meta['state']).toBe('draft');
    expect(typeof meta['valueJson']).toBe('string');
    // 其它未登记谓词：回填兜底不变（draft + audit_only）。
    const other = rowOf(db, 'f_other');
    expect(other['state']).toBe('draft');
    expect(other['injection']).toBe('audit_only');
    // 幂等：第二次 open 不再新增审计行。
    const auditCountBefore = (
      db.prepare("SELECT COUNT(*) c FROM audit_logs WHERE details = 'facts:f_dream'").get() as { c: number }
    ).c;
    closeSqlite();
    const db2 = openSqlite(dbPath);
    const auditCountAfter = (
      db2.prepare("SELECT COUNT(*) c FROM audit_logs WHERE details = 'facts:f_dream'").get() as { c: number }
    ).c;
    expect(auditCountAfter).toBe(auditCountBefore);
  });

  it('is idempotent: a second open backfills nothing and rewrites no row', () => {
    seedOldDb([['f_task', 'task', 'tsk_1', 'task.completion_evidence', 'agt_a']]);
    const first = openSqlite(dbPath);
    const before = JSON.stringify(rowOf(first, 'f_task'));
    closeSqlite();

    const second = openSqlite(dbPath);
    expect(JSON.stringify(rowOf(second, 'f_task'))).toBe(before);
    // 六列全部有值 ⇒ 插入守卫对既有行的空值不会再放过一次（回填已完成，无法回退到 NULL）
    expect(second.prepare('SELECT COUNT(*) c FROM facts WHERE state IS NULL').get()).toEqual({ c: 0 });
  });

  it('rejects an insert that omits the policy columns (no silent DEFAULT semantics)', () => {
    seedOldDb([]);
    const db = openSqlite(dbPath);
    expect(() =>
      db
        .prepare(
          `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json,
             work_unit_ref, asserted_by, source_refs_json, created_at)
           VALUES ('no_claim', 'task', 'tsk_1', 'task.completion_evidence', '{}',
             'task:x:r1', 'agt_a', '["dlv_1"]', '2026-11-01T00:00:00.000Z')`,
        )
        .run(),
    ).toThrow(/claim columns/);
  });
});
