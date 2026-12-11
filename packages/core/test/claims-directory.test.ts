/**
 * `[CLAIMS:]` 目录查询面（T10 item 1）的 L1 —— 纯函数，无需真 DB。
 *
 * 为什么单开这一份：T10 的这条不变量此前在 CI 里唯一的执行点只**数符号**
 * （`fact-query-read-surface.test.ts` 冻结 claims-directory.ts=2 次调用），
 * 真行为验证只有进程级 L2（脚本，当时没有执行点）。纯函数 ⇒ 这一份能直接被
 * 根 `npm run test` 收集，把「形状对不对」钉在单元层。
 */
import { describe, it, expect } from 'vitest';
import {
  buildClaimsDirectoryQueries,
  queryClaimsDirectory,
  type ClaimsViewer,
} from '../src/facts/claims-directory.js';
import type { FactQuery, FactRecord, FactService } from '../src/facts/fact-service.js';

const VIEWER: ClaimsViewer = { agentId: 'agt_dir', teamIds: ['team_a'] };

function row(id: string, subjectId = 'tsk_other'): FactRecord {
  return {
    id,
    subjectKind: 'task',
    subjectId,
    predicate: 'task.completion_evidence',
    value: { summary: id },
    workUnitRef: 'wu',
    assertedBy: 'agt_dir',
    sourceRefs: ['dlv_x'],
    confidence: 1,
    createdAt: '2026-12-10T00:00:00.000Z',
    state: 'active',
  } as FactRecord;
}

/** 端口桩：如实记录 query 并按窗口截断（把「窗口语义」做成可测行为）。 */
function makeFacts(pages: { t1?: FactRecord[]; t2?: FactRecord[] } = {}) {
  const calls: FactQuery[] = [];
  const facts: FactService = {
    assert: () => { throw new Error('read-only'); },
    supersede: () => { throw new Error('read-only'); },
    retract: () => { throw new Error('read-only'); },
    verify: () => { throw new Error('read-only'); },
    queryActive: (q: FactQuery) => {
      calls.push(q);
      const rows = q.subjectKind === 'task' ? (pages.t1 ?? []) : (pages.t2 ?? []);
      return rows.slice(0, q.limit ?? rows.length);
    },
  };
  return { facts, calls };
}

describe('[CLAIMS:] 查询形状（纯函数）', () => {
  it('有本回合 subject：T1 显式 states/injections/orderBy/viewer，T2 排除该主体', () => {
    const { first, rest } = buildClaimsDirectoryQueries({ taskId: 'tsk_1', viewer: VIEWER, window: 80 });
    expect(first).toEqual({
      subjectKind: 'task',
      subjectId: 'tsk_1',
      states: ['active'],
      injections: ['index'],
      orderBy: 'created_at_asc',
      limit: 80,
      viewer: VIEWER,
    });
    expect(rest.states).toEqual(['active']);
    expect(rest.injections).toEqual(['index']);
    expect(rest.orderBy).toBe('created_at_asc');
    expect(rest.limit).toBe(80);
    expect(rest.viewer).toBe(VIEWER);
    expect(rest.excludeSubject).toEqual({ kind: 'task', id: 'tsk_1' });
  });

  it('无任务时 `excludeSubject` **整个字段缺席**（不是 undefined 占位）', () => {
    const { first, rest } = buildClaimsDirectoryQueries({ viewer: VIEWER, window: 20 });
    expect(first).toBeUndefined();
    expect(rest).not.toHaveProperty('excludeSubject');
  });

  it('injections 是非空字面量（`[]` 在端口上等于「不过滤」，不能拿它表达意图）', () => {
    const { first, rest } = buildClaimsDirectoryQueries({ taskId: 'tsk_1', viewer: VIEWER, window: 40 });
    expect(first!.injections).toHaveLength(1);
    expect(rest.injections).toHaveLength(1);
    expect(rest.injections).not.toEqual([]);
  });

  it('窗口比块宽：两种查询的 limit 都等于 window（截断发生在合并后）', () => {
    const { first, rest } = buildClaimsDirectoryQueries({ taskId: 'tsk_1', viewer: VIEWER, window: 80 });
    expect(first!.limit).toBe(80);
    expect(rest.limit).toBe(80);
  });
});

describe('[CLAIMS:] 取数与合并', () => {
  it('T1 → T2 顺序保留、按 id 去重（同一行不得在 20 行预算里吃两行）', () => {
    const { facts } = makeFacts({
      t1: [row('fact_t1a', 'tsk_1'), row('fact_t1b', 'tsk_1')],
      t2: [row('fact_t1a', 'tsk_1'), row('fact_t2a')],
    });
    const out = queryClaimsDirectory(facts, { taskId: 'tsk_1', viewer: VIEWER, window: 80, maxRows: 20 });
    expect(out.rows.map((r) => r.id)).toEqual(['fact_t1a', 'fact_t1b', 'fact_t2a']);
    expect(out.truncated).toBe(false);
  });

  it('合并超块容量 ⇒ 截到 maxRows 且 truncated=true（页脚只在此时出现）', () => {
    const many = Array.from({ length: 25 }, (_, i) => row(`fact_${String(i).padStart(2, '0')}`));
    const { facts } = makeFacts({ t2: many });
    const out = queryClaimsDirectory(facts, { viewer: VIEWER, window: 80, maxRows: 20 });
    expect(out.rows).toHaveLength(20);
    expect(out.truncated).toBe(true);
  });

  it('窗口被行填满但未超块容量 ⇒ truncated=false（「窗口满」≠「块省略」）', () => {
    const many = Array.from({ length: 20 }, (_, i) => row(`fact_${String(i).padStart(2, '0')}`));
    const { facts } = makeFacts({ t2: many });
    const out = queryClaimsDirectory(facts, { viewer: VIEWER, window: 20, maxRows: 20 });
    expect(out.rows).toHaveLength(20);
    expect(out.truncated).toBe(false);
  });

  it('没有任务时只发一次查询（T1 不发），且 viewer 仍被注入', () => {
    const { facts, calls } = makeFacts({ t2: [row('fact_x')] });
    const out = queryClaimsDirectory(facts, { viewer: VIEWER, window: 20, maxRows: 20 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.viewer).toBe(VIEWER);
    expect(out.rows.map((r) => r.id)).toEqual(['fact_x']);
  });
});
