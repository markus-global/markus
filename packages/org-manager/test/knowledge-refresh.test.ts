/**
 * D1 主体 · knowledge.md 是 facts 的派生视图（AC2① / AC2②）—— 真实 SQLite，L2。
 *
 * 锁两件事：
 *   ① 直接改 facts -> 重新渲染，视图（渲染出的 md 文本）随之更新；
 *   ② knowledge.md 手改内容不被当成事实源：渲染只读 facts，`refreshKnowledgeView`
 *      下次落盘即把文件覆盖回 facts 真值。
 *
 * 判据：把 `buildKnowledgeViewFromFacts` 改成读文件而非 facts，本文件必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { SqliteFactService, type FactDb } from '../src/fact-service.js';
import {
  buildKnowledgeViewFromFacts,
  buildKnowledgeViewPreamble,
  KNOWLEDGE_VIEW_BANNER,
  KNOWLEDGE_VIEW_BANNERS,
} from '../src/claims/knowledge-view.js';
import { refreshKnowledgeView } from '../src/claims/knowledge-refresh.js';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;
const NOW = '2026-12-11T01:00:00.000Z';
const AGENT = 'agt_view';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-kview-'));
  db = openSqlite(join(tempDir, 't.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
});
afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

/** 断言一条 knowledge 段（agent.procedure / agent.conclusion 都是字符串正文）。 */
function assertSection(predicate: string, body: string): void {
  const res = svc.assert({
    subjectKind: 'agent',
    subjectId: AGENT,
    predicate,
    value: body,
    workUnitRef: 'task:tsk_view:r1',
    assertedBy: AGENT,
    sourceRefs: ['manual:knowledge.md'],
  });
  expect(res.status).toBe('asserted');
}

describe('AC2① 直接改 facts -> 重新渲染后视图更新', () => {
  it('facts 里多一条段，渲染出的 md 就多一段；文件头是「派生、勿手改」', () => {
    assertSection('agent.procedure.procedures', 'run tsc -b before vitest.');

    const v1 = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(v1).toContain('## procedures');
    expect(v1).toContain('run tsc -b before vitest.');
    expect(v1).toContain(KNOWLEDGE_VIEW_BANNER);
    // 未断言的族不凭空出现
    expect(v1).not.toContain('## lessons-learned');

    // 直接改 facts（新增一条 conclusion 段）-> 再渲染，视图含新段
    assertSection('agent.conclusion.lessons-learned', '夹具冒充真实数据验证 = 事故。');
    const v2 = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(v2).toContain('## lessons-learned');
    expect(v2).toContain('夹具冒充真实数据验证 = 事故。');
    // v1 里没有的东西在 v2 里出现 => 渲染确实读了活 facts，不是缓存
    expect(v1).not.toContain('夹具冒充真实数据验证 = 事故。');

    // 自定义 preamble 生效（迁移场景保留原文件头）
    const noBanner = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT, preamble: '# Knowledge' });
    expect(noBanner.startsWith('# Knowledge')).toBe(true);
    expect(noBanner).not.toContain(KNOWLEDGE_VIEW_BANNER);
  });
});

describe('AC2② 手改 md 不被当成事实源（下次渲染覆盖）', () => {
  it('渲染只读 facts；refreshKnowledgeView 把被手改的文件覆盖回 facts 真值', () => {
    assertSection('agent.procedure.procedures', 'canonical body from facts.');

    // 默认响应头带派生横幅，提醒「勿手改」
    expect(buildKnowledgeViewPreamble()).toContain(KNOWLEDGE_VIEW_BANNER);

    // 模拟有人手改 knowledge.md，写入一段根本不存在于 facts 的内容
    const file = join(tempDir, 'knowledge.md');
    writeFileSync(file, '# Knowledge\n\n## procedures\n\nHAND-EDITED, NOT FROM FACTS.\n', 'utf8');

    // 渲染函数从不接收文件，因此输出永远来自 facts，不可能含手改内容
    expect(buildKnowledgeViewFromFacts(svc, { subjectId: AGENT })).not.toContain('HAND-EDITED');

    // 下一次刷新：覆盖手改，磁盘回到 facts 真值
    const r = refreshKnowledgeView(svc, { subjectId: AGENT, filePath: file });
    expect(r.changed).toBe(true);
    const onDisk = readFileSync(file, 'utf8');
    expect(onDisk).toContain('canonical body from facts.');
    expect(onDisk).not.toContain('HAND-EDITED');
    expect(onDisk).toContain(KNOWLEDGE_VIEW_BANNER);
    // 内容 = 纯函数输出，逐字节一致（落盘不掺入别的东西）
    expect(onDisk).toBe(buildKnowledgeViewFromFacts(svc, { subjectId: AGENT }));

    // 再刷新一次：内容未变 => changed=false（幂等，不重复写盘）
    expect(refreshKnowledgeView(svc, { subjectId: AGENT, filePath: file }).changed).toBe(false);
  });
});

describe('locale (issue #598): the derived view follows the resolved UI language', () => {
  it('default (no lang) is the English banner — file header carries no Chinese', () => {
    assertSection('agent.procedure.procedures', 'run tsc -b before vitest.');
    const md = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT });
    expect(md).toContain(KNOWLEDGE_VIEW_BANNER);
    expect(KNOWLEDGE_VIEW_BANNER).toBe(KNOWLEDGE_VIEW_BANNERS.en);
    expect(md.split('\n').slice(0, 3).join('\n')).not.toMatch(/[\u4e00-\u9fff]/);
    expect(buildKnowledgeViewPreamble()).toBe(`# Knowledge\n\n${KNOWLEDGE_VIEW_BANNERS.en}`);
  });

  it("lang: 'zh' keeps the Chinese banner (Chinese only when zh is selected)", () => {
    assertSection('agent.procedure.procedures', 'run tsc -b before vitest.');
    const md = buildKnowledgeViewFromFacts(svc, { subjectId: AGENT, lang: 'zh' });
    expect(md).toContain(KNOWLEDGE_VIEW_BANNERS.zh);
    expect(md).toContain('本文件由 facts 派生');
    expect(buildKnowledgeViewPreamble('zh')).toContain(KNOWLEDGE_VIEW_BANNERS.zh);
  });

  it('re-rendering an existing file switches its banner to the new locale', () => {
    assertSection('agent.procedure.procedures', 'canonical body.');
    const file = join(tempDir, 'knowledge.md');
    refreshKnowledgeView(svc, { subjectId: AGENT, filePath: file, lang: 'zh' });
    expect(readFileSync(file, 'utf8')).toContain(KNOWLEDGE_VIEW_BANNERS.zh);

    const switched = refreshKnowledgeView(svc, { subjectId: AGENT, filePath: file, lang: 'en' });
    expect(switched.changed).toBe(true);
    const onDisk = readFileSync(file, 'utf8');
    expect(onDisk).toContain(KNOWLEDGE_VIEW_BANNERS.en);
    expect(onDisk.split('\n').slice(0, 3).join('\n')).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
