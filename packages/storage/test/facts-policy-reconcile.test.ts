/**
 * T9b ⑧ · `facts.injection` 策略对账迁移（一次性、marker 守卫）
 *
 * 风险形态：五列的一次性回填只在「补列那一次」跑，取值取的是**当时代码里的族策略**。
 * 若旧版先部署并重启过，`task.*` 会被写成 `audit_only`；族策略改成 `prereq` 之后，
 * 评审前置按 prereq 读 ⇒ reviewer 静默看不到升级前的卡证据。列已存在 ⇒ 回填永不重跑，
 * 所以纠正必须是另一次按**当前策略**重算的幂等迁移。
 *
 * 本文件锁三件事：
 *   1. 旧策略行被**纠正**（audit_only / index → prereq），未登记遗留谓词保持 audit_only；
 *   2. 纠正数写进 marker（`data_migrations`：processed = 纠正行数，total = 扫描行数）；
 *   3. **marker 存在就不再重算** —— 唯一执行点是迁移，启动侧只读 marker。
 *
 * 判据：删掉 sqlite-storage.ts 里的 reconcile 块 → 1 红；把 marker 守卫去掉 →
 * 3 红（第二遍会再次改写手工调整过的行）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '../src/sqlite-storage.js';

const MARKER_ID = 'facts-injection-policy-reconcile-2026-12-10';

let tempDir: string;
let dbPath: string;

type Db = ReturnType<typeof openSqlite>;

function insertFact(
  db: Db,
  f: { id: string; predicate: string; injection: string | null; subject?: string; subjectKind?: string },
): void {
  db.prepare(
    `INSERT INTO facts
       (id, subject_kind, subject_id, predicate, value_json, work_unit_ref, asserted_by,
        source_refs_json, confidence, created_at, scope_kind, scope_id, visibility, state, ttl_ms, injection)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    f.id,
    f.subjectKind ?? 'task',
    f.subject ?? 'tsk_1',
    f.predicate,
    '{"summary":"done","evidence_refs":["dlv_1"]}',
    'wu:1',
    'agt_a',
    '["dlv_1"]',
    1,
    '2026-11-15T12:00:00.000Z',
    f.subjectKind === 'agent' ? 'agent' : 'team',
    f.subjectKind === 'agent' ? f.subject ?? 'agt_a' : '',
    'team',
    'active',
    null,
    f.injection,
  );
}

function dropMarker(db: Db): void {
  db.prepare('DELETE FROM data_migrations WHERE id = ?').run(MARKER_ID);
}

function marker(db: Db): { status: string; processed: number; total: number } | undefined {
  return db
    .prepare('SELECT status, processed, total FROM data_migrations WHERE id = ?')
    .get(MARKER_ID) as { status: string; processed: number; total: number } | undefined;
}

function injections(db: Db): Record<string, string> {
  const rows = db.prepare('SELECT predicate, injection FROM facts ORDER BY predicate').all() as Array<{
    predicate: string;
    injection: string;
  }>;
  return Object.fromEntries(rows.map(r => [r.predicate, r.injection]));
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-reconcile-'));
  dbPath = join(tempDir, 'test.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('⑧ 策略对账：旧策略行必须被纠正，且只纠正一次', () => {
  it('纠正 audit_only / index → prereq，未登记遗留谓词保持 audit_only，读数写进 marker', () => {
    let db = openSqlite(dbPath);
    // 新库打开时 marker 已写（0 行）。这里模拟「T9 已部署、回填写的是旧策略」的库：
    insertFact(db, { id: 'fact_e1', predicate: 'task.completion_evidence', injection: 'audit_only' });
    insertFact(db, { id: 'fact_e2', predicate: 'task.rejection_reason', injection: 'index' });
    insertFact(db, { id: 'fact_e3', predicate: 'task.acceptance', injection: 'prereq' });
    insertFact(db, { id: 'fact_a1', predicate: 'agent.focus.f1', injection: 'index', subjectKind: 'agent' });
    insertFact(db, { id: 'fact_m1', predicate: 'memory.consolidation_suggestion', injection: 'audit_only' });
    dropMarker(db);
    closeSqlite();

    db = openSqlite(dbPath); // ← 迁移（唯一执行点）在这里跑
    expect(injections(db)).toEqual({
      'agent.focus.f1': 'index',
      // 未登记遗留谓词（dream 产物）的兜底不变：draft + audit_only
      'memory.consolidation_suggestion': 'audit_only',
      'task.acceptance': 'prereq',
      'task.completion_evidence': 'prereq',
      'task.rejection_reason': 'prereq',
    });
    const m = marker(db);
    expect(m?.status).toBe('done');
    expect(Number(m?.processed)).toBe(2); // audit_only + index 各一条被纠正
    expect(Number(m?.total)).toBe(5); // 全表扫描行数（不是「纠正了多少」）
  });

  it('marker 存在 ⇒ 不再重算（启动侧只读 marker；手工改动不会被启动悄悄改写）', () => {
    let db = openSqlite(dbPath);
    insertFact(db, { id: 'fact_e1', predicate: 'task.completion_evidence', injection: 'audit_only' });
    dropMarker(db);
    closeSqlite();

    db = openSqlite(dbPath); // 第一次：纠正 + 写 marker
    expect(injections(db)['task.completion_evidence']).toBe('prereq');
    const first = marker(db);
    expect(Number(first?.processed)).toBe(1);

    // 故意改坏：若启动侧「每次都重算」，这一行会被改回来 —— 那就是第二个写者。
    db.prepare("UPDATE facts SET injection = 'index' WHERE id = 'fact_e1'").run();
    closeSqlite();

    db = openSqlite(dbPath); // 第二次：marker 存在 ⇒ skipped
    expect(injections(db)['task.completion_evidence']).toBe('index');
    const second = marker(db);
    expect(Number(second?.processed)).toBe(1); // 没被重写
    expect(Number(second?.total)).toBe(1);
  });
});
