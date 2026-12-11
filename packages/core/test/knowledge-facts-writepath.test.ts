/**
 * D1 主体 · 第五轮返工 a/b 的验收用例。
 *
 * a) 写路径：`memory_update` / `_preamble` / 删除 落 facts 行；knowledge.md 只是投影。
 * b) 迁移：未迁移 agent 的装配不得覆盖 md（P0：接线首回合清空 19 个 agent 的 knowledge.md）。
 *
 * 事实源用内存 fake（端口级 L2 夹具），真实 SQLite 形状由 org-manager 侧覆盖。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/store.js';
import { createKnowledgeViewProvider, refreshKnowledgeView } from '../src/memory/knowledge-refresh.js';
import { knowledgePath } from '../src/memory/taxonomy.js';
import {
  KNOWLEDGE_MIGRATION_MARKER,
  KNOWLEDGE_PREAMBLE_PREDICATE,
  type KnowledgeFactsWriter,
} from '../src/memory/knowledge-facts.js';

interface Row {
  id: string;
  subjectKind: string;
  subjectId: string;
  predicate: string;
  value: unknown;
  createdAt: string;
  sourceRefs: string[];
  supersededBy?: string;
  deletedAt?: string;
}

class FakeFacts implements KnowledgeFactsWriter {
  rows: Row[] = [];
  private seq = 0;

  private nextId(): string {
    this.seq += 1;
    return `f${String(this.seq).padStart(4, '0')}`;
  }

  queryActive(query: {
    subjectKind?: string;
    subjectId?: string;
    predicate?: string;
    predicatePrefix?: string;
    states?: string[];
    limit?: number;
  }) {
    return this.rows
      .filter(r => !r.supersededBy && !r.deletedAt)
      .filter(r => query.subjectId === undefined || r.subjectId === query.subjectId)
      .filter(r => query.predicate === undefined || r.predicate === query.predicate)
      .filter(r => query.predicatePrefix === undefined || r.predicate.startsWith(query.predicatePrefix))
      .map(r => ({
        id: r.id,
        predicate: r.predicate,
        value: r.value,
        createdAt: r.createdAt,
        sourceRefs: r.sourceRefs,
      }));
  }

  assert(input: {
    subjectKind: string;
    subjectId: string;
    predicate: string;
    value: unknown;
    workUnitRef: string;
    assertedBy: string;
    sourceRefs: string[];
  }) {
    if (input.sourceRefs.length === 0) return { status: 'rejected', message: 'evidence required' };
    const row: Row = {
      id: this.nextId(),
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      predicate: input.predicate,
      value: input.value,
      createdAt: new Date(1700000000000 + this.seq * 1000).toISOString(),
      sourceRefs: input.sourceRefs,
    };
    this.rows.push(row);
    return { status: 'asserted', fact: { id: row.id } };
  }

  supersede(input: {
    subjectKind: string;
    subjectId: string;
    predicate: string;
    value: unknown;
    workUnitRef: string;
    assertedBy: string;
    sourceRefs: string[];
    supersededFactId: string;
    reason: string;
  }) {
    const old = this.rows.find(r => r.id === input.supersededFactId);
    if (!old) return { status: 'rejected', message: 'not_found' };
    if (old.supersededBy) return { status: 'rejected', message: 'already_superseded' };
    const row: Row = {
      id: this.nextId(),
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      predicate: input.predicate,
      value: input.value,
      createdAt: new Date(1700000000000 + this.seq * 1000).toISOString(),
      sourceRefs: input.sourceRefs,
    };
    old.supersededBy = row.id;
    this.rows.push(row);
    return { status: 'asserted', fact: { id: row.id } };
  }

  // C 缺陷：删除 = 墓碑事件（不插新行、不改正文），与真实 SqliteFactService.retract 同语义。
  retract(input: { factId: string; reason: string }) {
    const row = this.rows.find(r => r.id === input.factId);
    if (!row) return { status: 'rejected', message: 'not_found' };
    if (row.supersededBy) return { status: 'rejected', message: 'already_superseded' };
    if (row.deletedAt) return { status: 'rejected', message: 'already_deleted' };
    row.deletedAt = new Date(1700000000000 + this.seq * 1000 + 500).toISOString();
    return { status: 'asserted', fact: { id: row.id } };
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'markus-knowledge-facts-'));
}

function mdBytes(dataDir: string): number {
  const file = knowledgePath(dataDir);
  return existsSync(file) ? Buffer.byteLength(readFileSync(file, 'utf8'), 'utf8') : 0;
}

describe('D1 返工 b — 未迁移 agent 的装配不得覆盖 knowledge.md（P0）', () => {
  it('未迁移时 provider 返回磁盘原文，且调用前后 md 字节完全相同', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir); // 构造会 ensureKnowledgeFile（默认横幅）
    const file = knowledgePath(dataDir);
    writeFileSync(file, '# Knowledge\n\n> 这条只存在于磁盘，迁移前不得被 facts 渲染覆盖。\n\n## 证据与读数纪律\n\n- 存量条目\n', 'utf8');
    const before = readFileSync(file, 'utf8');
    const bytesBefore = mdBytes(dataDir);

    const facts = new FakeFacts(); // 空的 facts：一旦渲染就会把 md 清空
    const provider = createKnowledgeViewProvider({ facts, subjectId: 'agt_x', dataDir });
    const injected = provider();

    expect(reads(store)).toBeDefined();
    expect(existsSync(join(dataDir, KNOWLEDGE_MIGRATION_MARKER))).toBe(false);
    expect(provider()).toBe(before);
    expect(injected).toContain('存量条目');
    expect(mdBytes(dataDir)).toBe(bytesBefore);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

function reads(_store: MemoryStore): boolean {
  return true;
}

describe('D1 返工 a — knowledge.md 的写路径是 facts 行', () => {
  it('addLongTermMemory 落 agent.procedure.<slug> facts 行，md 只是投影', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });

    const migrated = store.migrateKnowledgeToFacts();
    expect(migrated.ok).toBe(true);
    expect(existsSync(join(dataDir, KNOWLEDGE_MIGRATION_MARKER))).toBe(true);

    const res = store.addLongTermMemory('procedures', '先 tsc -b，再跑测试。');
    expect(res.ok).toBe(true);

    const row = facts.rows.find(r => r.predicate === 'agent.procedure.procedures');
    expect(row).toBeDefined();
    expect(row!.value).toBe('先 tsc -b，再跑测试。');

    const md = readFileSync(knowledgePath(dataDir), 'utf8');
    expect(md).toContain('## procedures');
    expect(md).toContain('先 tsc -b，再跑测试。');
    expect(store.getLongTermSection('procedures')).toBe('先 tsc -b，再跑测试。');
  });

  it('同内容重复写不产生历史行（幂等），改内容走 supersede 而不是第二写者', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });
    store.migrateKnowledgeToFacts();

    store.addLongTermMemory('procedures', 'v1');
    const afterFirst = facts.rows.length;
    store.addLongTermMemory('procedures', 'v1');
    expect(facts.rows.length).toBe(afterFirst);

    store.addLongTermMemory('procedures', 'v2');
    const superseded = facts.rows.filter(r => r.supersededBy).length;
    expect(superseded).toBe(1);
    expect(store.getLongTermSection('procedures')).toBe('v2');
  });

  it('_preamble 落 agent.procedure.__preamble，渲染不出现 ## __preamble', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });
    store.migrateKnowledgeToFacts();

    expect(store.setLongTermPreamble('我只信数据。').ok).toBe(true);
    expect(facts.rows.some(r => r.predicate === KNOWLEDGE_PREAMBLE_PREDICATE)).toBe(true);

    const md = readFileSync(knowledgePath(dataDir), 'utf8');
    expect(md).toContain('我只信数据。');
    expect(md).not.toContain('## __preamble');
  });

  it('删除段 = 墓碑事件（deletedAt）：facts 留历史行，md 不再出现该段', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });
    store.migrateKnowledgeToFacts();

    store.addLongTermMemory('decisions', '旧结论');
    expect(readFileSync(knowledgePath(dataDir), 'utf8')).toContain('旧结论');

    const removed = store.removeLongTermSection('decisions');
    expect(removed.ok).toBe(true);
    expect(removed.removedChars).toBe('旧结论'.length);
    expect(readFileSync(knowledgePath(dataDir), 'utf8')).not.toContain('旧结论');
    // C 缺陷后：删除是**墓碑事件**（in-place 标 deletedAt），不插空正文新行 ⇒ 行数仍 1。
    // append-only：行还在（历史可查），value 没被改成空串。
    expect(facts.rows.length).toBe(1);
    expect(facts.rows[0].deletedAt).toBeTruthy();
    expect(facts.rows[0].value).toBe('旧结论');
  });

  it('工具写入 → provider 刷新 → 注入含新段；再刷 changed=false（幂等）', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });
    store.migrateKnowledgeToFacts();
    store.addLongTermMemory('procedures', '每次改完先 tsc -b。');

    const provider = createKnowledgeViewProvider({ facts, subjectId: 'agt_x', dataDir });
    expect(provider()).toContain('每次改完先 tsc -b。');

    const first = refreshKnowledgeView(facts, { subjectId: 'agt_x', filePath: knowledgePath(dataDir) });
    const second = refreshKnowledgeView(facts, { subjectId: 'agt_x', filePath: knowledgePath(dataDir) });
    expect(first.content).toContain('每次改完先 tsc -b。');
    expect(second.changed).toBe(false);
  });
});

describe('D1 返工 b — 存量 md → facts 一次性导入', () => {
  it('段与原始标题都保留，readings 给出前后字节与段数', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const file = knowledgePath(dataDir);
    writeFileSync(
      file,
      '# Knowledge\n\n> 老横幅\n\n## procedures\n\n先 tsc 再测。\n\n## 定价与计费原则\n\n按调用量计费。\n',
      'utf8',
    );
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });

    const readings = store.migrateKnowledgeToFacts();
    expect(readings.ok).toBe(true);
    expect(readings.alreadyMigrated).toBe(false);
    expect(readings.importedSections).toBe(2);
    expect(readings.mdBytesBefore).toBeGreaterThan(0);
    expect(readings.mdBytesAfter).toBeGreaterThan(0);

    // 中文标题逐字保留（不是 slug 化后的 `定价与计费原则` 谓词尾段也行，但标题本身不能丢字）
    const md = readFileSync(file, 'utf8');
    expect(md).toContain('## 定价与计费原则');
    expect(md).toContain('按调用量计费。');
    expect(store.getLongTermSection('定价与计费原则')).toBe('按调用量计费。');

    // 第二次幂等：不再导入，字节不变
    const bytes = mdBytes(dataDir);
    const again = store.migrateKnowledgeToFacts();
    expect(again.alreadyMigrated).toBe(true);
    expect(mdBytes(dataDir)).toBe(bytes);
  });

  it('两个标题归一到同一 slug 时不得静默丢正文（slug 碰撞 + 后缀）', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const file = knowledgePath(dataDir);
    // `Wave 2 起跑` 与 `Wave 2 起跑！` 的 slug 相同（标点/标点后缀被抹平）——
    // 迁移若直接盖写，后一段 supersede 前一段，前一段正文就死了。
    writeFileSync(
      file,
      '# Knowledge\n\n## Wave 2 起跑\n\n第一段正文\n\n## Wave 2 起跑！\n\n第二段正文\n',
      'utf8',
    );
    const facts = new FakeFacts();
    store.setKnowledgeFacts({ facts, subjectId: 'agt_x' });

    const readings = store.migrateKnowledgeToFacts();
    expect(readings.ok).toBe(true);
    expect(readings.importedSections).toBe(2);

    const md = readFileSync(file, 'utf8');
    expect(md).toContain('第一段正文');
    expect(md).toContain('第二段正文');
  });

  it('导入失败（写口拒绝）时不写 marker、不动 md', () => {
    const dataDir = tempDir();
    const store = new MemoryStore(dataDir);
    const file = knowledgePath(dataDir);
    writeFileSync(file, '# Knowledge\n\n## procedures\n\n正文\n', 'utf8');
    const before = readFileSync(file, 'utf8');

    const rejecting: KnowledgeFactsWriter = {
      queryActive: () => [],
      assert: () => ({ status: 'rejected', message: 'boom' }),
      supersede: () => ({ status: 'rejected', message: 'boom' }),
      retract: () => ({ status: 'rejected', message: 'boom' }),
    };
    store.setKnowledgeFacts({ facts: rejecting, subjectId: 'agt_x' });

    const readings = store.migrateKnowledgeToFacts();
    expect(readings.ok).toBe(false);
    expect(readings.failures.length).toBeGreaterThan(0);
    expect(existsSync(join(dataDir, KNOWLEDGE_MIGRATION_MARKER))).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(before);

    rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('D1 第六轮 · marker 已落但 facts 丢失时不得覆盖唯一副本（fail-closed 铁条）', () => {
  it('marker 已落但 facts 为空 ⇒ 不覆盖既有正文（facts 丢失不自愈时保住唯一副本）', () => {
    const dataDir = tempDir();
    const file = knowledgePath(dataDir);
    // 磁盘上有存量正文（facts 曾迁移过一次，DB 后来丢失/重置）
    writeFileSync(file, '# Knowledge\n\n## procedures\n\n存量正文XYZ\n', 'utf8');
    // marker 已落（曾经迁移成功）—— 迁移会 early-return，不会自愈
    writeFileSync(
      join(dataDir, KNOWLEDGE_MIGRATION_MARKER),
      JSON.stringify({ at: '2026-12-11T00:00:00.000Z' }),
      'utf8',
    );
    // facts 现在是空的（DB 还原 / facts 行被清）
    const facts = new FakeFacts();

    // provider（生产注入路径）在 marker 已落时会走 refreshKnowledgeView
    const provider = createKnowledgeViewProvider({ facts, subjectId: 'agt_x', dataDir });
    const after = provider();

    // 注入仍给原正文（不是被清空后的空视图）
    expect(after.includes('存量正文XYZ')).toBe(true);
    // 磁盘未被清空（唯一副本保住）
    expect(readFileSync(file, 'utf8')).toContain('存量正文XYZ');
    // 再调一次仍不变（幂等：拒绝覆盖后不写盘）
    expect(provider()).toContain('存量正文XYZ');

    rmSync(dataDir, { recursive: true, force: true });
  });

  it('对照：facts 有段 ⇒ 正常覆盖（不变量不误伤正常刷新）', () => {
    const dataDir = tempDir();
    const file = knowledgePath(dataDir);
    writeFileSync(file, '# Knowledge\n\n## procedures\n\n旧正文（手改/过期）\n', 'utf8');
    writeFileSync(join(dataDir, KNOWLEDGE_MIGRATION_MARKER), '{}', 'utf8');

    const facts = new FakeFacts();
    facts.assert({
      subjectKind: 'agent',
      subjectId: 'agt_x',
      predicate: 'agent.procedure.procedures',
      value: '新正文来自 facts',
      workUnitRef: 'w',
      assertedBy: 'agt_x',
      sourceRefs: ['manual:knowledge.md'],
    });

    const provider = createKnowledgeViewProvider({ facts, subjectId: 'agt_x', dataDir });
    const out = provider();

    expect(out).toContain('新正文来自 facts');
    expect(readFileSync(file, 'utf8')).toContain('新正文来自 facts');
    expect(readFileSync(file, 'utf8')).not.toContain('旧正文（手改/过期）');

    rmSync(dataDir, { recursive: true, force: true });
  });
});
