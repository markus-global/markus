/**
 * metrics-service.ts — 「这台机器跑了多少回合、花了多少钱」的唯一口径。
 *
 * 为什么需要它（T2 / 设计稿 §0.2 的起点）
 *   2026-12-10 实测：同一周同一台机器，四个来源给出四个回合数
 *   （`agent_decisions.pick` 740 / `mailbox_items` 938 / `agent_activities` 1017 /
 *   `activity_end` 1000），而 token 汇总读出来是「全 0」——其实 12 亿 token 就在隔壁表里。
 *   四个数字各自都"没错"，错在**没有人定义过"一个回合"是什么**，于是每个面板各自挑一个
 *   自己方便的数，互相不能校验。
 *
 * 本文件做两件事，且只做这两件：
 *   1. **定义一次**：`turnCount` 的唯一载体是 `agent_activities`（durable、无保留期），
 *      其余三个数作为**可解释的旁证**一起返回，每条带 delta 与成因（不是三个并列的"答案"）。
 *   2. **只读派生**：token/工具数一律经 `SqliteActivityRepo.windowTotals()`
 *      （派生视图），绝不 `SUM(agent_activities.total_tokens)` —— 那个原列自 C10-0E
 *      起零写者，直接求和永远是 0。
 *
 * 口径的完整叙述见 `docs/architecture/mailbox-system.md` §「一个回合」。
 * 这里不重复造定义：读数与文档必须能被对方逐项对上。
 */
import { createLogger } from '@markus/shared';
import type { TokenRollupGroup, TokenRollupWindow } from '@markus/storage';

const log = createLogger('metrics-service');

/** 只读端口：storage 的 repo 形状（结构化声明，不依赖 DatabaseSync）。 */
export interface ActivityTotalsPort {
  windowTotals(o: { since: string; until: string }): {
    activities: number;
    ended: number;
    notClosed: number;
    totalTokens: number;
    totalTools: number;
    withTokens: number;
    byType: Array<{ type: string; activities: number; totalTokens: number; totalTools: number; notClosed: number }>;
  };
  llmUsage(o: { since: string; until: string }): {
    calls: number;
    avgPromptTokens: number | null;
    avgOutputTokens: number | null;
    sumPromptTokens: number;
    sumOutputTokens: number;
    sumCacheReadTokens: number;
    avgCacheHitRate: number | null;
    failedCalls: number;
    callsWithoutPromptDetail: number;
  };
  /** 按回合 / 按 agent / 按类型的 token rollup（R13-T1）—— 介质与 llmUsage 相同：llm_request 明细 */
  tokenRollup(o: { since: string; until: string }): TokenRollupWindow;
}

export interface MailboxCountPort {
  windowCounts(o: { since: string; until: string }): {
    total: number;
    bySourceType: Array<{ sourceType: string; n: number }>;
    byStatus: Array<{ status: string; n: number }>;
    distinctWorkUnits: number;
    /** 窗口 canonical 回合数（与 windowTotals().activities 同源）—— 不是本表行数（R13-T1） */
    turnCount: number;
  };
}

export interface DecisionCountPort {
  windowCounts(o: { since: string; until: string }): {
    total: number;
    byType: Array<{ decisionType: string; n: number }>;
    countDistinctPickedItems: number;
    bySource: Array<{ source: string; n: number }>;
    /** 窗口 canonical 回合数（与 windowTotals().activities 同源）—— 不是本表行数 / pick 数（R13-T1） */
    turnCount: number;
  };
}

export interface MetricsStoragePort {
  activityRepo?: ActivityTotalsPort | null;
  mailboxRepo?: MailboxCountPort | null;
  decisionRepo?: DecisionCountPort | null;
}

/** 一条「为什么这个数不等于回合数」的解释。有 delta 就必须有成因。 */
export interface TurnProxyReading {
  /** 来源表 */
  source: string;
  value: number;
  /** 与 canonical 回合数的差（value - turnCount） */
  delta: number;
  /** 成因：一句话，必须能由数据本身验证 */
  note: string;
}

export interface CostReport {
  window: { days: number; since: string; until: string; asOf: string };
  /** LLM 调用：唯一有逐次明细的介质（agent_activity_logs.metadata 的 llm_request 行） */
  llm: {
    calls: number;
    avgPromptTokens: number | null;
    avgOutputTokens: number | null;
    sumPromptTokens: number;
    sumOutputTokens: number;
    sumCacheReadTokens: number;
    /** ΣcacheRead / Σprompt：钱花在"重读"上的比例 */
    cacheReadShareOfPrompt: number | null;
    avgCacheHitRate: number | null;
    failedCalls: number;
    callsWithoutPromptDetail: number;
  };
  /** 活动台账：派生视图（不是原列） */
  ledger: {
    activities: number;
    ended: number;
    notClosed: number;
    totalTokens: number;
    totalTools: number;
    withTokens: number;
    byType: Array<{ type: string; activities: number; totalTokens: number; totalTools: number; notClosed: number }>;
  };
  /** token rollup（R13-T1）：按回合 / 按 agent / 按活动类型 —— 介质 = llm_request 明细（与 llm 段同源） */
  tokens: {
    /** 有 ≥1 次 llm 调用的回合数 —— perTurn 统计的分母（0 调用回合不拉低均值） */
    turnsWithLlm: number;
    byAgent: TokenRollupGroup[];
    byType: TokenRollupGroup[];
    perTurn: {
      avgPromptTokensPerTurn: number | null;
      medianPromptTokensPerTurn: number | null;
      p90PromptTokensPerTurn: number | null;
      avgOutputTokensPerTurn: number | null;
    };
  };
  /** 回合口径：canonical 一个 + 旁证若干（每条带 delta 与成因） */
  turns: {
    /** canonical 值 = ledger.activities */
    turnCount: number;
    /** canonical 载体（写死在返回值里，避免读者自己猜） */
    turnSource: 'agent_activities';
    /** 旁证读数：全部同一窗口 */
    proxies: TurnProxyReading[];
    /** 三表读口 · 同窗口 · 同定义（WINDOW_TURN_COUNT_SQL）：必须同数。
     *  null = 该 repo 未装配（"没接线"≠"0"）。（R13-T1） */
    threeTableReadings: { agentActivities: number | null; mailboxItems: number | null; agentDecisions: number | null };
    /** 已装配的读数全部相等；全为 null 时空洞为真（读数里能看到 null） */
    threeTableAgreement: boolean;
  };
  /** token 自校验：台账派生求和 vs 明细求和 */
  checks: {
    tokenReconciliation: {
      ledgerTotalTokens: number;
      detailTotalTokens: number;
      deltaPct: number | null;
      within1Pct: boolean;
      note: string;
    };
    /** notClosed 与 activities-ended 必须相等（结构不变量；notClosed ≠ "还在跑"） */
    notClosedInvariant: boolean;
    /** pick 次数 ≥ 被 pick 的去重项数（结构不变量） */
    picksGeDistinct: boolean;
  };
  /** 按 source_type 的投递分布（同一窗口） */
  bySourceType: Array<{ sourceType: string; n: number }>;
  /** 口径定义随响应下发：调用方不必去读文档也知道每个数是什么 */
  definitions: Record<string, string>;
}

const DAY_MS = 86_400_000;

/** 算术均值；空数组 = null（"没明细"≠0）。（R13-T1） */
function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** nearest-rank 分位数（p ∈ (0,1]）：升序第 ⌈p·n⌉ 个；空数组 = null。（R13-T1） */
function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.max(0, Math.min(sortedAsc.length - 1, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? null;
}

/** 读数取整到 2 位小数（可读性）；null 透传。（R13-T1） */
function r2(v: number | null): number | null {
  return v === null ? null : Number(v.toFixed(2));
}

/**
 * 口径定义（随响应下发）。改动这里等于改动团队对"回合/成本"的共识，
 * 必须同一次编辑改 `docs/architecture/mailbox-system.md`。
 */
const DEFINITIONS: Record<string, string> = {
  turn:
    '一个回合 = 一行 agent_activities（start→可选 activity_end）。它是唯一 durable 的逐回合载体：'
    + 'agent_activities / agent_activity_logs 无保留期，mailbox_items 的终态行会被 db-maintenance 清理。'
    + '「窗口内几回合」有三个读口：windowTotals().activities、mailbox.windowCounts().turnCount、'
    + 'decision.windowCounts().turnCount —— 跑同一段 SQL（WINDOW_TURN_COUNT_SQL），同窗口必须同数；'
    + 'turns.threeTableReadings 给出三读数 + threeTableAgreement。（R13-T1）',
  pick:
    'agent_decisions.pick = 注意力控制器的「选中」判定次数。同一条 mailbox item 可因 requeue/preempt 被多次 pick，'
    + '也有心跳/时钟巡逻的回合根本不经过 pick ⇒ pick 既不是回合数也不是投递数。',
  mailboxItem:
    'mailbox_items = 投递行（一条信号一行）。它不等于回合数：merged/bounced/requeued 会让一条回合吃掉多条投递，'
    + '反过来一条投递也可能没有回合（被 drop）。',
  totalTokens:
    'Σ totalTokens = 每个活动所有 llm_request 的 tokensUsed 之和，取自 activity_end 事件（派生视图）。'
    + 'agent_activities.total_tokens 原列自 C10-0E 起零写者，任何直接 SUM 该列的读数都是 0。',
  llmCalls:
    'LLM 调用次数来自 agent_activity_logs.type=llm_request，是唯一逐次明细；'
    + '一个回合内可包含多次调用（工具循环每步重发一次）。',
  tokenRollup:
    '按回合 / 按 agent / 按活动类型的 token rollup：llm_request 明细按 activity 分组求和（一条 SQL），'
    + 'byAgent / byType 由同一批行汇总，不是第二条口径。回合的 token 跟着回合走 —— 日志按 activity_id 连接，'
    + '不按日志时间二次过滤（跨窗口边缘的回合不被拆成两个读数）。byTurn 逐回合明细（含 0 调用回合）由 '
    + 'SqliteActivityRepo.tokenRollup() 提供；perTurn 统计只覆盖有 ≥1 次调用的回合（分母 = turnsWithLlm）。（R13-T1）',
  window: '窗口左闭右开 [since, until)，按各表自己的时间列：activities.started_at / logs.created_at / mailbox_items.queued_at / decisions.created_at。',
};

export class MetricsService {
  constructor(private storage: MetricsStoragePort) {}

  /**
   * 成本/回合报告。`days` 默认 7，`asOf` 默认 now。
   * 缺 repo 装配 ⇒ 对应段返回 null 而不是 0（"没接线"不等于"零消耗"）。
   */
  costReport(opts?: { days?: number; asOf?: Date }): CostReport {
    const days = Math.max(1, Math.min(365, Math.trunc(opts?.days ?? 7)));
    const asOf = opts?.asOf ?? new Date();
    const sinceMs = asOf.getTime() - days * DAY_MS;
    const since = new Date(sinceMs).toISOString();
    const until = asOf.toISOString();

    const actRepo = this.storage.activityRepo ?? null;
    const mbRepo = this.storage.mailboxRepo ?? null;
    const decRepo = this.storage.decisionRepo ?? null;

    const ledger = actRepo
      ? actRepo.windowTotals({ since, until })
      : { activities: 0, ended: 0, notClosed: 0, totalTokens: 0, totalTools: 0, withTokens: 0, byType: [] };
    const llmRaw = actRepo
      ? actRepo.llmUsage({ since, until })
      : {
          calls: 0, avgPromptTokens: null, avgOutputTokens: null, sumPromptTokens: 0,
          sumOutputTokens: 0, sumCacheReadTokens: 0, avgCacheHitRate: null,
          failedCalls: 0, callsWithoutPromptDetail: 0,
        };
    const rollup = actRepo ? actRepo.tokenRollup({ since, until }) : null;
    const mb = mbRepo ? mbRepo.windowCounts({ since, until }) : null;
    const dec = decRepo ? decRepo.windowCounts({ since, until }) : null;

    const pickN = dec?.byType.find(t => t.decisionType === 'pick')?.n ?? 0;
    const dropN = dec?.byType.find(t => t.decisionType === 'drop')?.n ?? 0;
    const cancelN = dec?.byType.find(t => t.decisionType === 'cancel')?.n ?? 0;
    const distinctPicked = dec?.countDistinctPickedItems ?? 0;

    const turnCount = ledger.activities;
    const proxies: TurnProxyReading[] = [];
    if (actRepo) {
      proxies.push({
        source: 'agent_activities.activity_end',
        value: ledger.ended,
        delta: ledger.ended - turnCount,
        note: `已收口的回合。差值 ${ledger.notClosed} = 未收口（没有结束事件）；**不等于"还在跑"**，liveness 只认 work_units。`,
      });
    }
    proxies.push(
      ...[
        mb
          ? {
              source: 'mailbox_items',
              value: mb.total,
              delta: mb.total - turnCount,
              note: '投递行，且表有保留期（终态行被 db-maintenance 清理）；同一回合可消耗/合并多条投递，因此只在同窗口内可读、不可跨窗口比较。',
            }
          : null,
        dec
          ? {
              source: 'agent_decisions.pick',
              value: pickN,
              delta: pickN - turnCount,
              note: `选中判定次数；被 pick 的去重投递只有 ${distinctPicked} 条 ⇒ 重复 pick = ${Math.max(0, pickN - distinctPicked)}（requeue/preempt 后再次选中）；无竞争的心跳/时钟巡逻不产生 pick。`,
            }
          : null,
        dec
          ? {
              source: 'agent_decisions.drop+cancel',
              value: dropN + cancelN,
              delta: dropN + cancelN - turnCount,
              note: '被丢弃/取消的判定：这些投递没有形成完整回合，只消耗了一次决策。',
            }
          : null,
      ].filter((x): x is TurnProxyReading => x !== null),
    );

    const detailTotal = llmRaw.sumPromptTokens + llmRaw.sumOutputTokens;
    const deltaPct = ledger.totalTokens > 0 && detailTotal > 0
      ? ((ledger.totalTokens - detailTotal) / detailTotal) * 100
      : null;
    const within1Pct = deltaPct !== null && Math.abs(deltaPct) <= 1;
    const note = within1Pct
      ? '台账派生求和与明细求和一致（±1%）——汇总与明细互相校验通过。'
      : detailTotal === 0
        ? '窗口内没有 LLM 明细（未调用或无 provider），无法校验。'
        : '偏差超出 ±1%：常见成因是本窗口内有未收口的活动（没有 activity_end ⇒ 其 token 不在派生求和里）、'
          + '或活动日志被 MAX_ACTIVITY_LOG_ENTRIES 截断（endActivity 只汇总仍在内存里的日志）。两者都是"账本少记"，不是"多用"。';

    if (!actRepo) log.warn('MetricsService.costReport: activityRepo not wired — ledger/llm sections are empty');

    // perTurn 统计只覆盖有调用的回合：0 调用回合拉低均值，但不是"便宜的回合"（R13-T1）。
    const measuredTurns = rollup ? rollup.byTurn.filter(t => t.llmCalls > 0) : [];
    const promptPerTurnAsc = measuredTurns.map(t => t.promptTokens).sort((a, b) => a - b);
    const outputPerTurn = measuredTurns.map(t => t.outputTokens);
    const threeTableReadings = {
      agentActivities: actRepo ? ledger.activities : null,
      mailboxItems: mb ? mb.turnCount : null,
      agentDecisions: dec ? dec.turnCount : null,
    };
    const wiredReadings = [threeTableReadings.agentActivities, threeTableReadings.mailboxItems, threeTableReadings.agentDecisions]
      .filter((v): v is number => v !== null);
    const threeTableAgreement = wiredReadings.every(v => v === wiredReadings[0]);

    return {
      window: { days, since, until, asOf: until },
      llm: {
        calls: llmRaw.calls,
        avgPromptTokens: llmRaw.avgPromptTokens,
        avgOutputTokens: llmRaw.avgOutputTokens,
        sumPromptTokens: llmRaw.sumPromptTokens,
        sumOutputTokens: llmRaw.sumOutputTokens,
        sumCacheReadTokens: llmRaw.sumCacheReadTokens,
        cacheReadShareOfPrompt:
          llmRaw.sumPromptTokens > 0
            ? Number((llmRaw.sumCacheReadTokens / llmRaw.sumPromptTokens).toFixed(4))
            : null,
        avgCacheHitRate: llmRaw.avgCacheHitRate === null ? null : Number(llmRaw.avgCacheHitRate.toFixed(4)),
        failedCalls: llmRaw.failedCalls,
        callsWithoutPromptDetail: llmRaw.callsWithoutPromptDetail,
      },
      ledger,
      tokens: {
        turnsWithLlm: rollup?.turnsWithLlm ?? 0,
        byAgent: rollup?.byAgent ?? [],
        byType: rollup?.byType ?? [],
        perTurn: {
          avgPromptTokensPerTurn: r2(mean(promptPerTurnAsc)),
          medianPromptTokensPerTurn: percentile(promptPerTurnAsc, 0.5),
          p90PromptTokensPerTurn: percentile(promptPerTurnAsc, 0.9),
          avgOutputTokensPerTurn: r2(mean(outputPerTurn)),
        },
      },
      turns: { turnCount, turnSource: 'agent_activities', proxies, threeTableReadings, threeTableAgreement },
      checks: {
        tokenReconciliation: {
          ledgerTotalTokens: ledger.totalTokens,
          detailTotalTokens: detailTotal,
          deltaPct: deltaPct === null ? null : Number(deltaPct.toFixed(2)),
          within1Pct,
          note,
        },
        notClosedInvariant: ledger.notClosed === ledger.activities - ledger.ended,
        picksGeDistinct: pickN >= distinctPicked,
      },
      bySourceType: mb?.bySourceType ?? [],
      definitions: DEFINITIONS,
    };
  }
}
