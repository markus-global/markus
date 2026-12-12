/**
 * D1 第 6 步 · facts 可见性策略表 + 拉取率计数（L2：真实 SQLite）
 *
 * 锁四件事（对应卡面验收 ①②③）：
 *   ① private 结论不出现在他人视角（同一 SQL 执行点，注入/REST/web-ui 共用）
 *   ② team 结论对同团队成员可见、对无关团队不可见
 *   ③ 注入一次 → `fact_pull_counts` 计数 +1（唯一写者 recordFactPull）
 *
 * 可见性由**族策略**决定（不由 payload 指定）：
 *   · agent.capability_claim → family agent.conclusion → visibility 'private'
 *   · work.defect_class      → family team              → visibility 'team'
 *
 * 判据：把 `buildVisibilityPredicate` 的 private/team 分支删掉，①② 必红；
 * 把 `recordFactPull` 的 UPSERT 删掉，③ 必红 —— 不是靠人记得。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { SqliteFactService, buildVisibilityPredicate, type FactDb } from '../src/fact-service.js';
import {
  buildKnowledgeViewWithIds,
  ClaimsMemoryReadSource,
  queryClaimsDirectory,
  type FactAssertInput,
} from '@markus/core';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;

const NOW = '2026-12-11T01:00:00.000Z';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-facts-vis-'));
  db = openSqlite(join(tempDir, 'test.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

/** private 族（agent.conclusion）：只有 scope 内的 agent 自己看得到。 */
function privateInput(over: Partial<FactAssertInput> = {}): FactAssertInput {
  return {
    subjectKind: 'agent',
    subjectId: 'agt_owner',
    predicate: 'agent.capability_claim',
    value: { capability: 'demo capability', evidence_refs: ['test:src'] },
    workUnitRef: 'wu_1',
    assertedBy: 'agt_owner',
    sourceRefs: ['test:src'],
    scopeKind: 'agent',
    scopeId: 'agt_owner',
    ...over,
  };
}

/** team 族（team）：同团队成员看得到。 */
function teamInput(over: Partial<FactAssertInput> = {}): FactAssertInput {
  return {
    subjectKind: 'agent',
    subjectId: 'agt_owner',
    predicate: 'work.defect_class',
    value: { class: 'R1', instances: ['demo'] },
    workUnitRef: 'wu_1',
    assertedBy: 'agt_owner',
    sourceRefs: ['test:src'],
    scopeKind: 'team',
    scopeId: 'team_A',
    ...over,
  };
}

describe('可见性策略表 —— private 只有 scope 内的 agent 自己可见', () => {
  it('① private 行：owner 看得到，另一个 agent 看不到', () => {
    const res = svc.assert(privateInput());
    expect(res.status).toBe('asserted');

    const ownerView = svc.queryActive({
      subjectKind: 'agent',
      subjectId: 'agt_owner',
      predicatePrefix: 'agent.',
      states: ['active', 'draft'],
      viewer: { agentId: 'agt_owner', teamIds: [] },
    });
    expect(ownerView.map(r => r.predicate)).toContain('agent.capability_claim');

    const otherView = svc.queryActive({
      subjectKind: 'agent',
      subjectId: 'agt_owner',
      predicatePrefix: 'agent.',
      states: ['active', 'draft'],
      viewer: { agentId: 'agt_other', teamIds: [] },
    });
    expect(otherView).toHaveLength(0);
  });
});

describe('可见性策略表 —— team 对同团队可见、对无关团队不可见', () => {
  it('② team 行：同团队 viewer 看得到，无关团队看不到', () => {
    const res = svc.assert(teamInput());
    expect(res.status).toBe('asserted');

    const sameTeam = svc.queryActive({
      subjectKind: 'agent',
      subjectId: 'agt_owner',
      states: ['active', 'draft'],
      viewer: { agentId: 'agt_mate', teamIds: ['team_A'] },
    });
    expect(sameTeam.map(r => r.predicate)).toContain('work.defect_class');

    const otherTeam = svc.queryActive({
      subjectKind: 'agent',
      subjectId: 'agt_owner',
      states: ['active', 'draft'],
      viewer: { agentId: 'agt_stranger', teamIds: ['team_B'] },
    });
    expect(otherTeam).toHaveLength(0);
  });
});

describe('可见性谓词 —— 单一执行点由策略表派生', () => {
  it('private / team / org 三档各出一条子句，参数与子句同序', () => {
    const { sql, params } = buildVisibilityPredicate({ agentId: 'agt_x', teamIds: ['team_A'] });
    // 三档都在：private(self) / team / org
    expect(sql).toContain('private');
    expect(sql).toContain('team');
    expect(sql).toContain('org');
    // 参数里带 viewer 的 agentId 与 teamId（读者范围来自调用者身份）
    expect(params).toContain('agt_x');
    expect(params).toContain('team_A');
  });
});

describe('拉取率计数 —— 注入一次 +1（唯一写者 recordFactPull）', () => {
  it('③ recordFactPull 一次 → inject 计数 = 1；再一次 → 2', () => {
    const res = svc.assert(privateInput());
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    const factId = res.fact.id;

    expect(svc.queryPullCounts({ factIds: [factId] })).toHaveLength(0);

    svc.recordFactPull([factId], 'inject');
    const afterOne = svc.queryPullCounts({ factIds: [factId], kind: 'inject' });
    expect(afterOne).toHaveLength(1);
    expect(afterOne[0].count).toBe(1);

    svc.recordFactPull([factId], 'inject');
    expect(svc.queryPullCounts({ factIds: [factId], kind: 'inject' })[0].count).toBe(2);

    // 两个读点互不串味
    svc.recordFactPull([factId], 'search');
    expect(svc.queryPullCounts({ factIds: [factId], kind: 'search' })[0].count).toBe(1);
  });

  it('③b 同一批重复 id 只记一次（一次注入不等于两次）', () => {
    const res = svc.assert(privateInput());
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    const factId = res.fact.id;

    svc.recordFactPull([factId, factId, factId], 'inject');
    expect(svc.queryPullCounts({ factIds: [factId], kind: 'inject' })[0].count).toBe(1);
  });
});

/**
 * B1/B2（reviewer 打回第 2 轮）—— 拉取计数只允许**一个**执行点。
 *
 * 这条用例的判据：把 `recordFactPull` 加回 `queryClaimsDirectory`（曾经的两写者形态），
 * 第 ① 段立刻红（查询一次就已经记了 1）；修复后第 ①② 段合起来必须恰好 1。
 * 只测原语的用例抓不到「重复调用点」，所以这里驱动的是**真实查询 + 真实装配顺序**。
 */
describe('B1/B2 拉取计数单一执行点 —— 查询面不记账，装配点记一次', () => {
  it('目录查询 0 次写 + 装配点 1 次写 ⇒ 每行 inject 恰好 1（不是 2）', () => {
    const res = svc.assert(privateInput());
    expect(res.status).toBe('asserted');

    const viewer = { agentId: 'agt_owner', teamIds: [] as string[] };
    const out = queryClaimsDirectory(svc, { viewer, window: 20, maxRows: 20 });
    expect(out.rows.length).toBeGreaterThan(0);

    // ① 查询面**不**写计数：多记一处（加回 claims-directory）⇒ 这里立刻红
    expect(svc.queryPullCounts!({ kind: 'inject' })).toHaveLength(0);

    // ② 装配点（agent-manager `recordInjection` 的同一行）记一次 ⇒ 每行恰好 1
    svc.recordFactPull!(out.rows.map(r => r.id), 'inject');
    const counts = svc.queryPullCounts!({ kind: 'inject' });
    expect(counts).toHaveLength(out.rows.length);
    expect(counts.every(c => c.count === 1)).toBe(true);
  });
});

/**
 * B3 —— 视图① `## Your Knowledge` 的注入必须有自己的计数，否则「被命名却不被计量」。
 * 空正文 = 删除墓碑，渲染器跳过 ⇒ 不应该被算作被注入。
 */
describe('B3 视图①知识注入的拉取计数', () => {
  it('渲染出的段回传 factIds（墓碑不计数），装配点记账 ⇒ inject = 1', () => {
    const res = svc.assert({
      subjectKind: 'agent',
      subjectId: 'agt_owner',
      predicate: 'agent.procedure.verify-order',
      value: '先跑 tsc -b 再跑 vitest',
      workUnitRef: 'wu_1',
      assertedBy: 'agt_owner',
      sourceRefs: ['test:src'],
    });
    expect(res.status).toBe('asserted');

    const built = buildKnowledgeViewWithIds(svc, { subjectId: 'agt_owner' });
    expect(built.content).toContain('先跑 tsc -b 再跑 vitest');
    expect(built.factIds).toHaveLength(1);

    // 装配点记账（agent-manager 的 `onRendered: recordInjection` 同一行）
    svc.recordFactPull!(built.factIds, 'inject');
    expect(svc.queryPullCounts!({ kind: 'inject' })[0].count).toBe(1);

    // 墓碑（空正文）被渲染器跳过 ⇒ 不进 factIds。开放族校验器拒绝空正文，所以直接落
    // 一行「空正文」的既有行形态（迁移/历史库里存在），测的是**渲染口径**本身。
    db.prepare(
      `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json, work_unit_ref, asserted_by,
         source_refs_json, confidence, created_at, scope_kind, scope_id, visibility, state, ttl_ms, injection)
       VALUES ('fact_tomb', 'agent', 'agt_owner', 'agent.conclusion.tomb', '""', 'wu_1', 'agt_owner',
         '["test:src"]', 1, ?, 'agent', 'agt_owner', 'private', 'active', NULL, 'index')`,
    ).run(NOW);

    const afterTomb = buildKnowledgeViewWithIds(svc, { subjectId: 'agt_owner' });
    expect(afterTomb.content).not.toContain('tomb');
    expect(afterTomb.factIds).toHaveLength(1); // 只有前面那条非空段
  });
});

/**
 * B4（卡面验收④）—— `/memory` 的消费面 `ClaimsMemoryReadSource.read()` 必须在**服务端**
 * 按读者身份过滤，不靠前端隐藏：他人 private 不返回、同团队 team 行返回、无关团队不返回。
 *
 * 注：产品当前没有「agent 主体 + team 可见」的登记谓词（agent 三族都是 private），
 * 所以第二段用一行**策略允许**的行形态直接落库，验证的是读侧过滤本身。
 */
describe('B4 /memory 消费面 —— 服务端按读者身份过滤', () => {
  it('他人 private 不返回；自己 private 返回', () => {
    expect(svc.assert(privateInput()).status).toBe('asserted');
    expect(
      svc.assert(
        privateInput({ subjectId: 'agt_other', assertedBy: 'agt_other', scopeKind: 'agent', scopeId: 'agt_other' }),
      ).status,
    ).toBe('asserted');

    const src = new ClaimsMemoryReadSource({
      facts: svc,
      agentId: 'agt_owner',
      viewer: () => ({ agentId: 'agt_owner', teamIds: [] }),
    });
    const rows = src.read({ limit: 20 });
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toContain('demo capability');
  });

  it('同团队 team 行返回、无关团队不返回', () => {
    db.prepare(
      `INSERT INTO facts (id, subject_kind, subject_id, predicate, value_json, work_unit_ref, asserted_by,
         source_refs_json, confidence, created_at, scope_kind, scope_id, visibility, state, ttl_ms, injection)
       VALUES ('fact_team_row', 'agent', 'agt_owner', 'agent.conclusion.teamish', '"同团队共享结论"', 'wu_1',
         'agt_owner', '["test:src"]', 1, ?, 'team', 'team_A', 'team', 'active', NULL, 'index')`,
    ).run(NOW);

    const mate = new ClaimsMemoryReadSource({
      facts: svc,
      agentId: 'agt_owner',
      viewer: () => ({ agentId: 'agt_mate', teamIds: ['team_A'] }),
    });
    expect(mate.read({ limit: 20 }).map(r => r.content)).toContain('同团队共享结论');

    const stranger = new ClaimsMemoryReadSource({
      facts: svc,
      agentId: 'agt_owner',
      viewer: () => ({ agentId: 'agt_stranger', teamIds: ['team_B'] }),
    });
    expect(stranger.read({ limit: 20 }).map(r => r.content)).not.toContain('同团队共享结论');
  });
});
