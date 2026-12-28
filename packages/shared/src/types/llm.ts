import type { ModelTier } from './model-catalog.js';

export type LLMProvider = 'anthropic' | 'openai' | 'openai-codex' | 'siliconflow' | 'openrouter' | 'trustedrouter' | 'google' | 'ollama' | 'minimax' | 'zai' | 'deepseek' | 'markus' | 'custom';

export type LLMAuthType = 'api-key' | 'oauth' | 'setup-token';

/**
 * Reasoning effort levels, in escalation order. One vocabulary shared by the
 * settings UI, the per-agent config and every provider adapter: each adapter
 * maps these to its own wire spelling (`reasoning_effort`, `reasoning.effort`,
 * `thinking.budget_tokens`, `thinkingConfig.thinkingBudget`).
 *
 * Not every model offers all of them — the supported subset comes from the
 * model catalog (`ModelDefinition.reasoningEffortLevels`).
 */
export const REASONING_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffortLevel = (typeof REASONING_EFFORT_LEVELS)[number];

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number;
  accountId?: string;
}

export interface OAuthProviderConfig {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  scope?: string;
  callbackPort?: number;
}

export interface AuthProfile {
  id: string;
  provider: string;
  authType: LLMAuthType;
  label?: string;
  createdAt: number;
  updatedAt: number;
  apiKey?: string;
  oauth?: OAuthTokens;
  setupToken?: string;
}

export interface LLMProviderConfig {
  provider: LLMProvider;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  temperature?: number;
  /** Non-stream chat request timeout in milliseconds (default: 90s). Does not lower stream idle timeout. */
  timeoutMs?: number;
  /** Max idle gap between stream chunks in milliseconds (default: 180s). Independent of timeoutMs. */
  streamTimeoutMs?: number;
  /**
   * Image generation request timeout in milliseconds (default: 600s / 10min).
   * Generative media (diffusion) is naturally slower than chat; the default is
   * deliberately generous so local/self-hosted model servers (diffusers, vLLM)
   * that cold-load weights on the first request do not abort mid-generation.
   */
  imageGenerationTimeoutMs?: number;
  /** Text-to-speech request timeout in milliseconds (default: 600s / 10min). */
  ttsTimeoutMs?: number;
  /** Speech-to-text request timeout in milliseconds (default: 600s / 10min). */
  sttTimeoutMs?: number;
  /** Video generation request timeout in milliseconds (default: 600s / 10min). */
  videoGenerationTimeoutMs?: number;
  /** Typed-probability decision request timeout in milliseconds (default: 60s). */
  decisionTimeoutMs?: number;
  /** Max retries for transient HTTP/network failures (default: 3). */
  maxRetries?: number;
  /** Base exponential-backoff delay in ms for retries (default: 500). */
  retryBaseDelayMs?: number;
  /** Cap for Retry-After waits in ms, so a single turn cannot sleep for minutes (default: 60s). */
  maxRetryAfterMs?: number;
  authType?: LLMAuthType;
  authProfileId?: string;
  /**
   * Hub-served, geo-aware model catalog URL. Used to list allowed models.
   * Chat and hosted search use the OpenRouter member key (`apiKey` / `sk-or-…`).
   */
  modelsUrl?: string;
  /**
   * Endpoint serving TypeSafe-style decision models (`decide` tool).
   *
   * Decision models are NOT served on `/chat/completions`, and different
   * gateways expose them at different paths (OpenRouter: `/api/alpha/decisions`;
   * native TypeSafe: `/v1/systemone`). Known gateways are resolved
   * automatically from `baseUrl`; set this for anything else so a new gateway
   * never requires a code change.
   */
  decisionsUrl?: string;
  /** Hub API base (for POST /api/user/cu/sync on credit recovery). */
  hubUrl?: string;
  /** Hub JWT / session token for cu/sync. Falls back to MARKUS_HUB_TOKEN / ~/.markus/hub-token. */
  hubToken?: string;
  /** @deprecated Legacy Worker subscription key — ignored; stripped on save. */
  subscriptionKey?: string;
  /** @deprecated Legacy Cloudflare Worker proxy URL — ignored; stripped on save. */
  proxyUrl?: string;
  /** @deprecated Legacy Hub search facade URL — ignored. */
  searchUrl?: string;
  /** @deprecated Legacy Worker toggle — ignored. */
  workerEnabled?: boolean;
}

export interface ModelCostConfig {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelDefinition {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  cost: ModelCostConfig;
  reasoning?: boolean;
  /**
   * Reasoning-effort levels this model accepts, in escalation order (e.g.
   * `['none','high','max']` for DeepSeek V4). Empty/absent = the model has no
   * reasoning-effort control, so the UI hides the selector and requests carry
   * no effort field. Single source: the model catalog.
   */
  reasoningEffortLevels?: string[];
  /** Level to use when the user has not picked one (catalog default). */
  defaultReasoningEffort?: string;
  inputTypes?: Array<'text' | 'image'>;
  description?: string;
  /** Model quality tier for routing decisions */
  tier?: ModelTier;
  /** Multimodal capability flags (e.g. 'imageGeneration', 'tts', 'stt', 'videoGeneration') */
  capabilities?: string[];
  /** Hub catalog route when present (always openrouter for Markus Provider). */
  route?: 'openrouter';
  /**
   * Where this entry came from: `live` = the provider's own model-list endpoint
   * (authoritative), `builtin` = Markus' static metadata table (offline fallback,
   * or media models which never appear in a /models listing). Consumers use this
   * to label a model honestly instead of keeping their own hard-coded id list.
   */
  source?: 'live' | 'builtin' | 'custom';
}

export interface EnhancedProviderSettings {
  name: string;
  displayName?: string;
  model: string;
  baseUrl?: string;
  configured: boolean;
  enabled: boolean;
  apiKeyPreview?: string;
  apiKeySource?: 'config' | 'env' | 'oauth';
  contextWindow?: number;
  maxOutputTokens?: number;
  cost?: ModelCostConfig;
  models?: ModelDefinition[];
  authType?: LLMAuthType;
  oauthConnected?: boolean;
  oauthAccountId?: string;
  /**
   * Outcome of the last model-list probe for this provider.
   * `configured` only means "a config row exists"; this says whether the
   * endpoint actually answered. Absent until a probe has run in this process.
   * Read-only here: GET /api/settings/llm never probes, it only reports.
   */
  probe?: { ok: boolean; at: number; error?: string };
}

export interface EnhancedLLMSettings {
  defaultProvider: string;
  autoFallback?: boolean;
  /** Global text routing default (provider + model). Used by Chat model picker label. */
  routingDefaultModel?: { provider: string; model: string } | null;
  /** Global reasoning-effort default (applies when the chosen model supports it). */
  routingDefaultReasoningEffort?: ReasoningEffortLevel | null;
  providers: Record<string, EnhancedProviderSettings>;
}

export interface LLMRequest {
  messages: LLMMessage[];
  tools?: LLMTool[];
  /** Override the model for this specific request (provider-dependent). */
  model?: string;
  maxTokens?: number;
  temperature?: number;
  /** Reasoning-effort level for this request (maps to each provider's own knob). */
  reasoningEffort?: ReasoningEffortLevel;
  stopSequences?: string[];
  metadata?: {
    agentId?: string;
    taskId?: string;
    sessionId?: string;
    purpose?: string;
  };
  /** Enable Anthropic server-side context compaction (beta) */
  compaction?: boolean;
  /** Structured system prompt segments for cache-aware providers. Each
   *  segment with `cacheBreakpoint: true` hints the provider to insert a
   *  cache checkpoint at the end of that segment (e.g. Anthropic cache_control). */
  systemCacheSegments?: Array<{ content: string; cacheBreakpoint?: boolean }>;
}

export type LLMContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | LLMContentPart[];
  toolCallId?: string;
  toolCalls?: LLMToolCall[];
  /** Provider-specific reasoning/thinking content (e.g. DeepSeek reasoning_content) that must be round-tripped. */
  reasoningContent?: string;
  /** Hint for providers that support explicit cache breakpoints (e.g. Anthropic).
   *  When true, the provider should mark this message as a cache boundary so that
   *  all preceding messages form a cacheable prefix. */
  cacheBreakpoint?: boolean;
}

/** Extract plain text from a message's content (ignoring image parts). */
export function getTextContent(content: string | LLMContentPart[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p): p is Extract<LLMContentPart, { type: 'text' }> => p.type === 'text')
    .map(p => p.text)
    .join('');
}

export interface LLMTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMResponse {
  content: string;
  toolCalls?: LLMToolCall[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Provider-reported time to the first visible token (ms), when available. */
    timeToFirstTokenMs?: number;
    /** Provider-reported generation-phase duration (ms, excludes prompt prefill). */
    generationDurationMs?: number;
  };
  finishReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'content_filter';
  /** Anthropic compaction summary (present when compaction triggers) */
  compactionContent?: string;
  /** Provider-specific reasoning/thinking content (e.g. DeepSeek reasoning_content) that must be round-tripped. */
  reasoningContent?: string;
  /** Compute Units charged by Markus proxy (from x-cu-cost header). */
  cuCost?: number;
  /** Low-credit warning to display after this response (e.g. "Credits running low"). */
  creditWarning?: string;
}

export interface SubagentProgressEvent {
  eventType: 'started' | 'tool_start' | 'tool_end' | 'thinking' | 'iteration' | 'completed' | 'error';
  content: string;
  metadata?: Record<string, unknown>;
}

export interface LLMStreamEvent {
  type: 'text_delta' | 'tool_call_start' | 'tool_call_delta' | 'tool_call_end' | 'message_end' | 'agent_tool' | 'thinking_delta' | 'tool_output' | 'subagent_progress';
  text?: string;
  thinking?: string;
  toolCall?: Partial<LLMToolCall>;
  usage?: { inputTokens: number; outputTokens: number };
  finishReason?: LLMResponse['finishReason'];
  // agent_tool event fields
  tool?: string;
  phase?: 'start' | 'end';
  success?: boolean;
  arguments?: unknown;
  result?: string;
  error?: string;
  durationMs?: number;
  // subagent_progress event fields
  subagentEvent?: SubagentProgressEvent;
}
