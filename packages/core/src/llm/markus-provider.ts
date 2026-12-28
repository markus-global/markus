/**
 * MarkusProvider — OpenRouter-only LLM provider.
 *
 * Chat / multimodal use the Hub-issued member key (`sk-or-…`) against OpenRouter.
 * Hosted search also uses that member key (see web-search.ts).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createLogger,
  getTextContent,
  markusPath,
  type LLMMessage,
  type LLMProviderConfig,
  type LLMRequest,
  type LLMResponse,
  type LLMStreamEvent,
  type LLMTool,
  type ProviderCapabilities,
} from '@markus/shared';
import {
  CREDIT_EXCEEDED_MSG,
  UPSTREAM_BILLING_MISMATCH_MSG,
  PROVIDER_TOS_BLOCKED_CODE,
  PROVIDER_TOS_BLOCKED_HINT,
  isProviderTosBlockedMessage,
  defaultVoiceForModel,
  formatUpstreamMediaError,
  isCreditExhaustedHttp,
  parseOpenRouterAffordableTokens,
  parseOpenRouterPromptAffordableTokens,
  clampReservationMaxTokens,
  clampMaxTokensToRemainingAfford,
  type MultiModalProviderInterface,
  type MultiModalToolSchemas,
  type ImageGenOptions,
  type ImageResult,
  type TTSOptions,
  type AudioResult,
  type STTOptions,
  type VideoGenOptions,
  type VideoResult,
  parseDecisionResponse,
  resolveDecisionsEndpoint,
  type DecisionRequest,
  type DecisionResult,
} from './provider.js';
import {
  buildOpenAICompatEndpoint,
  buildOpenRouterReasoning,
  convertMessagesOpenAI,
  convertToolsOpenAI,
  parseOpenAICompatResponse,
  createSSEAccumulator,
  isOpenRouterReasoningModel,
  recoverTextToolCalls,
  createSafeTextEmitter,
  stripToolNoise,
} from './provider-helpers.js';

/** Re-export for callers/tests that import helpers from this module. */
export {
  CREDIT_EXCEEDED_MSG,
  UPSTREAM_BILLING_MISMATCH_MSG,
  formatUpstreamMediaError,
  isCreditExhaustedHttp,
  parseOpenRouterAffordableTokens,
  parseOpenRouterPromptAffordableTokens,
  clampReservationMaxTokens,
  clampMaxTokensToRemainingAfford,
} from './provider.js';
// normalizeMarkusHubOrigin exported above with resolveMarkusRoute

const log = createLogger('markus-provider');

/** Models that should request visible reasoning tokens via OpenRouter. */
function shouldEnableOpenRouterReasoning(modelId: string): boolean {
  if (isOpenRouterReasoningModel(modelId)) return true;
  const id = stripMarkusNamespace(modelId).toLowerCase();
  const cached = cachedModelList?.find(
    (m) => stripMarkusNamespace(m.id).toLowerCase() === id,
  );
  return !!cached?.supports_reasoning;
}

// ---------------------------------------------------------------------------
// CU (Compute Unit) cache
// ---------------------------------------------------------------------------

interface CUEntry {
  inputTokens: number;
  outputTokens: number;
  timestamp: number;
}

/**
 * Lightweight in-memory CU usage cache.
 * Keeps track of CU consumption within the provider — no DB, no persistence.
 * Used for diagnostic / near-real-time feedback rather than billing.
 */
class CUCache {
  private entries: CUEntry[] = [];
  private readonly MAX_ENTRIES = 100;

  add(inputTokens: number, outputTokens: number): void {
    this.entries.push({ inputTokens, outputTokens, timestamp: Date.now() });
    if (this.entries.length > this.MAX_ENTRIES) {
      this.entries = this.entries.slice(-this.MAX_ENTRIES);
    }
  }

  /** Total tokens consumed across all cached entries (diagnostic, not billing). */
  getTotal(): { inputTokens: number; outputTokens: number } {
    let inputTokens = 0;
    let outputTokens = 0;
    for (const e of this.entries) {
      inputTokens += e.inputTokens;
      outputTokens += e.outputTokens;
    }
    return { inputTokens, outputTokens };
  }

  clear(): void {
    this.entries = [];
  }
}

// ---------------------------------------------------------------------------
// Route resolution (exported for tests)
// ---------------------------------------------------------------------------

/** @deprecated Always openrouter — kept for tests / call-site compatibility. */
export type MarkusRoute = 'openrouter';

export interface MarkusRouteCatalogEntry {
  id: string;
  route?: string | null;
  /** @deprecated Unused — catalog ids are OR slugs; kept for call-site compat. */
  upstream_model?: string | null;
}

/** Always OpenRouter (Markus Provider uses Hub-issued OR member key). */
export function resolveMarkusRoute(
  _modelId?: string | null,
  _catalog?: MarkusRouteCatalogEntry[] | null,
): MarkusRoute {
  return 'openrouter';
}

/**
 * Apex `markus.global` 307s to `www.markus.global`. Node/fetch strips
 * `Authorization` on that cross-origin redirect → cu/sync 401 forever.
 * Always prefer the www origin for Hub API calls.
 */
export function normalizeMarkusHubOrigin(originOrUrl: string): string {
  const raw = (originOrUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (u.hostname === 'markus.global') {
      u.hostname = 'www.markus.global';
    }
    return u.origin;
  } catch {
    return raw;
  }
}

/**
 * Normalize an outgoing model id before sending it to OpenRouter.
 *
 * Catalog / routing ids are OpenRouter slugs (e.g. `deepseek/deepseek-v4-flash`).
 * A legacy `markus/` prefix (e.g. `markus/openai/gpt-image-1`) is stripped so
 * OpenRouter receives the bare vendor slug. Un-prefixed slugs pass through.
 */
export function stripMarkusNamespace(modelId: string | undefined | null): string {
  const id = (modelId ?? '').trim();
  return id.replace(/^markus\//i, '');
}

// ---------------------------------------------------------------------------
// MarkusProvider
// ---------------------------------------------------------------------------

const DEFAULT_OR_BASE_URL = 'https://openrouter.ai/api/v1';
/** Placeholder until Hub catalog is fetched; never a real OpenRouter id. */
const DEFAULT_MODEL = '';

/** `exp` claim of a Hub JWT in epoch-ms; 0 when absent / undecodable. */
function hubTokenExpMs(token: string): number {
  try {
    const part = token.split('.')[1];
    if (!part) return 0;
    const payload = JSON.parse(
      Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8'),
    ) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}
const CLIENT_ID = 'markus-desktop/1.0';
const CHAT_TIMEOUT_MS = 90_000;
/** Max idle gap between stream chunks (also covers TTFT). Reset on every chunk. */
const STREAM_TIMEOUT_MS = 180_000;
/** Absolute wall-clock cap for one stream request (prevents runaway hangs). */
const STREAM_HARD_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

/** Clamp an integer to [min, max]; returns fallback when value is not finite. */
function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Parse a Hub credit field, keeping "absent / unusable" distinct from a real `0`.
 *
 * Returns `null` when the field is missing or not a finite number. Callers MUST
 * treat `null` as "sync unavailable", never as "zero balance" — collapsing the
 * two is what let an unrecognised Hub response body hard-stop every user's chat.
 */
function parseCreditField(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Parse OpenRouter / RFC7231 `Retry-After` (seconds or HTTP-date) to ms.
 * @see https://openrouter.ai/docs/api_reference/limits
 */
export function parseRetryAfterMs(res: Response, maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const asSec = Number(raw);
  if (Number.isFinite(asSec) && asSec >= 0) {
    return Math.min(asSec * 1000, maxRetryAfterMs);
  }
  const asDate = Date.parse(raw);
  if (Number.isFinite(asDate)) {
    return Math.min(Math.max(0, asDate - Date.now()), maxRetryAfterMs);
  }
  return null;
}

function retryDelayMs(
  res: Response | undefined,
  attempt: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
): number {
  const fromHeader = res ? parseRetryAfterMs(res, maxRetryAfterMs) : null;
  if (fromHeader !== null) return fromHeader;
  return baseDelayMs * Math.pow(2, attempt);
}

const CREDIT_MUTE_KEY = 'markus:credit-notif-muted';
let _lastCreditNotifTs = 0;

function fireCreditExhaustedEvent(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.dispatchEvent !== 'function') return;
  try {
    const ls = g.localStorage as { getItem(k: string): string | null } | undefined;
    if (ls?.getItem(CREDIT_MUTE_KEY)) return;
  } catch { /* */ }
  const now = Date.now();
  if (now - _lastCreditNotifTs < 5 * 60_000) return;
  _lastCreditNotifTs = now;
  (g.dispatchEvent as (e: unknown) => void)(new (g.CustomEvent as typeof CustomEvent)('markus:credit-exhausted'));
}

export interface MarkusModelInfo {
  id: string;
  display_name: string;
  capability: string;
  tier: string;
  context_window: number;
  max_output_tokens: number;
  supports_vision: boolean;
  supports_reasoning: boolean;
  is_default?: boolean;
  input_modalities?: string[];
  output_modalities?: string[];
  /** Hub-derived tags: vision | imageGeneration | tts | audioOutput | stt | audioInput | videoGeneration */
  capabilities?: string[];
  /** Always openrouter when present; Hub no longer emits worker routes. */
  route?: string;
}

let cachedModelList: MarkusModelInfo[] | null = null;
let modelListExpiry = 0;
const MODEL_LIST_TTL_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Last-good on-disk catalog. The in-memory cache lives for one process only,
 * so every cold start paid a blocking Hub round-trip before `listen` just to
 * give the first turn real context-window values (measured 2026-12-23: ~0.74s
 * of a 1.6s cold start). Persisting the last successful payload lets the next
 * start serve those values instantly and refresh in the background instead.
 * Same home directory as the rest of the runtime state (`~/.markus`).
 */
const MODEL_LIST_CACHE_FILENAME = 'markus-model-catalog-cache.json';

/** Drop the in-memory Hub catalog cache (e.g. after reconnect). */
export function clearMarkusModelListCache(): void {
  cachedModelList = null;
  modelListExpiry = 0;
}

/**
 * Test seam: swap the home directory the last-good cache lives in. The path is
 * resolved lazily so a test can point `markusHome()` at a temp dir without
 * re-importing the module.
 */
export function setModelListCacheDir(dir: string | null): void {
  cacheDirOverride = dir;
}
let cacheDirOverride: string | null = null;

function modelListCachePath(): string {
  return cacheDirOverride !== null
    ? join(cacheDirOverride, MODEL_LIST_CACHE_FILENAME)
    : markusPath(MODEL_LIST_CACHE_FILENAME);
}

/** Read the persisted last-good catalog. Never throws; null when absent/corrupt. */
function readPersistedModelList(): MarkusModelInfo[] | null {
  try {
    const raw = readFileSync(modelListCachePath(), 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed as MarkusModelInfo[];
  } catch {
    return null;
  }
}

/** Persist the last-good catalog for the next cold start. Never throws. */
function persistModelList(models: MarkusModelInfo[]): void {
  try {
    const path = modelListCachePath();
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(models), 'utf-8');
  } catch (err) {
    log.warn('Failed to persist Markus model list cache', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function looksLikeWorkerBase(url: string): boolean {
  return /localhost:8787|127\.0\.0\.1:8787|workers\.dev|markus-proxy/i.test(url);
}

/**
 * Fold a configured base back to an API **root** (`<origin>[/prefix]/v1`).
 *
 * Why this exists: the only path this provider is allowed to call is
 * `<root>/chat/completions` (plus the sibling media paths). A base that already
 * points AT an endpoint (`…/api/v1/chat/completions`), carries a query/hash, or
 * repeats a version segment makes the composed path something the upstream
 * refuses with `400 {"error":{"message":"Request path cannot be relayed"}}` —
 * a message that names no lever, and whose wording ("relayed") sends readers
 * hunting for a network proxy they never configured. Folding here makes the
 * wrong shape unrepresentable instead of leaving it to per-call-site luck.
 */
function normaliseMarkusApiBase(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // Not an absolute URL — leave it untouched; the caller reports it.
    return value.replace(/\/+$/, '');
  }
  parsed.search = '';
  parsed.hash = '';
  parsed.pathname = parsed.pathname
    // A trailing endpoint segment is ours to append, never the base's.
    .replace(/\/(chat\/completions|completions|messages|images|videos|models)\/?$/i, '')
    .replace(/\/audio\/(speech|transcriptions)\/?$/i, '')
    // `…/v1/v1` → `…/v1`
    .replace(/\/(v\d+)\/\1(?=\/|$)/gi, '/$1')
    .replace(/\/+$/, '');
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * Render a non-2xx upstream reply as an error the reader can act on.
 *
 * The upstream body alone is not enough: `Request path cannot be relayed` names
 * neither the URL that was called nor the setting that made it wrong. The
 * endpoint and the configured base are the two levers — always name them, and
 * for the path-rejection class say explicitly that this is not a network-proxy
 * problem (that misreading is what the "relayed" wording invites).
 */
function describeUpstreamFailure(
  status: number,
  body: string,
  endpoint: string,
  base: string,
  diag?: { server?: string; cfRay?: string },
): string {
  const text = `Markus proxy error ${status}: ${body}`;
  // Who answered is a fact, not an inference: OpenRouter sits behind Cloudflare,
  // so a genuine reply always carries `cf-ray`. Its absence is the single
  // cheapest way to prove the answer did not come from OpenRouter at all.
  const who = `server=${diag?.server ?? '(none)'}; cf-ray=${diag?.cfRay ?? '(none)'}`;
  // A provider Terms-of-Service access block is an entitlement refusal, not a
  // fault. The vendor body alone ("…violation of provider Terms Of Service")
  // reads like a moderation or key problem, which is what sends readers hunting
  // an innocent prompt or balance. Named apart it is actionable: switching model
  // works, retrying cannot, and a proxy "fix" puts the account at risk.
  if (status === 403 && isProviderTosBlockedMessage(body)) {
    return `${PROVIDER_TOS_BLOCKED_CODE}: ${text} — ${PROVIDER_TOS_BLOCKED_HINT} (request: ${endpoint}; ${who})`;
  }
  const pathRejected = /cannot be relayed|invalid (request )?path|not a valid (api )?path/i.test(body);
  if (!pathRejected) return `${text} (request: ${endpoint}; ${who})`;
  return `${text} (request: ${endpoint}; baseUrl: ${base || 'default'}; ${who}) — ` +
    'the URL above is the canonical OpenRouter endpoint, so an answer that says it cannot relay ' +
    'that path did not come from OpenRouter: something between this machine and openrouter.ai ' +
    'answered instead (TUN-mode VPN, a hosts entry, a DNS override, or a corporate gateway). ' +
    'Real OpenRouter replies always carry a cf-ray header — cf-ray=(none) above is the proof.';
}

export class MarkusProvider implements MultiModalProviderInterface {
  readonly name = 'markus';
  model: string;
  /** OpenRouter member key (`sk-or-…`). */
  private apiKey: string;
  /** OpenRouter OpenAI-compatible base (…/api/v1). */
  private baseUrl: string;
  /** Optional per-provider output cap. When unset, max_tokens is omitted so
   *  the upstream applies the model's own limit — no hardcoded default. */
  private maxTokens?: number;
  private chatTimeoutMs: number;
  private streamTimeoutMs: number;
  /** Generative-media client timeouts; each independently configurable per
   *  provider (defaults match the historical hardcoded ceilings). */
  private imageGenerationTimeoutMs: number;
  private ttsTimeoutMs: number;
  private sttTimeoutMs: number;
  private videoGenerationTimeoutMs: number;
  private decisionTimeoutMs: number;
  private cuCache = new CUCache();
  /** Hub-served geo-aware model catalog URL. */
  private modelsUrl = '';
  /** Optional Hub base for POST /api/user/cu/sync recovery. */
  private hubUrl = '';
  private hubToken = '';
  private lastCuSyncAt = 0;
  private maxRetries = DEFAULT_MAX_RETRIES;
  private retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS;
  private maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS;
  /**
   * Explicit decisions endpoint. When unset it is resolved from the effective
   * OpenRouter base (`/api/alpha/decisions`). Kept overridable so a different
   * gateway never requires a code change.
   */
  private decisionsUrl?: string;

  constructor(config?: LLMProviderConfig) {
    this.model = config?.model ?? DEFAULT_MODEL;
    this.apiKey = config?.apiKey ?? '';
    this.baseUrl = config?.baseUrl ?? DEFAULT_OR_BASE_URL;
    this.decisionsUrl = config?.decisionsUrl;
    this.maxTokens = config?.maxTokens;
    this.chatTimeoutMs = config?.timeoutMs ?? CHAT_TIMEOUT_MS;
    // Stream idle is independent of chat timeoutMs — never inherit a lower chat
    // timeout (e.g. 90s) or long reasoning / sparse SSE gaps abort mid-reply.
    this.streamTimeoutMs = config?.streamTimeoutMs ?? STREAM_TIMEOUT_MS;
    // Generative-media client timeouts; each independently configurable per
    // provider. Default: generous 10min — media synthesis through OpenRouter
    // and self-hosted servers can take minutes on first use.
    this.imageGenerationTimeoutMs = config?.imageGenerationTimeoutMs ?? 600_000;
    this.ttsTimeoutMs = config?.ttsTimeoutMs ?? 600_000;
    this.sttTimeoutMs = config?.sttTimeoutMs ?? 600_000;
    this.videoGenerationTimeoutMs = config?.videoGenerationTimeoutMs ?? 600_000;
    this.decisionTimeoutMs = config?.decisionTimeoutMs ?? 60_000;
    this.applyRetryConfig(config);
    this.modelsUrl = config?.modelsUrl ?? process.env['MARKUS_MODELS_URL'] ?? '';
    this.hubUrl = config?.hubUrl ?? process.env['MARKUS_HUB_URL'] ?? '';
    this.hubToken = config?.hubToken ?? process.env['MARKUS_HUB_TOKEN'] ?? '';
    if (this.baseUrl && looksLikeWorkerBase(this.baseUrl)) {
      this.baseUrl = DEFAULT_OR_BASE_URL;
    } else {
      this.baseUrl = normaliseMarkusApiBase(this.baseUrl);
    }
  }

  /** Retry knobs: explicit config wins, then env vars, then defaults. */
  private applyRetryConfig(config?: LLMProviderConfig): void {
    const envRetries = Number(process.env['MARKUS_MAX_RETRIES']);
    const envBase = Number(process.env['MARKUS_RETRY_BASE_DELAY_MS']);
    const envCap = Number(process.env['MARKUS_MAX_RETRY_AFTER_MS']);
    this.maxRetries = clampInt(config?.maxRetries ?? envRetries, 0, 10, DEFAULT_MAX_RETRIES);
    this.retryBaseDelayMs = clampInt(config?.retryBaseDelayMs ?? envBase, 0, 60_000, DEFAULT_RETRY_BASE_DELAY_MS);
    this.maxRetryAfterMs = clampInt(config?.maxRetryAfterMs ?? envCap, 0, 300_000, DEFAULT_MAX_RETRY_AFTER_MS);
  }

  configure(config: LLMProviderConfig): void {
    if (config.model) this.model = config.model;
    if (config.apiKey) this.apiKey = config.apiKey;
    if (config.baseUrl) {
      this.baseUrl = looksLikeWorkerBase(config.baseUrl)
        ? DEFAULT_OR_BASE_URL
        : normaliseMarkusApiBase(config.baseUrl);
    }
    if (config.maxTokens) this.maxTokens = config.maxTokens;
    if (config.modelsUrl !== undefined) this.modelsUrl = config.modelsUrl;
    if (config.hubUrl !== undefined) this.hubUrl = config.hubUrl;
    if (config.hubToken !== undefined) this.hubToken = config.hubToken;
    if (config.timeoutMs) this.chatTimeoutMs = config.timeoutMs;
    if (config.streamTimeoutMs) this.streamTimeoutMs = config.streamTimeoutMs;
    if (config.imageGenerationTimeoutMs !== undefined) this.imageGenerationTimeoutMs = config.imageGenerationTimeoutMs;
    if (config.ttsTimeoutMs !== undefined) this.ttsTimeoutMs = config.ttsTimeoutMs;
    if (config.sttTimeoutMs !== undefined) this.sttTimeoutMs = config.sttTimeoutMs;
    if (config.videoGenerationTimeoutMs !== undefined) this.videoGenerationTimeoutMs = config.videoGenerationTimeoutMs;
    if (config.decisionTimeoutMs !== undefined) this.decisionTimeoutMs = config.decisionTimeoutMs;
    // Retry knobs follow the same precedence on re-configure (env re-read too).
    this.applyRetryConfig(config);
  }

  /** Whether OpenRouter credentials are available. */
  private hasOpenRouterCreds(): boolean {
    return !!this.effectiveOpenRouterKey();
  }

  private effectiveOpenRouterKey(): string {
    if (this.apiKey && this.apiKey.startsWith('sk-or-')) return this.apiKey;
    if (this.apiKey && !/^markus[_-]/i.test(this.apiKey)) return this.apiKey;
    const env = process.env['MARKUS_OPENROUTER_KEY'] || process.env['OPENROUTER_API_KEY'] || '';
    return env;
  }

  private effectiveOpenRouterBase(): string {
    const base = this.baseUrl?.replace(/\/+$/, '') || '';
    if (base && !looksLikeWorkerBase(base)) return base;
    return DEFAULT_OR_BASE_URL;
  }

  private resolveRequestTarget(_modelId: string): {
    route: MarkusRoute;
    url: string;
    authKey: string;
  } {
    const key = this.effectiveOpenRouterKey();
    if (!key) {
      throw new Error('Markus OpenRouter apiKey not configured — reconnect to Hub');
    }
    return {
      route: 'openrouter',
      url: `${this.effectiveOpenRouterBase()}/chat/completions`,
      authKey: key,
    };
  }

  /** Latest CU quota info from the proxy response headers. */
  private lastQuotaInfo: { cuCost: number; cuRemaining: number; cuLimit: number } | null = null;
  /**
   * Soft-stop hint from plan remaining credits.
   * null = unknown (do not soft-block); 0 = refuse new requests locally.
   * Upstream 402 remains the network-level stop.
   */
  private hubRemainingHint: number | null = null;
  private totalCuUsed = 0;
  private cuUsedToday = 0;
  private todayCutoffDate = new Date().toISOString().slice(0, 10);
  /** Direct path: last/aggregate usage cost for local UX only (not ledgered by this client). */
  private lastCostUsd = 0;
  private totalCostUsd = 0;
  /** Last OpenRouter prompt-token afford ceiling (from 402 "Prompt tokens limit exceeded"). */
  private lastPromptAffordTokens: number | null = null;
  /** When lastPromptAffordTokens was recorded (stale afford must not permanently block). */
  private lastPromptAffordAt = 0;
  /** Last observed prompt token count (from usage) for proactive max_tokens clamp. */
  private lastPromptTokensEstimate: number | null = null;

  /** Ignore cached OR prompt-afford after this (key top-ups / pack shrinks invalidate it). */
  private static readonly PROMPT_AFFORD_TTL_MS = 90_000;

  /** Prompt-token budget hint for context packing (null if unknown / expired). */
  getLastPromptAffordTokens(): number | null {
    if (this.lastPromptAffordTokens === null) return null;
    if (Date.now() - this.lastPromptAffordAt > MarkusProvider.PROMPT_AFFORD_TTL_MS) {
      log.info('Clearing stale OpenRouter prompt afford', {
        promptAffordTokens: this.lastPromptAffordTokens,
        ageMs: Date.now() - this.lastPromptAffordAt,
      });
      this.lastPromptAffordTokens = null;
      this.lastPromptAffordAt = 0;
      return null;
    }
    return this.lastPromptAffordTokens;
  }

  /** Drop cached afford after a successful turn or when Hub shows healthy OR USD. */
  clearPromptAffordHint(reason?: string): void {
    if (this.lastPromptAffordTokens === null) return;
    log.info('Clearing OpenRouter prompt afford hint', {
      promptAffordTokens: this.lastPromptAffordTokens,
      reason: reason ?? 'manual',
    });
    this.lastPromptAffordTokens = null;
    this.lastPromptAffordAt = 0;
  }

  /**
   * Fetch available models from the Hub live catalog. Cached 10 minutes.
   *
   * Cold-start path: when the in-memory cache is empty, the persisted last-good
   * catalog is served immediately (with a full TTL) and the Hub refresh is kicked
   * off in the background. That keeps the first turn's synchronous
   * context-window lookups on REAL Hub values without blocking startup on the
   * network; the background refresh replaces both caches when it lands.
   */
  async fetchModels(): Promise<MarkusModelInfo[]> {
    if (cachedModelList && Date.now() < modelListExpiry) {
      return cachedModelList;
    }

    if (!this.modelsUrl) {
      log.warn('No modelsUrl — cannot fetch Markus models (reconnect to Hub)');
      return cachedModelList ?? FALLBACK_MODELS;
    }

    const persisted = readPersistedModelList();
    if (persisted) {
      cachedModelList = persisted;
      modelListExpiry = Date.now() + MODEL_LIST_TTL_MS;
      log.info('Markus model list served from last-good cache; refreshing in background');
      void this.refreshModelsFromHub();
      return cachedModelList;
    }

    return this.refreshModelsFromHub();
  }

  /** One Hub round-trip: fetch, update both caches, persist the last-good list. */
  private async refreshModelsFromHub(): Promise<MarkusModelInfo[]> {
    try {
      const res = await fetch(this.modelsUrl, {
        headers: { 'X-Markus-Client': CLIENT_ID },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { data: MarkusModelInfo[] };
        cachedModelList = data.data ?? [];
        modelListExpiry = Date.now() + MODEL_LIST_TTL_MS;
        if (cachedModelList.length > 0) persistModelList(cachedModelList);
        return cachedModelList;
      }
      log.warn(`Failed to fetch models: ${res.status}`);
    } catch (err) {
      log.warn('Failed to fetch models', { error: err instanceof Error ? err.message : String(err) });
    }

    return cachedModelList ?? FALLBACK_MODELS;
  }

  /** Return token usage totals for diagnostic purposes. */
  getCUCacheTotals(): { inputTokens: number; outputTokens: number } {
    return this.cuCache.getTotal();
  }

  /** Return the latest quota info from the proxy. */
  getQuotaInfo(): { cuCost: number; cuRemaining: number; cuLimit: number } | null {
    return this.lastQuotaInfo;
  }

  /** Cumulative CU usage tracked from proxy response headers. */
  getCuUsageStats(): {
    totalCuUsed: number;
    cuUsedToday: number;
    cuRemaining: number;
    cuLimit: number;
    lastCuCost: number;
  } {
    const quota = this.lastQuotaInfo;
    return {
      totalCuUsed: this.totalCuUsed,
      cuUsedToday: this.cuUsedToday,
      cuRemaining: quota?.cuRemaining ?? -1,
      cuLimit: quota?.cuLimit ?? 0,
      lastCuCost: quota?.cuCost ?? 0,
    };
  }

  /** Clear CU cache. */
  clearCUCache(): void {
    this.cuCache.clear();
  }

  /** OpenRouter-path actual spend (USD) captured from usage.cost. */
  getCostUsdStats(): { lastCostUsd: number; totalCostUsd: number } {
    return { lastCostUsd: this.lastCostUsd, totalCostUsd: this.totalCostUsd };
  }

  /** Record a usage.cost (USD) sample from an OpenRouter response. */
  private recordCostUsd(usage: Record<string, unknown> | undefined): void {
    const cost = typeof usage?.cost === 'number' ? usage.cost : 0;
    if (cost > 0) {
      this.lastCostUsd = cost;
      this.totalCostUsd += cost;
      log.debug('OpenRouter usage.cost', { cost });
    }
  }

  private lowCreditWarned = false;

  /** Extract CU quota headers from a Worker response. */
  private extractQuotaHeaders(response: Response): number {
    const cuCost = parseInt(response.headers.get('x-cu-cost') ?? '0', 10);
    const cuRemaining = parseInt(response.headers.get('x-cu-remaining') ?? '-1', 10);
    const cuLimit = parseInt(response.headers.get('x-cu-limit') ?? '0', 10);
    if (cuRemaining >= 0) {
      this.lastQuotaInfo = { cuCost, cuRemaining, cuLimit };
      log.debug('CU quota', { cuCost, cuRemaining, cuLimit });
    }
    if (cuCost > 0) {
      const today = new Date().toISOString().slice(0, 10);
      if (today !== this.todayCutoffDate) {
        this.cuUsedToday = 0;
        this.todayCutoffDate = today;
      }
      this.totalCuUsed += cuCost;
      this.cuUsedToday += cuCost;
    }
    return cuCost;
  }

  /** Build a credit warning string if remaining credits are low; undefined otherwise. Fires once per session. */
  private checkLowCredit(): string | undefined {
    const q = this.lastQuotaInfo;
    if (!q || q.cuRemaining < 0 || q.cuLimit <= 0) return undefined;
    const pct = q.cuRemaining / q.cuLimit;
    if (pct > 0.1 || this.lowCreditWarned) return undefined;
    this.lowCreditWarned = true;
    return `Credits running low (${q.cuRemaining}/${q.cuLimit} remaining). Visit https://markus.global/settings?tab=billing to purchase more or upgrade your plan. | 积分即将用完（剩余 ${q.cuRemaining}/${q.cuLimit}），请访问 https://markus.global/settings?tab=billing 购买积分或升级计划。`;
  }

  /**
   * Soft-stop hint from plan remaining credits. Pass null to clear.
   * Does not replace upstream 402 hard stops.
   */
  setHubRemainingHint(remaining: number | null): void {
    if (remaining === null || remaining === undefined) {
      this.hubRemainingHint = null;
      return;
    }
    this.hubRemainingHint = Math.max(0, Math.floor(remaining));
  }

  public resolveHubBase(): string {
    const explicit = (this.hubUrl || process.env['MARKUS_HUB_URL'] || '').replace(/\/+$/, '');
    const raw = explicit || (() => {
      if (!this.modelsUrl) return '';
      try {
        return new URL(this.modelsUrl).origin;
      } catch {
        return '';
      }
    })();
    return normalizeMarkusHubOrigin(raw);
  }

  public resolveHubToken(): string {
    // Hub JWTs live 7 days and are renewed in the background (web-ui posts the
    // refreshed token to /api/settings/hub-token, which updates the env var and
    // ~/.markus/hub-token). A token captured at construction time would go stale
    // mid-process, so read the live sources and keep whichever lasts longest —
    // a renewed token always carries a later `exp`.
    const env = process.env['MARKUS_HUB_TOKEN'] || '';
    let fileToken = '';
    try {
      const tokenPath = markusPath('hub-token');
      if (existsSync(tokenPath)) fileToken = readFileSync(tokenPath, 'utf-8').trim();
    } catch { /* ignore */ }
    let best = '';
    let bestExp = 0;
    for (const candidate of [env, fileToken, this.hubToken]) {
      if (!candidate) continue;
      const exp = hubTokenExpMs(candidate);
      if (!best || exp > bestExp) {
        best = candidate;
        bestExp = exp;
      }
    }
    return best;
  }

  /**
   * Event-driven Hub sync: renew period if due, reconcile + align OpenRouter keys.
   * Used before soft-stop and once after upstream credit-exhausted responses.
   */
  async syncHubCredits(opts?: {
    force?: boolean;
    minIntervalMs?: number;
    /** Default true. Set false when handling a 402 so the just-recorded afford packing hint survives. */
    clearStaleAfford?: boolean;
  }): Promise<{
    remainingCu: number;
    remainingUsd: number;
  } | null> {
    const base = this.resolveHubBase();
    const token = this.resolveHubToken();
    if (!base || !token) return null;

    const minInterval = opts?.minIntervalMs ?? 30_000;
    const now = Date.now();
    if (!opts?.force && now - this.lastCuSyncAt < minInterval) return null;
    this.lastCuSyncAt = now;

    try {
      const res = await fetch(`${base}/api/user/cu/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Markus-Client': CLIENT_ID,
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        log.warn('cu/sync failed', { status: res.status });
        return null;
      }
      const data = await res.json() as {
        remainingCu?: number;
        openrouter?: { remainingUsd?: number };
      };

      // Distinguish "Hub says zero" from "Hub said something we don't understand".
      //
      // This used to be `Number(data.remainingCu ?? 0)`, which collapsed every
      // unexpected body — a renamed field, an extra `data` wrapper, a gateway HTML
      // page, an empty 200 — into "confirmed zero balance". Downstream that is
      // indistinguishable from a genuine empty account, so `assertCreditsAvailable`
      // would fire the credit-exhausted event and hard-stop the user's chat.
      //
      // A malformed body is a *sync failure*, not a statement about the balance.
      // Return null so callers take their existing "sync unavailable" branch
      // (which deliberately clears stale local zeros instead of false-blocking) —
      // the same path a non-OK HTTP status already takes.
      const cu = parseCreditField(data?.remainingCu);
      const usd = parseCreditField(data?.openrouter?.remainingUsd);
      if (cu === null && usd === null) {
        log.warn('cu/sync returned no recognised credit field — treating as sync unavailable', {
          keys: data && typeof data === 'object' ? Object.keys(data).slice(0, 8) : typeof data,
        });
        return null;
      }

      const remainingCu = Math.max(0, cu ?? 0);
      const remainingUsd = Math.max(0, usd ?? 0);
      if (remainingCu > 0 || remainingUsd > 0) {
        this.hubRemainingHint = remainingCu > 0 ? remainingCu : null;
        if (this.lastQuotaInfo) {
          this.lastQuotaInfo = { ...this.lastQuotaInfo, cuRemaining: Math.max(remainingCu, 1) };
        }
        // Preflight sync with healthy OR USD → drop stale fail-closed ceiling.
        // Skip when clearStaleAfford=false (inside 402 handler — keep packing hint).
        if (opts?.clearStaleAfford !== false && remainingUsd >= 0.05) {
          this.clearPromptAffordHint('hub_sync_or_usd');
        }
      } else {
        this.hubRemainingHint = 0;
      }
      return { remainingCu, remainingUsd };
    } catch (err) {
      log.warn('cu/sync error', { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /** After 402/key-limit: sync once; true if Hub reports remaining budget. */
  private async tryRecoverCredits(): Promise<boolean> {
    const synced = await this.syncHubCredits({ force: true });
    if (!synced) return false;
    return synced.remainingCu > 0 || synced.remainingUsd > 0;
  }

  /**
   * Resolve an upstream payment/credit HTTP status against Hub books.
   * Only emit CU_EXCEEDED (+ credit modal) when Hub confirms remaining is zero.
   *
   * OpenRouter often 402s because omitted `max_tokens` defaults to a high
   * reservation (e.g. 65536) while the key can only afford N. That clamp retry
   * must NOT depend on Hub cu/sync succeeding — sync can 401 while the OR key
   * is merely over-reserved (tonight's logs: cu/sync 401 → skipped clamp →
   * misleading "Hub still shows remaining credits").
   */
  private async resolveCreditHttpError(
    status: number,
    errText: string,
    alreadyRetried: boolean,
  ): Promise<{ retry: true; maxTokens?: number }> {
    const promptAfford = parseOpenRouterPromptAffordableTokens(errText);
    if (promptAfford !== null) {
      this.lastPromptAffordTokens = promptAfford;
      this.lastPromptAffordAt = Date.now();
      log.warn('OpenRouter prompt afford recorded for context packing', {
        promptAffordTokens: promptAfford,
        ttlMs: MarkusProvider.PROMPT_AFFORD_TTL_MS,
      });
    }

    const affordable = parseOpenRouterAffordableTokens(errText);
    // Keep the afford hint we just recorded for packing; do not clear on this sync.
    const synced = await this.syncHubCredits({ force: true, clearStaleAfford: false });
    const hubHasBudget = !!synced && (synced.remainingCu > 0 || synced.remainingUsd > 0);
    const hubEmpty = !!synced && synced.remainingCu <= 0 && synced.remainingUsd <= 0;

    // Prompt-limit 402s are not fixed by lowering max_tokens — packing must shrink next turn.
    // Still allow a max_tokens clamp retry when OR only reports reservation afford.
    if (!alreadyRetried && affordable !== null && promptAfford === null && !hubEmpty) {
      const maxTokens = clampReservationMaxTokens(affordable);
      log.info('Retrying with OpenRouter-affordable max_tokens', {
        maxTokens,
        affordable,
        hubSynced: !!synced,
        hubHasBudget,
      });
      return { retry: true, maxTokens };
    }

    if (!alreadyRetried && hubHasBudget) {
      return { retry: true };
    }

    if (hubEmpty) {
      fireCreditExhaustedEvent();
      throw new Error(CREDIT_EXCEEDED_MSG);
    }

    const detail = (errText || '')
      .replace(/https?:\/\/[^\s]*openrouter\.ai[^\s]*/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);

    // Sync failed — do not claim Hub still has credits.
    if (!synced) {
      throw new Error(
        `MARKUS_UPSTREAM_ERROR: Upstream returned a payment/credit error, and Hub credit sync failed. Please reconnect Hub or retry. (HTTP ${status}${detail ? `: ${detail}` : ''})`,
      );
    }

    throw new Error(
      `${UPSTREAM_BILLING_MISMATCH_MSG} (HTTP ${status}${detail ? `: ${detail}` : ''})`,
    );
  }

  /** Soft-stop before network I/O when remaining credits are already known to be zero. */
  private async assertCreditsAvailable(): Promise<void> {
    const softZero =
      this.hubRemainingHint === 0
      || this.lastQuotaInfo?.cuRemaining === 0;
    if (!softZero) return;

    const synced = await this.syncHubCredits({ force: true });
    if (synced && (synced.remainingCu > 0 || synced.remainingUsd > 0)) return;

    if (synced && synced.remainingCu <= 0 && synced.remainingUsd <= 0) {
      fireCreditExhaustedEvent();
      if (this.hubRemainingHint === 0) {
        throw new Error('CU_EXCEEDED: Organization credits exhausted');
      }
      throw new Error('CU_EXCEEDED: Credits exhausted');
    }

    // Sync unavailable — clear stale local zeros so we don't false-block.
    this.hubRemainingHint = null;
    if (this.lastQuotaInfo) {
      this.lastQuotaInfo = { ...this.lastQuotaInfo, cuRemaining: -1 };
    }
  }

  // -------------------------------------------------------------------------
  // Chat (non-streaming)
  // -------------------------------------------------------------------------

  async chat(request: LLMRequest, _retried = false): Promise<LLMResponse> {
    await this.assertCreditsAvailable();
    const modelId = request.model ?? this.model;
    const target = this.resolveRequestTarget(modelId);
    const body = this.buildBody(request, false, target.route);
    const headers = this.buildHeaders(target);

    const response = await this.fetchWithRetry(target.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.chatTimeoutMs),
    });

    if (response.status === 429) {
      const errBody = await response.json().catch(() => ({})) as Record<string, unknown>;
      const errCode = (errBody.error as Record<string, unknown>)?.code as string ?? '';
      const errMsg = ((errBody.error as Record<string, unknown>)?.message as string) ?? 'Rate limit exceeded';
      const prefix = errCode === 'CU_WINDOW_EXCEEDED' ? 'CU_WINDOW_EXCEEDED' : 'MARKUS_RATE_LIMITED';
      throw new Error(`${prefix}: ${errMsg}`);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      if (isCreditExhaustedHttp(response.status, errText)) {
        const outcome = await this.resolveCreditHttpError(response.status, errText, _retried);
        if (outcome.retry) {
          const next = outcome.maxTokens
            ? { ...request, maxTokens: outcome.maxTokens }
            : request;
          return this.chat(next, true);
        }
      }
      throw new Error(describeUpstreamFailure(response.status, errText, target.url, this.baseUrl, {
        server: response.headers.get('server') ?? undefined,
        cfRay: response.headers.get('cf-ray') ?? undefined,
      }));
    }

    const cuCost = 0;
    const data = await response.json() as Record<string, unknown>;

    if (data.error) {
      const err = data.error as Record<string, unknown>;
      throw new Error(`Markus proxy error: ${String(err.message ?? err.code ?? 'unknown')}`);
    }

    const llmResponse = this.parseResponse(data);
    if (cuCost > 0) llmResponse.cuCost = cuCost;
    if (target.route === 'openrouter') {
      this.recordCostUsd(data.usage as Record<string, unknown> | undefined);
    }
    llmResponse.creditWarning = this.checkLowCredit();
    this.recordCU(llmResponse);
    // Successful completion ⇒ key accepted this pack; drop stale afford ceiling.
    this.clearPromptAffordHint('chat_success');

    return llmResponse;
  }

  // -------------------------------------------------------------------------
  // Chat (streaming)
  // -------------------------------------------------------------------------

  async chatStream(
    request: LLMRequest,
    onEvent: (event: LLMStreamEvent) => void,
    signal?: AbortSignal,
    _retried = false,
  ): Promise<LLMResponse> {
    await this.assertCreditsAvailable();
    const modelId = request.model ?? this.model;
    const target = this.resolveRequestTarget(modelId);
    const body = this.buildBody(request, true, target.route);
    const headers = this.buildHeaders(target);
    const controller = new AbortController();
    // Idle timeout (reset on each chunk) + hard wall-clock cap. A single
    // wall-clock 120s abort was killing long multimodal tool loops with large
    // context even while the model was still streaming.
    let idleTimedOut = false;
    let hardTimedOut = false;
    let idleTimeout = setTimeout(() => {
      idleTimedOut = true;
      controller.abort();
    }, this.streamTimeoutMs);
    const hardTimeout = setTimeout(() => {
      hardTimedOut = true;
      controller.abort();
    }, STREAM_HARD_TIMEOUT_MS);
    const bumpIdleTimeout = () => {
      clearTimeout(idleTimeout);
      idleTimeout = setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
      }, this.streamTimeoutMs);
    };
    const clearStreamTimeouts = () => {
      clearTimeout(idleTimeout);
      clearTimeout(hardTimeout);
    };
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });

    let res: Response;
    try {
      res = await this.fetchWithRetry(target.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      }, true); // skip retry for stream to avoid duplicating chunks
    } catch (err) {
      clearStreamTimeouts();
      const msg = err instanceof Error ? err.message : String(err);
      const cause = (err as NodeJS.ErrnoException).cause;
      const detail = cause instanceof Error ? ` (${cause.message})` : '';
      if (idleTimedOut || hardTimedOut || /aborted/i.test(msg)) {
        const kind = hardTimedOut ? 'hard' : 'idle';
        throw new Error(
          `Markus stream ${kind} timeout after ${hardTimedOut ? STREAM_HARD_TIMEOUT_MS : this.streamTimeoutMs}ms${detail}`,
        );
      }
      throw new Error(`${msg}${detail}`);
    }

    if (!res.ok) {
      clearStreamTimeouts();
      const errText = await res.text();
      if (res.status === 429) {
        const prefix = errText.includes('CU_WINDOW_EXCEEDED') ? 'CU_WINDOW_EXCEEDED' : 'MARKUS_RATE_LIMITED';
        throw new Error(`${prefix}: ${errText}`);
      }
      if (isCreditExhaustedHttp(res.status, errText)) {
        const outcome = await this.resolveCreditHttpError(res.status, errText, _retried);
        if (outcome.retry) {
          const next = outcome.maxTokens
            ? { ...request, maxTokens: outcome.maxTokens }
            : request;
          return this.chatStream(next, onEvent, signal, true);
        }
      }
      throw new Error(describeUpstreamFailure(res.status, errText, target.url, this.baseUrl, {
        server: res.headers.get('server') ?? undefined,
        cfRay: res.headers.get('cf-ray') ?? undefined,
      }));
    }

    bumpIdleTimeout();
    const streamCuCost = 0;
    const sse = createSSEAccumulator();
    const state = sse.state;

    // Stream-side leak guard: never push raw `<invoke>` plaintext deltas to the
    // UI. Hold suspected tool-tag starts and only emit confirmed-safe text live;
    // flush the remainder (tool markup swallowed) before message_end.
    const safeText = createSafeTextEmitter((text) => onEvent({ type: 'text_delta', text }));
    const safeThinking = (thinking: string) =>
      onEvent({ type: 'thinking_delta', thinking: stripToolNoise(thinking) });

    const reader = res.body?.getReader();
    if (!reader) {
      clearStreamTimeouts();
      throw new Error('No response body reader');
    }

    const decoder = new TextDecoder();
    let buffer = '';
    /** Mid-stream OR rate limit (HTTP 200 + finish_reason=error / chunk.error). */
    let midStreamRateLimited = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bumpIdleTimeout();
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        let stopStream = false;

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === 'data: [DONE]') continue;
          if (!trimmed.startsWith('data: ')) continue;

          try {
            const chunk = JSON.parse(trimmed.slice(6)) as Record<string, unknown>;
            const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
            const streamErr = (chunk.error ?? null) as Record<string, unknown> | null;
            const finishRaw = choice?.finish_reason !== null ? String(choice?.finish_reason ?? '') : '';

            // OpenRouter: rate limit after stream starts arrives as SSE with
            // finish_reason "error" (status already 200), not HTTP 429.
            // https://openrouter.ai/docs/api_reference/limits#mid-stream-rate-limits
            if (streamErr || finishRaw === 'error') {
              const code = Number(streamErr?.code ?? 0);
              const errMsg = String(streamErr?.message ?? 'Rate limit exceeded');
              const isRateLimit = code === 429 || /rate.?limit/i.test(errMsg);
              if (isRateLimit) {
                midStreamRateLimited = true;
                stopStream = true;
                break;
              }
              throw new Error(`Markus stream error ${code || 'unknown'}: ${errMsg}`);
            }

            sse.feed(chunk, {
              onThinking: (thinking) => safeThinking(thinking),
              onText: (text) => safeText.emit(text),
              onToolStart: (toolCall) => onEvent({ type: 'tool_call_start', toolCall }),
              onToolDelta: (toolCall, text) => onEvent({ type: 'tool_call_delta', toolCall, text }),
              onUsage: (usage, raw) => {
                if (usage.inputTokens > 0) this.lastPromptTokensEstimate = usage.inputTokens;
                if (target.route === 'openrouter') {
                  this.recordCostUsd(raw);
                }
              },
            });
          } catch (parseOrStreamErr) {
            // Re-throw hard stream errors; ignore JSON parse noise.
            if (parseOrStreamErr instanceof Error && parseOrStreamErr.message.startsWith('Markus stream error')) {
              throw parseOrStreamErr;
            }
          }
        }
        if (stopStream) break;
      }

      if (midStreamRateLimited) {
        const hasPartial = state.content.length > 0 || state.reasoningContent.length > 0 || state.toolCalls.size > 0;
        if (hasPartial) {
          log.warn('OpenRouter mid-stream rate limit — returning partial for auto-continuation', {
            contentChars: state.content.length,
          });
          state.toolCalls.clear();
          state.finishReason = 'max_tokens';
        } else {
          throw new Error('MARKUS_RATE_LIMITED: Rate limit exceeded (mid-stream)');
        }
      }
    } catch (err) {
      clearStreamTimeouts();
      const msg = err instanceof Error ? err.message : String(err);
      const hasPartial =
        state.content.length > 0
        || state.reasoningContent.length > 0
        || state.toolCalls.size > 0;
      // Idle gap with partial output → treat like max_tokens so the agent loop
      // auto-continues instead of ending the turn and forcing UI「继续」.
      // Drop mid-flight tool_call JSON — executing a truncated call is unsafe.
      if (idleTimedOut && hasPartial) {
        log.warn('Markus stream idle timeout with partial content — returning for auto-continuation', {
          idleMs: this.streamTimeoutMs,
          contentChars: state.content.length,
          droppedToolCalls: state.toolCalls.size,
        });
        state.toolCalls.clear();
        state.finishReason = 'max_tokens';
      } else if (idleTimedOut || hardTimedOut) {
        const kind = hardTimedOut ? 'hard' : 'idle';
        throw new Error(
          `Markus stream ${kind} timeout after ${hardTimedOut ? STREAM_HARD_TIMEOUT_MS : this.streamTimeoutMs}ms`,
        );
      } else if (signal?.aborted || /aborted/i.test(msg)) {
        throw err instanceof Error ? err : new Error(msg);
      } else {
        throw err;
      }
    } finally {
      clearStreamTimeouts();
    }

    const resultToolCalls = sse.finalizeToolCalls().map((tc) => {
      onEvent({ type: 'tool_call_end', toolCall: { id: tc.id, name: tc.name } });
      return tc;
    });

    // Recover tool calls the model streamed as plain text instead of via the
    // structured tool_calls field. Even when structured tool calls exist, a
    // mixed output can still carry plaintext `<invoke>` markup in the body —
    // always strip the markup; only adopt recovered calls when none structured.
    let recoveredToolCalls = resultToolCalls;
    let content = state.content;
    const recovered = recoverTextToolCalls(content);
    if (recovered.toolCalls.length) {
      content = recovered.cleanedContent;
      if (!resultToolCalls.length) {
        log.warn('Recovered text-emitted tool calls from streamed content', {
          count: recovered.toolCalls.length,
          names: recovered.toolCalls.map(t => t.name),
        });
        recoveredToolCalls = recovered.toolCalls;
      }
    }

    const finishReason = state.finishReason;
    // Upstream sometimes reports finish_reason=stop even when it emitted tool
    // calls; normalize so the agent treats it as a tool turn.
    if (recoveredToolCalls.length && finishReason !== 'tool_use') state.finishReason = 'tool_use';

    const usage: LLMResponse['usage'] = { inputTokens: state.promptTokens, outputTokens: state.completionTokens };
    if (state.cachedTokens > 0) usage.cacheReadTokens = state.cachedTokens;
    // Flush any held-safe text (tool markup swallowed) before the turn ends.
    safeText.flush();
    onEvent({ type: 'message_end', usage, finishReason: state.finishReason });

    const streamResult: LLMResponse = { content, usage, finishReason: state.finishReason };
    if (recoveredToolCalls.length) streamResult.toolCalls = recoveredToolCalls;
    if (state.reasoningContent) streamResult.reasoningContent = state.reasoningContent;
    if (streamCuCost > 0) streamResult.cuCost = streamCuCost;
    streamResult.creditWarning = this.checkLowCredit();

    this.cuCache.add(state.promptTokens, state.completionTokens);
    this.clearPromptAffordHint('stream_success');
    return streamResult;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private buildHeaders(target: { route: MarkusRoute; authKey: string }): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Markus-Client': CLIENT_ID,
      Authorization: `Bearer ${target.authKey}`,
    };
    if (target.route === 'openrouter') {
      headers['HTTP-Referer'] = 'https://markus.global';
      headers['X-Title'] = 'Markus';
    }
    return headers;
  }

  private resolveOutgoingModel(modelId: string | undefined): string {
    return stripMarkusNamespace((modelId ?? this.model ?? '').trim());
  }

  /** Rough prompt-token estimate for proactive max_tokens clamp (chars/4). */
  private estimateRequestPromptTokens(request: LLMRequest): number {
    try {
      const payload = JSON.stringify({
        messages: request.messages,
        tools: request.tools,
      });
      return Math.max(1, Math.ceil(payload.length / 4));
    } catch {
      return this.lastPromptTokensEstimate ?? 4_000;
    }
  }

  private buildBody(request: LLMRequest, stream: boolean, route: MarkusRoute): Record<string, unknown> {
    // Catalog ids are OR slugs; strip optional legacy `markus/` gateway prefix.
    const outgoingModel = this.resolveOutgoingModel(request.model);
    const enableReasoning = route === 'openrouter' && shouldEnableOpenRouterReasoning(outgoingModel);
    const body: Record<string, unknown> = {
      model: outgoingModel,
      messages: convertMessagesOpenAI(request.messages, {
        // When thinking is on, DeepSeek requires reasoning_content on every assistant turn.
        backfillReasoning: enableReasoning && /deepseek/i.test(outgoingModel),
        // Cache-friendly: split the assembled system into the stable tiers
        // (stable / semiStable / dynamic) just like the openai provider. Without
        // this the per-turn dynamic tail (date, mailbox, [CONTEXT] hint) would
        // ride the single system message and break the implicit prefix-cache key
        // (OpenAI/DeepSeek/OpenRouter) every turn. Splitting keeps the stable
        // prefix intact across turns.
        systemCacheSegments: request.systemCacheSegments,
      }),
      stream,
    };
    // Only cap output when a real value is known (from the request or config).
    // Otherwise omit it so the upstream uses the model's own maximum.
    // Afford.S4: when prompt afford is known, proactively clamp so we never
    // send a doomed high reservation (e.g. 13156) before the first 402.
    let maxTokens = request.maxTokens ?? this.maxTokens;
    if (this.lastPromptAffordTokens !== null && this.lastPromptAffordTokens > 0) {
      const estimatedPrompt =
        this.lastPromptTokensEstimate
        ?? this.estimateRequestPromptTokens(request);
      maxTokens = clampMaxTokensToRemainingAfford({
        requested: maxTokens && maxTokens > 0 ? maxTokens : undefined,
        promptAfford: this.lastPromptAffordTokens,
        estimatedPrompt,
      });
    }
    if (maxTokens && maxTokens > 0) body['max_tokens'] = maxTokens;
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    if (request.tools?.length) body['tools'] = convertToolsOpenAI(request.tools);
    if (request.stopSequences?.length) body['stop'] = request.stopSequences;
    // OpenRouter: ask for usage.cost for near-real-time spend display.
    if (route === 'openrouter') {
      body['usage'] = { include: true };
      if (stream) body['stream_options'] = { include_usage: true };
      // DeepSeek V4 / other reasoning models need an explicit request, otherwise
      // OpenRouter returns only the final answer (no thinking_delta / UI block).
      // An explicitly chosen level wins; otherwise keep the name-heuristic
      // 'high' default so nothing regresses for callers that never set one.
      const reasoning = buildOpenRouterReasoning(request.reasoningEffort)
        ?? (enableReasoning ? { enabled: true, effort: 'high' } : null);
      if (reasoning) body['reasoning'] = reasoning;
    }
    return body;
  }

  /**
   * Fetch with exponential backoff retry.
   *
   * OpenRouter guidance (https://openrouter.ai/docs/api_reference/limits):
   * - 429 / 503 are transient — retry with exponential backoff; honor `Retry-After`
   * - Other 4xx (auth/billing) are not retried
   * - 5xx / network errors are retried (unless skipRetry — used after stream body
   *   would already be in flight; 429/503 still retry because they fail before body)
   */
  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    skipRetry = false,
    retries = this.maxRetries,
  ): Promise<Response> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < retries; attempt++) {
      let res: Response | undefined;
      try {
        res = await fetch(url, init);

        if (res.ok) return res;

        const retriableStatus = res.status === 429 || res.status === 503;
        // Other 4xx (401/402/403/…) are permanent for this request.
        if (res.status >= 400 && res.status < 500 && !retriableStatus) {
          return res;
        }

        log.warn(`OpenRouter/Markus HTTP ${res.status} (attempt ${attempt + 1}/${retries})`, {
          retryAfter: res.headers.get('retry-after'),
          rateLimitRemaining: res.headers.get('x-ratelimit-remaining'),
          rateLimitReset: res.headers.get('x-ratelimit-reset'),
        });
        lastError = new Error(`Markus proxy error ${res.status}`);

        // skipRetry: do not re-issue after a 5xx once a stream body may exist.
        // 429/503 still retry — they reject before useful SSE starts.
        if (skipRetry && !retriableStatus) return res;

        if (attempt >= retries - 1) return res;

        // Drain body before retry so the socket can close cleanly.
        const errText = await res.text().catch(() => '');
        if (errText) log.warn('Response body', { body: errText.slice(0, 200) });

        const delay = retryDelayMs(res, attempt, this.retryBaseDelayMs, this.maxRetryAfterMs);
        log.info(`Waiting ${delay}ms before retry (Retry-After / backoff)`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        log.warn(`Markus proxy network error (attempt ${attempt + 1}/${retries})`, { error: lastError.message });
        if (skipRetry || attempt >= retries - 1) break;
        const delay = retryDelayMs(undefined, attempt, this.retryBaseDelayMs, this.maxRetryAfterMs);
        await new Promise(r => setTimeout(r, delay));
      }
    }

    throw lastError ?? new Error('Markus proxy request failed after all retries');
  }

  /**
   * Parse non-streaming response from the proxy.
   * The proxy returns standard OpenAI-compatible JSON.
   */
  private parseResponse(data: Record<string, unknown>): LLMResponse {
    const result = parseOpenAICompatResponse(data, {
      recoverTextToolCalls: (content) => {
        const recovered = recoverTextToolCalls(content);
        if (recovered.toolCalls.length) {
          log.warn('Recovered text-emitted tool calls from content', {
            count: recovered.toolCalls.length,
            names: recovered.toolCalls.map(t => t.name),
          });
        }
        return recovered;
      },
    });
    if (result.usage.inputTokens > 0) {
      this.lastPromptTokensEstimate = result.usage.inputTokens;
    }
    return result;
  }

  /** Record CU usage for diagnostic tracking within the provider. */
  private recordCU(response: LLMResponse): void {
    this.cuCache.add(response.usage.inputTokens, response.usage.outputTokens);
  }

  /**
   * Multimodal (image/tts/stt/video) requires OpenRouter credentials.
   * Media endpoints require real OpenRouter media slugs.
   *
   * OpenRouter response shapes (normalized here before tools see them):
   *   - Image  POST /images            → JSON `{ data: [{ b64_json, media_type }] }`
   *   - TTS    POST /audio/speech      → raw audio bytes (mp3|pcm)
   *   - STT    POST /audio/transcriptions → JSON `{ text }` (send `input_audio`)
   *   - Video  POST /videos (async)    → job + poll → content URL (auth download)
   */
  getCapabilities(): ProviderCapabilities {
    const or = this.hasOpenRouterCreds();
    return {
      chat: true,
      vision: true,
      imageGeneration: or,
      tts: or,
      stt: or,
      videoGeneration: or,
      embedding: false,
      reasoning: true,
      promptCaching: true,
      // Decision models ride OpenRouter's alpha namespace with the same member key.
      decision: or,
    };
  }

  getToolSchemas(): MultiModalToolSchemas {
    const providerParam = {
      type: 'string',
      description:
        'Provider for THIS call (e.g. "markus", "openai", "minimax-cn"). Combine with model= for one-shot use; omit to use capability-routing default.',
    };
    return {
      generate_image: {
        description:
          'Generate images from text, with optional reference images. Pass provider+model on this call (e.g. provider: "markus", model: "openai/gpt-image-1") — no need to reconfigure routing first. ' +
          'Result is saved locally — use the returned filePath/markdown (never invent data-URI/base64). ' +
          'For image-to-image: pass input_references with HTTPS or base64 data URLs. ' +
          'For a LOCAL image file: call upload_reference(path) FIRST to get a temporary public URL, then pass that URL here.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Detailed text description of the image to generate (REQUIRED)' },
            provider: providerParam,
            model: { type: 'string', description: 'Image model for THIS call on the chosen provider (e.g. "openai/gpt-image-1"). Preferred over capability routing.' },
            size: { type: 'string', description: 'Size shorthand: pixels ("1024x1024"), resolution tier ("1K"|"2K"|"4K"), or aspect ratio ("16:9")' },
            quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], description: 'Rendering quality when the model supports it' },
            n: { type: 'number', description: 'Number of images (1–10, default 1)' },
            seed: { type: 'number', description: 'Seed for deterministic generation (not guaranteed by all providers)' },
            output_format: { type: 'string', enum: ['png', 'jpeg', 'webp', 'svg'], description: 'Encoding of returned image bytes. Use png/webp for transparent backgrounds.' },
            output_compression: { type: 'number', description: 'Compression level 0-100 for webp/jpeg. Ignored for png.' },
            background: { type: 'string', enum: ['auto', 'transparent', 'opaque'], description: 'Background treatment. transparent requires png/webp.' },
            input_references: {
              type: 'array',
              description: 'Reference images for image-to-image generation (up to 16). Provide HTTPS URLs or base64 data URLs. For a LOCAL file, call upload_reference(path) first to get a public URL.',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string', description: 'HTTPS URL or base64 data URL of the reference image (for local files use upload_reference first)' },
                  weight: { type: 'number', description: 'Optional weight 0-1 for this reference' },
                },
                required: ['url'],
              },
            },
          },
          required: ['prompt'],
        },
      },
      text_to_speech: {
        description:
          'Convert text to speech via OpenRouter /audio/speech (synchronous). One request blocks until the full audio bytestream returns — ' +
          'not an async job. Longer text is slower (often tens of seconds; client waits up to ~3 min). ' +
          'For paragraphs/long narration, split into short sentences and call multiple times. ' +
          'Pass provider+model on this call (e.g. model: "deepgram/aura-2" or "minimax/speech-2.8-hd"). Returns a local audio file path. ' +
          'Voice is model-specific and strongly recommended (upstream often requires it).',
        inputSchema: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description:
                'Text to synthesize (REQUIRED). Keep each call short. Do not send long paragraphs in one request — split first. Sync wait until audio is ready.',
            },
            provider: providerParam,
            model: { type: 'string', description: 'TTS model for THIS call (e.g. "deepgram/aura-2", "minimax/speech-2.8-hd", "tts-1"). Preferred over capability routing.' },
            voice: {
              type: 'string',
              description:
                'Voice id for the chosen model (strongly recommended). Deepgram: aura-2-thalia-en; OpenAI: alloy/nova; MiniMax: "Chinese (Mandarin)_Gentle_Youth".',
            },
            speed: { type: 'number', description: 'Playback speed when supported (e.g. OpenAI TTS)' },
            response_format: { type: 'string', enum: ['mp3', 'pcm', 'opus', 'aac', 'flac', 'wav'], description: 'Audio encoding format. Default provider-dependent.' },
          },
          required: ['text'],
        },
      },
      speech_to_text: {
        description:
          'Transcribe speech to text. Pass provider+model on this call (e.g. provider: "markus", model: "deepgram/nova-3" or provider: "openai", model: "whisper-1") — no need to reconfigure routing first.',
        inputSchema: {
          type: 'object',
          properties: {
            audio_url: { type: 'string', description: 'URL or local file path of the audio to transcribe (REQUIRED)' },
            provider: providerParam,
            model: { type: 'string', description: 'STT model for THIS call (e.g. "deepgram/nova-3", "whisper-1"). Preferred over capability routing.' },
            language: { type: 'string', description: 'Optional ISO-639-1 language hint (e.g. "en", "zh")' },
          },
          required: ['audio_url'],
        },
      },
      generate_video: {
        description:
          'Generate a short video from text, with optional reference images/audio/video. ' +
          'Pass provider+model on this call (e.g. provider: "markus", model: "x-ai/grok-imagine-video-1.5") — no need to reconfigure routing first. ' +
          'To use references: pass input_references (style guidance) or frame_images (exact first/last frame). May take 30s–several minutes. ' +
          'For a LOCAL image/audio/video file: call upload_reference(path) FIRST to get a temporary public URL, then pass that URL as input_references/frame_images.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Detailed description of the video to generate (REQUIRED)' },
            provider: providerParam,
            model: { type: 'string', description: 'Video model for THIS call (e.g. "x-ai/grok-imagine-video-1.5"). Preferred over capability routing.' },
            duration: { type: 'number', description: 'Duration in seconds when the model supports it' },
            size: { type: 'string', description: 'Resolution ("720p"|"1080p"), pixels ("1280x720"), or aspect ratio ("16:9")' },
            input_references: {
              type: 'array',
              description: 'Reference assets for style/content guidance. Provide PUBLIC (HTTPS) URLs — for local files call upload_reference(path) first. ' +
                'Each item needs a "url" and "type" ("image", "audio", or "video"). ' +
                'Use directly-downloadable URLs (no auth walls).',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string', description: 'Publicly accessible URL of the reference asset (for local files use upload_reference first)' },
                  type: { type: 'string', enum: ['image', 'audio', 'video'], description: 'Asset type' },
                  weight: { type: 'number', description: 'Optional weight 0-1 for this reference relative to others' },
                },
                required: ['url', 'type'],
              },
            },
            frame_images: {
              type: 'array',
              description:
                'Images for first/last frame (image-to-video). Takes precedence over input_references. ' +
                'Each item needs "url" and "frame_type" ("first_frame" or "last_frame"). Max 2 items. ' +
                'For a LOCAL image file: call upload_reference(path) first, then pass its URL here.',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string', description: 'Publicly accessible image URL (for local files use upload_reference first)' },
                  frame_type: { type: 'string', enum: ['first_frame', 'last_frame'] },
                },
                required: ['url', 'frame_type'],
              },
            },
            generate_audio: {
              type: 'boolean',
              description: 'Whether to generate audio alongside the video. Defaults to provider default.',
            },
            seed: {
              type: 'number',
              description: 'Seed for deterministic generation (not guaranteed by all providers).',
            },
          },
          required: ['prompt'],
        },
      },
      decide: {
        description:
          'Typed probability decisions via OpenRouter /api/alpha/decisions (e.g. model "typesafe/jev-1.13"). ' +
          'Use for classification, routing, scoring, triage and prompt-injection guardrails. ' +
          'Returns calibrated probabilities per question — no prose, so it cannot invent an option.',
        inputSchema: {
          type: 'object',
          properties: {
            state: {
              type: 'string',
              description: 'Situation to judge — free-form text, or a JSON string for structured facts (REQUIRED)',
            },
            questions: {
              type: 'object',
              description:
                'Question key → { type: "choice"|"score"|"noul", instructions, criteria }. ' +
                'choice.criteria = { optionKey: meaning }; score.criteria = ["low", "mid", "high"]; ' +
                'noul omits criteria and returns a 0–1 "yes" probability.',
            },
            provider: providerParam,
            model: {
              type: 'string',
              description: 'Decision model for THIS call (e.g. "typesafe/jev-1.13"). Preferred over capability routing.',
            },
          },
          required: ['state', 'questions'],
        },
      },
    };
  }

  /** OpenAI-compatible path under the OpenRouter base URL. */
  private openaiCompatUrl(suffix: string): string {
    return buildOpenAICompatEndpoint(this.effectiveOpenRouterBase(), `/${suffix}`);
  }

  private bearerOpenRouter(): string {
    return `Bearer ${this.effectiveOpenRouterKey()}`;
  }

  /**
   * Resolve the model id for a media (image/tts/stt/video) request.
   *
   * Media flows through OpenRouter, so the id must be an OpenRouter-served slug.
   * The provider's own `this.model` is typically a *text* slug and is not a valid
   * media model — falling back to it produces a confusing upstream error. Require
   * an explicit media slug and fail loudly otherwise.
   */
  private resolveMediaModel(rawModel: string | undefined, capabilityLabel: string, example: string): string {
    const model = stripMarkusNamespace(rawModel ?? this.model);
    // Historical bare markus-* aliases are never valid media (or chat) OR slugs.
    const isNativeMarkusId = /^markus[-_]/i.test(model);
    if (!model || isNativeMarkusId) {
      throw new Error(
        `No ${capabilityLabel} model configured for Markus. ${capabilityLabel} runs via OpenRouter — ` +
        `set capability routing to an OpenRouter-served model (e.g. ${example}). ` +
        `Text models like "${model || this.model}" cannot be used here.`,
      );
    }
    return model;
  }

  private generatedDir(kind: 'images' | 'videos' | 'audio'): string {
    try {
      const dir = markusPath('generated', kind);
      mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      const dir = join(tmpdir(), `markus-${kind}`);
      mkdirSync(dir, { recursive: true });
      return dir;
    }
  }

  // ---------------------------------------------------------------------------
  // Decision models (OpenRouter alpha /decisions — TypeSafe Jev style)
  // ---------------------------------------------------------------------------

  /**
   * Typed probability decisions on `POST /api/alpha/decisions`.
   *
   * Uses the same Hub-issued member key as chat/media, but a different namespace:
   * the OpenAI-compatible base is `/api/v1`, decisions live under `/api/alpha`.
   * Posting a decisions model to `/chat/completions` is rejected upstream with
   * `400 … is a decisions model and cannot be used with the chat/completions endpoint`.
   */
  async decide(request: DecisionRequest, _retried = false): Promise<DecisionResult> {
    if (!this.hasOpenRouterCreds()) {
      throw new Error('Decision models require Markus OpenRouter credentials (Hub connect)');
    }
    await this.assertCreditsAvailable();

    const endpoint = resolveDecisionsEndpoint(this.effectiveOpenRouterBase(), this.decisionsUrl);
    const body: Record<string, unknown> = {
      model: stripMarkusNamespace(request.model ?? this.model),
      state: request.state,
      questions: request.questions,
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.bearerOpenRouter(),
        'HTTP-Referer': 'https://markus.global',
        'X-Title': 'Markus',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.decisionTimeoutMs),
    });

    if (!res.ok) {
      const errText = await res.text();
      // Same as media/chat: never claim CU_EXCEEDED from an OR 402 alone — Hub
      // may still have budget (stale key / per-request reservation).
      if (isCreditExhaustedHttp(res.status, errText)) {
        const outcome = await this.resolveCreditHttpError(res.status, errText, _retried);
        if (outcome.retry) return this.decide(request, true);
      }
      throw new Error(`Decision API error ${formatUpstreamMediaError(res.status, errText)}`);
    }

    return parseDecisionResponse(await res.json());
  }

  // ---------------------------------------------------------------------------
  // Multi-modal (OpenRouter only)
  // ---------------------------------------------------------------------------

  /**
   * OpenRouter unified Image API: `POST /api/v1/images`.
   * Always returns `data[].b64_json` (+ optional `media_type`) — never a durable URL.
   * We decode + persist immediately so callers never need to shuttle megabytes of base64.
   */
  async generateImage(prompt: string, options?: ImageGenOptions, _retried = false): Promise<ImageResult[]> {
    if (!this.hasOpenRouterCreds()) {
      throw new Error('Image generation requires Markus OpenRouter credentials (Hub connect)');
    }
    await this.assertCreditsAvailable();
    const model = this.resolveMediaModel(options?.model, 'image generation', 'openai/gpt-image-1');
    const endpoint = this.openaiCompatUrl('images');
    const body: Record<string, unknown> = {
      model,
      prompt,
      n: options?.n ?? 1,
    };
    Object.assign(body, mapOpenRouterImageSize(options?.size));
    if (options?.quality) body['quality'] = options.quality;
    if (options?.output_format) body['output_format'] = options.output_format;
    if (options?.outputCompression !== undefined) body['output_compression'] = options.outputCompression;
    if (options?.background) body['background'] = options.background;
    if (options?.seed !== undefined && options.seed !== null) body['seed'] = options.seed;
    if (options?.inputReferences && options.inputReferences.length > 0) {
      body['input_references'] = options.inputReferences.map(ref => {
        const item: Record<string, unknown> = {
          type: 'image_url',
          image_url: { url: ref.url },
        };
        if (ref.weight !== undefined) item['weight'] = ref.weight;
        return item;
      });
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.bearerOpenRouter() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.imageGenerationTimeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text();
      // Same as chat: never claim CU_EXCEEDED from OR 402 alone — Hub may still
      // have budget (stale key / per-request reservation). Confirm via cu/sync.
      if (isCreditExhaustedHttp(res.status, errText)) {
        const outcome = await this.resolveCreditHttpError(res.status, errText, _retried);
        if (outcome.retry) return this.generateImage(prompt, options, true);
      }
      throw new Error(`Image generation API error ${formatUpstreamMediaError(res.status, errText)}`);
    }
    const data = await res.json() as {
      data?: Array<{
        b64_json?: string;
        url?: string;
        media_type?: string;
        revised_prompt?: string;
      }>;
    };
    const items = data.data ?? [];
    if (!items.length) {
      throw new Error('Image generation returned no images');
    }

    const results: ImageResult[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const mediaType = item.media_type;
      const ext = mediaTypeToImageExt(mediaType) ?? guessImageExtFromB64(item.b64_json);
      let path: string | undefined;
      let bytes: Buffer | undefined;

      if (item.b64_json) {
        const raw = item.b64_json.includes(',') ? item.b64_json.split(',').pop()! : item.b64_json;
        bytes = Buffer.from(raw, 'base64');
      } else if (item.url?.startsWith('data:')) {
        const raw = item.url.split(',').pop() ?? '';
        bytes = Buffer.from(raw, 'base64');
      } else if (item.url) {
        try {
          const imgRes = await fetch(item.url, { signal: AbortSignal.timeout(60_000) });
          if (imgRes.ok) bytes = Buffer.from(await imgRes.arrayBuffer());
        } catch (err) {
          log.warn(`Failed to download image url: ${err}`);
        }
      }

      if (bytes?.length) {
        path = join(this.generatedDir('images'), `img-${Date.now()}-${i}.${ext}`);
        writeFileSync(path, bytes);
      }

      results.push({
        // Prefer path; keep url only as fallback when we could not persist.
        path,
        url: path ? undefined : item.url,
        // Do not forward megabyte base64 to the tool/agent layer.
        base64: path ? undefined : item.b64_json,
        mediaType,
        revisedPrompt: item.revised_prompt,
      });
    }
    return results;
  }

  /**
   * OpenRouter TTS: `POST /api/v1/audio/speech` → raw audio bytestream (not JSON).
   * Formats: `mp3` | `pcm` (default upstream is pcm — we always request mp3 unless overridden).
   */
  async generateSpeech(text: string, options?: TTSOptions, _retried = false): Promise<AudioResult> {
    if (!this.hasOpenRouterCreds()) {
      throw new Error('TTS requires Markus OpenRouter credentials (Hub connect)');
    }
    await this.assertCreditsAvailable();
    const endpoint = this.openaiCompatUrl('audio/speech');
    const model = this.resolveMediaModel(options?.model, 'TTS', 'deepgram/aura-2');
    // OpenRouter only documents mp3|pcm. Coerce other OpenAI-style formats to mp3.
    const requested = options?.responseFormat ?? 'mp3';
    const format = requested === 'pcm' ? 'pcm' : 'mp3';
    // Voice is provider-specific. Never blindly send "alloy" (an OpenAI voice) to
    // e.g. a Deepgram model — that yields a hard 400. Use the caller's voice, else
    // a family-appropriate default, else omit and let the upstream decide.
    const voice = options?.voice ?? defaultVoiceForModel(model);
    const body: Record<string, unknown> = {
      model,
      input: text,
      response_format: format,
    };
    if (voice) body['voice'] = voice;
    if (options?.speed) body['speed'] = options.speed;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.bearerOpenRouter() },
      body: JSON.stringify(body),
      // Long narration + MiniMax/Deepgram synthesis often exceeds 60s.
      signal: AbortSignal.timeout(this.ttsTimeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text();
      if (isCreditExhaustedHttp(res.status, errText)) {
        const outcome = await this.resolveCreditHttpError(res.status, errText, _retried);
        if (outcome.retry) return this.generateSpeech(text, options, true);
      }
      throw new Error(
        `TTS API error for model "${model}": ${formatUpstreamMediaError(res.status, errText)}. ` +
          `Retry with a different model arg (e.g. deepgram/aura-2 or minimax/speech-2.8-hd).`,
      );
    }
    const arrayBuf = await res.arrayBuffer();
    if (!arrayBuf.byteLength) {
      throw new Error(`TTS API returned empty audio body for model "${model}"`);
    }
    // Prefer the request format; fall back to Content-Type if the body looks mismatched.
    const contentType = res.headers.get('content-type') ?? '';
    const resolvedFormat = contentType.includes('pcm') ? 'pcm'
      : contentType.includes('mpeg') || contentType.includes('mp3') ? 'mp3'
      : format;
    return { audio: Buffer.from(arrayBuf), format: resolvedFormat };
  }

  /**
   * OpenRouter STT: `POST /api/v1/audio/transcriptions` with JSON `input_audio`
   * (`data` = raw base64, `format` = wav|mp3|…). Response is `{ text }`.
   * Multipart also works, but JSON is the documented primary path and avoids the 25MB multipart cap.
   */
  async transcribeSpeech(audio: Buffer, options?: STTOptions, _retried = false): Promise<string> {
    if (!this.hasOpenRouterCreds()) {
      throw new Error('STT requires Markus OpenRouter credentials (Hub connect)');
    }
    await this.assertCreditsAvailable();
    const endpoint = this.openaiCompatUrl('audio/transcriptions');
    const model = this.resolveMediaModel(options?.model, 'STT', 'deepgram/nova-3');
    const format = detectAudioFormat(audio);
    const body: Record<string, unknown> = {
      model,
      input_audio: {
        data: audio.toString('base64'),
        format,
      },
      // OpenRouter rejects text/srt/vtt; json is the safe default.
      response_format: 'json',
    };
    if (options?.language) body['language'] = options.language;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.bearerOpenRouter() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.sttTimeoutMs),
    });
    if (!res.ok) {
      const errText = await res.text();
      if (isCreditExhaustedHttp(res.status, errText)) {
        const outcome = await this.resolveCreditHttpError(res.status, errText, _retried);
        if (outcome.retry) return this.transcribeSpeech(audio, options, true);
      }
      throw new Error(`STT API error ${formatUpstreamMediaError(res.status, errText)}`);
    }
    const data = await res.json() as { text?: string };
    if (typeof data.text !== 'string') {
      throw new Error('STT API returned no transcript text');
    }
    return data.text;
  }

  /**
   * OpenRouter video generation — async job API.
   *
   * Models like `alibaba/happyhorse-1.1` / `google/veo-3.1-fast` list
   * `output_modalities: ["video"]` and are NOT chat-completion models.
   * Workflow: POST /videos → poll polling_url → download unsigned_urls[0].
   */
  async generateVideo(prompt: string, options?: VideoGenOptions, _retried = false): Promise<VideoResult> {
    if (!this.hasOpenRouterCreds()) {
      throw new Error('Video generation requires Markus OpenRouter credentials (Hub connect)');
    }
    await this.assertCreditsAvailable();
    const model = this.resolveMediaModel(options?.model, 'video generation', 'alibaba/happyhorse-1.1');
    const endpoint = this.openaiCompatUrl('videos');
    const body: Record<string, unknown> = { model, prompt };
    if (options?.duration !== undefined && options.duration !== null) body['duration'] = options.duration;
    if (options?.size) {
      const size = options.size.trim();
      if (/^\d+x\d+$/i.test(size)) body['size'] = size;
      else if (/^\d+p$/i.test(size) || /^(1|2|4)k$/i.test(size)) body['resolution'] = size;
      else if (/^\d+:\d+$/.test(size)) body['aspect_ratio'] = size;
      else body['resolution'] = size;
    }
    if (options?.inputReferences && options.inputReferences.length > 0) {
      // OpenRouter videos API expects OpenAI-style refs: { type: 'image_url'|'audio_url'|'video_url', <type>: { url } }.
      // Do NOT pass { url, type: 'image' } through verbatim — upstream rejects it (HTTP 400).
      body['input_references'] = options.inputReferences.map(ref => {
        const typeKey = `${ref.type}_url` as 'image_url' | 'audio_url' | 'video_url';
        const item: Record<string, unknown> = { type: typeKey, [typeKey]: { url: ref.url } };
        if (ref.weight !== undefined) item['weight'] = ref.weight;
        return item;
      });
    }
    if (options?.frameImages && options.frameImages.length > 0) {
      // Same normalization applies to frame_images: each item needs type + image_url object.
      body['frame_images'] = options.frameImages.map(f => ({
        type: 'image_url',
        image_url: { url: f.url },
        frame_type: f.frame_type,
      }));
    }
    if (options?.generateAudio !== undefined) body['generate_audio'] = options.generateAudio;
    if (options?.seed !== undefined) body['seed'] = options.seed;

    const createRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: this.bearerOpenRouter() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.videoGenerationTimeoutMs),
    });
    if (!createRes.ok) {
      const errText = await createRes.text();
      if (isCreditExhaustedHttp(createRes.status, errText)) {
        const outcome = await this.resolveCreditHttpError(createRes.status, errText, _retried);
        if (outcome.retry) return this.generateVideo(prompt, options, true);
      }
      throw new Error(`Video generation API error ${formatUpstreamMediaError(createRes.status, errText)}`);
    }
    const created = await createRes.json() as {
      id?: string;
      polling_url?: string;
      status?: string;
      error?: string | { message?: string };
    };
    const jobId = created.id;
    const pollingUrl = created.polling_url
      ?? (jobId ? this.openaiCompatUrl(`videos/${jobId}`) : undefined);
    if (!jobId || !pollingUrl) {
      throw new Error('Video generation returned no job id / polling_url');
    }
    log.info('OpenRouter video job submitted', { jobId, model, status: created.status });

    const authHeaders = { Authorization: this.bearerOpenRouter() };
    // Video jobs commonly take minutes; poll every 5s up to ~30 min.
    const maxAttempts = 360;
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise(r => setTimeout(r, 5_000));
      const pollRes = await fetch(pollingUrl, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(30_000),
      });
      if (!pollRes.ok) {
        const errText = await pollRes.text();
        // Transient upstream blips — keep polling unless it's a hard client error.
        if (pollRes.status >= 400 && pollRes.status < 500 && pollRes.status !== 429) {
          throw new Error(`Video generation poll error ${formatUpstreamMediaError(pollRes.status, errText)}`);
        }
        continue;
      }
      const status = await pollRes.json() as {
        id?: string;
        status?: string;
        unsigned_urls?: string[];
        error?: string | { message?: string };
      };
      const state = (status.status ?? '').toLowerCase();
      if (state === 'completed') {
        const contentUrl = status.unsigned_urls?.[0]
          ?? this.openaiCompatUrl(`videos/${jobId}/content`);
        const localPath = await this.downloadVideoToDisk(contentUrl, jobId);
        return {
          url: contentUrl,
          path: localPath,
          taskId: jobId,
          status: 'completed',
          durationSeconds: options?.duration,
        };
      }
      if (state === 'failed' || state === 'cancelled' || state === 'expired') {
        const errMsg = typeof status.error === 'string'
          ? status.error
          : status.error?.message ?? state;
        throw new Error(`Video generation ${state}: ${errMsg}`);
      }
    }
    return { taskId: jobId, status: 'processing', durationSeconds: options?.duration };
  }

  /** Download OpenRouter video content (auth required) into ~/.markus/generated/videos. */
  private async downloadVideoToDisk(contentUrl: string, jobId: string): Promise<string | undefined> {
    try {
      const res = await fetch(contentUrl, {
        headers: { Authorization: this.bearerOpenRouter() },
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok) {
        log.warn('Video content download failed', { status: res.status, jobId });
        return undefined;
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!bytes.length) return undefined;
      const filepath = join(this.generatedDir('videos'), `vid-${jobId}.mp4`);
      writeFileSync(filepath, bytes);
      return filepath;
    } catch (err) {
      log.warn(`Video content download error: ${err}`);
      return undefined;
    }
  }
}

/** Map Markus `size` option onto OpenRouter Image API fields. */
function mapOpenRouterImageSize(size?: string): Record<string, string> {
  if (!size?.trim()) return { size: '1024x1024' };
  const s = size.trim();
  if (/^\d+x\d+$/i.test(s)) return { size: s };
  if (/^(512|1k|2k|4k)$/i.test(s)) {
    const tier = s.toUpperCase().replace(/K$/i, 'K');
    return { resolution: tier === '512' ? '512' : tier };
  }
  if (/^\d+:\d+$/.test(s)) return { aspect_ratio: s };
  return { size: s };
}

function mediaTypeToImageExt(mediaType?: string): string | undefined {
  if (!mediaType) return undefined;
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
  };
  return map[mediaType.toLowerCase()];
}

function guessImageExtFromB64(b64?: string): string {
  if (!b64) return 'png';
  const raw = b64.includes(',') ? b64.split(',').pop()! : b64;
  if (raw.startsWith('/9j/')) return 'jpg';
  if (raw.startsWith('iVBOR')) return 'png';
  if (raw.startsWith('R0lGOD')) return 'gif';
  if (raw.startsWith('UklGR')) return 'webp';
  if (raw.startsWith('PHN2Zy') || raw.startsWith('PD94bW')) return 'svg';
  return 'png';
}

/** Best-effort audio container detection for OpenRouter STT `input_audio.format`. */
function detectAudioFormat(audio: Buffer): string {
  if (audio.length >= 12) {
    // RIFF....WAVE
    if (audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE') return 'wav';
    // OggS
    if (audio.toString('ascii', 0, 4) === 'OggS') return 'ogg';
    // fLaC
    if (audio.toString('ascii', 0, 4) === 'fLaC') return 'flac';
    // ID3 tag or MPEG frame sync
    if (audio.toString('ascii', 0, 3) === 'ID3') return 'mp3';
    if (audio[0] === 0xff && (audio[1]! & 0xe0) === 0xe0) return 'mp3';
    // ftyp.... (m4a/mp4)
    if (audio.toString('ascii', 4, 8) === 'ftyp') return 'm4a';
  }
  return 'wav';
}

/** Empty until Hub catalog loads — avoids sending obsolete aliases. */
const FALLBACK_MODELS: MarkusModelInfo[] = [];
