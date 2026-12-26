/**
 * C9-A · `SqliteFactService` —— 唯一写者的业务不变量（真实 SQLite）
 *
 * 本文件锁的是**拒绝路径**：五条拒绝各一条用例，且每条都断言具体 code。
 * 判据：把 `validate()` 里对应的那段判断删掉，对应用例必红（删校验 = 测试红，
 * 不是靠人记得）。
 *
 * 另外锁两件容易退化的语义：
 *   · supersede 一次调用完成「断言新 + 标记旧」，旧行 value 不被改写（历史可解释）；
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

const NOW = '2026-11-15T01:00:00.000Z';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-facts-svc-'));
  db = openSqlite(join(tempDir, 'test.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function input(over: Partial<FactAssertInput> = {}): FactAssertInput {
  return {
    subjectKind: 'task',
    subjectId: 'tsk_a1',
    predicate: 'task.completion_evidence',
    value: { summary: 'facts layer landed', evidence_refs: ['dlv_1'] },
    workUnitRef: 'task:tsk_a1:r1',
    assertedBy: 'agt_worker',
    sourceRefs: ['dlv_1'],
    ...over,
  };
}

describe('assert — the happy path', () => {
  it('writes one row carrying identity, evidence and the exact value', () => {
    const res = svc.assert(input());
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    expect(res.fact.workUnitRef).toBe('task:tsk_a1:r1');
    expect(res.fact.assertedBy).toBe('agt_worker');
    expect(res.fact.sourceRefs).toEqual(['dlv_1']);
    expect(res.fact.createdAt).toBe(NOW);
    expect(res.fact.value).toEqual({ summary: 'facts layer landed', evidence_refs: ['dlv_1'] });
    expect(res.fact.supersededBy).toBeUndefined();

    const rows = db.prepare('SELECT COUNT(*) c FROM facts').get() as { c: number };
    expect(rows.c).toBe(1);
  });
});

describe('assert — rejection paths (delete the check ⇒ this goes red)', () => {
  it('1. unknown predicate: actionable, lists the nearest legal names', () => {
    const res = svc.assert(input({ predicate: 'task.completion_evidence_v2' }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('unknown_predicate');
    expect(res.allowed).toContain('task.completion_evidence');
    expect(res.message).toMatch(/closed set/);
  });

  it('2. schema violation: names the failing path', () => {
    const res = svc.assert(input({ value: { summary: 'x' } }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
    expect(res.path).toBe('/evidence_refs');
  });

  it('3. missing provenance: empty work_unit_ref', () => {
    const res = svc.assert(input({ workUnitRef: '   ' }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('missing_provenance');
    expect(res.message).toMatch(/WorkUnit/);
    expect(db.prepare('SELECT COUNT(*) c FROM facts').get()).toEqual({ c: 0 });
  });

  it('3b. missing provenance: no source refs at all', () => {
    const res = svc.assert(input({ sourceRefs: [] }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('missing_provenance');
  });

  it('4. self-verification is forbidden (producer ≠ confirmer)', () => {
    const res = svc.assert(
      input({ verification: { result: 'pass', verified_by: 'agt_worker' } }),
    );
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('self_verification_forbidden');
  });

  it('4b. verification by a different agent is accepted and stored', () => {
    const res = svc.assert(
      input({ verification: { result: 'pass', verified_by: 'agt_verifier', evidence_refs: ['c1'] } }),
    );
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    expect(res.fact.verification?.verified_by).toBe('agt_verifier');
  });

  it('5. must_supersede: an active row for the same subject+predicate is never overwritten', () => {
    const first = svc.assert(input());
    expect(first.status).toBe('asserted');
    const second = svc.assert(input({ value: { summary: 'other', evidence_refs: ['dlv_2'] } }));
    expect(second.status).toBe('rejected');
    if (second.status !== 'rejected') return;
    expect(second.code).toBe('must_supersede');
    if (first.status === 'asserted') expect(second.existingFactId).toBe(first.fact.id);
    // The old conclusion is untouched — superseding is a separate decision.
    const row = db.prepare('SELECT value_json, superseded_by FROM facts').get() as {
      value_json: string;
      superseded_by: string | null;
    };
    expect(JSON.parse(row.value_json).summary).toBe('facts layer landed');
    expect(row.superseded_by).toBeNull();
  });

  it('rejects a predicate asserted about the wrong subject kind', () => {
    const res = svc.assert(input({ subjectKind: 'agent' }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('invalid_subject');
  });
});

describe('supersede — one call, history preserved', () => {
  it('asserts the new fact and marks the old one in a single call', () => {
    const first = svc.assert(input());
    expect(first.status).toBe('asserted');
    if (first.status !== 'asserted') return;

    const res = svc.supersede({
      ...input({ value: { summary: 'newer evidence', evidence_refs: ['dlv_9'] } }),
      supersededFactId: first.fact.id,
      reason: 'new evidence contradicts the earlier conclusion',
    });
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;

    // 被取代的行状态是 superseded：读口缺省只读 active，这里显式要历史。
    const old = svc.queryActive({ factId: first.fact.id, activeOnly: false, states: ['superseded', 'active'] })[0];
    expect(old.supersededBy).toBe(res.fact.id);
    expect(old.supersededAt).toBe(NOW);
    expect((old.value as { summary: string }).summary).toBe('facts layer landed');

    const active = svc.queryActive({ subjectKind: 'task', subjectId: 'tsk_a1', states: ['active', 'draft'] });
    expect(active).toHaveLength(1);
    expect((active[0].value as { summary: string }).summary).toBe('newer evidence');
  });

  it('rejects an unknown id', () => {
    const res = svc.supersede({ ...input(), supersededFactId: 'fact_nope', reason: 'x' });
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('not_found');
  });

  it('rejects superseding an already-superseded row, naming the active one', () => {
    const first = svc.assert(input());
    if (first.status !== 'asserted') throw new Error('setup failed');
    const second = svc.supersede({
      ...input({ value: { summary: 'b', evidence_refs: ['dlv_2'] } }),
      supersededFactId: first.fact.id,
      reason: 'r1',
    });
    if (second.status !== 'asserted') throw new Error('setup failed');

    const third = svc.supersede({
      ...input({ value: { summary: 'c', evidence_refs: ['dlv_3'] } }),
      supersededFactId: first.fact.id,
      reason: 'r2',
    });
    expect(third.status).toBe('rejected');
    if (third.status !== 'rejected') return;
    expect(third.code).toBe('must_supersede');
    expect(third.existingFactId).toBe(second.fact.id);
  });

  // DEF-2（2026-12-26 真机事故）：supersede 一个**已墓碑化**的行时，旧行本就不在
  // ux_facts_active 索引内，新行 INSERT 撞的是同 triple 的**另一条 active 行**，
  // 报裸的 "UNIQUE constraint failed"。守卫必须在此拒绝并指认当前行。
  it('rejects superseding a deleted (tombstoned) row, naming the current one', () => {
    const first = svc.assert(input());
    if (first.status !== 'asserted') throw new Error('setup failed');
    const retracted = svc.retract({ factId: first.fact.id, reason: 'pipeline replaced it' });
    expect(retracted.status).toBe('asserted');
    // 取代行已就位 —— triple 重新被一条 active 行占用。
    const second = svc.assert(input({ value: { summary: 'replacement', evidence_refs: ['dlv_8'] } }));
    if (second.status !== 'asserted') throw new Error('setup failed');

    const res = svc.supersede({ ...input(), supersededFactId: first.fact.id, reason: 'r' });
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('not_found');
    expect(res.existingFactId).toBe(second.fact.id);
    expect(res.message).toContain('deleted');
  });

  it('rejects a supersede that changes the subject or predicate (that is a new fact)', () => {
    const first = svc.assert(input());
    if (first.status !== 'asserted') throw new Error('setup failed');
    const res = svc.supersede({
      ...input({
        predicate: 'work.defect_class',
        value: { class: 'R1', instances: [] },
        // team 可见性必须说清 scope（否则可见范围退化成全组织，validate 拒绝）。
        scopeKind: 'team',
        scopeId: 'team_x',
      }),
      supersededFactId: first.fact.id,
      reason: 'r',
    });
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('invalid_subject');
  });

  it('rejects an empty reason (history must stay explainable)', () => {
    const first = svc.assert(input());
    if (first.status !== 'asserted') throw new Error('setup failed');
    const res = svc.supersede({
      ...input({ value: { summary: 'b', evidence_refs: ['dlv_2'] } }),
      supersededFactId: first.fact.id,
      reason: '   ',
    });
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
  });

  it('leaves no half-done supersede behind when the new value is invalid', () => {
    const first = svc.assert(input());
    if (first.status !== 'asserted') throw new Error('setup failed');
    const res = svc.supersede({
      ...input({ value: { summary: 'b' } }),
      supersededFactId: first.fact.id,
      reason: 'r',
    });
    expect(res.status).toBe('rejected');
    const still = svc.queryActive({ subjectKind: 'task', subjectId: 'tsk_a1', states: ['active', 'draft'] });
    expect(still).toHaveLength(1);
    expect(still[0].id).toBe(first.fact.id);
    expect(still[0].supersededBy).toBeUndefined();
  });
});

describe('queryActive — exact matching only', () => {
  beforeEach(() => {
    svc.assert(input());
    svc.assert(
      input({
        predicate: 'work.defect_class',
        value: { class: 'R1', instances: ['two writers'] },
        scopeKind: 'team',
        scopeId: 'team_x',
      }),
    );
    svc.assert(
      input({
        subjectKind: 'requirement',
        subjectId: 'req_1',
        predicate: 'requirement.acceptance_met',
        value: { criteria_id: 'AC1', met: true },
      }),
    );
  });

  it('filters by subject, predicate and predicate prefix', () => {
    // 夹具行是 draft（task.* / requirement.* 族需第二核验）：读口缺省只给 active，
    // 所以这里显式要回 draft —— 本用例测的是匹配，不是状态默认。
    const drafts = ['active', 'draft'];
    expect(svc.queryActive({ subjectKind: 'task', subjectId: 'tsk_a1', states: drafts })).toHaveLength(2);
    expect(svc.queryActive({ predicate: 'work.defect_class', states: drafts })).toHaveLength(1);
    expect(svc.queryActive({ predicatePrefix: 'task.', states: drafts })).toHaveLength(1);
    expect(svc.queryActive({ subjectKind: 'requirement', states: drafts })).toHaveLength(1);
  });

  it('does not do fuzzy matching: a partial predicate name matches nothing', () => {
    expect(svc.queryActive({ predicate: 'completion', states: ['active', 'draft'] })).toHaveLength(0);
  });

  it('respects the limit', () => {
    expect(svc.queryActive({ subjectKind: 'task', states: ['active', 'draft'], limit: 1 })).toHaveLength(1);
  });
});

// ─── 写侧核验归属（T-8e7a）：verified_at 只能由写者打戳 ─────────────────────
//
// 判据：把 insert() 里的 `verified_at: forcedAt ?? this.now()` 换成原样落库，
// 或把 validate() 里对内联 verification 的白名单/证据检查删掉，下面必红。
// 这一组锁的是「同一列只有一个时钟来源」和「无 pointer 的 pass 进不来」。
describe('inline verification — writer owns verified_at (T-8e7a)', () => {
  const base = {
    result: 'pass' as const,
    verified_by: 'agt_verifier',
    evidence_refs: ['c1'],
  };

  function factsCount(): number {
    return (db.prepare('SELECT COUNT(*) c FROM facts').get() as { c: number }).c;
  }

  it('rejects a caller-supplied verified_at (path /verification/verified_at), writes nothing', () => {
    const res = svc.assert(
      input({
        verification: { ...base, verified_at: '2020-01-01T00:00:00.000Z' },
      }),
    );
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
    expect(res.path).toBe('/verification/verified_at');
    expect(res.message).toMatch(/clock|写者|verified_at/);
    expect(factsCount()).toBe(0);
  });

  it('rejects a caller-supplied work_unit_ref (verifier turn is unknowable at assert time), writes nothing', () => {
    const res = svc.assert(
      input({
        verification: { ...base, work_unit_ref: 'task:other:r9' },
      }),
    );
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
    expect(res.path).toBe('/verification/work_unit_ref');
    expect(factsCount()).toBe(0);
  });

  it('rejects unknown keys (whitelist is result|verified_by|evidence_refs)', () => {
    const res = svc.assert(
      input({
        verification: { ...base, verifier_note: 'looks good' } as unknown as never,
      }),
    );
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
    expect(res.path).toBe('/verification/verifier_note');
    expect(factsCount()).toBe(0);
  });

  it('rejects an inline verdict with no pointer (evidence_refs empty) — no "pass without a pointer"', () => {
    // 红的时候（T9 tip）：行被建成且 state=active —— 绕过第二核验要求。
    const res = svc.assert(input({ verification: { ...base, evidence_refs: [] } }));
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
    expect(res.path).toBe('/verification/evidence_refs');
    expect(factsCount()).toBe(0);
  });

  it('rejects an inline verdict whose result is not pass|fail', () => {
    const res = svc.assert(
      input({ verification: { ...base, result: 'maybe' } as unknown as never }),
    );
    expect(res.status).toBe('rejected');
    if (res.status !== 'rejected') return;
    expect(res.code).toBe('schema_violation');
    expect(res.path).toBe('/verification/result');
    expect(factsCount()).toBe(0);
  });

  it('accepts exactly {result, verified_by, evidence_refs}: verified_at ∈ [t0,t1] on the real clock, work_unit_ref absent', () => {
    // 用真实时钟的实例：要断言的是「写者打戳且落在本次调用的时间窗内」，固定 NOW 测不出来。
    const realSvc = new SqliteFactService(db);
    const t0 = new Date().toISOString();
    const res = realSvc.assert(input({ verification: { ...base } }));
    const t1 = new Date().toISOString();
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    const v = res.fact.verification;
    expect(v).toBeDefined();
    expect(v?.result).toBe('pass');
    expect(v?.verified_by).toBe('agt_verifier');
    expect(v?.evidence_refs).toEqual(['c1']);
    // 写者打戳：ISO 且落在 [t0,t1] 闭区间。
    expect(typeof v?.verified_at).toBe('string');
    expect(Date.parse(v!.verified_at!)).not.toBeNaN();
    expect(v!.verified_at! >= t0).toBe(true);
    expect(v!.verified_at! <= t1).toBe(true);
    // verifier 的回合在 assert 那一刻不可知 —— 诚实留空，不用 row 的回合顶替。
    expect(v?.work_unit_ref).toBeUndefined();
    // 落库的那一列也必须是打戳后的值，不是内存里补的。
    const row = db.prepare('SELECT verification_json, work_unit_ref, state FROM facts').get() as {
      verification_json: string;
      work_unit_ref: string;
      state: string;
    };
    const stored = JSON.parse(row.verification_json);
    expect(stored.verified_at).toBe(v?.verified_at);
    expect(stored.work_unit_ref).toBeUndefined();
    expect(row.work_unit_ref).toBe('task:tsk_a1:r1'); // row 级 provenance 不受影响
    expect(row.state).toBe('active'); // 已带独立核验的行直接 active（既有语义）
  });

  it('verify() path is unchanged: stamps its own clock and keeps the verifier turn', () => {
    // 真实时钟：断言打戳落在本次调用窗口内（固定 NOW 的夹具测不出时钟语义）。
    const realSvc = new SqliteFactService(db);
    const asserted = realSvc.assert(input());
    expect(asserted.status).toBe('asserted');
    if (asserted.status !== 'asserted') return;
    const t0 = new Date().toISOString();
    const verified = realSvc.verify({
      factId: asserted.fact.id,
      result: 'pass',
      verifiedBy: 'agt_reviewer',
      evidenceRefs: ['c1'],
      workUnitRef: 'task:tsk_a1:review',
    });
    const t1 = new Date().toISOString();
    expect(verified.status).toBe('asserted');
    if (verified.status !== 'asserted') return;
    expect(verified.fact.verification?.work_unit_ref).toBe('task:tsk_a1:review');
    expect(verified.fact.verification?.verified_at! >= t0).toBe(true);
    expect(verified.fact.verification?.verified_at! <= t1).toBe(true);
    expect(verified.fact.state).toBe('active'); // draft → active 提升仍在 verify() 里
  });
});



