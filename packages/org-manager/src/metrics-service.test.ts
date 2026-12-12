/**
 * T2 — 成本/回合报告的单一口径。
 *
 * 这里锁的是**口径本身**，不是数字：
 *   · turnCount 只有一个载体（agent_activities），旁证必须带 delta + 成因；
 *   · 台账派生求和与 LLM 明细求和的自校验（±1%）真的在算；
 *   · 结构不变量（notClosed = activities − ended；picks ≥ distinct picked）；
 *   · 缺 repo 装配时对应段为 0/null 而不是崩溃。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import {
  openSqlite,
  closeSqlite,
  SqliteActivityRepo,
  SqliteMailboxRepo,
  SqliteDecisionRepo,
} from '@markus/storage';
import { MetricsService } from './metrics-service.js';

let tempDir: string;
let db: DatabaseSync;
let activityRepo: SqliteActivityRepo;
let service: MetricsService;

const AS_OF = new Date('2026-12-10T07:00:00.000Z');

beforeEach(() => {
  closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-t2-metrics-'));
  db = openSqlite(join(tempDir, 'data.db'));
  activityRepo = new SqliteActivityRepo(db);
  service = new MetricsService({
    activityRepo,
    mailboxRepo: new SqliteMailboxRepo(db),
    decisionRepo: new SqliteDecisionRepo(db),
  });
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function mailboxRow(id: string, sourceType: string, queuedAt: string): void {
  db.prepare(
    "INSERT INTO mailbox_items (id, agent_id, source_type, status, queued_at, work_unit_ref) VALUES (?, 'agt_t', ?, 'completed', ?, ?)",
  ).run(id, sourceType, queuedAt, `wu_${id}`);
}

function decisionRow(id: string, type: string, itemId: string, createdAt: string): void {
  db.prepare(
    "INSERT INTO agent_decisions (id, agent_id, decision_type, mailbox_item_id, context, reasoning, created_at) VALUES (?, 'agt_t', ?, ?, '{}', 'r', ?)",
  ).run(id, type, itemId, createdAt);
}

/**
 * 明细行必须显式给 created_at：repo 写的是 `datetime('now')`（真实当前时间），
 * 而本文件的窗口收在固定 asOf ⇒ 用 repo 写会让"明细"落在窗口外，
 * 于是自校验永远读 0。夹具的时间戳必须由测试给定（同 deletion-async 那次的教训）。
 */
function logLlm(activityId: string, seq: number, metadata: Record<string, unknown>, createdAt: string): void {
  db.prepare(
    "INSERT INTO agent_activity_logs (activity_id, seq, type, content, metadata, created_at) VALUES (?, ?, 'llm_request', 'call', ?, ?)",
  ).run(activityId, seq, JSON.stringify(metadata), createdAt);
}

describe('MetricsService.costReport — 回合口径（T2）', () => {
  it('turnCount 只来自 agent_activities；旁证带 delta 与成因', () => {
    // 2 个回合：一条收口、一条未收口
    activityRepo.insertActivity({ id: 'a1', agentId: 'agt_t', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T00:00:00.000Z' });
    // label 用真实产出串（session-workspace.ts 的 loop: () => 'Autonomous Loop'）——
    // 夹具串若自造词汇，读的人会以为账本里真有 'Loop turn' 这种值。
    activityRepo.insertActivity({ id: 'a2', agentId: 'agt_t', type: 'internal', label: 'Autonomous Loop', startedAt: '2026-12-09T01:00:00.000Z' });
    activityRepo.appendActivityEnd('a1', { endedAt: '2026-12-09T00:10:00.000Z', totalTokens: 1000, totalTools: 2, success: true });
    logLlm('a1', 1, { promptTokens: 900, outputTokens: 100, success: true }, '2026-12-09T00:05:00.000Z');

    // 1 条投递 + 1 次 pick
    mailboxRow('m1', 'human_chat', '2026-12-09T00:00:00.000Z');
    decisionRow('d1', 'pick', 'm1', '2026-12-09T00:00:01.000Z');

    const report = service.costReport({ days: 7, asOf: AS_OF });

    expect(report.turns.turnCount).toBe(2);
    expect(report.turns.turnSource).toBe('agent_activities');
    expect(report.ledger.activities).toBe(2);
    expect(report.ledger.ended).toBe(1);
    expect(report.ledger.notClosed).toBe(1);

    const endedProxy = report.turns.proxies.find(p => p.source === 'agent_activities.activity_end');
    expect(endedProxy).toBeDefined();
    expect(endedProxy?.value).toBe(1);
    expect(endedProxy?.delta).toBe(-1);
    expect(endedProxy?.note).toContain('未收口');

    const mbProxy = report.turns.proxies.find(p => p.source === 'mailbox_items');
    expect(mbProxy?.value).toBe(1);
    expect(mbProxy?.note).toContain('保留期');

    const pickProxy = report.turns.proxies.find(p => p.source === 'agent_decisions.pick');
    expect(pickProxy?.value).toBe(1);
    // 每条旁证都必须有非空成因 —— 否则就退化成"第三个答案"
    for (const p of report.turns.proxies) expect(p.note.length).toBeGreaterThan(10);
  });

  it('token 自校验：台账派生求和 = prompt+output 明细求和 ⇒ within1Pct', () => {
    activityRepo.insertActivity({ id: 'b1', agentId: 'agt_t', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T02:00:00.000Z' });
    logLlm('b1', 1, { promptTokens: 8000, outputTokens: 500, success: true }, '2026-12-09T02:00:30.000Z');
    activityRepo.appendActivityEnd('b1', { endedAt: '2026-12-09T02:01:00.000Z', totalTokens: 8500, totalTools: 1, success: true });

    const report = service.costReport({ days: 7, asOf: AS_OF });
    expect(report.ledger.totalTokens).toBe(8500);
    expect(report.checks.tokenReconciliation.detailTotalTokens).toBe(8500);
    expect(report.checks.tokenReconciliation.deltaPct).toBe(0);
    expect(report.checks.tokenReconciliation.within1Pct).toBe(true);
  });

  it('偏差超 1% 时判定为 false 并给出"账本少记"的成因（不粉饰）', () => {
    activityRepo.insertActivity({ id: 'c1', agentId: 'agt_t', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T03:00:00.000Z' });
    logLlm('c1', 1, { promptTokens: 10000, outputTokens: 0, success: true }, '2026-12-09T03:00:30.000Z');
    // 未收口 ⇒ 台账少记 10000
    const report = service.costReport({ days: 7, asOf: AS_OF });
    expect(report.checks.tokenReconciliation.within1Pct).toBe(false);
    expect(report.checks.tokenReconciliation.note).toContain('未收口');
  });

  it('结构不变量：notClosed = activities − ended；picks ≥ distinct picked', () => {
    activityRepo.insertActivity({ id: 'e1', agentId: 'agt_t', type: 'task', label: 't', startedAt: '2026-12-09T04:00:00.000Z' });
    activityRepo.insertActivity({ id: 'e2', agentId: 'agt_t', type: 'task', label: 't', startedAt: '2026-12-09T05:00:00.000Z' });
    activityRepo.appendActivityEnd('e1', { endedAt: '2026-12-09T04:10:00.000Z', totalTokens: 0, totalTools: 0, success: true });
    mailboxRow('m2', 'task_status_update', '2026-12-09T04:00:00.000Z');
    // 同一条 item 被 pick 两次（requeue）
    decisionRow('dp1', 'pick', 'm2', '2026-12-09T04:00:01.000Z');
    decisionRow('dp2', 'pick', 'm2', '2026-12-09T04:30:00.000Z');

    const report = service.costReport({ days: 7, asOf: AS_OF });
    expect(report.checks.notClosedInvariant).toBe(true);
    expect(report.checks.picksGeDistinct).toBe(true);
    const pickProxy = report.turns.proxies.find(p => p.source === 'agent_decisions.pick');
    expect(pickProxy?.value).toBe(2);
    expect(pickProxy?.note).toContain('重复 pick = 1');
  });

  it('按 source_type 分布来自同一窗口', () => {
    mailboxRow('s1', 'human_chat', '2026-12-09T06:00:00.000Z');
    mailboxRow('s2', 'human_chat', '2026-12-09T06:10:00.000Z');
    mailboxRow('s3', 'system_event', '2026-12-09T06:20:00.000Z');
    const report = service.costReport({ days: 7, asOf: AS_OF });
    expect(report.bySourceType).toEqual([
      { sourceType: 'human_chat', n: 2 },
      { sourceType: 'system_event', n: 1 },
    ]);
  });

  it('窗口端点可复现：同一 asOf 两次调用逐项相同', () => {
    activityRepo.insertActivity({ id: 'w1', agentId: 'agt_t', type: 'chat', label: 'x', startedAt: '2026-12-09T07:00:00.000Z' });
    const a = service.costReport({ days: 7, asOf: AS_OF });
    const b = service.costReport({ days: 7, asOf: AS_OF });
    expect(a).toEqual(b);
    expect(a.window.since).toBe('2026-12-03T07:00:00.000Z');
    expect(a.window.until).toBe('2026-12-10T07:00:00.000Z');
  });

  it('days 被夹到 [1,365]；非法 days 不会产生空窗口', () => {
    expect(service.costReport({ days: 0 }).window.days).toBe(1);
    expect(service.costReport({ days: 9999 }).window.days).toBe(365);
  });

  it('未装配 repo ⇒ 空读数而不是崩溃（"没接线"不等于"零消耗"）', () => {
    const bare = new MetricsService({});
    const report = bare.costReport({ days: 7, asOf: AS_OF });
    expect(report.ledger.activities).toBe(0);
    expect(report.turns.turnCount).toBe(0);
    expect(report.turns.proxies).toEqual([]);
    expect(report.checks.notClosedInvariant).toBe(true);
    expect(report.turns.threeTableReadings).toEqual({ agentActivities: null, mailboxItems: null, agentDecisions: null });
    expect(report.turns.threeTableAgreement).toBe(true);
    expect(report.tokens.turnsWithLlm).toBe(0);
    expect(report.tokens.byAgent).toEqual([]);
    expect(report.tokens.perTurn.avgPromptTokensPerTurn).toBeNull();
  });

  it('三表 turnCount 同源：三表行数各不相同，同窗口同回合数（R13-T1）', () => {
    // 2 回合（活动行）+ 3 投递 + 4 决策（3 pick 含 1 次 requeue + 1 drop）
    activityRepo.insertActivity({ id: 't1', agentId: 'agt_t', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T00:00:00.000Z' });
    activityRepo.insertActivity({ id: 't2', agentId: 'agt_t', type: 'internal', label: 'Autonomous Loop', startedAt: '2026-12-09T01:00:00.000Z' });
    mailboxRow('n1', 'human_chat', '2026-12-09T00:00:00.000Z');
    mailboxRow('n2', 'task_status_update', '2026-12-09T00:10:00.000Z');
    mailboxRow('n3', 'system_event', '2026-12-09T00:20:00.000Z');
    decisionRow('nd1', 'pick', 'n1', '2026-12-09T00:00:01.000Z');
    decisionRow('nd2', 'pick', 'n2', '2026-12-09T00:10:01.000Z');
    decisionRow('nd3', 'pick', 'n2', '2026-12-09T00:15:01.000Z'); // requeue 重复 pick
    decisionRow('nd4', 'drop', 'n3', '2026-12-09T00:20:01.000Z');

    const report = service.costReport({ days: 7, asOf: AS_OF });
    // 三读口同源 ⇒ 同数 —— 且 ≠ 各表自己的行数（2 / 3 / 4）
    expect(report.turns.threeTableReadings).toEqual({ agentActivities: 2, mailboxItems: 2, agentDecisions: 2 });
    expect(report.turns.threeTableAgreement).toBe(true);
    const mbProxy = report.turns.proxies.find(p => p.source === 'mailbox_items');
    expect(mbProxy?.value).toBe(3); // mailbox 自己的行数仍是 3 ⇒ turnCount 不是「各算各的」
  });

  it('tokens rollup：byAgent/byType 与逐回合明细自洽；perTurn 只覆盖有调用的回合（R13-T1）', () => {
    activityRepo.insertActivity({ id: 'k1', agentId: 'agt_x', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T00:00:00.000Z' });
    activityRepo.insertActivity({ id: 'k2', agentId: 'agt_x', type: 'chat', label: 'Human Chat', startedAt: '2026-12-09T01:00:00.000Z' });
    activityRepo.insertActivity({ id: 'k3', agentId: 'agt_y', type: 'internal', label: 'Autonomous Loop', startedAt: '2026-12-09T02:00:00.000Z' });
    logLlm('k1', 1, { promptTokens: 1200, outputTokens: 150, success: true }, '2026-12-09T00:00:30.000Z');
    logLlm('k2', 1, { promptTokens: 100, outputTokens: 10, success: true }, '2026-12-09T01:00:30.000Z');
    // k3 没有 llm 明细 ⇒ 不进 turnsWithLlm 分母

    const report = service.costReport({ days: 7, asOf: AS_OF });
    expect(report.tokens.turnsWithLlm).toBe(2);
    const agtX = report.tokens.byAgent.find(g => g.key === 'agt_x');
    expect(agtX).toMatchObject({ turns: 2, turnsWithLlm: 2, llmCalls: 2, promptTokens: 1300, outputTokens: 160 });
    const chatType = report.tokens.byType.find(g => g.key === 'chat');
    expect(chatType).toMatchObject({ turns: 2, turnsWithLlm: 2, promptTokens: 1300, outputTokens: 160 });
    expect(report.tokens.byAgent.find(g => g.key === 'agt_y')).toMatchObject({ turns: 1, turnsWithLlm: 0, llmCalls: 0 });
    expect(report.tokens.perTurn.avgPromptTokensPerTurn).toBe(650);
    expect(report.tokens.perTurn.avgOutputTokensPerTurn).toBe(80);
  });

  it('口径定义随响应下发（调用方不必读文档）', () => {
    const report = service.costReport({ days: 7, asOf: AS_OF });
    expect(Object.keys(report.definitions).sort()).toEqual(
      ['llmCalls', 'mailboxItem', 'pick', 'tokenRollup', 'totalTokens', 'turn', 'window'],
    );
  });
});
