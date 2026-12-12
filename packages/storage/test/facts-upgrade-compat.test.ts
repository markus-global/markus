/**
 * R12-A · facts 存量库升级健壮性（真实 SQLite，L2）
 *
 * 设计：docs/design/r12-facts-upgrade-compat-2026-12-12.md §2.2 / §2.3。
 * 这是**数据兼容性**用例：任何形状的存量库都必须能打开（P1），升级永不静默破坏（P2），
 * 形状判定用结构读数（P3：pragma + 规划器可用性，不嗅探 SQL 文本）。
 *
 * 先红后绿的靶（每条对应一个已实测失败面）：
 *   · 无索引 + 两条当前行 ⇒ open 必须**不抛** UNIQUE（15f7005f 在 SCHEMA_SQL 第一道 DDL 就 exit=19）；
 *   · 有 deleted_at + 无索引 + 两条当前行 ⇒ 同上（矩阵 #2）；
 *   · 旧谓词索引 + 无重复 ⇒ 升级为新谓词索引（矩阵 #1/#4），pragma 读数确认；
 *   · 原子重建失败 ⇒ 回滚到「旧索引仍在」（矩阵 #3 的机制半）；
 *   · rule #9 与唯一索引同口径（墓碑行不算 active）⇒ 假违规消。
 *
 * 反向变异（证伪）：把 `createFactsActiveIndexAtSchemaStage` 的判重护栏摘掉 ⇒ 前两条必红
 * （open 抛 UNIQUE）；把 rule #9 谓词改回 `superseded_by IS NULL` ⇒ 最后一组必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  openSqlite,
  closeSqlite,
  factsActiveIndexShape,
  rebuildFactsActiveIndex,
} from '../src/sqlite-storage.js';
import { makeIdentityGates, CURRENT_FACT_ROW_PREDICATE } from '@markus/shared';

let tempDir: string;
let dbPath: string;

const NOW = '2026-12-12T00:00:00.000Z';

/** 旧世界 facts 表：没有 T9/deleted_at 等新列，也没有新触发器/claim 守卫。 */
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
`;

/** 在旧 schema 上插一条 facts（不含任何 T9 新列，满足旧 NOT NULL）。 */
function insertOldFact(raw: DatabaseSync, id: string, predicate: string): void {
  raw
    .prepare(
      `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json,
         work_unit_ref, asserted_by, source_refs_json, created_at)
       VALUES (?, 'task', 'tsk_1', ?, '{"ok":true}', 'task:x:r1', 'agt_a', '["dlv_1"]', ?)`,
    )
    .run(id, predicate, NOW);
}

/** 迁移后的完整 facts 行（补 claim 列，绕不开 facts_require_claim_columns 守卫）。 */
function insertMigratedFact(
  db: DatabaseSync,
  id: string,
  predicate: string,
  deletedAt: string | null,
): void {
  db.prepare(
    `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json,
       work_unit_ref, asserted_by, source_refs_json, created_at, deleted_at,
       scope_kind, scope_id, visibility, state, injection, ttl_ms)
     VALUES (?, 'task', 'tsk_1', ?, '{"ok":true}', 'task:x:r1', 'agt_a', '["dlv_1"]', ?, ?,
       'team', '', 'team', 'active', 'prereq', NULL)`,
  ).run(id, predicate, NOW, deletedAt);
}

const factsCount = (db: DatabaseSync) =>
  (db.prepare('SELECT COUNT(*) AS c FROM facts').get() as { c: number }).c;

/** 用旧 schema 建库（可带旧谓词唯一索引），再跑 rows 回调填数据。 */
function seedOldDb(withLegacyIndex: boolean, rows?: (db: DatabaseSync) => void): void {
  const raw = new DatabaseSync(dbPath);
  raw.exec(OLD_FACTS_SQL);
  if (withLegacyIndex) {
    raw.exec(
      `CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL;`,
    );
  }
  rows?.(raw);
  raw.close();
}

/** 纯内存完整 facts 表（含 deleted_at），直接驱动 helper。 */
function memoryFacts(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(OLD_FACTS_SQL);
  db.exec('ALTER TABLE facts ADD COLUMN deleted_at TEXT;');
  return db;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-r12a-'));
  dbPath = join(tempDir, 'store.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('R12-A · 存量库升级不楔死（判重前置 + 降级）', () => {
  it('无索引 + 两条当前行 ⇒ open 不抛 UNIQUE、行数零丢失（原实现 exit=19 永久起不来）', () => {
    // 复现真实 wedge：索引曾缺失 + 库里已有同 triple 的两条当前行，且无 ux_facts_active。
    seedOldDb(false, raw => {
      insertOldFact(raw, 'f1', 'task.completion_evidence');
      insertOldFact(raw, 'f2', 'task.completion_evidence');
    });

    const db = openSqlite(dbPath); // 修复前：这里抛 `UNIQUE constraint failed`

    expect(factsCount(db)).toBe(2); // P2：不静默删行
    // 判重命中 ⇒ 本次不建「当前行」唯一索引（保持可用态），不是「删一行凑合规」。
    expect(factsActiveIndexShape(db)).not.toBe('current');
  });

  it('有 deleted_at + 无索引 + 两条当前行 ⇒ open 不抛（矩阵 #2）', () => {
    // 模拟已迁到 deleted_at 列、但唯一索引被 DROP 掉的库。
    seedOldDb(false, raw => {
      raw.exec('ALTER TABLE facts ADD COLUMN deleted_at TEXT');
      raw
        .prepare(
          `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json,
             work_unit_ref, asserted_by, source_refs_json, created_at, deleted_at)
           VALUES (?, 'task','tsk_1','task.completion_evidence','{"ok":true}','task:x:r1','agt_a','["dlv_1"]',?,NULL)`,
        )
        .run('f1', NOW);
      raw
        .prepare(
          `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json,
             work_unit_ref, asserted_by, source_refs_json, created_at, deleted_at)
           VALUES (?, 'task','tsk_1','task.completion_evidence','{"ok":true}','task:x:r1','agt_a','["dlv_1"]',?,NULL)`,
        )
        .run('f2', NOW);
    });

    const db = openSqlite(dbPath);
    expect(factsCount(db)).toBe(2);
  });

  it('旧谓词索引 + 无重复 ⇒ 升级为新谓词索引（矩阵 #1/#4）', () => {
    seedOldDb(true, raw => insertOldFact(raw, 'f1', 'task.completion_evidence'));

    const db = openSqlite(dbPath);
    // 升级块按新谓词重建 ⇒ 结构读数为 current（不等于旧谓词索引）。
    expect(factsActiveIndexShape(db)).toBe('current');

    // 新形状允许「活跃 + 墓碑」同 triple 并存：插入一条墓碑行应成功，当前行仍只有 1 条。
    insertMigratedFact(db, 'f_tomb', 'task.completion_evidence', NOW);
    const cur = db
      .prepare(`SELECT COUNT(*) c FROM facts WHERE ${CURRENT_FACT_ROW_PREDICATE}`)
      .get() as { c: number };
    expect(cur.c).toBe(1);
  });

  it('非唯一同名索引 + 两条当前行 ⇒ 判重前置命中，不重建、open 可开', () => {
    // 形状异常（同名但非唯一）：旧实现在重建时 DROP 后 CREATE 会撞 UNIQUE；
    // 现在判重前置：有重复就跳过重建，保持库可打开。
    const raw = new DatabaseSync(dbPath);
    raw.exec(OLD_FACTS_SQL);
    raw.exec(`CREATE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL;`);
    insertOldFact(raw, 'f1', 'task.completion_evidence');
    insertOldFact(raw, 'f2', 'task.completion_evidence');
    raw.close();

    const db = openSqlite(dbPath);
    expect(factsCount(db)).toBe(2);
  });
});

describe('R12-A · 形状判定用结构读数（pragma + 规划器），不嗅探 SQL 文本', () => {
  it('absent / legacy / current / unexpected 四种形状各读各的', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE facts(id TEXT PRIMARY KEY, subject_kind TEXT, subject_id TEXT, predicate TEXT, superseded_by TEXT, deleted_at TEXT);`);
    expect(factsActiveIndexShape(db)).toBe('absent');

    db.exec(`CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL;`);
    expect(factsActiveIndexShape(db)).toBe('legacy');

    db.exec('DROP INDEX ux_facts_active');
    db.exec(`CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL AND deleted_at IS NULL;`);
    expect(factsActiveIndexShape(db)).toBe('current');
    db.close();

    const db2 = new DatabaseSync(':memory:');
    db2.exec(`CREATE TABLE facts(id TEXT PRIMARY KEY, subject_kind TEXT, subject_id TEXT, predicate TEXT, superseded_by TEXT, deleted_at TEXT);`);
    db2.exec(`CREATE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL;`);
    expect(factsActiveIndexShape(db2)).toBe('unexpected');
    db2.close();
  });
});

describe('R12-A · 原子重建：DROP 后 CREATE 失败 ⇒ 回滚到「旧索引仍在」', () => {
  it('CREATE 失败时 SAVEPOINT 回滚，先前的索引对象仍在、库仍可用、不返回 success', () => {
    const db = memoryFacts();
    // 先放一条「旧形状」同名索引，再插同 triple 两条当前行 ⇒ CREATE UNIQUE 必失败。
    db.exec(`CREATE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL;`);
    insertOldFact(db, 'f1', 'task.completion_evidence');
    insertOldFact(db, 'f2', 'task.completion_evidence');

    const result = rebuildFactsActiveIndex(db); // DROP 成功、CREATE UNIQUE 撞重复 ⇒ 必须回滚

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/UNIQUE constraint failed/);
    // 回滚到 SAVEPOINT：先前的索引对象仍在（不是「索引已丢」的中间态）。
    const stillThere = db
      .prepare(`SELECT COUNT(*) c FROM sqlite_master WHERE type='index' AND name='ux_facts_active'`)
      .get() as { c: number };
    expect(stillThere.c).toBe(1);
    // 回滚后库仍可用：还能读行。
    expect(factsCount(db)).toBe(2);
    db.close();
  });
});

describe('R12-A · 当前行谓词单一常量（rule #9 同口径）', () => {
  const rule9Sql = () => makeIdentityGates({ epoch: '2026-01-01T00:00:00.000Z' }).find(g => g.id === 9)!.sql;

  it('量具自检：无索引 + 两行同名当前行 ⇒ rule #9 = 1（真检测，非空转）', () => {
    const db = memoryFacts();
    insertOldFact(db, 'a', 'task.completion_evidence');
    insertOldFact(db, 'b', 'task.completion_evidence');
    expect((db.prepare(rule9Sql()).get() as { c: number }).c).toBe(1);
    db.close();
  });

  it('假违规消：墓碑 + 同 triple 活跃行 ⇒ rule #9 = 0（旧谓词会误报 1）', () => {
    const db = memoryFacts();
    insertOldFact(db, 'live', 'task.completion_evidence');
    insertOldFact(db, 'tomb', 'task.completion_evidence');
    db.prepare(`UPDATE facts SET deleted_at = ? WHERE id = 'tomb'`).run(NOW);

    expect((db.prepare(rule9Sql()).get() as { c: number }).c).toBe(0);

    // 控制组：旧谓词（只看 superseded_by）在同一数据上仍是 1 —— 证明新判据真在区分墓碑。
    const oldPred = db
      .prepare(
        `SELECT COUNT(*) AS c FROM (SELECT subject_kind, subject_id, predicate, COUNT(*) AS n
           FROM facts WHERE superseded_by IS NULL GROUP BY 1,2,3 HAVING n > 1)`,
      )
      .get() as { c: number };
    expect(oldPred.c).toBe(1);
    db.close();
  });

  it('rule #9 的 SQL 引用的是当前行常量（单一来源，无第三套字面量）', () => {
    expect(rule9Sql()).toContain(CURRENT_FACT_ROW_PREDICATE);
  });
});

describe('R13-T2 · ux_facts_active 索引 SQL 与「当前行」常量同源', () => {
  const indexSqlOf = (db: DatabaseSync) =>
    (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'ux_facts_active'").get() as {
      sql: string;
    }).sql;
  const expectedSql = `CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE ${CURRENT_FACT_ROW_PREDICATE}`;

  it('fresh 库：sqlite_master 里的索引 SQL 文本 == 常量生成的 DDL', () => {
    const db = openSqlite(dbPath);
    expect(indexSqlOf(db)).toBe(expectedSql);
  });

  it('upgraded 库（带旧谓词索引）：openSqlite 后同样由常量生成', () => {
    seedOldDb(true);
    const db = openSqlite(dbPath);
    expect(indexSqlOf(db)).toBe(expectedSql);
  });

  it('墓碑共存：retract 后重写同一 triple 成功，当前行 = 1', () => {
    const db = openSqlite(dbPath);
    insertMigratedFact(db, 'f1', 'task.goal', null);
    // retract 形状：state→superseded + 盖 deleted_at（superseded_by 保持 NULL —— 删与取代是两个操作）。
    db.prepare(`UPDATE facts SET state = 'superseded', deleted_at = ? WHERE id = 'f1'`).run(NOW);
    insertMigratedFact(db, 'f2', 'task.goal', null); // 新谓词下墓碑不占位 ⇒ 不得撞 UNIQUE
    expect(factsCount(db)).toBe(2);
    const current = db
      .prepare(`SELECT COUNT(*) AS c FROM facts WHERE ${CURRENT_FACT_ROW_PREDICATE}`)
      .get() as { c: number };
    expect(current.c).toBe(1);
  });

  it('控制组：同一夹具换回旧谓词索引 ⇒ 重写同 triple 必撞 UNIQUE', () => {
    const db = openSqlite(dbPath);
    insertMigratedFact(db, 'f1', 'task.goal', null);
    db.prepare(`UPDATE facts SET state = 'superseded', deleted_at = ? WHERE id = 'f1'`).run(NOW);
    db.exec('DROP INDEX ux_facts_active');
    db.exec(`CREATE UNIQUE INDEX ux_facts_active ON facts(subject_kind, subject_id, predicate) WHERE superseded_by IS NULL`);
    expect(() => insertMigratedFact(db, 'f2', 'task.goal', null)).toThrow(/UNIQUE/);
  });

  it('单一定义：旧谓词字面量在 sqlite-storage.ts 恰好一处（LEGACY 常量声明）', () => {
    const src = readFileSync(new URL('../src/sqlite-storage.ts', import.meta.url), 'utf8');
    const quoted = src.match(/'superseded_by IS NULL'/g) ?? [];
    // 只剩 LEGACY_FACT_ACTIVE_INDEX_PREDICATE 的声明；DDL / 探针 / 护栏判重全部引用常量。
    expect(quoted).toHaveLength(1);
    expect(src).toContain("const LEGACY_FACT_ACTIVE_INDEX_PREDICATE = 'superseded_by IS NULL'");
    // 索引生命周期的三个消费点全部引用常量（无手写副本）。
    expect(src).toContain('ON facts(subject_kind, subject_id, predicate) WHERE ${LEGACY_FACT_ACTIVE_INDEX_PREDICATE};');
    expect(src).toContain('INDEXED BY ux_facts_active WHERE ${LEGACY_FACT_ACTIVE_INDEX_PREDICATE}');
    expect(src).toContain('findDuplicateFactGroups(db, LEGACY_FACT_ACTIVE_INDEX_PREDICATE)');
    // 最终索引的唯一写者 = rebuildFactsActiveIndex，由当前行常量生成。
    expect(src).toContain('WHERE ${CURRENT_FACT_ROW_PREDICATE}');
  });
});
