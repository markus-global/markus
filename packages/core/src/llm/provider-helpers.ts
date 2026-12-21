/**
 * Shared pure helpers for OpenAI-compatible LLM providers.
 *
 * Both `OpenAIProvider` (openai.ts) and `MarkusProvider` (markus-provider.ts)
 * talk to OpenAI-compatible `/chat/completions` endpoints (OpenRouter included).
 * This module holds the state-free building blocks they share:
 * message/tool conversion, reasoning extraction, endpoint construction,
 * non-streaming response parsing, and an SSE stream accumulator.
 *
 * No I/O, no provider state, no modules side effects — easy to unit test.
 */

import {
  getTextContent,
  sanitizeForLLM,
  sanitizeLLMMessages,
  type LLMContentPart,
  type LLMMessage,
  type LLMResponse,
  type LLMTool,
  type ReasoningEffortLevel,
} from '@markus/shared';

// ---------------------------------------------------------------------------
// Wire types (OpenAI-compatible)
// ---------------------------------------------------------------------------

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
}

export interface OpenAIToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Endpoint + finish-reason helpers
// ---------------------------------------------------------------------------

/** Build an OpenAI-compatible endpoint by appending `path` to `baseUrl`,
 *  adding `/v1` only when the base has no version segment. */
export function buildOpenAICompatEndpoint(baseUrl: string, path: string): string {
  const base = (baseUrl || '').replace(/\/+$/, '');
  return /\/v\d+$/.test(base) ? `${base}${path}` : `${base}/v1${path}`;
}

/** Map an upstream `finish_reason` string to the internal LLMResponse reason. */
export const FINISH_REASON_MAP: Record<string, LLMResponse['finishReason']> = {
  stop: 'end_turn',
  tool_calls: 'tool_use',
  length: 'max_tokens',
  // Legacy OpenAI (pre-`tool_calls`) and some older self-hosted gateways.
  function_call: 'tool_use',
  // Anthropic / some compatible gateways.
  stop_sequence: 'stop_sequence',
  // Content moderation stopped the generation. Without this entry the reason
  // fell through to 'end_turn', so a refused turn looked like a finished one.
  content_filter: 'content_filter',
};

// ---------------------------------------------------------------------------
// Reasoning extraction (OpenRouter returns several shapes)
// ---------------------------------------------------------------------------

/**
 * OpenRouter returns reasoning in several shapes:
 * - `reasoning` / `reasoning_content` / `thinking` (string)
 * - `reasoning_details` (array of { type, text|summary|content, ... })
 */
export function extractReasoningText(value: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item) {
      parts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.text === 'string' && obj.text) parts.push(obj.text);
    else if (typeof obj.summary === 'string' && obj.summary) parts.push(obj.summary);
    else if (typeof obj.content === 'string' && obj.content) parts.push(obj.content);
  }
  return parts.join('');
}

/** Extract reasoning from a streamed `delta`, preferring content over details. */
export function extractDeltaReasoning(delta: Record<string, unknown> | undefined): string {
  if (!delta) return '';
  return (
    extractReasoningText(delta.reasoning_content) ||
    extractReasoningText(delta.reasoning) ||
    extractReasoningText(delta.thinking) ||
    extractReasoningText(delta.reasoning_details)
  );
}

/**
 * Models that should request visible reasoning tokens via OpenRouter.
 * Name-based heuristic (no catalog access — providers may layer their own
 * catalog lookup on top).
 */
export function isOpenRouterReasoningModel(modelId: string | undefined | null): boolean {
  const id = (modelId ?? '').trim().toLowerCase();
  // DeepSeek V4 thinking is opt-in on OpenRouter; without `reasoning`, traces are omitted.
  return /deepseek-v4|deepseek-r1|(^|\/)(o1|o3|o4)([-/.]|$)|gpt-5|reasoner|thinking/.test(id);
}

// ---------------------------------------------------------------------------
// Reasoning-effort wire mapping
// ---------------------------------------------------------------------------
//
// ONE input vocabulary — `ReasoningEffortLevel` (none/minimal/low/medium/high/
// xhigh/max), whose supported subset per model comes from the model catalog —
// and one outbound spelling per upstream API. Each mapper CLAMPS a level its
// upstream does not accept onto the nearest one it does, so an over-optimistic
// level degrades instead of failing the whole request with a 400.
//
// Nothing here decides WHICH level to use: that is resolved once, in the
// router (`LLMRouter.resolveReasoningEffort`), from the agent's llmConfig, the
// global default and the model's catalog levels. The adapters only translate.

/** OpenRouter `reasoning.effort` value, or null when the level means "no reasoning". */
export function openRouterReasoningEffort(level: ReasoningEffortLevel): string | null {
  switch (level) {
    case 'none': return null;
    case 'minimal':
    case 'low': return 'low';
    case 'medium': return 'medium';
    case 'high':
    case 'xhigh':
    case 'max': return 'high';
  }
}

/** OpenRouter `reasoning` block for a level (null = omit the block). */
export function buildOpenRouterReasoning(level: ReasoningEffortLevel | undefined): Record<string, unknown> | null {
  if (!level) return null;
  const effort = openRouterReasoningEffort(level);
  return effort ? { enabled: true, effort } : null;
}

/** Native OpenAI `/chat/completions` `reasoning_effort` value (o-series cannot disable thinking). */
export function openAIReasoningEffort(level: ReasoningEffortLevel): string {
  switch (level) {
    case 'none':
    case 'minimal': return 'minimal';
    case 'low': return 'low';
    case 'medium': return 'medium';
    case 'high':
    case 'xhigh':
    case 'max': return 'high';
  }
}

/** OpenAI Responses API (Codex) `reasoning.effort` value. */
export function responsesReasoningEffort(level: ReasoningEffortLevel): string {
  switch (level) {
    case 'none': return 'none';
    case 'minimal': return 'minimal';
    case 'low': return 'low';
    case 'medium': return 'medium';
    case 'high':
    case 'xhigh':
    case 'max': return 'high';
  }
}

const ANTHROPIC_THINKING_BUDGET: Record<ReasoningEffortLevel, number> = {
  none: 0,
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

/**
 * Anthropic `thinking.budget_tokens` for a level, clamped below the request's
 * `max_tokens` (the API rejects budget >= max_tokens) and floored at its
 * 1024-token minimum. Returns undefined when thinking must not be requested.
 */
export function anthropicThinkingBudget(
  level: ReasoningEffortLevel | undefined,
  maxTokens: number,
): number | undefined {
  if (!level || level === 'none') return undefined;
  const wanted = ANTHROPIC_THINKING_BUDGET[level];
  const cap = maxTokens - 1024;
  if (cap < 1024) return undefined;
  return Math.min(wanted, cap);
}

const GOOGLE_THINKING_BUDGET: Record<ReasoningEffortLevel, number> = {
  none: 0,
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576,
};

/** Gemini `generationConfig.thinkingConfig.thinkingBudget` for a level (0 = off). */
export function googleThinkingBudget(level: ReasoningEffortLevel | undefined): number | undefined {
  if (!level) return undefined;
  return GOOGLE_THINKING_BUDGET[level];
}

// ---------------------------------------------------------------------------
// Text-emitted tool-call recovery (shared by MarkusProvider + OpenAIProvider)
// ---------------------------------------------------------------------------

/**
 * Some models (notably `deepseek-v4-flash` via OpenAI-compatible proxies) emit
 * tool calls as *plain text* using an Anthropic-style `<invoke name="...">`
 * markup instead of the structured `tool_calls` field. When that happens the
 * upstream returns no `tool_calls`, `finish_reason` is `stop`, and the raw
 * markup leaks into the visible reply (see the `DSML` token noise some
 * DeepSeek builds wrap the tags with).
 *
 * This recovers those text-emitted calls into structured tool calls and strips
 * the markup from the content, so the agent loop can execute them normally. The
 * tag matchers use `[^<>]*?` around the tag name so they tolerate arbitrary
 * token noise between `<`/`>` and `invoke`/`parameter` (e.g. `<DSML|invoke`,
 * MiniMax `<]minimax[>` fence noise).
 */
function coerceToolParam(raw: string, nonString: boolean): unknown {
  if (!nonString) return raw;
  try { return JSON.parse(raw) as unknown; } catch { return raw; }
}

export interface RecoveredToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export function recoverTextToolCalls(content: string): {
  toolCalls: RecoveredToolCall[];
  cleanedContent: string;
} {
  if (!content || !/invoke\s+name=/i.test(content)) {
    return { toolCalls: [], cleanedContent: content };
  }
  const invokeRe = /<[^<>]*?invoke\s+name="([^"]+)"[^<>]*>([\s\S]*?)<\/[^<>]*?invoke>/gi;
  const paramRe = /<[^<>]*?parameter\s+name="([^"]+)"([^<>]*)>([\s\S]*?)<\/[^<>]*?parameter>/gi;
  const toolCalls: RecoveredToolCall[] = [];
  let m: RegExpExecArray | null;
  while ((m = invokeRe.exec(content)) !== null) {
    const name = m[1];
    const inner = m[2] ?? '';
    const args: Record<string, unknown> = {};
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(inner)) !== null) {
      const pName = pm[1];
      const attrs = pm[2] ?? '';
      const raw = (pm[3] ?? '').trim();
      args[pName] = coerceToolParam(raw, /string="false"/i.test(attrs));
    }
    toolCalls.push({ id: `text_tc_${toolCalls.length}_${Date.now().toString(36)}`, name, arguments: args });
  }
  if (!toolCalls.length) return { toolCalls: [], cleanedContent: content };
  const cleanedContent = content
    .replace(/<[^<>]*?tool_calls>[\s\S]*?<\/[^<>]*?tool_calls>/gi, '')
    .replace(invokeRe, '')
    .replace(/[｜|]{1,2}\s*DSML\s*[｜|]{0,2}/gi, '')
    .replace(/<\]minimax\[>/gi, '')
    .trim();
  return { toolCalls, cleanedContent };
}

/**
 * Strip leaked text-emitted tool markup from a message body (no call recovery).
 * Used to clean *history* before it is sent back to the model, so previously
 * leaked `<invoke>` plaintext stops re-infecting the loop.
 */
export function stripTextToolMarkup(content: string | null | undefined): string {
  if (!content || !/invoke\s+name=/i.test(content)) return content ?? '';
  return recoverTextToolCalls(content).cleanedContent;
}

/**
 * 无条件剥离模型输出的工具标签噪声（不参与工具调用恢复）。
 *
 * 与 recoverTextToolCalls 不同，这里不要求出现完整的 `<invoke name=...>`：
 * 只要文本里混有 DeepSeek 的 `||DSML||` 围栏、MiniMax 的 `<]minimax[>` 围栏、
 * 或孤立的 `<invoke>`/`<parameter>`/`<tool_calls>` 标签片段，都直接剥掉。
 * 用于流式 thinking_delta / 存量历史清洗等「只求干净、不求恢复」的场景。
 */
export function stripToolNoise(content: string | null | undefined): string {
  if (!content) return '';
  let out = String(content);
  const before = out;
  out = out
    .replace(/<[^<>]*?invoke\s+name="[^"]*"[^<>]*>[\s\S]*?<\/[^<>]*?invoke>/gi, ' ')
    .replace(/<[^<>]*?tool_calls>[\s\S]*?<\/[^<>]*?tool_calls>/gi, ' ')
    .replace(/<[^<>]*?parameter\s+name="[^"]*"[^<>]*>[\s\S]*?<\/[^<>]*?parameter>/gi, ' ')
    // 未闭合的开启标签（模型在流式输出中途被截断时可能只有 `<invoke name="...">`）
    .replace(/<[^<>]*?invoke\s+name="[^"]*"[^<>]*>/gi, ' ')
    .replace(/<[^<>]*?parameter\s+name="[^"]*"[^<>]*>/gi, ' ')
    .replace(new RegExp('[｜|]{1,2}\\s*DSML\\s*[｜|]{0,2}', 'gi'), ' ')
    .replace(new RegExp('<\\](?:minimax|miniMax|MiniMax)\\[>', 'gi'), ' ');
  return out === before ? content : out.trim();
}

/**
 * 流式文本增量「安全发射器」。
 *
 * 背景：DeepSeek 等模型会把工具调用以明文 `<invoke name="...">` 形式混在正文里
 * 流式输出。如果每个 chunk 原样直接推给 UI（text_delta），用户会实时看到明文标签，
 * 即使流结束后 content 被 recover 清理，屏幕上已经显示过了——这正是「还会漏出来、
 * 显示出来」的根本原因。
 *
 * 方案：缓冲 + 延迟发射。
 *  - 一旦检测到「疑似工具标签起始」（`<` 后跟 invoke/parameter/tool_calls/DSML/
 *    minimax 前缀，容忍跨 chunk 半截字），就从该位置开始 hold 住，只把前面的安全
 *    文本实时发出去；
 *  - 流结束时 flush()：对缓冲做一次完整恢复+剥离，把非工具正文补发、工具标签吞掉。
 *
 * 权衡：工具调用之后紧跟的正文本会延迟到 flush（比明文泄漏好得多）；普通正文（无
 * 疑似标签）逐 chunk 实时发射，无感知差异。
 */
export function createSafeTextEmitter(rawEmit: (text: string) => void): {
  emit(chunk: string): void;
  flush(): void;
} {
  // 疑似工具标签起始：`<` + 可选字符 + 关键字前缀（容忍 `<inv` 这类被切开的前缀）。
  // 关键字必须紧跟在 < 后（允许 [^<>]*? 噪声），避免误吞普通英文单词。
  const TOOL_TAG_START_RE = /<[^<>]*?(?:invoke|inv|parameter|param|tool_calls|tool_|dsml|minimax)/i;
  let pending = '';

  // 所有最终发出的文本统一过 stripToolNoise：不含 invoke 关键词的围栏噪声
  // （DSML / minimax）在 emit 阶段就被剥掉，而不只是 flush 时。
  const emitSafe = (text: string): void => {
    const cleaned = stripToolNoise(text);
    if (cleaned) rawEmit(cleaned);
  };

  const emit = (chunk: string): void => {
    if (!chunk) return;
    pending += chunk;

    const m = TOOL_TAG_START_RE.exec(pending);
    if (!m) {
      if (pending) {
        emitSafe(pending);
        pending = '';
      }
      return;
    }
    const safe = pending.slice(0, m.index);
    if (safe) emitSafe(safe);
    pending = pending.slice(m.index);
  };

  const flush = (): void => {
    if (!pending) return;
    const { cleanedContent } = recoverTextToolCalls(pending);
    // 兜底：未闭合/孤立标签残渣也剥掉，避免 `<invoke name="...` 半截泄漏。
    const finalText = stripToolNoise(cleanedContent || pending);
    pending = '';
    if (finalText) emitSafe(finalText);
  };

  return { emit, flush };
}

// ---------------------------------------------------------------------------
// Message / tool conversion
// ---------------------------------------------------------------------------

export interface ConvertMessagesOptions {
  /** Backfill `reasoning_content: ''` on assistant turns (DeepSeek thinking). */
  backfillReasoning?: boolean;
  systemCacheSegments?: Array<{ content: string; cacheBreakpoint?: boolean }>;
}

export function convertMessagesOpenAI(
  messages: LLMMessage[],
  opts?: ConvertMessagesOptions,
): OpenAIMessage[] {
  const clean = sanitizeLLMMessages(messages);
  // DeepSeek thinking models expect reasoning_content on assistant turns (incl. tool calls).
  const backfillReasoning = !!opts?.backfillReasoning || clean.some((m) => !!m.reasoningContent);
  const splitSystemIntoSegments = !!opts?.systemCacheSegments && opts.systemCacheSegments.length >= 1;
  // The segment list replaces the system message ONCE, at its first occurrence.
  // Without this flag every `role:'system'` message expands into the FULL segment
  // list, so a request carrying two system messages would inject the segments
  // twice and drop the second message's content.
  let segmentsEmitted = false;

  // De-infect history: strip leaked `<invoke>` plaintext from previous turns so
  // it never reaches the model again (fixes the permanent re-feed loop).
  for (const m of clean) {
    if (m.role === 'system') continue;
    if (typeof m.content === 'string') {
      const cleaned = stripTextToolMarkup(m.content);
      if (cleaned !== m.content) m.content = cleaned;
    }
  }

  return clean.flatMap((m): OpenAIMessage | OpenAIMessage[] => {
    if (splitSystemIntoSegments && m.role === 'system' && !segmentsEmitted) {
      segmentsEmitted = true;
      return (opts!.systemCacheSegments!)
        .filter((seg) => seg.content.length > 0)
        .map((seg) => ({ role: 'system' as const, content: seg.content }));
    }

    if (m.role === 'tool') {
      return {
        role: 'tool' as const,
        content: sanitizeForLLM(stripTextToolMarkup(getTextContent(m.content))),
        tool_call_id: m.toolCallId ?? '',
      };
    }

    if (m.toolCalls?.length) {
      const msg: OpenAIMessage = {
        role: 'assistant' as const,
        content: getTextContent(m.content) || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function' as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      };
      if (m.reasoningContent || backfillReasoning) msg.reasoning_content = m.reasoningContent ?? '';
      return msg;
    }

    if (m.role === 'assistant' && (m.reasoningContent || backfillReasoning)) {
      return {
        role: 'assistant' as const,
        content: typeof m.content === 'string' ? m.content : getTextContent(m.content),
        reasoning_content: m.reasoningContent ?? '',
      };
    }

    if (Array.isArray(m.content)) {
      return {
        role: m.role,
        content: m.content.map((p: LLMContentPart) =>
          p.type === 'image_url'
            ? { type: 'image_url' as const, image_url: { url: p.image_url.url } }
            : { type: 'text' as const, text: p.text },
        ),
      };
    }

    return { role: m.role, content: m.content };
  });
}

export function convertToolsOpenAI(tools: LLMTool[]): OpenAIToolDef[] {
  const seen = new Set<string>();
  const out: OpenAIToolDef[] = [];
  for (const t of tools) {
    if (seen.has(t.name)) continue;
    seen.add(t.name);
    out.push({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Usage normalization
// ---------------------------------------------------------------------------

/**
 * Extract cache-read token count from an OpenAI-compatible usage payload.
 * Supports the two common upstream shapes:
 *  - OpenAI / OpenRouter: `usage.prompt_tokens_details.cached_tokens`
 *  - DeepSeek:            `usage.prompt_cache_hit_tokens` (top-level sibling)
 * Returns 0 when neither is present.
 */
export function extractCacheReadTokens(raw: Record<string, unknown> | undefined): number {
  if (!raw) return 0;
  const details = raw.prompt_tokens_details as Record<string, unknown> | undefined;
  const openaiCached = typeof details?.cached_tokens === 'number' ? details.cached_tokens : 0;
  const deepseekHit = typeof raw.prompt_cache_hit_tokens === 'number' ? raw.prompt_cache_hit_tokens : 0;
  return Math.max(openaiCached, deepseekHit);
}

export interface CacheHitRateInput {
  /** Provider id as the router knows it (`anthropic`, `openai`, `deepseek`, …). */
  provider?: string;
  /** Provider-REPORTED prompt/input tokens for this call. */
  promptTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * The ONE definition of "how big was the prompt, for cache purposes".
 *
 * Providers disagree about what `prompt_tokens` contains:
 *  - OpenAI-compatible (OpenAI / OpenRouter / DeepSeek / Markus gateway):
 *    `prompt_tokens` ALREADY includes the cached portion — cached reads are a
 *    subset of it, so the denominator is the number as reported.
 *  - Anthropic: `input_tokens` EXCLUDES the cached portion, and cache reads /
 *    writes are reported separately — so the real prompt is
 *    inputTokens + cache_read + cache_creation.
 *
 * An unknown provider is treated as OpenAI-shaped. That choice can only
 * UNDERSTATE the hit rate, never inflate it — a metric we cannot verify must
 * not be allowed to look good.
 */
export function cacheDenominator(input: CacheHitRateInput): number {
  const p = (input.provider ?? '').toLowerCase();
  const anthropicLike = p.includes('anthropic') || p.includes('claude');
  const denom = anthropicLike
    ? input.promptTokens + (input.cacheReadTokens ?? 0) + (input.cacheWriteTokens ?? 0)
    : input.promptTokens;
  return denom > 0 ? denom : 0;
}

/**
 * Cache-hit rate for one call, or `null` when the provider reported nothing.
 *
 * `null` rather than 0 on purpose: "we have no measurement" and "we measured a
 * 0% hit rate" are different facts, and collapsing them is how a broken cache
 * stays invisible behind a plausible-looking number.
 */
export function computeCacheHitRate(input: CacheHitRateInput): number | null {
  const denom = cacheDenominator(input);
  if (denom <= 0) return null;
  return Math.min(1, (input.cacheReadTokens ?? 0) / denom);
}

/**
 * Org-level cache-hit rate: **token-weighted**, never a mean of per-agent rates.
 *
 * Why this exists: the org endpoint used to average `stats.cacheHitRate` across
 * every listed agent (`sum(rate) / allAgents.length`). That is a mean of ratios,
 * and it is wrong in both directions:
 *   - idle agents contribute `0` to the numerator but a full `1` to the
 *     denominator, so one busy agent at 96% plus nine idle agents reports 9.6%;
 *   - a single agent that made one 100-token call outweighs an agent that moved
 *     200M tokens.
 *
 * A rate is only meaningful against the volume it was measured on, so the org
 * number must be Σ(cache reads) / Σ(prompt side) over agents that actually
 * REPORTED something. Agents with no reported samples are excluded, not counted
 * as zero — "no measurement" is not "0% hit".
 *
 * Returns `null` when nothing was measured at all: the caller must show
 * "unknown", never a fabricated 0.
 */
export function aggregateCacheHitRate(
  agents: ReadonlyArray<{ cacheReadReported: number; cacheDenominatorTotal: number }>,
): { cacheHitRate: number | null; cacheHitSamples: number } {
  let read = 0;
  let denom = 0;
  let samples = 0;
  for (const a of agents) {
    if (!Number.isFinite(a.cacheDenominatorTotal) || a.cacheDenominatorTotal <= 0) continue;
    read += Number.isFinite(a.cacheReadReported) ? a.cacheReadReported : 0;
    denom += a.cacheDenominatorTotal;
    samples++;
  }
  if (samples === 0 || denom <= 0) return { cacheHitRate: null, cacheHitSamples: 0 };
  return { cacheHitRate: Math.min(1, read / denom), cacheHitSamples: samples };
}

/**
 * Replay ratio: prompt tokens re-sent per output token produced.
 *
 * The cache-hit rate alone cannot tell you whether a workload is healthy: a run
 * can report 96% and still be pathological if every call replays 300k tokens.
 * Measured 2026-10-29 (GEO A2A burst): 218M prompt tokens produced 0.7M output
 * tokens — a ratio of ~308:1 at a 94–96% hit rate. This number is the cost
 * itself; the hit rate only explains part of it.
 */
export function computeReplayRatio(promptTokens: number, outputTokens: number): number | null {
  if (!Number.isFinite(promptTokens) || !Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  if (promptTokens <= 0) return null;
  return promptTokens / outputTokens;
}

export function normalizeOpenAIUsage(raw: Record<string, number> | undefined): LLMResponse['usage'] {
  const usage: LLMResponse['usage'] = {
    inputTokens: raw?.prompt_tokens ?? 0,
    outputTokens: raw?.completion_tokens ?? 0,
  };
  // raw is typed `number`-valued but may carry nested objects / sibling cache fields.
  const cached = extractCacheReadTokens(raw as unknown as Record<string, unknown>);
  if (cached > 0) usage.cacheReadTokens = cached;
  applyOpenAIUsageTimings(usage, raw as unknown as Record<string, unknown> | undefined);
  return usage;
}

/**
 * Some OpenAI-compatible servers (omlx / llama.cpp-style) put generation timing
 * inside the final `usage` object. The field names are not part of the OpenAI
 * contract, so this is additive and optional: absence means "use wall duration".
 *
 * Measured on qwen4-local: prompt_tokens=30, completion_tokens=80,
 * total_time=0.76s, time_to_first_token=0.13s, generation_duration=0.63s.
 * Treating total_time as generation time reports 105 tok/s where the actual
 * decode rate is 127 tok/s; with a 150k prompt prefill the gap is much larger.
 */
export function applyOpenAIUsageTimings(
  usage: LLMResponse['usage'],
  raw: Record<string, unknown> | undefined,
): void {
  if (!raw) return;
  const positiveMs = (value: unknown): number | undefined => {
    const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : undefined;
  };
  const ttft = positiveMs(raw['time_to_first_token']) ?? positiveMs(raw['time_to_first_visible_token']);
  if (ttft !== undefined) usage.timeToFirstTokenMs = ttft;
  const generation = positiveMs(raw['generation_duration']);
  if (generation !== undefined) usage.generationDurationMs = generation;
  // llama.cpp's native `timings` object uses *_ms fields.
  const timings = raw['timings'] as Record<string, unknown> | undefined;
  if (timings && typeof timings === 'object') {
    if (usage.timeToFirstTokenMs === undefined && typeof timings['prompt_ms'] === 'number' && timings['prompt_ms'] > 0) {
      usage.timeToFirstTokenMs = Math.round(timings['prompt_ms']);
    }
    if (usage.generationDurationMs === undefined && typeof timings['predicted_ms'] === 'number' && timings['predicted_ms'] > 0) {
      usage.generationDurationMs = Math.round(timings['predicted_ms']);
    }
  }
}

// ---------------------------------------------------------------------------
// Non-streaming response parsing
// ---------------------------------------------------------------------------

export interface ParseOpenAICompatResponseOptions {
  /** Optional hook for providers that recover tool calls emitted as plain text
   *  (e.g. DeepSeek) instead of the structured `tool_calls` field. */
  recoverTextToolCalls?: (content: string) => {
    toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    cleanedContent: string;
  };
}

export function parseOpenAICompatResponse(
  data: Record<string, unknown>,
  opts?: ParseOpenAICompatResponseOptions,
): LLMResponse {
  const choices = data.choices as Array<Record<string, unknown>> | undefined;
  if (!choices?.length) {
    throw new Error('No response choices from OpenAI-compatible provider');
  }

  const choice = choices[0];
  const message = choice.message as Record<string, unknown> | undefined;
  let content = typeof message?.content === 'string' ? message.content : '';

  const toolCallsData = message?.tool_calls as Array<Record<string, unknown>> | undefined;
  let toolCalls = toolCallsData?.map((tc: Record<string, unknown>) => ({
    id: String(tc.id ?? ''),
    name: String((tc.function as Record<string, unknown>)?.name ?? ''),
    arguments: JSON.parse(
      String((tc.function as Record<string, unknown>)?.arguments ?? '{}'),
    ) as Record<string, unknown>,
  }));

  const usage = normalizeOpenAIUsage(data.usage as Record<string, number> | undefined);
  let finishReason = FINISH_REASON_MAP[String(choice.finish_reason ?? 'stop')] ?? 'end_turn';

  // Mixed-output hygiene: even when structured tool_calls exist, the body may
  // still carry plaintext `<invoke>` markup (text-emitted tool calls). Always
  // strip it; only *adopt* recovered calls when the model gave none structured.
  if (opts?.recoverTextToolCalls) {
    const recovered = opts.recoverTextToolCalls(content);
    if (recovered.toolCalls.length) {
      content = recovered.cleanedContent;
      if (!toolCalls?.length) {
        toolCalls = recovered.toolCalls;
        finishReason = 'tool_use';
      }
    }
  }

  const reasoningContent =
    extractReasoningText(message?.reasoning_content) ||
    extractReasoningText(message?.reasoning) ||
    extractReasoningText(message?.thinking) ||
    extractReasoningText(message?.reasoning_details);

  // A response that carries tool calls (structured OR recovered from text) must
  // be treated as a tool turn — otherwise the agent loop drops the calls and
  // treats the text as a plain reply. Mirrors the normalization done for streams.
  if (toolCalls?.length && finishReason !== 'tool_use') finishReason = 'tool_use';

  const result: LLMResponse = {
    content,
    toolCalls: toolCalls?.length ? toolCalls : undefined,
    usage,
    finishReason,
  };
  if (reasoningContent) result.reasoningContent = reasoningContent;
  return result;
}

// ---------------------------------------------------------------------------
// SSE streaming accumulator (no I/O)
// ---------------------------------------------------------------------------

export interface SSEAccumulatorState {
  content: string;
  reasoningContent: string;
  toolCalls: Map<number, { id: string; name: string; args: string }>;
  finishReason: LLMResponse['finishReason'];
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  /** Raw last usage chunk (may carry provider extras such as `cost`). */
  lastRawUsage?: Record<string, unknown>;
}

export interface SSEHandlers {
  onThinking?(text: string): void;
  onText?(text: string): void;
  onToolStart?(call: { id: string; name: string }): void;
  onToolDelta?(call: { id: string }, text: string): void;
  onFinish?(reason: LLMResponse['finishReason']): void;
  onUsage?(usage: LLMResponse['usage'], raw: Record<string, unknown>): void;
}

/**
 * State machine for a streaming OpenAI-compatible `data:` chunk.
 *
 * Feed already-JSON-parsed chunks via `feed()`; the accumulator updates its
 * state and fires the given callbacks. It performs no I/O and owns no
 * timeouts — providers keep their own read loop / timeout semantics and call
 * back here per chunk.
 */
export function createSSEAccumulator() {
  const state: SSEAccumulatorState = {
    content: '',
    reasoningContent: '',
    toolCalls: new Map(),
    finishReason: 'end_turn',
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
  };

  return {
    state,

    feed(chunk: Record<string, unknown>, handlers: Partial<SSEHandlers> = {}): void {
      const choices = chunk.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      const delta = choice?.delta as Record<string, unknown> | undefined;

      const deltaReasoning = extractDeltaReasoning(delta);
      if (deltaReasoning) {
        state.reasoningContent += deltaReasoning;
        handlers.onThinking?.(deltaReasoning);
      }

      if (delta?.content) {
        const text = String(delta.content);
        state.content += text;
        handlers.onText?.(text);
      }

      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof tc.index === 'number' ? tc.index : 0;
          if (!state.toolCalls.has(idx)) {
            state.toolCalls.set(idx, { id: '', name: '', args: '' });
          }
          const existing = state.toolCalls.get(idx)!;
          if (tc.id) existing.id = String(tc.id);
          const fn = tc.function as Record<string, unknown> | undefined;
          if (fn?.name) {
            existing.name = String(fn.name);
            handlers.onToolStart?.({ id: existing.id, name: existing.name });
          }
          if (fn?.arguments) {
            existing.args += String(fn.arguments);
            handlers.onToolDelta?.({ id: existing.id }, String(fn.arguments));
          }
        }
      }

      const finishRaw =
        choice?.finish_reason !== undefined && choice?.finish_reason !== null
          ? String(choice.finish_reason)
          : '';
      if (finishRaw) {
        state.finishReason = FINISH_REASON_MAP[finishRaw] ?? 'end_turn';
        handlers.onFinish?.(state.finishReason);
      }

      if (chunk.usage && typeof chunk.usage === 'object') {
        const u = chunk.usage as Record<string, unknown>;
        state.promptTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
        state.completionTokens = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
        const cached = extractCacheReadTokens(u);
        if (cached > 0) state.cachedTokens = cached;
        state.lastRawUsage = chunk.usage as Record<string, unknown>;
        handlers.onUsage?.(normalizeOpenAIUsage(u as Record<string, number>), chunk.usage as Record<string, unknown>);
      }
    },

    /** Finalize streamed tool calls: parse arguments JSON and drop nameless calls. */
    finalizeToolCalls(): Array<{ id: string; name: string; arguments: Record<string, unknown> }> {
      return [...state.toolCalls.values()]
        .filter((tc) => tc.name)
        .map((tc) => ({
          id: tc.id,
          name: tc.name,
          // Malformed partial JSON (stream cut mid-argument) must not throw.
          arguments: tc.args ? safeParseJson(tc.args) : {},
        }));
    },
  };
}

export function safeParseJson(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}
