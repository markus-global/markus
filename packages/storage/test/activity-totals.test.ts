/**
 * T2 — 活动用量汇总必须走派生视图，且全仓只有一个派生定义。
 *
 * 事故背景（2026-12-10 实测，13GB 真实库只读窗口）：
 *   `agent_activities` 1017 行，原列 `total_tokens` **全 0、Σ=0**；
 *   而同期 `agent_activity_logs` 的 1000 条 `activity_end` 事件里躺着
 *   **1,205,375,203 tokens**。账本没坏，是读数绕过了派生视图
 *   （`ACTIVITY_DERIVED_COLS`），直接 `SUM(agent_activities.total_tokens)`——
 *   而那个原列自 C10-0E 起**零写者**（全仓 `UPDATE agent_activities SET …` = 0 处，
 *   写者只有 `appendActivityEnd`）。
 *
 * 所以这里锁三件事：
 *   1. 基础行只写 start 列 ⇒ 原列恒为 0（**这是设计，不是 bug**）；
 *   2. `windowTotals()` 读的是 end 事件派生值，与明细求和一致；
 *   3. `windowTotals()` 与 `queryActivities()` 逐行求和**必须相等**
 *      —— 两条读路径共享 `ACTIVITY_DERIVED_COLS`，不可能各说各话。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { openSqlite, closeSqlite, SqliteActivityRepo, SqliteMailboxRepo, SqliteDecisionRepo } from '../src/sqlite-storage.js';

let tempDir: string;
let db: DatabaseSync;
let repo: SqliteActivityRepo;

beforeEach(() => {
  closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-t2-totals-'));
  db = openSqlite(join(tempDir, 'data.db'));
  repo = new SqliteActivityRepo(db);
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

/** 起一条活动（只写 start 列，和 core 的 onStart 回调一模一样）。 */
function startActivity(id: string, startedAt: string, type = 'chat'): void {
  repo.insertActivity({
    id,
    agentId: 'agt_test',
    type,
    label: 'Human Chat',
    startedAt,
    workUnitRef: `wu_${id}`,
  });
}

function endActivity(id: string, totalTokens: number, totalTools = 0): void {
  repo.appendActivityEnd(id, {
    endedAt: '2026-12-10T00:05:00.000Z',
    totalTokens,
    totalTools,
    success: true,
    summary: 'done',
  });
}

const WINDOW = { since: '2026-12-10T00:00:00.000Z', until: '2026-12-11T00:00:00.000Z' };

/**
 * llmUsage 的窗口必须**相对当下**：它的行由 `insertActivityLog` 写入，
 * `created_at` 取真实 `now()`，不接注入时间。上面那个 `WINDOW` 是给显式
 * 时间戳用例的日历窗口——一旦当天跨过它的右端点，这些行就整体落在窗口外，
 * 断言会退化成「0 == 0」式的假红（2026-12-11 00:00Z 起实测：calls 期望 3 实得 0）。
 */
const NOW_WINDOW = {
  since: new Date(Date.now() - 3_600_000).toISOString(),
  until: new Date(Date.now() + 3_600_000).toISOString(),
};

describe('SqliteActivityRepo.windowTotals — 派生视图（T2）', () => {
  it('基础行的 total_tokens 原列恒为 0：这是设计，读数不得依赖它', () => {
    startActivity('act_1', '2026-12-10T00:01:00.000Z');
    endActivity('act_1', 5000, 3);

    // 原列：零写者 ⇒ 0。任何 SUM(agent_activities.total_tokens) 都会读出 0。
    const raw = db
      .prepare("SELECT COALESCE(SUM(total_tokens), 0) AS s FROM agent_activities")
      .get() as { s: number };
    expect(raw.s).toBe(0);

    // 派生视图：读 end 事件 ⇒ 5000。
    const totals = repo.windowTotals(WINDOW);
    expect(totals.activities).toBe(1);
    expect(totals.ended).toBe(1);
    expect(totals.notClosed).toBe(0);
    expect(totals.totalTokens).toBe(5000);
    expect(totals.totalTools).toBe(3);
    expect(totals.withTokens).toBe(1);
  });

  it('同一活动的多条 activity_end 取最新一条（seq DESC 语义）', () => {
    startActivity('act_2', '2026-12-10T00:02:00.000Z');
    endActivity('act_2', 1000);
    endActivity('act_2', 4000); // 更正
    const totals = repo.windowTotals(WINDOW);
    expect(totals.totalTokens).toBe(4000);
    expect(totals.activities).toBe(1);
  });

  it('未收口的活动只计 notClosed，不计入 ended（不得把"没结束"读成"还在跑"）', () => {
    startActivity('act_open', '2026-12-10T00:03:00.000Z', 'task');
    startActivity('act_done', '2026-12-10T00:04:00.000Z', 'task');
    endActivity('act_done', 7);

    const totals = repo.windowTotals(WINDOW);
    expect(totals.activities).toBe(2);
    expect(totals.ended).toBe(1);
    expect(totals.notClosed).toBe(1);
    // 结构不变量：notClosed == activities - ended
    expect(totals.notClosed).toBe(totals.activities - totals.ended);
  });

  it('按 type 明细与总数自洽（同一派生定义，不可能两个口径）', () => {
    startActivity('a1', '2026-12-10T00:05:00.000Z', 'chat');
    startActivity('a2', '2026-12-10T00:06:00.000Z', 'internal');
    startActivity('a3', '2026-12-10T00:07:00.000Z', 'internal');
    endActivity('a1', 100);
    endActivity('a2', 250);
    // a3 未收口

    const totals = repo.windowTotals(WINDOW);
    expect(totals.byType).toEqual([
      { type: 'internal', activities: 2, totalTokens: 250, totalTools: 0, notClosed: 1 },
      { type: 'chat', activities: 1, totalTokens: 100, totalTools: 0, notClosed: 0 },
    ]);
    expect(totals.byType.reduce((a, t) => a + t.activities, 0)).toBe(totals.activities);
    expect(totals.byType.reduce((a, t) => a + t.totalTokens, 0)).toBe(totals.totalTokens);
  });

  it('窗口左闭右开：窗口外的时间戳不计入', () => {
    startActivity('before', '2026-12-09T23:59:59.999Z');
    startActivity('inside', '2026-12-10T00:00:00.000Z');
    startActivity('after', '2026-12-11T00:00:00.000Z');
    endActivity('before', 11);
    endActivity('inside', 22);
    endActivity('after', 33);

    const totals = repo.windowTotals(WINDOW);
    expect(totals.activities).toBe(1);
    expect(totals.totalTokens).toBe(22);
  });

  /**
   * 这是最重要的一条：两条读路径（列表 vs 汇总）必须逐行相等。
   * 它们共享 `ACTIVITY_DERIVED_COLS`；一旦有人把汇总改成读原列，这条立刻红。
   */
  it('windowTotals 与 queryActivities 逐行求和完全相等（单一派生定义）', () => {
    startActivity('r1', '2026-12-10T01:00:00.000Z');
    startActivity('r2', '2026-12-10T02:00:00.000Z');
    startActivity('r3', '2026-12-10T03:00:00.000Z');
    endActivity('r1', 1234, 2);
    endActivity('r2', 4321, 1);

    const rows = repo.queryActivities('agt_test', { limit: 100 });
    const rowSum = rows.reduce((a, r) => a + r.totalTokens, 0);
    const rowTools = rows.reduce((a, r) => a + r.totalTools, 0);

    const totals = repo.windowTotals(WINDOW);
    expect(totals.totalTokens).toBe(rowSum);
    expect(totals.totalTools).toBe(rowTools);
    expect(totals.activities).toBe(rows.length);
    expect(totals.totalTokens).toBe(1234 + 4321);
  });

  it('空窗口返回 0 而不是 null/NaN', () => {
    const totals = repo.windowTotals(WINDOW);
    expect(totals).toMatchObject({ activities: 0, ended: 0, notClosed: 0, totalTokens: 0, totalTools: 0, withTokens: 0 });
    expect(totals.byType).toEqual([]);
  });
});

describe('SqliteActivityRepo.llmUsage — 明细唯一介质（T2）', () => {
  function logLlm(activityId: string, seq: number, metadata: Record<string, unknown>): void {
    repo.insertActivityLog({ activityId, seq, type: 'llm_request', content: 'call', metadata });
  }

  it('汇总 prompt/output/cacheRead，并把"无明细"的调用单独计数', () => {
    startActivity('l1', '2026-12-10T00:00:00.000Z');
    logLlm('l1', 1, { promptTokens: 1000, outputTokens: 100, cacheReadTokens: 800, cacheHitRate: 0.8, success: true });
    logLlm('l1', 2, { promptTokens: 3000, outputTokens: 300, cacheReadTokens: 0, cacheHitRate: 0, success: true });
    // 老 provider / stub：没有 promptTokens 明细
    logLlm('l1', 3, { tokensUsed: 50, success: true });

    const usage = repo.llmUsage(NOW_WINDOW);
    expect(usage.calls).toBe(3);
    expect(usage.sumPromptTokens).toBe(4000);
    expect(usage.sumOutputTokens).toBe(400);
    expect(usage.sumCacheReadTokens).toBe(800);
    expect(usage.avgPromptTokens).toBe(2000); // 均值只覆盖有明细的两条
    expect(usage.callsWithoutPromptDetail).toBe(1);
    expect(usage.failedCalls).toBe(0);
  });

  it('失败的调用单独计数（success=false）', () => {
    startActivity('l2', '2026-12-10T00:00:00.000Z');
    logLlm('l2', 1, { promptTokens: 10, outputTokens: 1, success: false });
    expect(repo.llmUsage(NOW_WINDOW).failedCalls).toBe(1);
  });
});

describe('SqliteActivityRepo.tokenRollup — 按回合/agent/类型 rollup（R13-T1）', () => {
  function logLlm(activityId: string, seq: number, metadata: Record<string, unknown>): void {
    repo.insertActivityLog({ activityId, seq, type: 'llm_request', content: 'call', metadata });
  }

  /** 多测试共用种子：agt_x 两个 chat 回合（k1 两次调用、k2 一次）、agt_y 一个 internal 回合无调用。 */
  function seed(): void {
    repo.insertActivity({ id: 'k1', agentId: 'agt_x', type: 'chat', label: 'Human Chat', startedAt: '2026-12-10T00:01:00.000Z', workUnitRef: 'wu_k1' });
    repo.insertActivity({ id: 'k2', agentId: 'agt_x', type: 'chat', label: 'Human Chat', startedAt: '2026-12-10T00:02:00.000Z', workUnitRef: 'wu_k2' });
    repo.insertActivity({ id: 'k3', agentId: 'agt_y', type: 'internal', label: 'Autonomous Loop', startedAt: '2026-12-10T00:03:00.000Z', workUnitRef: 'wu_k3' });
    logLlm('k1', 1, { promptTokens: 1000, outputTokens: 100, cacheReadTokens: 800 });
    logLlm('k1', 2, { promptTokens: 3000, outputTokens: 300 });
    logLlm('k2', 1, { promptTokens: 500, outputTokens: 50 });
  }

  it('byTurn = 每回合一行（含 0 调用回合）；turns === windowTotals.activities（canonical 同源）', () => {
    seed();
    const roll = repo.tokenRollup(WINDOW);
    expect(roll.turns).toBe(3);
    expect(roll.turns).toBe(repo.windowTotals(WINDOW).activities);
    expect(roll.turnsWithLlm).toBe(2);
    expect(roll.byTurn).toHaveLength(3);
    const k1 = roll.byTurn.find(t => t.activityId === 'k1');
    expect(k1).toMatchObject({ agentId: 'agt_x', type: 'chat', llmCalls: 2, promptTokens: 4000, outputTokens: 400, cacheReadTokens: 800 });
    const k3 = roll.byTurn.find(t => t.activityId === 'k3');
    expect(k3).toMatchObject({ agentId: 'agt_y', llmCalls: 0, promptTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
  });

  it('byAgent / byType 由同一批 byTurn 行汇总 —— 三个分组总量自洽', () => {
    seed();
    const roll = repo.tokenRollup(WINDOW);
    expect(roll.byAgent.reduce((a, g) => a + g.turns, 0)).toBe(roll.turns);
    expect(roll.byType.reduce((a, g) => a + g.promptTokens, 0)).toBe(roll.byTurn.reduce((a, t) => a + t.promptTokens, 0));
    const agtX = roll.byAgent.find(g => g.key === 'agt_x');
    expect(agtX).toMatchObject({ turns: 2, turnsWithLlm: 2, llmCalls: 3, promptTokens: 4500, outputTokens: 450 });
    const agtY = roll.byAgent.find(g => g.key === 'agt_y');
    expect(agtY).toMatchObject({ turns: 1, turnsWithLlm: 0, llmCalls: 0, promptTokens: 0 });
    const chat = roll.byType.find(g => g.key === 'chat');
    expect(chat).toMatchObject({ turns: 2, turnsWithLlm: 2, promptTokens: 4500 });
  });

  it('回合的 token 跟着回合走：日志按 activity_id 连接、不按日志时间二次过滤', () => {
    seed();
    // 日志的 created_at 全是真实 now()，与日历 WINDOW 天然错相；
    // 若将来有人给 join 加了 created_at 过滤，这条先红（LLM 明细会整体掉出窗口）。
    expect(repo.tokenRollup(WINDOW).turnsWithLlm).toBe(2);
  });

  it('窗口左闭右开：窗口外的回合不进 byTurn', () => {
    repo.insertActivity({ id: 'o1', agentId: 'agt_x', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T23:59:59.999Z', workUnitRef: 'wu_o1' });
    repo.insertActivity({ id: 'o2', agentId: 'agt_x', type: 'chat', label: 'Human Chat', startedAt: '2026-12-11T00:00:00.000Z', workUnitRef: 'wu_o2' });
    logLlm('o1', 1, { promptTokens: 11 });
    logLlm('o2', 1, { promptTokens: 22 });
    expect(repo.tokenRollup(WINDOW).byTurn).toHaveLength(0);
  });

  it('空窗口：turns=0、三个分组是空数组（不是 null/NaN）', () => {
    const roll = repo.tokenRollup(WINDOW);
    expect(roll).toMatchObject({ turns: 0, turnsWithLlm: 0 });
    expect(roll.byTurn).toEqual([]);
    expect(roll.byAgent).toEqual([]);
    expect(roll.byType).toEqual([]);
  });
});

describe('三表 turnCount 同源（R13-T1）', () => {
  function mbRow(id: string, queuedAt: string): void {
    db.prepare(
      "INSERT INTO mailbox_items (id, agent_id, source_type, status, queued_at, work_unit_ref) VALUES (?, 'agt_test', 'human_chat', 'completed', ?, ?)",
    ).run(id, queuedAt, `wu_${id}`);
  }
  function decRow(id: string, type: string, itemId: string, createdAt: string): void {
    db.prepare(
      "INSERT INTO agent_decisions (id, agent_id, decision_type, mailbox_item_id, context, reasoning, created_at) VALUES (?, 'agt_test', ?, ?, '{}', 'r', ?)",
    ).run(id, type, itemId, createdAt);
  }

  it('三表行数各不相同，同窗口 turnCount 相同 —— 且 ≠ 各表自己的行数', () => {
    startActivity('s1', '2026-12-10T00:01:00.000Z');
    startActivity('s2', '2026-12-10T00:02:00.000Z');
    mbRow('m1', '2026-12-10T00:00:00.000Z');
    mbRow('m2', '2026-12-10T00:03:00.000Z');
    mbRow('m3', '2026-12-10T00:04:00.000Z');
    decRow('d1', 'pick', 'm1', '2026-12-10T00:00:30.000Z');
    decRow('d2', 'pick', 'm2', '2026-12-10T00:03:30.000Z');
    decRow('d3', 'pick', 'm2', '2026-12-10T00:05:00.000Z'); // requeue 重复 pick
    decRow('d4', 'drop', 'm3', '2026-12-10T00:04:30.000Z');

    const actN = repo.windowTotals(WINDOW).activities;
    const mb = new SqliteMailboxRepo(db).windowCounts(WINDOW);
    const dec = new SqliteDecisionRepo(db).windowCounts(WINDOW);
    expect(actN).toBe(2);
    expect(mb.turnCount).toBe(2);
    expect(dec.turnCount).toBe(2);
    // 旁证仍是各表自己的行数 —— turnCount 不是「各算各的」
    expect(mb.total).toBe(3);
    expect(dec.total).toBe(4);
    expect(dec.countDistinctPickedItems).toBe(2);
  });
});

describe('SqliteActivityRepo.queryActivities — 逐活动 LLM 用量三列（owner 12-27「统计信息不全」）', () => {
  /** 写一条 llm_request 日志（metadata 与 core emitLlmRequestAudit 同形）。 */
  function llmRequest(activityId: string, seq: number, metadata: Record<string, unknown>): void {
    repo.insertActivityLog({ activityId, seq, type: 'llm_request', content: '', metadata });
  }

  it('output = Σ outputTokens；速度优先 generation 计时（与页脚同口径）', () => {
    startActivity('act_llm', '2026-12-10T00:01:00.000Z');
    llmRequest('act_llm', 1, { promptTokens: 1000, outputTokens: 80, durationMs: 760, generationDurationMs: 630 });
    llmRequest('act_llm', 2, { promptTokens: 2000, outputTokens: 120, durationMs: 900, generationDurationMs: 800 });

    const rows = repo.queryActivities('agt_test', { limit: 10 });
    const act = rows.find(r => r.id === 'act_llm')!;
    expect(act.llmOutputTokens).toBe(200);
    // generation 优先：(80+120) / 1.43s ≈ 139.9，而不是 200 / 1.66s = 120.5
    expect(act.llmTokensPerSecBasis).toBe('generation');
    expect(act.llmTokensPerSec).toBeCloseTo(139.9, 0);
  });

  it('没有 generation 计时 ⇒ 回退 request 墙钟（basis=request）', () => {
    startActivity('act_req', '2026-12-10T00:02:00.000Z');
    llmRequest('act_req', 1, { promptTokens: 500, outputTokens: 100, durationMs: 2000 });

    const act = repo.queryActivities('agt_test', { limit: 10 }).find(r => r.id === 'act_req')!;
    expect(act.llmOutputTokens).toBe(100);
    expect(act.llmTokensPerSec).toBeCloseTo(50, 1);
    expect(act.llmTokensPerSecBasis).toBe('request');
  });

  it('provider 没报 usage 的行不进速度分母（没报 = 没测量，不是 0）', () => {
    startActivity('act_noreport', '2026-12-10T00:03:00.000Z');
    llmRequest('act_noreport', 1, { durationMs: 5000 }); // 无 promptTokens/outputTokens
    llmRequest('act_noreport', 2, { promptTokens: 300, outputTokens: 60, durationMs: 1000 });

    const act = repo.queryActivities('agt_test', { limit: 10 }).find(r => r.id === 'act_noreport')!;
    expect(act.llmOutputTokens).toBe(60); // output 只加报了的行
    expect(act.llmTokensPerSec).toBeCloseTo(60, 1); // 60 / 1s，5s 的哑行不进分母
    expect(act.llmTokensPerSecBasis).toBe('request');
  });

  it('全部未报 ⇒ 速度是 null（未知），不是 0', () => {
    startActivity('act_unknown', '2026-12-10T00:04:00.000Z');
    llmRequest('act_unknown', 1, { durationMs: 1000 });

    const act = repo.queryActivities('agt_test', { limit: 10 }).find(r => r.id === 'act_unknown')!;
    expect(act.llmTokensPerSec).toBeNull();
    expect(act.llmTokensPerSecBasis).toBeNull();
  });

  it('没有任何 llm 行的活动不带三列（undefined，不是 0）', () => {
    startActivity('act_bare', '2026-12-10T00:05:00.000Z');
    const act = repo.queryActivities('agt_test', { limit: 10 }).find(r => r.id === 'act_bare')!;
    expect(act.llmOutputTokens).toBeUndefined();
    expect(act.llmTokensPerSec).toBeUndefined();
  });
});
