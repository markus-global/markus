/**
 * AC2①② — knowledge.md 是 facts 的**派生视图**，不是事实源（D1 返工项 2）。
 *
 * 上一轮被打回的原因：验收只在函数级直调 `refreshKnowledgeView`，生产路径上没有任何
 * 调用者，于是「手改 md 会被覆盖」这条判据在真实回合里**不成立**。
 *
 * 本测试走生产路径：
 *   `createKnowledgeViewProvider`（agent-manager 装配的同一个函数）
 *   → `ContextEngine.setKnowledgeViewProvider`
 *   → `ContextEngine.buildSystemPrompt`（真实 prompt 装配）
 * 断言：
 *   (1) 改 facts ⇒ 注入内容与磁盘 md 同时变（注入读的是渲染结果，不是磁盘自由文本）；
 *   (2) 手改 md ⇒ 下一次装配把它盖回 facts 渲染（文件不是事实源）；
 *   (3) 未装配 provider ⇒ 回退磁盘副本（遗留部署行为不变）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { RoleTemplate } from '@markus/shared';
import { MemoryStore } from '../src/memory/store.js';
import { ContextEngine } from '../src/context-engine.js';
import { createKnowledgeViewProvider } from '../src/memory/knowledge-refresh.js';
import { KNOWLEDGE_MIGRATION_MARKER } from '../src/memory/knowledge-facts.js';
import { knowledgePath } from '../src/memory/taxonomy.js';
import type { FactQuery, FactRecord, FactService } from '../src/facts/fact-service.js';

const MOCK_ROLE: RoleTemplate = {
  id: 'd1-view-role',
  name: 'D1 View Role',
  description: 'role for the knowledge view production-path contract',
  category: 'engineering',
  systemPrompt: 'You are a helpful engineering assistant.',
  defaultSkills: ['file_read_write'],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [{ name: 'Safety', description: 'Be safe', rules: ['No secrets'] }],
  builtIn: false,
};

const AGENT_ID = 'agt_view';

/**
 * 夹具只补一条**生产前提**，未弱化任何断言：装配点 `applyFactsCapability` 每次都会先跑
 * `store.migrateKnowledgeToFacts()`，marker 落盘后派生视图才允许覆盖 md（返工 b 的 P0 门禁）。
 * 未迁移的 agent 由 `knowledge-facts-writepath.test.ts` 单独断言「md 字节不变」。
 */
function markMigrated(): void {
  writeFileSync(join(tempDir, KNOWLEDGE_MIGRATION_MARKER), JSON.stringify({ at: '2026-12-11T00:00:00.000Z' }), 'utf8');
}

let tempDir: string;
beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-d1-view-'));
});
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function fact(id: string, predicate: string, value: string, state: 'active' | 'draft' = 'active'): FactRecord {
  return {
    id,
    subjectKind: 'agent',
    subjectId: AGENT_ID,
    predicate,
    value,
    workUnitRef: 'wu',
    assertedBy: AGENT_ID,
    sourceRefs: [],
    confidence: 1,
    createdAt: '2026-12-11T00:00:00.000Z',
    state,
  } as FactRecord;
}

/** facts 端口桩：按 `states` 如实过滤（渲染器会显式要 active+draft）。 */
function makeFacts(rows: FactRecord[]): FactService {
  return {
    assert: () => {
      throw new Error('read-only stub');
    },
    supersede: () => {
      throw new Error('read-only stub');
    },
    retract: () => {
      throw new Error('read-only stub');
    },
    verify: () => {
      throw new Error('read-only stub');
    },
    queryActive: (q: FactQuery) => {
      const states = q.states ?? ['active'];
      return rows.filter(
        (r) =>
          (r.subjectKind ?? 'agent') === (q.subjectKind ?? 'agent') &&
          (r.subjectId ?? '') === (q.subjectId ?? '') &&
          (!q.predicatePrefix || r.predicate.startsWith(q.predicatePrefix)) &&
          states.includes((r.state ?? 'active') as 'active' | 'draft'),
      );
    },
  };
}

/**
 * 真实装配入口。`## Your Knowledge` 属于 **volatile 尾部**（不进 system 缓存前缀，
 * 见 context-engine 的 MEMORY / KNOWLEDGE 段），所以断言看 `volatile`，不看 `text`。
 */
async function assemble(engine: ContextEngine, store: MemoryStore): Promise<string> {
  const result = await engine.buildSystemPrompt({
    agentId: AGENT_ID,
    agentName: 'View Agent',
    role: MOCK_ROLE,
    memory: store,
    currentQuery: 'what do you know?',
  });
  return result.volatile ?? '';
}

describe('AC2①② 生产路径：注入读 facts 视图，手改 md 会被覆盖', () => {
  it('改 facts ⇒ 注入内容与磁盘 md 同步变化（同一份渲染结果）', async () => {
    const rows: FactRecord[] = [fact('f_alpha', 'agent.conclusion.alpha', 'FACT-D1-ALPHA')];
    const facts = makeFacts(rows);
    const store = new MemoryStore(tempDir);
    markMigrated();
    const engine = new ContextEngine();
    engine.setKnowledgeViewProvider(
      createKnowledgeViewProvider({ facts, subjectId: AGENT_ID, dataDir: tempDir }),
    );

    const first = await assemble(engine, store);
    expect(first).toContain('FACT-D1-ALPHA');
    expect(readFileSync(knowledgePath(tempDir), 'utf8')).toContain('FACT-D1-ALPHA');

    rows.push(fact('f_beta', 'agent.conclusion.beta', 'FACT-D1-BETA'));
    const second = await assemble(engine, store);
    expect(second).toContain('FACT-D1-BETA');
    expect(readFileSync(knowledgePath(tempDir), 'utf8')).toContain('FACT-D1-BETA');
  });

  it('手改 md ⇒ 下一次装配被 facts 渲染覆盖（文件不是事实源）', async () => {
    const facts = makeFacts([fact('f_alpha', 'agent.conclusion.alpha', 'FACT-D1-ALPHA')]);
    const store = new MemoryStore(tempDir);
    markMigrated();
    const engine = new ContextEngine();
    engine.setKnowledgeViewProvider(
      createKnowledgeViewProvider({ facts, subjectId: AGENT_ID, dataDir: tempDir }),
    );

    await assemble(engine, store);
    writeFileSync(
      knowledgePath(tempDir),
      '# Knowledge\n\n## procedures\n\n- HAND-EDITED-RAW-TEXT 手改的 md 不是事实源\n',
      'utf8',
    );

    const after = await assemble(engine, store);
    expect(after).not.toContain('HAND-EDITED-RAW-TEXT');
    expect(after).toContain('FACT-D1-ALPHA');
    expect(readFileSync(knowledgePath(tempDir), 'utf8')).not.toContain('HAND-EDITED-RAW-TEXT');
  });

  it('draft 行也在视图里（观察不因未晋升而从知识视图消失）', async () => {
    const facts = makeFacts([
      fact('f_active', 'agent.conclusion.live', 'FACT-D1-LIVE'),
      fact('f_draft', 'agent.procedure.scratch', 'FACT-D1-DRAFT', 'draft'),
    ]);
    const store = new MemoryStore(tempDir);
    markMigrated();
    const engine = new ContextEngine();
    engine.setKnowledgeViewProvider(
      createKnowledgeViewProvider({ facts, subjectId: AGENT_ID, dataDir: tempDir }),
    );
    const text = await assemble(engine, store);
    expect(text).toContain('FACT-D1-LIVE');
    expect(text).toContain('FACT-D1-DRAFT');
  });

  it('未装配 provider ⇒ 回退磁盘副本（遗留部署行为不变）', async () => {
    const store = new MemoryStore(tempDir);
    writeFileSync(knowledgePath(tempDir), '# Knowledge\n\n## procedures\n\n- ON-DISK-LEGACY-TEXT\n', 'utf8');
    const engine = new ContextEngine();
    const text = await assemble(engine, store);
    expect(text).toContain('ON-DISK-LEGACY-TEXT');
  });
});
