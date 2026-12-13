/**
 * D1 主体 · observations 降 draft（AC2③）—— 真实 SQLite，L2。
 *
 * 「观察 = draft fact」的可执行语义：
 *   · `assertDraft` 是唯一能写 draft 的方法（写不了 active）；
 *   · 默认 `queryActive`（fail-closed：states=['active']）过滤掉 draft；
 *   · 显式 `states:['active','draft']` 才看得见 —— 「转正 = 写成 active fact」是唯一路径。
 *
 * 判据：把 `queryActive` 的默认真改成「不限状态」，本文件第一断言必红。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openSqlite, closeSqlite } from '@markus/storage';
import { SqliteFactService, type FactDb } from '../src/fact-service.js';

let tempDir: string;
let db: FactDb;
let svc: SqliteFactService;
const NOW = '2026-12-11T01:00:00.000Z';
const AGENT = 'agt_obs';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-obs-draft-'));
  db = openSqlite(join(tempDir, 't.db')) as unknown as FactDb;
  svc = new SqliteFactService(db, { now: () => NOW });
});
afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

/** 一条观察 = agent.focus.obs-<id> 的 draft 行。 */
function addObservation(id: string, text: string) {
  return svc.assertDraft({
    subjectKind: 'agent',
    subjectId: AGENT,
    predicate: `agent.focus.obs-${id}`,
    value: text,
    workUnitRef: 'task:tsk_obs:r1',
    assertedBy: AGENT,
    sourceRefs: [`observation:${id}`],
  });
}

describe('AC2③ observations 默认查询不含 draft', () => {
  it('assertDraft 落 draft；默认 queryActive 看不到，显式 states 才看得到', () => {
    const res = addObservation('1', 'saw a flaky test under concurrency');
    expect(res.status).toBe('asserted');

    // 默认口径（仅 active）—— draft 观察不出现
    const byDefault = svc.queryActive({
      subjectKind: 'agent',
      subjectId: AGENT,
      predicatePrefix: 'agent.focus.',
    });
    expect(byDefault.some((r) => r.predicate === 'agent.focus.obs-1')).toBe(false);
    expect(byDefault.length).toBe(0);

    // 显式索取 draft 才看得见（唯一的「草稿可见」入口）
    const withDraft = svc.queryActive({
      subjectKind: 'agent',
      subjectId: AGENT,
      predicatePrefix: 'agent.focus.',
      states: ['active', 'draft'],
    });
    expect(withDraft.some((r) => r.predicate === 'agent.focus.obs-1')).toBe(true);
  });

  it('assertDraft 只写得出 draft，写不出 active ——「转正 = 写成 fact」是唯一路径', () => {
    const res = addObservation('2', 'candidate conclusion, not yet a fact');
    expect(res.status).toBe('asserted');
    if (res.status !== 'asserted') return;
    expect(res.fact.state).toBe('draft');

    // 默认（active 口径）为空：草稿不会被当成结论
    expect(
      svc.queryActive({ subjectKind: 'agent', subjectId: AGENT, predicatePrefix: 'agent.focus.' }).length,
    ).toBe(0);
  });
});
