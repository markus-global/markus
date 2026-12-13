/**
 * T10b — 记忆读路径切 claims：**单读口 + provenance + 反向不变量**（L1）。
 *
 * 三条契约（卡面验收 L1）：
 *  (a) 注入源单一 + provenance：每条记忆结果都能追溯到来源
 *      （`curated` 策展段 / `observation` 观察 / `claims` 结论表行），
 *      且提示词里记忆只有一个预算源（`[CLAIMS:]` ≤20 行 / 1200 字符，T10 已落）。
 *  (b) 反向不变量：向观察池写入 N 条 `type='fact'` 条目后，常规回合 prompt
 *      **不含其中任何一条**；挂 claims 读源后 `readMemory()` 也一个都不返回。
 *  (c) 遗留池（未接 claims 的部署）行为不变，但同样带 provenance。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { RoleTemplate } from '@markus/shared';
import { MemoryStore } from '../src/memory/store.js';
import { ContextEngine } from '../src/context-engine.js';
import {
  ClaimsMemoryReadSource,
  contentOfFact,
  provenanceOfPredicate,
  rankByText,
  toReadEntry,
} from '../src/memory/read-source.js';
import type { FactQuery, FactRecord, FactService } from '../src/facts/fact-service.js';
import type { MemoryEntry } from '../src/memory/types.js';

const MOCK_ROLE: RoleTemplate = {
  id: 't10b-role',
  name: 'T10b Role',
  description: 'role for the memory read-source contract',
  category: 'engineering',
  systemPrompt: 'You are a helpful engineering assistant.',
  defaultSkills: ['file_read_write'],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [{ name: 'Safety', description: 'Be safe', rules: ['No secrets'] }],
  builtIn: false,
};

let tempDir: string;
beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'markus-t10b-')); });
afterEach(() => { rmSync(tempDir, { recursive: true, force: true }); });

/** 端口桩：记录 query（断言用），按 `states` 如实过滤（把「默认方向」做成可测行为）。 */
function makeFactsStub(rows: FactRecord[]): { facts: FactService; calls: FactQuery[] } {
  const calls: FactQuery[] = [];
  const facts: FactService = {
    assert: () => { throw new Error('read-only stub'); },
    supersede: () => { throw new Error('read-only stub'); },
    retract: () => { throw new Error('read-only stub'); },
    verify: () => { throw new Error('read-only stub'); },
    queryActive: (q: FactQuery) => {
      calls.push(q);
      const states = q.states ?? ['active'];
      return rows.filter((r) => states.includes((r.state ?? 'active') as 'active' | 'draft'));
    },
  };
  return { facts, calls };
}

function fact(over: Partial<FactRecord> & { id: string; predicate: string }): FactRecord {
  return {
    subjectKind: 'agent',
    subjectId: 'agt_self',
    value: `content of ${over.id}`,
    workUnitRef: 'wu',
    assertedBy: 'agt_self',
    sourceRefs: [],
    confidence: 1,
    createdAt: '2026-12-10T00:00:00.000Z',
    state: 'active',
    ...over,
  } as FactRecord;
}

describe('provenance —— 来源是数据字段，不是 id 前缀猜测', () => {
  it('谓词 → 来源的映射是闭集且唯一', () => {
    expect(provenanceOfPredicate('agent.focus.obs-1')).toBe('observation');
    expect(provenanceOfPredicate('agent.procedure.procedures')).toBe('curated');
    expect(provenanceOfPredicate('agent.conclusion.lesson_1')).toBe('curated');
    expect(provenanceOfPredicate('team.lesson')).toBe('claims');
    expect(provenanceOfPredicate('task.completion_evidence')).toBe('claims');
  });
});

describe('ClaimsMemoryReadSource —— 唯一读源（结论表）', () => {
  it('查询形状：agent 主体 + 缺省 states=[active]（fail-closed）+ created_at_desc + viewer', () => {
    const { facts, calls } = makeFactsStub([fact({ id: 'fact_a', predicate: 'agent.conclusion.a' })]);
    const source = new ClaimsMemoryReadSource({
      facts,
      agentId: 'agt_self',
      viewer: () => ({ agentId: 'agt_self', teamIds: [] }),
    });
    const out = source.read({});
    expect(out).toHaveLength(1);
    expect(out[0]!.provenance).toBe('curated');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      subjectKind: 'agent',
      subjectId: 'agt_self',
      predicatePrefix: 'agent.',
      states: ['active'],
      orderBy: 'created_at_desc',
    });
    expect(calls[0]!.viewer).toEqual({ agentId: 'agt_self', teamIds: [] });
  });

  it('draft 不默认出现；显式 states 才出现（观察 = draft 行）', () => {
    const { facts } = makeFactsStub([
      fact({ id: 'fact_live', predicate: 'agent.conclusion.live' }),
      fact({ id: 'fact_obs', predicate: 'agent.focus.obs-1', state: 'draft' }),
    ]);
    const source = new ClaimsMemoryReadSource({
      facts, agentId: 'agt_self', viewer: () => ({ agentId: 'agt_self', teamIds: [] }),
    });
    expect(source.read({}).map((e) => e.id)).toEqual(['fact_live']);
    const withDrafts = source.read({ states: ['active', 'draft'] });
    expect(withDrafts.map((e) => e.id).sort()).toEqual(['fact_live', 'fact_obs']);
    expect(withDrafts.find((e) => e.id === 'fact_obs')!.provenance).toBe('observation');
  });

  it('没有 viewer 就抛错（可见性参数不可选：漏传 = 能读全组织 private）', () => {
    const { facts } = makeFactsStub([]);
    const source = new ClaimsMemoryReadSource({
      facts, agentId: 'agt_self', viewer: () => ({ agentId: '', teamIds: [] }),
    });
    expect(() => source.read({})).toThrow(/viewer\.agentId/);
  });

  it('content 是 value 的读法：字符串原样、结构化稳定 JSON', () => {
    expect(contentOfFact(fact({ id: 'f1', predicate: 'agent.conclusion.x', value: 'plain text' })))
      .toBe('plain text');
    expect(contentOfFact(fact({ id: 'f2', predicate: 'agent.conclusion.x', value: { b: 1, a: 2 } })))
      .toBe('{"b":1,"a":2}');
  });
});

describe('(b) 反向不变量 —— 观察池写 N 条 type=fact 后，常规回合 prompt 不含其中任何一条', () => {
  const N = 5;
  function seedPool(store: MemoryStore): MemoryEntry[] {
    const written: MemoryEntry[] = [];
    for (let i = 0; i < N; i += 1) {
      const entry: MemoryEntry = {
        id: `obs_rev_${i}`,
        timestamp: new Date(Date.UTC(2026, 11, 10, i)).toISOString(),
        type: 'fact', // 旧读口 `getEntries('fact')` 正是按这个 type 把观察塞进 prompt
        content: `REVERSE-INVARIANT-OBSERVATION-${i} a raw note that must never be injected`,
      };
      written.push(entry);
      expect(store.addEntry(entry).ok).toBe(true);
    }
    return written;
  }

  it('挂 claims 读源后：readMemory() 一条观察都看不见（单读口切源）', () => {
    const store = new MemoryStore(tempDir);
    const written = seedPool(store);
    const { facts } = makeFactsStub([fact({ id: 'fact_curated', predicate: 'agent.conclusion.k1', value: 'distilled knowledge' })]);
    store.setReadSource(new ClaimsMemoryReadSource({
      facts, agentId: 'agt_ctx', viewer: () => ({ agentId: 'agt_ctx', teamIds: [] }),
    }));
    expect(store.getReadSourceKind()).toBe('claims');
    const all = store.readMemory({ text: '', limit: 50 });
    const keyword = store.readMemory({ text: 'REVERSE-INVARIANT-OBSERVATION', limit: 50 });
    for (const entry of written) {
      expect(all.some((e) => e.id === entry.id)).toBe(false);
      expect(keyword.some((e) => e.id === entry.id)).toBe(false);
      expect(keyword.some((e) => e.content.includes(entry.content))).toBe(false);
    }
    expect(all.map((e) => e.id)).toEqual(['fact_curated']);
    expect(all[0]!.provenance).toBe('curated');
  });

  it('常规回合 prompt 不含观察正文，也不再有 `## Relevant Memories` 常驻块', async () => {
    const store = new MemoryStore(tempDir);
    const written = seedPool(store);
    store.setReadSource(new ClaimsMemoryReadSource({
      facts: makeFactsStub([]).facts,
      agentId: 'agt_ctx',
      viewer: () => ({ agentId: 'agt_ctx', teamIds: [] }),
    }));
    const engine = new ContextEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory: store,
      currentQuery: 'what do you know?',
    });
    for (const entry of written) {
      expect(result.text).not.toContain(entry.content);
    }
    expect(result.text).not.toContain('## Relevant Memories');
  });

  it('遗留池分支：观察可见但 provenance 标为 observation（行为不变、来源变可读）', () => {
    const store = new MemoryStore(tempDir);
    const written = seedPool(store);
    expect(store.getReadSourceKind()).toBe('legacy-observations');
    const rows = store.readMemory({ text: 'REVERSE-INVARIANT-OBSERVATION', limit: 10 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.provenance === 'observation')).toBe(true);
    expect(rows[0]!.id).toMatch(/^obs_rev_/);
    expect(written.some((w) => w.id === rows[0]!.id)).toBe(true);
  });
});

// ─── tsk_6f1f9d A 腿：读契约的三值形状（单一归一点 + 可测实参） ─────────────
describe('toReadEntry —— 空串时间归一到 null（唯一归一点）', () => {
  it('curated 形状条目 timestamp: "" ⇒ null；非 claims 行 state 恒 null', () => {
    const entry = {
      id: 'curated_x',
      timestamp: '',
      type: 'note' as const,
      content: '## section',
    } as unknown as MemoryEntry;
    const row = toReadEntry(entry, 'curated');
    expect(row.timestamp).toBeNull();
    expect(row.state).toBeNull();
  });

  it('真实时间逐字保留，不被归一改写（非 Z 偏移带上）', () => {
    const entry = {
      id: 'obs1',
      timestamp: '2026-01-02T11:04:05+08:00',
      type: 'note' as const,
      content: 'x',
    } as unknown as MemoryEntry;
    expect(toReadEntry(entry, 'observation').timestamp).toBe('2026-01-02T11:04:05+08:00');
  });
});

describe('ClaimsMemoryReadSource.read —— states 实参可测 + state 映射', () => {
  it('states 原样下传端口（断言实参，不靠返回值倒推）', () => {
    const { facts, calls } = makeFactsStub([]);
    const source = new ClaimsMemoryReadSource({
      facts,
      agentId: 'agt_self',
      viewer: () => ({ agentId: 'agt_self', teamIds: [] }),
    });
    source.read({ limit: 50, states: ['active', 'draft'] });
    expect(calls).toHaveLength(1);
    // 端口 limit 恒为 CLAIMS_MEMORY_READ_WINDOW（读窗口，不是调用方 limit）——
    // 调用方 limit 只作用于 rankClaimsRows 的裁剪。这里只锁 states 实参。
    expect(calls[0]).toMatchObject({ states: ['active', 'draft'] });
  });

  it('claims 行 state 进读契约（active / draft 都可见）', () => {
    const { facts } = makeFactsStub([
      fact({ id: 'f_active', predicate: 'agent.focus.a', state: 'active' }),
      fact({ id: 'f_draft', predicate: 'agent.focus.b', state: 'draft' }),
    ]);
    const source = new ClaimsMemoryReadSource({
      facts,
      agentId: 'agt_self',
      viewer: () => ({ agentId: 'agt_self', teamIds: [] }),
    });
    const rows = source.read({ limit: 10, states: ['active', 'draft'] });
    expect(rows.map((r) => r.state).sort()).toEqual(['active', 'draft']);
  });
});

describe('rankByText —— null 时间不炸排序（兜底只在比较内部）', () => {
  it('混合 null 与字符串时间：不抛 TypeError，且 null 不被 String(null) 变成 "null"', () => {
    const rows = [
      { id: 'a', content: 'alpha topic', timestamp: '2026-01-01T00:00:00Z' },
      { id: 'b', content: 'beta topic', timestamp: null },
    ];
    expect(() => rankByText(rows, undefined, 10)).not.toThrow();
    const ranked = rankByText(rows, 'alpha', 10);
    expect(ranked[0]!.id).toBe('a');
    expect(ranked.every((r) => r.timestamp === null || typeof r.timestamp === 'string')).toBe(true);
  });
});
