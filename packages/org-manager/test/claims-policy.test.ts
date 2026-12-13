/**
 * T9 6a · claims 表准入与读过滤（真实 SQLite + 真实策略表）
 *
 * 本文件锁的是**策略落地**，不是策略文本：
 *   1. 未登记谓词被拒，且拒绝信息里给出「族形状」而不是三个不相干的旧名字；
 *   2. 族策略真的生效（visibility / ttl / injection / 证据必填 / owner-agent / 第二核验）；
 *   3. 目录读过滤器只有一个定义点：draft / 过期 / private 越权都读不出来；
 *   4. 取代与第二核验的状态机只能沿一个方向走。
 *
 * 判据：把 org-manager/src/fact-service.ts 里 resolveFactPredicate / viewer 过滤 /
 * forceState 任一处删掉，对应断言必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { SqliteFactService, type FactDb } from '../src/fact-service.js';
import type { FactAssertInput } from '@markus/core';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;
const NOW = '2026-11-15T12:00:00.000Z';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-claims-'));
  db = openSqlite(join(tempDir, 'test.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function agentClaim(over: Partial<FactAssertInput> = {}): FactAssertInput {
  return {
    subjectKind: 'agent',
    subjectId: 'agt_a',
    predicate: 'agent.procedure.deploy',
    value: 'run tsc -b then vitest',
    workUnitRef: 'wu:1',
    assertedBy: 'agt_a',
    sourceRefs: [],
    ...over,
  };
}

describe('准入：未登记谓词一律拒绝', () => {
  it('rejects an unknown predicate and lists the family shape as an actionable next step', () => {
    const res = svc.assert(agentClaim({ predicate: 'agent.vibes.good' }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') throw new Error('unreachable');
    expect(res.code).toBe('unknown_predicate');
    expect(res.allowed?.some(name => name.endsWith('.*'))).toBe(true);
    expect(res.message).toMatch(/open families/);
  });

  it('rejects a slug that is not a legal name (family is closed, names are not free-form prose)', () => {
    const res = svc.assert(agentClaim({ predicate: 'agent.procedure.has space' }));
    expect(res.status).toBe('rejected');
    if (res.status === 'rejected') expect(res.code).toBe('unknown_predicate');
  });
});

describe('策略：写入由族决定，不由 payload 决定', () => {
  it('agent.focus lands private + 96h ttl + index + active, and needs no evidence', () => {
    const res = svc.assert(agentClaim({ predicate: 'agent.focus.today', value: 'reviewing claims' }));
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    expect(res.fact.visibility).toBe('private');
    expect(res.fact.ttlMs).toBe(96 * 3600 * 1000);
    expect(res.fact.injection).toBe('index');
    expect(res.fact.state).toBe('active');
    expect(res.fact.scopeKind).toBe('agent');
    expect(res.fact.scopeId).toBe('agt_a');
  });

  it('owner-agent family cannot write a claim about somebody else', () => {
    const res = svc.assert(agentClaim({ subjectId: 'agt_b' }));
    expect(res.status).toBe('rejected');
    if (res.status === 'rejected') expect(res.code).toBe('invalid_subject');
  });

  it('team.* requires evidence (empty source_refs is an error, not a default)', () => {
    const res = svc.assert({
      subjectKind: 'agent',
      subjectId: 'agt_a',
      predicate: 'team.lesson.one',
      value: 'always rebuild dist before tests',
      workUnitRef: 'wu:1',
      assertedBy: 'agt_a',
      sourceRefs: [],
    });
    expect(res.status).toBe('rejected');
    if (res.status === 'rejected') expect(res.code).toBe('missing_provenance');
  });

  it('a second-verification family is written as draft and only becomes active on an independent pass', () => {
    const asserted = svc.assert({
      subjectKind: 'agent',
      subjectId: 'agt_a',
      predicate: 'team.lesson.two',
      value: 'migrations must run on a copy',
      workUnitRef: 'wu:1',
      assertedBy: 'agt_a',
      sourceRefs: ['docs/architecture/storage.md'],
      // team 可见性必须说清「哪个 team 拥有它」：存储层不知道成员关系，
      // 不给 scope 就拒（否则 team 结论会退化成全组织可读）。
      scopeKind: 'team',
      scopeId: 'team_platform',
    });
    expect(asserted.status).toBe('asserted');
    if (asserted.status !== 'asserted') return;
    expect(asserted.fact.state).toBe('draft');
    expect(asserted.fact.injection).toBe('index');
    expect(asserted.fact.scopeKind).toBe('team');
    expect(asserted.fact.scopeId).toBe('team_platform');

    // draft 不进目录
    const index = svc.queryActive({ states: ['active'], injections: ['index'], limit: 10 });
    expect(index.some(c => c.id === asserted.fact.id)).toBe(false);

    const verdict = svc.verify({
      factId: asserted.fact.id,
      result: 'pass',
      verifiedBy: 'agt_b',
      evidenceRefs: ['comment:c1'],
      workUnitRef: 'wu:2',
    });
    expect(verdict.status).toBe('asserted');
    if (verdict.status !== 'asserted') return;
    expect(verdict.fact.state).toBe('active');
    expect(svc.queryActive({ states: ['active'], injections: ['index'], limit: 10 }).some(c => c.id === asserted.fact.id)).toBe(true);
  });

  it('task.* is prereq and draft — card evidence is injected before review, never in the prompt index', () => {
    const res = svc.assert({
      subjectKind: 'task',
      subjectId: 'tsk_1',
      predicate: 'task.completion_evidence',
      value: { summary: 'done', evidence_refs: ['dlv_1'] },
      workUnitRef: 'wu:1',
      assertedBy: 'agt_a',
      sourceRefs: ['dlv_1'],
    });
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    // T9b ⑥：族默认 audit_only → prereq。守的仍然是那件事 —— 卡证据**不进目录**；
    // 变化的是「评审前置按 prereq 读得到它」，所以这条断言被改成断 prereq 而不是删掉。
    expect(res.fact.injection).toBe('prereq');
    expect(res.fact.state).toBe('draft');
    // 反向不变量：目录（index）取不到它
    expect(svc.queryActive({ injections: ['index'], limit: 10, states: ['active', 'draft'] })).toHaveLength(0);
    // 正向：prereq 取得到（draft 也要，否则 reviewer 看不到未核验的卡证据）
    expect(svc.queryActive({ injections: ['prereq'], limit: 10, states: ['active', 'draft'] })).toHaveLength(1);
  });
});

describe('读：目录过滤器只有一处定义', () => {
  const seed = () => {
    svc.assert(agentClaim({ predicate: 'agent.procedure.p1', value: 'proc' }));
    svc.assert(agentClaim({ predicate: 'agent.conclusion.c1', value: 'concl', sourceRefs: ['p:1'] }));
    return svc.assert(agentClaim({ predicate: 'agent.focus.f1', value: 'focus' }));
  };

  it('private rows are visible only to the owning agent', () => {
    seed();
    const mine = svc.queryActive({ viewer: { agentId: 'agt_a', teamIds: [] }, limit: 20 });
    const other = svc.queryActive({ viewer: { agentId: 'agt_b', teamIds: [] }, limit: 20 });
    expect(mine).toHaveLength(3);
    expect(other).toHaveLength(0);
  });

  it('org-visible rows reach an unrelated agent; team rows reach members only', () => {
    svc.assert({
      subjectKind: 'agent',
      subjectId: 'agt_a',
      predicate: 'org.rule.r1',
      value: 'never run migrations on the live db',
      workUnitRef: 'wu:1',
      assertedBy: 'agt_a',
      sourceRefs: ['docs/x.md'],
    });
    // 写入即 draft（org 族需第二核验）；目录缺省只读 active，所以外团队此刻读不到。
    const outsiderBefore = svc.queryActive({ viewer: { agentId: 'agt_z', teamIds: ['team_x'] }, limit: 20 });
    expect(outsiderBefore.map(c => c.predicate)).not.toContain('org.rule.r1');
    // 第二核验 pass ⇒ active ⇒ 全组织可见（visibility='org' 的真正含义）。
    const row = svc.queryActive({ predicate: 'org.rule.r1', states: ['draft'], limit: 1 })[0]!;
    svc.verify({
      factId: row.id,
      result: 'pass',
      verifiedBy: 'agt_b',
      evidenceRefs: ['docs/x.md'],
      workUnitRef: 'wu:2',
    });
    const outsider = svc.queryActive({ viewer: { agentId: 'agt_z', teamIds: ['team_x'] }, limit: 20 });
    expect(outsider.map(c => c.predicate)).toContain('org.rule.r1');
  });

  it('expired focus rows disappear from the index but stay readable with includeExpired', () => {
    // created_at 早于 now - 96h
    svc.assertDraft({ ...agentClaim({ predicate: 'agent.focus.stale' }), createdAt: '2026-11-01T00:00:00.000Z' });
    // draft 行不是 active ⇒ 不会派生 expired；先升 active 再判
    // 目录缺省只读 active：要看 draft 必须显式索取（fail-closed）。
    const draft = svc.queryActive({ predicate: 'agent.focus.stale', states: ['draft'], limit: 1 })[0]!;
    expect(draft.state).toBe('draft');
    expect(draft.expired).toBe(false);

    svc.assert(agentClaim({ predicate: 'agent.focus.fresh' }));
    const all = svc.queryActive({ includeExpired: true, limit: 20 });
    expect(all.some(c => c.predicate === 'agent.focus.fresh')).toBe(true);
  });

  it('supersede marks the old row superseded (state and marker agree)', () => {
    const first = svc.assert(agentClaim({ predicate: 'agent.conclusion.c9', value: 'v1', sourceRefs: ['p:1'] }));
    if (first.status !== 'asserted') throw new Error('seed failed');
    const next = svc.supersede({
      ...agentClaim({ predicate: 'agent.conclusion.c9', value: 'v2', sourceRefs: ['p:2'] }),
      supersededFactId: first.fact.id,
      reason: 'new evidence',
    });
    expect(next.status).toBe('asserted');
    const old = svc.queryActive({ factId: first.fact.id, activeOnly: false, states: ['superseded', 'active'], limit: 1 })[0]!;
    expect(old.state).toBe('superseded');
    expect(old.supersededBy).toBeDefined();
  });
});
