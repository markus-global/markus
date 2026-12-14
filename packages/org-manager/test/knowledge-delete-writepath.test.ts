/**
 * C 缺陷 · knowledge 段删除走**真实 SQLite 写口**（L2，不是 Fake writer）。
 *
 * 缺陷本体：`removeKnowledgeSection` 曾用 `supersede(value:'')` 做墓碑，而真实
 * `SqliteFactService.supersede` 走 `validateProse` —— 空正文被拒 ⇒ 生产路径上
 * 「删一个 knowledge 段」直接失败。单测当时用 FakeFacts（不校验）所以一直绿。
 *
 * 本文件锁四件事（卡面 ①②③④）：
 *   ① 删除返回 ok（真实写口，不是桩）；
 *   ② 该段从此不出现在渲染视图（renderKnowledgeForSubject）；
 *   ③ 历史仍可查：墓碑行保留原正文、deletedAt 有值，且**不在**「当前行」集合里；
 *   ④ `fact_assert` 仍拒空正文（证明没有靠放宽 validateProse 来糊过去）。
 *
 * 判据：把生产侧改回 `supersede(value:'')`，本文件必红（实测见卡）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { MemoryStore, renderKnowledgeForSubject, knowledgePath } from '@markus/core';
import { SqliteFactService, type FactDb } from '../src/fact-service.js';

const NOW = '2026-12-12T01:00:00.000Z';
const AGENT = 'agt_del';
const SECTION = 'procedures';
const PREDICATE = 'agent.procedure.procedures';
const BODY = '先跑 build:ts 再跑测试，别跳。';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;
let store: MemoryStore;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-knowledge-del-'));
  db = openSqlite(join(tempDir, 't.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
  store = new MemoryStore(tempDir);
  // 先在磁盘放一个真实段落，再接线 + 迁移（走生产同一条 md → facts 导入）。
  writeFileSync(knowledgePath(tempDir), `# Knowledge\n\n## ${SECTION}\n\n${BODY}\n`, 'utf8');
  store.setKnowledgeFacts({ facts: svc, subjectId: AGENT });
  const migrated = store.migrateKnowledgeToFacts();
  expect(migrated.ok).toBe(true);
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function activeRows(): ReturnType<SqliteFactService['queryActive']> {
  return svc.queryActive({ subjectKind: 'agent', subjectId: AGENT, predicate: PREDICATE });
}

describe('C 缺陷 — 删除 knowledge 段走真实 SQLite 写口（墓碑事件，不是空正text）', () => {
  it('删段：返回 ok、渲染不再出现、墓碑历史可枚举、fact_assert 仍拒空正文', () => {
    // 前置：段确实在（否则下面①②是空断言）
    expect(store.getLongTermSection(SECTION)).toContain(BODY);
    expect(renderKnowledgeForSubject({ facts: svc, subjectId: AGENT })).toContain(BODY);
    expect(activeRows().length).toBe(1);

    // ─── ① 真实写口返回 ok ──────────────────────────────────────────────
    const res = store.removeLongTermSection(SECTION);
    expect(res.ok).toBe(true);
    expect(res.removedChars).toBeGreaterThan(0);

    // ─── ② 渲染视图不再出现该段 ───────────────────────────────────────────
    expect(renderKnowledgeForSubject({ facts: svc, subjectId: AGENT })).not.toContain(BODY);
    expect(store.getLongTermSection(SECTION)).toBe('');

    // ─── ③ 历史仍可查：墓碑保留正文、deletedAt 有值、退出「当前行」集合 ─────
    const history = svc.queryActive({
      subjectKind: 'agent',
      subjectId: AGENT,
      predicate: PREDICATE,
      activeOnly: false,
      states: ['active', 'draft', 'superseded', 'expired'],
      limit: 50,
    });
    const tomb = history.find(r => r.deletedAt !== undefined);
    expect(tomb, '应有一行带 deletedAt 的墓碑').toBeTruthy();
    expect(tomb!.value).toBe(BODY); // 原正文没被改成空串
    expect(tomb!.supersededBy).toBeUndefined(); // 删除不是「被新版本取代」
    // 当前行集合里已无它
    expect(activeRows().length).toBe(0);

    // ─── ④ fact_assert 仍拒空正文（未靠放宽 validateProse 糊过去）─────────
    const empty = svc.assert({
      subjectKind: 'agent',
      subjectId: AGENT,
      predicate: 'agent.procedure.empty-probe',
      value: '',
      workUnitRef: 'task:tsk_c:r1',
      assertedBy: AGENT,
      sourceRefs: ['manual:knowledge.md'],
    });
    expect(empty.status).toBe('rejected');
    expect(empty.status === 'rejected' && empty.code).toBe('schema_violation');
  });

  it('删段后重新写同名段：不撞唯一约束（墓碑行不占「当前行」槽）', () => {
    expect(store.removeLongTermSection(SECTION).ok).toBe(true);
    expect(activeRows().length).toBe(0);

    // 重新写同名段 —— 旧唯一索引谓词（只 superseded_by IS NULL）会让这里撞 UNIQUE。
    const again = store.addLongTermMemory(SECTION, '第二次正文。');
    expect(again.ok).toBe(true);
    expect(store.getLongTermSection(SECTION)).toContain('第二次正文。');
    expect(activeRows().length).toBe(1);
  });
});
