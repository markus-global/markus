/**
 * DSH-style transient model-request retry policy.
 *
 * DSH retries only classified transient failures (empty response, invalid
 * tool arguments, rate limit, server, timeout, transport) with bounded
 * exponential backoff + symmetric jitter (defaults: 5 retries, 500ms initial,
 * 10s cap, 10% jitter). It never retries auth/quota/context-overflow or an
 * aborted request, and a scheduled retry is cancellable.
 *
 * Markus previously retried a narrow "network error" set for 3 attempts
 * (2s/4s) and relied on manual Retry/Resume buttons for everything else. This
 * module is the single classifier/backoff/runner used by the Agent's LLM calls.
 */
import { isContextOverflowError } from './context-overflow.js';

export type LlmFailureCode =
  | 'EMPTY_RESPONSE'
  | 'INVALID_TOOL_ARGUMENTS'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'TIMEOUT'
  | 'TRANSPORT';

export interface LlmRetryPolicy {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
  retryableCodes: readonly LlmFailureCode[];
}

export const DEFAULT_LLM_RETRY_POLICY: Readonly<LlmRetryPolicy> = Object.freeze({
  maxRetries: 5,
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
  retryableCodes: Object.freeze([
    'EMPTY_RESPONSE',
    'INVALID_TOOL_ARGUMENTS',
    'RATE_LIMIT',
    'SERVER',
    'TIMEOUT',
    'TRANSPORT',
  ] as LlmFailureCode[]),
});

export interface LlmRetryInfo {
  retry: number;
  maxRetries: number;
  code: LlmFailureCode;
  delayMs: number;
  error?: unknown;
}

export interface RunWithLlmRetryOptions {
  label?: string;
  signal?: AbortSignal;
  policy?: LlmRetryPolicy;
  /** Whether a successful result is actually an empty/failed model response. */
  isEmptyResult?: (value: unknown) => boolean;
  /** Errors that must not be replayed, e.g. a stream that already emitted text. */
  isRetryBlockedError?: (error: unknown) => boolean;
  onRetry?: (info: LlmRetryInfo) => void;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const parts = [error.name, error.message];
    const cause = (error as { cause?: unknown }).cause;
    if (cause !== undefined) parts.push(errorText(cause));
    return parts.filter(Boolean).join(' ');
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message?: unknown }).message ?? '');
  }
  return String(error ?? '');
}

const ABORT_PATTERNS: RegExp[] = [
  /cancelled by user/i,
  /user cancelled/i,
  /stop requested/i,
  /\babort(?:ed|ing|error)?\b/i,
];

/** Auth/quota/config failures that will fail identically if replayed. */
const NON_RETRYABLE_PATTERNS: RegExp[] = [
  /\b(?:401|403)\b/,
  /invalid (?:api[ _-]?)?key/i,
  /incorrect api key/i,
  /unauthorized/i,
  /authentication/i,
  /permission denied/i,
  /insufficient[ _-]?(?:quota|balance|credits?)/i,
  /quota[ _-]?(?:exceeded|exhausted|reached)/i,
  /out of[ _-]+(?:credits?|budget)/i,
  /\bbilling\b/i,
  /account[ _-]?quota/i,
  /cu_exceeded/i,
  /cu_monthly_exceeded/i,
  /cu_window_exceeded/i,
  /key limit exceeded/i,
  /total limit/i,
  /invalid model/i,
  /model.*not found/i,
  /unsupported (?:model|content|option)/i,
];

const EMPTY_RESPONSE_PATTERNS: RegExp[] = [
  /empty[ _-]?response/i,
  /returned empty/i,
  /empty content/i,
  /no content(?: blocks?)?/i,
  /model returned nothing/i,
];

const INVALID_TOOL_ARGUMENT_PATTERNS: RegExp[] = [
  /invalid tool arguments/i,
  /invalid (?:tool|function)[ _-]?arguments?/i,
  /tool arguments?.*(?:invalid|not valid|malformed)/i,
  /malformed.*(?:tool|function).*arguments?/i,
];

const RATE_LIMIT_PATTERNS: RegExp[] = [
  /\b429\b/,
  /rate[ _-]?limit/i,
  /too many requests/i,
  /markus_rate_limited/i,
];

const SERVER_PATTERNS: RegExp[] = [
  /\b5\d\d\b/,
  /internal server error/i,
  /bad gateway/i,
  /service unavailable/i,
  /overloaded/i,
  /server error/i,
];

const TIMEOUT_PATTERNS: RegExp[] = [
  /\btimeout\b/i,
  /timed out/i,
  /etimedout/i,
];

const TRANSPORT_PATTERNS: RegExp[] = [
  /fetch failed/i,
  /econnreset/i,
  /econnrefused/i,
  /econnaborted/i,
  /enotfound/i,
  /getaddrinfo/i,
  /socket hang up/i,
  /stream (?:interrupted|closed|request failed)/i,
  /premature close/i,
  /other side closed/i,
  /no response body reader/i,
  /\bnetwork\b/i,
  /\bdns\b/i,
  /\bterminated\b/i,
  /connection[ _-]?(?:closed|reset)/i,
];

/**
 * Classify one model-request failure into a DSH-compatible retry code.
 * Returns null for failures that must not be retried (auth/quota/context
 * overflow/abort and unknown errors).
 */
export function classifyLlmFailure(error: unknown): LlmFailureCode | null {
  if (isContextOverflowError(error)) return null;
  const text = errorText(error);
  if (!text.trim()) return null;
  // User/deadline aborts are not retryable, except an abort whose message
  // explicitly names a timeout (fetch timeout implementations vary).
  if (ABORT_PATTERNS.some(re => re.test(text)) && !TIMEOUT_PATTERNS.some(re => re.test(text))) return null;

  // A provider may expose a structured code; prefer it over message text.
  const rawCode = (error as { code?: unknown } | null)?.code;
  if (typeof rawCode === 'string') {
    const code = rawCode.toUpperCase().replace(/[- ]/g, '_') as LlmFailureCode;
    if ((DEFAULT_LLM_RETRY_POLICY.retryableCodes as readonly string[]).includes(code)) return code;
    if (['ABORTED', 'QUOTA', 'ACCOUNT_QUOTA', 'AUTH', 'INVALID_CREDENTIAL', 'CONTEXT_WINDOW_EXCEEDED'].includes(code)) return null;
  }

  if (NON_RETRYABLE_PATTERNS.some(re => re.test(text))) return null;
  if (EMPTY_RESPONSE_PATTERNS.some(re => re.test(text))) return 'EMPTY_RESPONSE';
  if (INVALID_TOOL_ARGUMENT_PATTERNS.some(re => re.test(text))) return 'INVALID_TOOL_ARGUMENTS';
  if (RATE_LIMIT_PATTERNS.some(re => re.test(text))) return 'RATE_LIMIT';
  if (SERVER_PATTERNS.some(re => re.test(text))) return 'SERVER';
  if (TIMEOUT_PATTERNS.some(re => re.test(text))) return 'TIMEOUT';
  if (TRANSPORT_PATTERNS.some(re => re.test(text))) return 'TRANSPORT';
  return null;
}

/** Bounded exponential backoff with symmetric jitter around each local delay. */
export function retryDelayMs(
  retry: number,
  policy: Pick<LlmRetryPolicy, 'initialDelayMs' | 'maxDelayMs' | 'jitterRatio'> = DEFAULT_LLM_RETRY_POLICY,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, Math.min(Math.floor(retry) - 1, 1024));
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs);
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random();
  return Math.min(Math.round(exponential * jitter), policy.maxDelayMs);
}

/** True when a successful-looking LLMResponse carries no usable answer/tool call. */
export function isEmptyLlmResponse(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const r = value as { content?: unknown; toolCalls?: unknown; compactionContent?: unknown };
  const content = typeof r.content === 'string' ? r.content.trim() : '';
  const compaction = typeof r.compactionContent === 'string' ? r.compactionContent.trim() : '';
  const hasTools = Array.isArray(r.toolCalls) && r.toolCalls.length > 0;
  return content === '' && compaction === '' && !hasTools;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    function onAbort(): void {
      clearTimeout(timer);
      resolve(false);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run one model request with DSH-style retry. `fn` is re-invoked only while it
 * is safe: failed requests before any streamed event, or empty responses that
 * were not marked as an emitted stream. After `maxRetries` the last result or
 * error is returned unchanged so existing error notices stay intact.
 */
export async function runWithLlmRetry<T>(
  fn: () => Promise<T>,
  options: RunWithLlmRetryOptions = {},
): Promise<T> {
  const policy = options.policy ?? DEFAULT_LLM_RETRY_POLICY;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? sleepWithAbort;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await fn();
      if (attempt >= policy.maxRetries || !options.isEmptyResult?.(result)) return result;
      const delayMs = retryDelayMs(attempt + 1, policy, random);
      options.onRetry?.({ retry: attempt + 1, maxRetries: policy.maxRetries, code: 'EMPTY_RESPONSE', delayMs });
      await sleep(delayMs, options.signal);
      if (options.signal?.aborted) return result;
    } catch (error) {
      if (options.signal?.aborted || options.isRetryBlockedError?.(error)) throw error;
      const code = classifyLlmFailure(error);
      if (!code || !policy.retryableCodes.includes(code) || attempt >= policy.maxRetries) throw error;
      const delayMs = retryDelayMs(attempt + 1, policy, random);
      options.onRetry?.({ retry: attempt + 1, maxRetries: policy.maxRetries, code, delayMs, error });
      await sleep(delayMs, options.signal);
      if (options.signal?.aborted) throw error;
    }
  }
}
