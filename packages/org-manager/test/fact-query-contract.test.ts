/**
 * T9b ① ② ③ · 读口契约（真实 SQLite + 真实策略表）
 *
 * 本文件锁的是**读口形状**，不是实现细节：
 *   ① `orderBy` 三值：predicate_asc / created_at_desc / created_at_asc ——
 *      「最老优先」只能是 SQL 序（LIMIT 在 SQL 里，本地重排拿到的是字母序前 N）；
 *   ② `excludeSubject`：排除在同一条 WHERE 里，正确性不依赖窗口常数 L；
 *   ③ 过滤型参数 fail-closed：limit / states[] / injections[] / orderBy / viewer /
 *      excludeSubject 的非法值一律抛错，且文案里列出允许值（模型可照它改调用）。
 *
 * 判据：把 normalizeFactQuery 里的任一校验删掉、或把 excludeSubject 改成
 * 「多取一条再内存丢弃」，对应断言必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { SqliteFactService, InvalidFactQueryError, type FactDb } from '../src/fact-service.js';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;
/** 可控时钟：created_at 必须可比，否则「最老优先」的断言只能靠运气。 */
let clock = '2026-11-15T12:00:00.000Z';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-query-'));
  db = openSqlite(join(tempDir, 'test.db')) as unknown as FactDb;
  clock = '2026-11-15T12:00:00.000Z';
  svc = new SqliteFactService(db, { now: () => clock });
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function assertAgent(predicate: string, at: string, subjectId = 'agt_a'): string {
  clock = at;
  const res = svc.assert({
    subjectKind: 'agent',
    subjectId,
    predicate,
    value: `value of ${predicate}`,
    workUnitRef: 'wu:1',
    assertedBy: subjectId, // agent.procedure.* 是 owner-agent 族：只能写关于自己的
    sourceRefs: [],
  });
  if (res.status !== 'asserted') throw new Error(`seed failed: ${JSON.stringify(res)}`);
  return res.fact.id;
}

describe('① orderBy 三值：顺序是冻结字面量，不是实现自证', () => {
  beforeEach(() => {
    // 三个谓词的时间序与字典序**相反**：只有真正按 SQL 排序才不会把两者混淆。
    assertAgent('agent.procedure.p_b', '2026-11-15T10:00:00.000Z');
    assertAgent('agent.procedure.p_a', '2026-11-15T11:00:00.000Z');
    assertAgent('agent.procedure.p_c', '2026-11-15T12:00:00.000Z');
  });

  const predicates = (rows: Array<{ predicate: string }>) => rows.map(r => r.predicate);

  it('predicate_asc（缺省）= 字典序，三级时间差不起作用', () => {
    expect(predicates(svc.queryActive({ limit: 10 }))).toEqual([
      'agent.procedure.p_a',
      'agent.procedure.p_b',
      'agent.procedure.p_c',
    ]);
    expect(predicates(svc.queryActive({ limit: 10, orderBy: 'predicate_asc' }))).toEqual([
      'agent.procedure.p_a',
      'agent.procedure.p_b',
      'agent.procedure.p_c',
    ]);
  });

  it('created_at_asc = 最老优先（顺序 ≠ 字典序，这一条就是「目录最老优先」的判据）', () => {
    expect(predicates(svc.queryActive({ limit: 10, orderBy: 'created_at_asc' }))).toEqual([
      'agent.procedure.p_b',
      'agent.procedure.p_a',
      'agent.procedure.p_c',
    ]);
  });

  it('created_at_desc = 最近优先（顺序 ≠ 字典序）', () => {
    expect(predicates(svc.queryActive({ limit: 10, orderBy: 'created_at_desc' }))).toEqual([
      'agent.procedure.p_c',
      'agent.procedure.p_a',
      'agent.procedure.p_b',
    ]);
  });

  it('未知 orderBy 抛错，文案列出三个允许值（不静默落回字典序）', () => {
    expect(() => svc.queryActive({ orderBy: 'random' as never })).toThrow(InvalidFactQueryError);
    expect(() => svc.queryActive({ orderBy: 'random' as never })).toThrow(
      /orderBy must be one of predicate_asc\|created_at_desc\|created_at_asc/,
    );
  });
});

describe('② excludeSubject：排除在 WHERE 里，不靠窗口常数 L', () => {
  it('合法排除恰好取到 L 条非该主体的行（先取 L 再内存丢弃的实现会返回 0 条）', () => {
    // 4 条 agt_a 的行在字典序里排在最前；L=2。
    assertAgent('agent.procedure.a1', '2026-11-15T10:00:00.000Z');
    assertAgent('agent.procedure.a2', '2026-11-15T10:01:00.000Z');
    assertAgent('agent.procedure.a3', '2026-11-15T10:02:00.000Z');
    assertAgent('agent.procedure.a4', '2026-11-15T10:03:00.000Z');
    assertAgent('agent.procedure.b1', '2026-11-15T10:04:00.000Z', 'agt_b');
    assertAgent('agent.procedure.b2', '2026-11-15T10:05:00.000Z', 'agt_b');

    const rows = svc.queryActive({
      limit: 2,
      excludeSubject: { kind: 'agent', id: 'agt_a' },
    });
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.subjectId !== 'agt_a')).toBe(true);
    expect(rows.map(r => r.predicate)).toEqual(['agent.procedure.b1', 'agent.procedure.b2']);
  });

  it('三种非法 excludeSubject 抛错（未知 kind / 空 id / 纯空白 id）', () => {
    expect(() => svc.queryActive({ excludeSubject: { kind: 'nope' as never, id: 'x' } })).toThrow(
      /excludeSubject.kind must be one of task\|requirement\|agent\|deliverable\|work_unit\|team\|org/,
    );
    expect(() => svc.queryActive({ excludeSubject: { kind: 'agent', id: '' } })).toThrow(
      /excludeSubject.id must be non-empty/,
    );
    expect(() => svc.queryActive({ excludeSubject: { kind: 'agent', id: '   ' } })).toThrow(
      /excludeSubject.id must be non-empty/,
    );
  });
});

describe('③ 过滤型参数 fail-closed：非法值一律抛错，绝不静默宽化', () => {
  it('limit ∈ {0,-1,1.5,1001} 抛错；{1,1000,undefined} 通过', () => {
    assertAgent('agent.procedure.only', '2026-11-15T10:00:00.000Z');
    for (const bad of [0, -1, 1.5, 1001]) {
      expect(() => svc.queryActive({ limit: bad }), `limit=${bad}`).toThrow(InvalidFactQueryError);
    }
    expect(svc.queryActive({ limit: 1 })).toHaveLength(1);
    expect(svc.queryActive({ limit: 1000 })).toHaveLength(1);
    expect(svc.queryActive({})).toHaveLength(1); // 缺省 = 200
    // 文案必须给出可执行的范围，否则模型只能猜
    expect(() => svc.queryActive({ limit: 0 })).toThrow(/limit must be an integer between 1 and 1000/);
  });

  it('states: [] / injections: [] 抛错（空数组不是「不过滤」）', () => {
    expect(() => svc.queryActive({ states: [] })).toThrow(/states must be a non-empty array of draft\|active\|superseded\|expired/);
    expect(() => svc.queryActive({ injections: [] })).toThrow(/injections must be a non-empty array of index\|pull\|prereq\|audit_only/);
  });

  it('states / injections 里的非法枚举值抛错（不是「忽略未知项」）', () => {
    expect(() => svc.queryActive({ states: ['active', 'bogus' as never] })).toThrow(/states may only contain/);
    expect(() => svc.queryActive({ injections: ['archive' as never] })).toThrow(/injections may only contain/);
  });

  it('viewer.agentId 空 / teamIds 含空串 抛错（空 viewer = 不筛可见性 = 全都要）', () => {
    assertAgent('agent.procedure.mine', '2026-11-15T10:00:00.000Z');
    expect(() => svc.queryActive({ viewer: { agentId: '', teamIds: [] } })).toThrow(
      /viewer\.agentId must be non-empty/,
    );
    expect(() => svc.queryActive({ viewer: { agentId: 'agt_a', teamIds: [''] } })).toThrow(
      /viewer\.teamIds must not contain empty strings/,
    );
    // 合法 viewer 仍工作
    expect(svc.queryActive({ viewer: { agentId: 'agt_a', teamIds: [] } })).toHaveLength(1);
    expect(svc.queryActive({ viewer: { agentId: 'agt_other', teamIds: [] } })).toHaveLength(0);
  });

  it('数据级断言：created_at 必须全部可解析（排序依赖它的可比性）', () => {
    assertAgent('agent.procedure.t1', '2026-11-15T10:00:00.000Z');
    const row = db
      .prepare("SELECT COUNT(*) AS c FROM facts WHERE created_at IS NULL OR julianday(created_at) IS NULL")
      .get() as { c: number };
    expect(Number(row.c)).toBe(0);
  });
});
