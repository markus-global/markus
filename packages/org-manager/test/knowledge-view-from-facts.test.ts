/**
 * D1 主体 · knowledge.md 是 facts 的派生视图（AC2① / AC2②）
 *
 * 锁两件在真实 SQLite（L2，不用夹具冒充）上能跑的可执行语义：
 *   ① 直接改 facts → 重新渲染，视图更新；
 *   ② 手改 md 不被当成事实源 —— 下次刷新把文件覆盖成 facts 真值，且刷新幂等。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { SqliteFactService, type FactDb } from '../src/fact-service.js';
import {
  buildKnowledgeViewFromFacts,
  KNOWLEDGE_VIEW_BANNER,
  KNOWLEDGE_VIEW_BANNERS,
  parseKnowledgeMd,
} from '../src/claims/knowledge-view.js';
import { refreshKnowledgeView } from '../src/claims/knowledge-refresh.js';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;
let knowledgePath: string;

const NOW = '2026-12-11T01:00:00.000Z';
const AGENT = 'agt_kview';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-kview-'));
  db = openSqlite(join(tempDir, 't.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
  knowledgePath = join(tempDir, 'knowledge.md');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function assertProcedure(slug: string, body: string): void {
  const res = svc.assert({
    subjectKind: 'agent',
    subjectId: AGENT,
    predicate: `agent.procedure.${slug}`,
    value: body,
    workUnitRef: 'task:tsk_ddcf9062:r1',
    assertedBy: AGENT,
    sourceRefs: [`manual:knowledge.md#${slug}`],
  });
  expect(res.status).toBe('asserted');
}

describe('AC2① 直接改 facts → 重新渲染后视图更新', () => {
  it('新断言一条 procedure，渲染出的 md 立即包含它；再断言第二条，视图随之变化', () => {
    assertProcedure('procedures', 'run tsc -b before vitest, workspace tests import dist.');
    const first = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(first).toContain('run tsc -b before vitest, workspace tests import dist.');
    expect(first).toContain(KNOWLEDGE_VIEW_BANNER);

    // 直接改 facts：再断言一条不同的 procedure，重渲染即见
    assertProcedure('lessons', 'fixtures pretending to be real data is an incident.');
    const second = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(second).toContain('fixtures pretending to be real data is an incident.');
    expect(second).toContain('run tsc -b before vitest, workspace tests import dist.');
    expect(second).not.toBe(first);
  });
});

describe('AC2② 手改 md 不被当成事实源（下次渲染覆盖）', () => {
  it('手写垃圾进文件，refreshKnowledgeView 覆盖为 facts 真值，且重复刷新幂等', () => {
    assertProcedure('procedures', 'from facts, not from disk.');

    // 模拟“手改”：文件里写入 facts 里没有的内容
    writeFileSync(
      knowledgePath,
      '# Knowledge\n\n## procedures\n\nHAND-EDITED GARBAGE, NOT A FACT.\n',
      'utf8',
    );
    expect(readFileSync(knowledgePath, 'utf8')).toContain('HAND-EDITED GARBAGE');

    const result = refreshKnowledgeView(svc, { subjectId: AGENT, filePath: knowledgePath });
    expect(result.changed).toBe(true);

    const onDisk = readFileSync(knowledgePath, 'utf8');
    expect(onDisk).not.toContain('HAND-EDITED GARBAGE'); // 手改被盖掉
    expect(onDisk).toBe(result.content); // 磁盘 == facts 派生
    expect(onDisk).toContain('from facts, not from disk.');
    expect(onDisk).toContain(KNOWLEDGE_VIEW_BANNER);

    // 内容已一致 → 不再改写（幂等，不丢信息）
    const again = refreshKnowledgeView(svc, { subjectId: AGENT, filePath: knowledgePath });
    expect(again.changed).toBe(false);
    expect(again.content).toBe(result.content);
  });

  it('facts 派生的结果与「读文件再解析」是两条路：手改文件不会被渲染采用', () => {
    assertProcedure('procedures', 'canonical body');
    writeFileSync(knowledgePath, '# Knowledge\n\n## procedures\n\nhand edit\n', 'utf8');

    const handParsed = parseKnowledgeMd(readFileSync(knowledgePath, 'utf8'));
    expect(handParsed.sections.find((s) => s.name === 'procedures')?.body.trim()).toBe('hand edit');

    const derived = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(derived).toContain('canonical body');
    expect(derived).not.toContain('hand edit');
  });
});

describe('locale (issue #598): banner follows the explicit lang', () => {
  it('en default vs zh: Chinese only when zh is asked for', () => {
    assertProcedure('procedures', 'canonical body');
    const en = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(en).toContain(KNOWLEDGE_VIEW_BANNER);
    expect(KNOWLEDGE_VIEW_BANNER).toBe(KNOWLEDGE_VIEW_BANNERS.en);
    expect(en.split('\n').slice(0, 3).join('\n')).not.toMatch(/[\u4e00-\u9fff]/);

    const zh = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT, lang: 'zh' });
    expect(zh).toContain(KNOWLEDGE_VIEW_BANNERS.zh);
    expect(zh).toContain('本文件由 facts 派生');
  });
});
