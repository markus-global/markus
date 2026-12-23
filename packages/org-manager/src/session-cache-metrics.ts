/**
 * session-cache-metrics.ts — **按会话（`cs_*`）** 的前缀缓存命中率读数。
 *
 * 为什么需要它
 *   `/api/usage` 已经有缓存命中率，但那是 **per-agent / 全机构** 的聚合读数。
 *   用户问的是另一个问题：「**这次**对话到底吃没吃到前缀缓存」。一个 agent 白天
 *   跑了 200 个回合的任务、晚上聊了 3 句，per-agent 的数字无法回答它 —— 只有
 *   会话粒度能回答。
 *
 * 介质（为什么不新开 schema）
 *   唯一有逐次 token 明细的介质是 `agent_activity_logs.metadata` 的 `llm_request`
 *   行 —— 它由 core 在 `emitAudit()` 里写入，字段与 `~/.markus/llm-logs/*.jsonl`
 *   同源同值：`promptTokens` / `cacheReadTokens` / `cacheWriteTokens` / `provider`
 *   （见 `packages/core/src/agent.ts` 的 `emitActivityLog(...)` 调用）。
 *
 *   会话归属：一行 `llm_request` 属于哪个会话，不是猜出来的 —— 回合的 WorkUnit
 *   （`agent_activities.work_unit_ref` → `work_units.ref`）上写着 `address_ref`
 *   = 对话地址（chat session id，C9 起由 `persistChatTurn` 写入），`context_ref`
 *   = 记忆会话 id（`sess_*`）。本文件只认 `address_ref`（URL 里那个 `cs_*`）。
 *
 *   因此：**零新表、零迁移、零新的写者** —— 只发一条只读 SELECT。
 *
 * 口径（与 core / llm-logs 唯一一致的那一个）
 *   命中率 = Σ cacheRead / Σ prompt 侧分母，**只统计 provider 真的报了 promptTokens 的行**
 *   （`reported` gate，与 `agent-metrics.ts` 的滑动窗口同一 gate：没报就是「没有测量」，
 *   不是 0%）。分母是 provider 感知的：
 *     - OpenAI 兼容（OpenAI / OpenRouter / DeepSeek / Markus 网关）：`prompt_tokens`
 *       **已含** cached 部分 → 分母就是 promptTokens；
 *     - Anthropic：`input_tokens` **不含** cached 部分 → 分母 =
 *       inputTokens + cacheRead + cacheWrite。
 *   规则本体在 `packages/core/src/llm/provider-helpers.ts#cacheDenominator`，
 *   但该函数没有从 `@markus/core` 的 index 导出（core 本轮只读），所以这里镜像成
 *   `promptSide()` 一行，并由 `session-cache-metrics.test.ts` **逐形状对齐断言**：
 *   同一组数字喂给 core 的 `computeCacheHitRate`，必须得到同一个比率。core 的口径
 *   一旦变，那个测试立刻红 —— 这就是它与「第二套定义」的区别。
 */
import { createLogger } from '@markus/shared';
import { computeCacheHitRate } from '@markus/core';

const log = createLogger('session-cache-metrics');

/** 一个会话的前缀缓存读数。`cacheHitRate` 为 `null` ⇒ 没有可测量的样本。 */
export interface SessionCacheMetrics {
  sessionId: string;
  /** 归属到该会话的 `llm_request` 行数（含未报 promptTokens 的行）。 */
  llmCalls: number;
  /** Σ provider 回报的 prompt/input tokens（未报的行不计）。 */
  inputTokens: number;
  /** Σ provider 回报的 output tokens（未报的行不计）—— 气泡底部跟输入并排的那个数。 */
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** prompt 侧分母总量（provider 感知；`cacheHitRate` 的分母）。 */
  promptTokensTotal: number;
  /** 0..1，token 加权；`null` = 没有 provider 回报的样本（不是 0%）。 */
  cacheHitRate: number | null;
  /** 支撑 `cacheHitRate` 的样本数（0 ⇒ 未知）。 */
  cacheHitSamples: number;
  /** 该会话最后一次 llm 调用的时间（ISO），没有则 null。 */
  lastLlmAt: string | null;
  /** 最近一次 llm_request 记录的上下文窗口（tokens）；null ⇒ 没有记录。 */
  contextWindow: number | null;
  /** 最近一次调用的上下文窗口水位（0..100，= prompt ÷ (window − reserve)）；null ⇒ 没有记录。 */
  contextUsedPct: number | null;
  /** Prompt tokens of the latest request (for the context dialog figures). */
  contextUsedTokens: number | null;
  /** Number of user turns persisted for the session (chat_messages role=user). */
  turnCount: number;
  /** LLM requests — one "step" in DSH terms. Mirrors llmCalls. */
  stepCount: number;
  /** Summed wall duration of llm_request rows (ms) — the "模型用时" dialog row. */
  durationMs: number;
  /** Summed wall duration of calls that actually reported usage (TPS fallback denominator). */
  reportedDurationMs?: number | null;
  /** Summed provider-reported generation-phase duration (ms); null when no provider timing. */
  generationDurationMs?: number | null;
  /** Summed tool_end duration (ms) for the activity dialog's tool-time row. */
  toolMs: number;
  /**
   * Latest-turn speed: provider generation-phase tokens/sec when generation
   * duration is reported for that turn; otherwise usage-reported output /
   * usage-reported wall time of the latest turn. Session-wide totals are
   * intentionally NOT averaged here (models can differ across turns).
   * null = unknown (e.g. the latest turn had no usage report).
   */
  tokensPerSec: number | null;
  /** Which timing produced the latest-turn tokensPerSec. */
  tokensPerSecBasis?: 'generation' | 'request' | null;
  /** Prompt-side tokens (provider-aware) + output tokens for the session. */
  totalTokens: number;
  /** Distinct resolved provider/model route labels for this course of calls. */
  routes: string[];
}

/**
 * A compact, copyable usage snapshot for branch children. It carries only
 * provider-reported totals (no sessionId / turnCount, which are child-owned),
 * and is stored in `chat_sessions.metadata.inheritedUsage` so the child's
 * footer matches DSH's fork behavior (inherited history counts in the total).
 */
export interface InheritedUsage {
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  promptTokensTotal: number;
  /** cache reads from rows that reported promptTokens (the honest numerator). */
  cacheReadReported: number;
  cacheHitSamples: number;
  durationMs: number;
  toolMs: number;
  lastLlmAt: string | null;
  contextWindow: number | null;
  contextUsedPct: number | null;
  contextUsedTokens: number | null;
  routes: string[];
  /** Latest-turn speed at the time the snapshot was taken; absent in old snapshots. */
  tokensPerSec?: number | null;
  tokensPerSecBasis?: 'generation' | 'request' | null;
}

export function snapshotInheritedUsage(m: SessionCacheMetrics): InheritedUsage {
  return {
    llmCalls: m.llmCalls,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cacheReadTokens: m.cacheReadTokens,
    cacheWriteTokens: m.cacheWriteTokens,
    promptTokensTotal: m.promptTokensTotal,
    cacheReadReported: m.cacheHitRate !== null && m.promptTokensTotal > 0
      ? Math.round(m.cacheHitRate * m.promptTokensTotal)
      : 0,
    cacheHitSamples: m.cacheHitSamples,
    durationMs: m.durationMs ?? 0,
    toolMs: m.toolMs ?? 0,
    lastLlmAt: m.lastLlmAt,
    contextWindow: m.contextWindow ?? null,
    contextUsedPct: m.contextUsedPct ?? null,
    contextUsedTokens: m.contextUsedTokens ?? null,
    routes: [...(m.routes ?? [])],
    tokensPerSec: m.tokensPerSec ?? null,
    tokensPerSecBasis: m.tokensPerSecBasis ?? null,
  };
}

export function metricsFromInheritedUsage(
  sessionId: string,
  s: InheritedUsage,
  turnCount = 0,
): SessionCacheMetrics {
  const cacheHitRate = s.cacheHitSamples > 0 && s.promptTokensTotal > 0
    ? Math.min(1, s.cacheReadReported / s.promptTokensTotal)
    : null;
  const tokensPerSec = s.tokensPerSec !== undefined
    ? s.tokensPerSec
    : (s.durationMs > 0
      ? Math.round((s.outputTokens / (s.durationMs / 1000)) * 10) / 10
      : null);
  return {
    sessionId,
    llmCalls: s.llmCalls,
    inputTokens: s.inputTokens,
    outputTokens: s.outputTokens,
    cacheReadTokens: s.cacheReadTokens,
    cacheWriteTokens: s.cacheWriteTokens,
    promptTokensTotal: s.promptTokensTotal,
    cacheHitRate,
    cacheHitSamples: s.cacheHitSamples,
    lastLlmAt: s.lastLlmAt,
    contextWindow: s.contextWindow,
    contextUsedPct: s.contextUsedPct,
    contextUsedTokens: s.contextUsedTokens,
    routes: [...(s.routes ?? [])],
    turnCount,
    stepCount: s.llmCalls,
    durationMs: s.durationMs,
    toolMs: s.toolMs,
    tokensPerSec,
    tokensPerSecBasis: s.tokensPerSecBasis ?? (tokensPerSec !== null ? 'request' : null),
    totalTokens: s.promptTokensTotal + s.outputTokens,
  };
}

/** Read the inherited snapshot persisted on a branch child's session metadata. */
export function inheritedUsageOf(metadata: unknown): InheritedUsage | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const raw = (metadata as Record<string, unknown>)['inheritedUsage'];
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const num = (k: string): number => {
    const v = Number(r[k]);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  const llmCalls = num('llmCalls');
  if (llmCalls <= 0) return null;
  return {
    llmCalls,
    inputTokens: num('inputTokens'),
    outputTokens: num('outputTokens'),
    cacheReadTokens: num('cacheReadTokens'),
    cacheWriteTokens: num('cacheWriteTokens'),
    promptTokensTotal: num('promptTokensTotal'),
    cacheReadReported: num('cacheReadReported'),
    cacheHitSamples: num('cacheHitSamples'),
    durationMs: num('durationMs'),
    toolMs: num('toolMs'),
    lastLlmAt: typeof r['lastLlmAt'] === 'string' ? r['lastLlmAt'] : null,
    contextWindow: typeof r['contextWindow'] === 'number' && Number.isFinite(r['contextWindow']) ? r['contextWindow'] : null,
    contextUsedPct: typeof r['contextUsedPct'] === 'number' && Number.isFinite(r['contextUsedPct']) ? r['contextUsedPct'] : null,
    contextUsedTokens: typeof r['contextUsedTokens'] === 'number' && Number.isFinite(r['contextUsedTokens']) ? r['contextUsedTokens'] : null,
    routes: Array.isArray(r['routes'])
      ? r['routes'].filter((v): v is string => typeof v === 'string' && v.length > 0)
      : [],
    // Keep the field absent for pre-latest-turn snapshots: metricsFromInheritedUsage
    // then falls back to its legacy total-duration calculation.
    ...('tokensPerSec' in r
      ? {
          tokensPerSec: typeof r['tokensPerSec'] === 'number' && Number.isFinite(r['tokensPerSec'])
            ? r['tokensPerSec'] : null,
        }
      : {}),
    ...('tokensPerSecBasis' in r
      ? {
          tokensPerSecBasis: r['tokensPerSecBasis'] === 'generation' || r['tokensPerSecBasis'] === 'request'
            ? r['tokensPerSecBasis'] : null,
        }
      : {}),
  };
}

/**
 * Merge inherited branch usage into a child's own aggregate. `turnCount` is
 * intentionally NOT added: the child already copied the parent's user messages
 * and counts them from chat_messages.
 */
export function mergeInheritedUsage(
  base: SessionCacheMetrics,
  inherited: InheritedUsage | null | undefined,
): SessionCacheMetrics {
  if (!inherited || inherited.llmCalls <= 0) return base;
  const llmCalls = base.llmCalls + inherited.llmCalls;
  const inputTokens = base.inputTokens + inherited.inputTokens;
  const outputTokens = base.outputTokens + inherited.outputTokens;
  const cacheReadTokens = base.cacheReadTokens + inherited.cacheReadTokens;
  const cacheWriteTokens = base.cacheWriteTokens + inherited.cacheWriteTokens;
  const promptTokensTotal = base.promptTokensTotal + inherited.promptTokensTotal;
  const cacheHitSamples = base.cacheHitSamples + inherited.cacheHitSamples;
  const baseReadReported = base.cacheHitRate !== null && base.promptTokensTotal > 0
    ? Math.round(base.cacheHitRate * base.promptTokensTotal)
    : 0;
  const cacheReadReported = baseReadReported + inherited.cacheReadReported;
  const cacheHitRate = cacheHitSamples > 0 && promptTokensTotal > 0
    ? Math.min(1, cacheReadReported / promptTokensTotal)
    : null;
  const durationMs = (base.durationMs ?? 0) + inherited.durationMs;
  const toolMs = (base.toolMs ?? 0) + inherited.toolMs;
  const routes = [...new Set([...(base.routes ?? []), ...(inherited.routes ?? [])])];
  // Speed is the latest own turn (or the inherited latest turn when the branch
  // has no calls of its own yet); do not average it across the merged history.
  const tokensPerSec = base.llmCalls > 0
    ? base.tokensPerSec ?? null
    : inherited.tokensPerSec ?? (inherited.durationMs > 0
      ? Math.round((inherited.outputTokens / (inherited.durationMs / 1000)) * 10) / 10
      : null);
  const tokensPerSecBasis = base.llmCalls > 0
    ? base.tokensPerSecBasis ?? null
    : inherited.tokensPerSecBasis ?? (tokensPerSec !== null ? 'request' : null);
  return {
    ...base,
    llmCalls,
    stepCount: llmCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokensTotal,
    cacheHitRate,
    cacheHitSamples,
    lastLlmAt: base.lastLlmAt ?? inherited.lastLlmAt,
    contextWindow: base.contextWindow ?? inherited.contextWindow,
    contextUsedPct: base.contextUsedPct ?? inherited.contextUsedPct,
    contextUsedTokens: base.contextUsedTokens ?? inherited.contextUsedTokens,
    durationMs,
    toolMs,
    routes,
    tokensPerSec,
    tokensPerSecBasis,
    totalTokens: promptTokensTotal + outputTokens,
  };
}

/** 只读端口：只用到 `prepare().all()`，不依赖 DatabaseSync 类型。 */
export interface SessionCacheDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

export interface SessionCachePort {
  forSession(sessionId: string): SessionCacheMetrics;
  /**
   * 一条气泡（该条 assistant 消息）所属那一轮的读数。
   *
   * 消息 → 回合的结构链接在 `execution_stream_logs`（source_type='chat' 且
   * source_id = 消息 id，C9-B 起带 work_unit_ref）—— 不是按时间近邻猜的。
   * 没链的消息（老数据）返回空读数（llmCalls=0），调用方据此不画徽章。
   */
  forMessage(sessionId: string, messageId: string): SessionCacheMetrics;
}

interface LlmRow {
  prompt: number | null;
  output?: number | null;
  context_window?: number | null;
  context_used_pct?: number | null;
  cache_read: number;
  cache_write: number;
  provider: string | null;
  model?: string | null;
  route_label?: string | null;
  created_at: string | null;
  duration_ms?: number | null;
  generation_duration_ms?: number | null;
  /** Work unit (turn round) this request belongs to; used to scope TPS to the latest turn. */
  work_unit_ref?: string | null;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 一行的 prompt 侧分母 —— core `cacheDenominator()` 的镜像（见文件头注释：
 * 已被测试逐形状锁死与 core 一致）。
 */
export function promptSide(
  provider: string | null | undefined,
  promptTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number {
  const p = (provider ?? '').toLowerCase();
  const anthropicLike = p.includes('anthropic') || p.includes('claude');
  const denom = anthropicLike
    ? promptTokens + cacheReadTokens + cacheWriteTokens
    : promptTokens;
  return denom > 0 ? denom : 0;
}

/**
 * Provider name for the denominator shape. Default-routing agents record a
 * resolved `routeLabel` but leave `provider` empty (getEffectiveProvider()
 * returns undefined until the router resolves it). Recover the provider prefix
 * for those rows so Anthropic cache denominators stay provider-aware.
 */
function providerOfRow(r: LlmRow): string | null {
  if (r.provider) return r.provider;
  const label = (r.route_label ?? '').trim();
  if (!label) return null;
  const slash = label.indexOf('/');
  return slash > 0 ? label.slice(0, slash) : label;
}

/** 纯聚合：把一批 `llm_request` 行折成一个会话读数（无副作用，便于单测）。 */
export function aggregateSessionCache(
  sessionId: string,
  rows: LlmRow[],
  turnCount = 0,
  toolMs = 0,
): SessionCacheMetrics {
  let llmCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let promptTokensTotal = 0;
  let cacheReadReported = 0;
  let cacheHitSamples = 0;
  let lastLlmAt: string | null = null;
  let contextWindow: number | null = null;
  let contextUsedPct: number | null = null;
  let lastPromptTokens: number | null = null;
  let durationMs = 0;
  let reportedDurationMs = 0;
  let generationDurationMs = 0;
  const routes = new Set<string>();
  // TPS is a "how fast is it answering now" reading: scope it to the latest
  // turn (work unit) only. Averaging over the whole session mixes models and
  // leaves the old model's generation timing dominating forever after a switch.
  let latestTurnRef: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const ref = rows[i]?.work_unit_ref;
    if (ref) { latestTurnRef = ref; break; }
  }
  let turnOutputTokens = 0;
  let turnReportedDurationMs = 0;
  let turnGenerationDurationMs = 0;
  let turnGenerationOutputTokens = 0;

  for (const r of rows) {
    llmCalls += 1;
    const prompt = r.prompt === null || r.prompt === undefined ? 0 : num(r.prompt);
    const read = num(r.cache_read);
    const write = num(r.cache_write);
    // Adapters normalise an absent provider usage to 0. That is NOT a
    // measurement: treating it as one made the local-model session show
    // "上下文 0% · ~0 / 1M" and polluted cacheHitSamples with zero rows. A
    // cache-only Anthropic row legitimately has prompt=0 but read>0, so keep
    // that as reported.
    const promptReported = r.prompt !== null && r.prompt !== undefined
      && (prompt > 0 || read > 0 || write > 0 || num(r.output) > 0);
    inputTokens += prompt;
    outputTokens += num(r.output);
    cacheReadTokens += read;
    cacheWriteTokens += write;
    const inLatestTurn = latestTurnRef === null || r.work_unit_ref === latestTurnRef;
    if (r.created_at && (!lastLlmAt || r.created_at > lastLlmAt)) lastLlmAt = r.created_at;
    if (r.context_window !== null && r.context_window !== undefined) contextWindow = num(r.context_window);
    if (promptReported && r.context_used_pct !== null && r.context_used_pct !== undefined) contextUsedPct = num(r.context_used_pct);
    if (promptReported) lastPromptTokens = prompt;
    durationMs += num(r.duration_ms);
    const routeLabel = (r.route_label ?? '').trim()
      || (r.provider && r.model ? `${r.provider}/${r.model}` : (r.provider ?? ''));
    if (routeLabel) routes.add(routeLabel);
    // provider 真的报了 promptTokens 才算一个样本 —— 与 agent-metrics.ts 的
    // `reported` 判定同源（那边是 `event.inputTokens !== undefined`；缺失的
    // usage 现在在 emitLlmRequestAudit 就写 undefined，不再写成 0）。
    if (!promptReported) continue;
    cacheHitSamples += 1;
    reportedDurationMs += num(r.duration_ms);
    const rowGenerationMs = num(r.generation_duration_ms);
    if (rowGenerationMs > 0 && num(r.output) > 0) {
      generationDurationMs += rowGenerationMs;
    }
    if (inLatestTurn) {
      turnOutputTokens += num(r.output);
      turnReportedDurationMs += num(r.duration_ms);
      if (rowGenerationMs > 0 && num(r.output) > 0) {
        turnGenerationDurationMs += rowGenerationMs;
        turnGenerationOutputTokens += num(r.output);
      }
    }
    cacheReadReported += read;
    promptTokensTotal += promptSide(providerOfRow(r), prompt, read, write);
  }

  const cacheHitRate = cacheHitSamples > 0 && promptTokensTotal > 0
    ? Math.min(1, cacheReadReported / promptTokensTotal)
    : null;
  // Scope the speed reading to the latest turn. Use generation-phase timing
  // when that turn's provider gave it; otherwise use the wall time of its
  // usage-reported calls only. Legacy rows without work_unit_ref fall back to
  // the whole session (their order is all we have). Session totals such as
  // durationMs / outputTokens stay cumulative.
  let tokensPerSec: number | null = null;
  let tokensPerSecBasis: 'generation' | 'request' | null = null;
  if (turnGenerationDurationMs > 0 && turnGenerationOutputTokens > 0) {
    tokensPerSec = Math.round((turnGenerationOutputTokens / (turnGenerationDurationMs / 1000)) * 10) / 10;
    tokensPerSecBasis = 'generation';
  } else if (turnReportedDurationMs > 0 && turnOutputTokens > 0) {
    tokensPerSec = Math.round((turnOutputTokens / (turnReportedDurationMs / 1000)) * 10) / 10;
    tokensPerSecBasis = 'request';
  }

  return {
    sessionId,
    llmCalls,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokensTotal,
    cacheHitRate,
    cacheHitSamples,
    lastLlmAt,
    contextWindow,
    contextUsedPct,
    contextUsedTokens: contextUsedPct !== null ? lastPromptTokens : null,
    routes: [...routes],
    turnCount,
    stepCount: llmCalls,
    durationMs,
    reportedDurationMs: reportedDurationMs > 0 ? reportedDurationMs : null,
    generationDurationMs: generationDurationMs > 0 ? generationDurationMs : null,
    toolMs,
    tokensPerSec,
    tokensPerSecBasis,
    totalTokens: promptTokensTotal + outputTokens,
  };
}

const SELECT_SESSION_LLM_ROWS = `
  SELECT json_extract(l.metadata, '$.promptTokens')       AS prompt,
         json_extract(l.metadata, '$.outputTokens')       AS output,
         json_extract(l.metadata, '$.cacheReadTokens')    AS cache_read,
         json_extract(l.metadata, '$.cacheWriteTokens')   AS cache_write,
         json_extract(l.metadata, '$.provider')           AS provider,
         json_extract(l.metadata, '$.model')              AS model,
         json_extract(l.metadata, '$.routeLabel')         AS route_label,
         json_extract(l.metadata, '$.contextWindow')      AS context_window,
         json_extract(l.metadata, '$.contextUsedPct')     AS context_used_pct,
         json_extract(l.metadata, '$.durationMs')         AS duration_ms,
         json_extract(l.metadata, '$.generationDurationMs') AS generation_duration_ms,
         w.ref                                            AS work_unit_ref,
         l.created_at                                     AS created_at
    FROM agent_activity_logs l
    JOIN agent_activities a ON a.id = l.activity_id
    JOIN work_units w ON w.ref = a.work_unit_ref
   WHERE l.type = 'llm_request'
     AND w.address_ref = ?
   ORDER BY l.id`;

const SELECT_MESSAGE_LLM_ROWS = `
  SELECT json_extract(l.metadata, '$.promptTokens')       AS prompt,
         json_extract(l.metadata, '$.outputTokens')       AS output,
         json_extract(l.metadata, '$.cacheReadTokens')    AS cache_read,
         json_extract(l.metadata, '$.cacheWriteTokens')   AS cache_write,
         json_extract(l.metadata, '$.provider')           AS provider,
         json_extract(l.metadata, '$.model')              AS model,
         json_extract(l.metadata, '$.routeLabel')         AS route_label,
         json_extract(l.metadata, '$.contextWindow')      AS context_window,
         json_extract(l.metadata, '$.contextUsedPct')     AS context_used_pct,
         json_extract(l.metadata, '$.durationMs')         AS duration_ms,
         json_extract(l.metadata, '$.generationDurationMs') AS generation_duration_ms,
         w.ref                                            AS work_unit_ref,
         l.created_at                                     AS created_at
    FROM agent_activity_logs l
    JOIN agent_activities a ON a.id = l.activity_id
    JOIN work_units w ON w.ref = a.work_unit_ref
   WHERE l.type = 'llm_request'
     AND w.address_ref = ?
     AND w.ref IN (
       SELECT json_extract(m.metadata, '$.workUnitRef')
         FROM chat_messages m
        WHERE m.id = ?
          AND json_extract(m.metadata, '$.workUnitRef') IS NOT NULL
       UNION
       SELECT work_unit_ref
         FROM execution_stream_logs
        WHERE source_type = 'chat'
          AND source_id = ?
          AND work_unit_ref IS NOT NULL
     )
   ORDER BY l.id`;

/**
 * Legacy fallback: old assistant rows (and plain replies persisted before
 * `metadata.workUnitRef` was recorded) have no execution-stream segments to
 * link. Their turn is still the `session:<id>:r<round>` work unit; the round is
 * derived from the assistant message's chronological position in the session.
 */
const SELECT_MESSAGE_LLM_ROWS_BY_REF = `
  SELECT json_extract(l.metadata, '$.promptTokens')       AS prompt,
         json_extract(l.metadata, '$.outputTokens')       AS output,
         json_extract(l.metadata, '$.cacheReadTokens')    AS cache_read,
         json_extract(l.metadata, '$.cacheWriteTokens')   AS cache_write,
         json_extract(l.metadata, '$.provider')           AS provider,
         json_extract(l.metadata, '$.model')              AS model,
         json_extract(l.metadata, '$.routeLabel')         AS route_label,
         json_extract(l.metadata, '$.contextWindow')      AS context_window,
         json_extract(l.metadata, '$.contextUsedPct')     AS context_used_pct,
         json_extract(l.metadata, '$.durationMs')         AS duration_ms,
         json_extract(l.metadata, '$.generationDurationMs') AS generation_duration_ms,
         w.ref                                            AS work_unit_ref,
         l.created_at                                     AS created_at
    FROM agent_activity_logs l
    JOIN agent_activities a ON a.id = l.activity_id
    JOIN work_units w ON w.ref = a.work_unit_ref
   WHERE l.type = 'llm_request'
     AND w.address_ref = ?
     AND w.ref = ?
   ORDER BY l.id`;

/** 建只读 repo。任何 SQL 失败都降级为「空读数」——读指标不该让会话页 500。 */
export function createSessionCacheRepo(db: SessionCacheDb): SessionCachePort {
  return {
    forSession(sessionId: string): SessionCacheMetrics {
      try {
        const rows = db.prepare(SELECT_SESSION_LLM_ROWS).all(sessionId) as LlmRow[];
        let turnCount = 0;
        try {
          const countRows = db.prepare(
            "SELECT COUNT(*) AS cnt FROM chat_messages WHERE session_id = ? AND role = 'user'",
          ).all(sessionId) as Array<{ cnt?: number }>;
          turnCount = num(countRows?.[0]?.cnt);
        } catch { /* turn count is an enhancement; token metrics must still load */ }
        let toolMs = 0;
        try {
          const toolRows = db.prepare(
            `SELECT COALESCE(SUM(json_extract(l.metadata, '$.durationMs')), 0) AS total
               FROM agent_activity_logs l
               JOIN agent_activities a ON a.id = l.activity_id
               JOIN work_units w ON w.ref = a.work_unit_ref
              WHERE l.type = 'tool_end'
                AND w.address_ref = ?`,
          ).all(sessionId) as Array<{ total?: number }>;
          toolMs = num(toolRows?.[0]?.total);
        } catch { /* tool time is an enhancement; the dialog simply omits it */ }
        return aggregateSessionCache(sessionId, rows ?? [], turnCount, toolMs);
      } catch (err) {
        log.warn('Failed to read per-session cache metrics', { sessionId, error: String(err) });
        return aggregateSessionCache(sessionId, []);
      }
    },
    forMessage(sessionId: string, messageId: string): SessionCacheMetrics {
      try {
        // Plain positional `?` (not repeated `?1`/`?2`): the runtime SQLite
        // build has been observed to report "column index out of range" when a
        // numbered placeholder is reused while the caller binds only the two
        // unique values (281 warnings on 2026-12-21, including the final
        // assistant bubble of cs_874d4ffb064a4fc7). Bind messageId twice.
        const rows = db.prepare(SELECT_MESSAGE_LLM_ROWS).all(sessionId, messageId, messageId) as LlmRow[];
        if (rows && rows.length > 0) return aggregateSessionCache(sessionId, rows);
        // No structural link (plain reply before workUnitRef metadata, or old
        // rows). Fall back to the round-derived work-unit ref for assistant
        // messages only — user bubbles must not inherit a turn's usage.
        const allMessages = db.prepare(
          'SELECT id, role, metadata FROM chat_messages WHERE session_id = ? ORDER BY created_at, rowid',
        ).all(sessionId) as Array<{ id?: string; role?: string; metadata?: unknown }>;
        const idx = Array.isArray(allMessages) ? allMessages.findIndex(m => m.id === messageId) : -1;
        if (idx >= 0 && allMessages[idx]?.role === 'assistant') {
          // Inherited branch bubbles carry the parent turn's usage snapshot
          // (their parent work unit is not addressable under the child id).
          try {
            let meta = allMessages[idx]?.metadata;
            if (typeof meta === 'string') meta = JSON.parse(meta);
            if (meta && typeof meta === 'object') {
              const snap = inheritedUsageOf({ inheritedUsage: (meta as Record<string, unknown>)['usageSnapshot'] });
              if (snap) return metricsFromInheritedUsage(sessionId, snap);
            }
          } catch { /* malformed metadata → fall through to round lookup */ }
          const round = Math.floor(idx / 2) + 1;
          const ref = `session:${sessionId}:r${round}`;
          const fallbackRows = db.prepare(SELECT_MESSAGE_LLM_ROWS_BY_REF).all(sessionId, ref) as LlmRow[];
          return aggregateSessionCache(sessionId, fallbackRows ?? []);
        }
        return aggregateSessionCache(sessionId, rows ?? []);
      } catch (err) {
        log.warn('Failed to read per-message cache metrics', { sessionId, messageId, error: String(err) });
        return aggregateSessionCache(sessionId, []);
      }
    },
  };
}

/** 供 API 层复用：把读数回给调用方前做一次自检（口径与 core 的比率必须一致）。 */
export function sessionCacheHitRateOf(m: SessionCacheMetrics): number | null {
  if (m.cacheHitSamples === 0 || m.promptTokensTotal <= 0) return null;
  return computeCacheHitRate({
    provider: undefined, // 分母已按 provider 逐行算好，这里只复核比率本身
    promptTokens: m.promptTokensTotal,
    cacheReadTokens: m.cacheReadTokens,
  });
}
