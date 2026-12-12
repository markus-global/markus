/**
 * 审计判据 #9 的「当前行」口径——**双向回归锁**（R2）。
 *
 * ── 为什么有这张卡 ────────────────────────────────────────────────────────────
 * C 缺陷（`15f7005f`）把删除改成**墓碑事件**：`retract()` 只做 `state→superseded`
 * 并盖 `deleted_at`，**value 保留、`superseded_by` 仍为 NULL**。
 * 而判据 #9 原先只用 `WHERE superseded_by IS NULL` 判「当前行」⇒「删段 → 重写同名
 * predicate」这个**合法**操作会让库里同时存在墓碑行 + 新当前行，两行 `superseded_by`
 * 都是 NULL ⇒ 被判成「同一结论有两个当前值」= **假违规**。
 *
 * R12-A 已把判据改成引用 `CURRENT_FACT_ROW_PREDICATE`
 * （`superseded_by IS NULL AND deleted_at IS NULL`，与唯一索引 / findActive /
 * queryActive 同口径）。本文件**不重复实现**，只把这个口径双向锁死：
 *
 *   A. 假违规必须消：assert → retract → 重写同名 predicate ⇒ 判据 #9 = 0。
 *      同一夹具上「旧谓词」必须 = 1 —— 若它也为 0，说明夹具根本没构成旧 bug 的
 *      触发条件，上面那个 0 就是**假绿**。
 *   B. 本职不能丢：人为造两条**真当前值**（夹具不建唯一索引 ⇒ 模拟「索引缺失 / 被
 *      DROP」，这正是审计要兜住的场景）⇒ 判据 #9 必须 = 1；把它们正确取代掉 ⇒ 回到 0。
 *   C. 单一来源：判据 SQL 里的「当前行」只来自常量，且整条 SQL 里
 *      `superseded_by IS NULL` 只出现一次（有人手搓第二份谓词 ⇒ 计数 2 ⇒ 红）。
 *   D. 老库降级：`facts` 无 `deleted_at` 列时判据声明 `requiresColumn`，调用方跳过；
 *      直接拿新 SQL 跑老形状表必抛 `no such column` —— 证明该声明不是装饰。
 *
 * 夹具口径与 `scripts/identity-audit.mjs --self-test` 一致：**故意不建** facts 的
 * 触发器与唯一索引（C9-A 注释：那两道守卫会把违规样本拒之门外，于是「判据能咬人」
 * 永远无法证明）。这里用真实 SQLite（`node:sqlite`，非桩）。
 */
import { describe, it, expect } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { makeIdentityGates } from '../src/identity-audit.js';
import { CURRENT_FACT_ROW_PREDICATE } from '../src/facts/predicates.js';

const EPOCH = '2026-12-12T00:00:00.000Z';
const NOW = '2026-12-12T01:00:00.000Z';

/** 只建判据 #9 读到的列；**无唯一索引 / 无触发器**（见文件头）。 */
function fixtureDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE facts (
    id TEXT PRIMARY KEY,
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    predicate TEXT NOT NULL,
    value_json TEXT,
    state TEXT NOT NULL DEFAULT 'active',
    superseded_by TEXT,
    superseded_at TEXT,
    deleted_at TEXT,
    created_at TEXT
  );`);
  return db;
}

const INSERT = `INSERT INTO facts
  (id, subject_kind, subject_id, predicate, value_json, state,
   superseded_by, superseded_at, deleted_at, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function assertFact(
  db: DatabaseSync,
  id: string,
  subjectId: string,
  predicate: string,
  value: string,
): void {
  db.prepare(INSERT).run(
    id, 'agent', subjectId, predicate, value, 'active', null, null, null, NOW,
  );
}

/** 规则 #9 的计数（从唯一门禁清单取，不在此重写 SQL）。 */
function rule9(db: DatabaseSync): number {
  const gate = makeIdentityGates({ epoch: EPOCH }).find(g => g.id === 9);
  if (!gate) throw new Error('判据 9 不在 makeIdentityGates 清单里');
  return Number((db.prepare(gate.sql).get() as { c: number }).c);
}

/** 修前形态（旧谓词，仅 superseded_by）：仅作控制组，绝不进产品。 */
function legacyRule9(db: DatabaseSync): number {
  return Number(
    (db.prepare(
      `SELECT COUNT(*) AS c FROM (
         SELECT subject_kind, subject_id, predicate, COUNT(*) AS n
           FROM facts WHERE superseded_by IS NULL
          GROUP BY 1, 2, 3 HAVING n > 1)`,
    ).get() as { c: number }).c,
  );
}

describe('判据 #9 · 「当前行」口径回归锁（实现已在 R12-A 落地，本卡只锁）', () => {
  it('A. 假违规必须消：assert → retract（墓碑）→ 重写同名 predicate ⇒ 判据 = 0，旧谓词控制组 = 1', () => {
    const db = fixtureDb();
    const subject = 'agt_r9_a';
    const predicate = 'agent.conclusion.demo';

    assertFact(db, 'fact_v1', subject, predicate, '{"text":"v1"}');
    expect(rule9(db)).toBe(0);

    // retract 的真实形状（C 缺陷口径）：superseded_by **仍是 NULL**，value 保留。
    db.prepare(`UPDATE facts SET state='superseded', superseded_at=?, deleted_at=? WHERE id='fact_v1'`)
      .run(NOW, NOW);

    const tomb = db.prepare(`SELECT state, superseded_by, deleted_at, value_json FROM facts WHERE id='fact_v1'`)
      .get() as { state: string; superseded_by: string | null; deleted_at: string | null; value_json: string };
    expect(tomb.state).toBe('superseded');
    expect(tomb.superseded_by).toBeNull(); // ← 旧判据误报的根因
    expect(tomb.deleted_at).toBe(NOW);
    expect(tomb.value_json).toBe('{"text":"v1"}'); // 历史仍可解释

    // 删段后重写同名 predicate（合法操作，已有 L2 用例锁「不撞 UNIQUE」）
    assertFact(db, 'fact_v2', subject, predicate, '{"text":"v2"}');

    expect(rule9(db)).toBe(0);          // 修后口径
    expect(legacyRule9(db)).toBe(1);    // 修前形态的对照读数：夹具确实能触发旧 bug
    db.close();
  });

  it('B. 本职不能丢：两条真当前值 ⇒ 判据 = 1；正确取代其一 ⇒ 回到 0', () => {
    const db = fixtureDb();
    const subject = 'agt_r9_b';
    const predicate = 'agent.conclusion.dup';

    // 第一对：v1 曾被取代，直接复活（绕过唯一索引 —— 夹具无索引）
    assertFact(db, 'fact_v1', subject, predicate, '{"text":"v1"}');
    assertFact(db, 'fact_v2', subject, predicate, '{"text":"v2"}');
    db.prepare(`UPDATE facts SET superseded_by='fact_v2', superseded_at=? WHERE id='fact_v1'`).run(NOW);
    expect(rule9(db)).toBe(0); // 正确取代后不是双当前值

    // 直接把 superseded_by / deleted_at 都清掉 = 伪造出第二条「当前行」
    db.prepare(`UPDATE facts SET state='active', superseded_by=NULL, superseded_at=NULL, deleted_at=NULL WHERE id='fact_v1'`)
      .run();
    expect(rule9(db)).toBe(1); // 真正的「结论有两个当前值」必须仍被咬到

    // 再修好：只保留一条当前行（另一条按正确取代路径落账）
    db.prepare(`UPDATE facts SET state='superseded', superseded_by='fact_v2', superseded_at=? WHERE id='fact_v1'`).run(NOW);
    expect(rule9(db)).toBe(0);
    db.close();
  });

  it('C. 单一来源：判据 SQL 只引用 CURRENT_FACT_ROW_PREDICATE，且手搓第二份谓词会红', () => {
    expect(CURRENT_FACT_ROW_PREDICATE).toBe('superseded_by IS NULL AND deleted_at IS NULL');
    const gate = makeIdentityGates({ epoch: EPOCH }).find(g => g.id === 9)!;

    expect(gate.sql).toContain(CURRENT_FACT_ROW_PREDICATE);
    // 整条判据里 `superseded_by IS NULL` 只允许出现一次（常量那一处）。
    // 有人再手搓一份「当前行」谓词 ⇒ 计数变 2 ⇒ 本条红。
    const occurrences = (gate.sql.match(/superseded_by IS NULL/g) ?? []).length;
    expect(occurrences).toBe(1);
  });

  it('D. 老库降级：无 deleted_at 列 ⇒ 声明 requiresColumn；直跑新 SQL 必抛 no such column', () => {
    const gate = makeIdentityGates({ epoch: EPOCH }).find(g => g.id === 9)!;
    expect(gate.requiresColumn).toEqual({ table: 'facts', column: 'deleted_at' });

    // 证据：为什么必须有这个声明 —— 老形状表上直接跑新 SQL 会抛。
    const oldDb = new DatabaseSync(':memory:');
    oldDb.exec(`CREATE TABLE facts (
      id TEXT PRIMARY KEY, subject_kind TEXT, subject_id TEXT,
      predicate TEXT, superseded_by TEXT
    );`);
    expect(() => oldDb.prepare(gate.sql).get()).toThrow(/no such column: deleted_at/i);
    oldDb.close();
  });
});
