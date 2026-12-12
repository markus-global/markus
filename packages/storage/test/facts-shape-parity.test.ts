/**
 * D1 主体 · facts 表 fresh vs upgraded 逻辑列形状一致（AC3）—— 真实 SQLite。
 *
 * 本卡**不改 schema**：facts 表在 base 上已具备全部策略列（scope_kind/scope_id/
 * visibility/state/ttl_ms/injection），三份「视图」（knowledge.md / NOTEBOOK.md /
 * observations）都是它的投影，新增第二张表反而制造第二个事实源。
 *
 * 这个测试锁住「升级路径不漂移」：旧库（缺 T9 的 6 个策略列 —— 正是 migrations 用
 * `ALTER TABLE facts ADD COLUMN` 补的那批）经 openSqlite 升级后，facts 的逻辑列形状、
 * 索引集合、触发器集合必须与**全新库**逐项一致。将来 schema 一变，本文件必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openSqlite, closeSqlite } from '../src/sqlite-storage.js';

let tempDir: string;

beforeEach(() => {
  closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-facts-parity-'));
});
afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

interface SqlLike {
  prepare(sql: string): { all(): Array<Record<string, unknown>> };
}

interface FactsShape {
  cols: Array<{ name: string; type: string; notnull: number; dflt: string | null; pk: number }>;
  indexes: string[];
  triggers: string[];
}

function factsShape(db: SqlLike): FactsShape {
  const cols = db.prepare('PRAGMA table_info(facts)').all().map((c) => ({
    name: String(c.name),
    type: String(c.type),
    notnull: Number(c.notnull),
    dflt: c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value),
    pk: Number(c.pk),
  }));
  const master = db
    .prepare(
      "SELECT name, type, sql FROM sqlite_master WHERE tbl_name = 'facts' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name",
    )
    .all();
  const names = master.map((m) => String(m.name));
  return {
    cols,
    indexes: names.filter((n) => /^(ix|ux|idx)_/.test(n)).sort(),
    triggers: names.filter((n) => n.startsWith('facts_')).sort(),
  };
}

/** 旧库 facts：T9 之前的形状（无 6 个策略列）。 */
const LEGACY_FACTS = `
CREATE TABLE facts (
  id TEXT PRIMARY KEY,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  predicate TEXT NOT NULL,
  value_json TEXT NOT NULL,
  work_unit_ref TEXT NOT NULL,
  asserted_by TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  verification_json TEXT,
  confidence REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  superseded_by TEXT REFERENCES facts(id),
  superseded_at TEXT
);
`;

describe('AC3 facts fresh vs upgraded 逻辑列形状一致', () => {
  it('旧库（缺策略列）经 openSqlite 升级后，facts 列形状 / 索引 / 触发器 == 全新库', () => {
    // ── 全新库 ──
    const fresh = openSqlite(join(tempDir, 'fresh.db'));
    const freshShape = factsShape(fresh as unknown as SqlLike);
    closeSqlite();

    // ── 旧库：先造 T9 前的 facts 形状，再走完整升级 ──
    const legacyPath = join(tempDir, 'legacy.db');
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(LEGACY_FACTS);
    legacy.close();

    const upgraded = openSqlite(legacyPath);
    const upgradedShape = factsShape(upgraded as unknown as SqlLike);
    closeSqlite();

    expect(upgradedShape.cols).toEqual(freshShape.cols);
    expect(upgradedShape.indexes).toEqual(freshShape.indexes);
    expect(upgradedShape.triggers).toEqual(freshShape.triggers);

    // 正向存在腿：升级确实补上了策略列（避免「两边都缺也算相等」的假绿）
    const names = freshShape.cols.map((c) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['state', 'ttl_ms', 'injection', 'visibility', 'scope_kind', 'scope_id']),
    );
    expect(upgradedShape.cols.map((c) => c.name)).toEqual(names);
  });
});
