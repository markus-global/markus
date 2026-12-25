/**
 * In-process credential registry for the agent-facing `markus tool` gateway.
 *
 * The CLI is a separate process, so the gateway needs a credential that is not
 * the human web session. `shell_execute` mints one of these opaque tokens for
 * the current agent/session turn context and hands it to the child shell via
 * `MARKUS_AGENT_TOKEN`; the HTTP gateway resolves it back to the agent and
 * session. Tokens are deliberately short-lived and process-local: a restart
 * invalidates all of them, which is exactly what a per-turn credential wants.
 *
 * The token only says WHO is calling. Authorization is recomputed from the
 * live agent state by the gateway (never from claims embedded in the token).
 */
import { randomBytes } from 'node:crypto';

export interface AgentToolTokenRecord {
  token: string;
  agentId: string;
  sessionId?: string;
  issuedAt: number;
  expiresAt: number;
}

export const AGENT_TOOL_TOKEN_TTL_MS = 30 * 60_000;
export const AGENT_TOOL_TOKEN_PREFIX = 'mkt_';

const tokens = new Map<string, AgentToolTokenRecord>();
let gatewayEndpoint: string | undefined;

function prune(now: number): void {
  for (const [key, record] of tokens) {
    if (record.expiresAt <= now) tokens.delete(key);
  }
}

/** Mint a process-local capability token bound to an agent/session. */
export function issueAgentToolToken(
  agentId: string,
  sessionId?: string,
  ttlMs: number = AGENT_TOOL_TOKEN_TTL_MS,
): string {
  const now = Date.now();
  prune(now);
  const token = `${AGENT_TOOL_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  tokens.set(token, {
    token,
    agentId,
    ...(sessionId ? { sessionId } : {}),
    issuedAt: now,
    expiresAt: now + Math.max(1_000, ttlMs),
  });
  return token;
}

/** Resolve a token, returning undefined when missing, revoked or expired. */
export function resolveAgentToolToken(token: string | undefined | null): AgentToolTokenRecord | undefined {
  if (!token) return undefined;
  const record = tokens.get(token);
  if (!record) return undefined;
  if (record.expiresAt <= Date.now()) {
    tokens.delete(token);
    return undefined;
  }
  return record;
}

/** Revoke all tokens for one agent (and optionally one session). */
export function revokeAgentToolTokens(agentId: string, sessionId?: string): number {
  let removed = 0;
  for (const [key, record] of tokens) {
    if (record.agentId !== agentId) continue;
    if (sessionId !== undefined && record.sessionId !== sessionId) continue;
    tokens.delete(key);
    removed++;
  }
  return removed;
}

/** Test hook / shutdown cleanup. */
export function clearAgentToolTokens(): void {
  tokens.clear();
}

/**
 * The base URL the gateway is reachable at from the same machine. Configured
 * by the API server once it knows its actual port; the CLI never guesses.
 */
export function setAgentToolGatewayEndpoint(endpoint: string | undefined): void {
  gatewayEndpoint = endpoint?.replace(/\/+$/, '') || undefined;
}

export function getAgentToolGatewayEndpoint(): string | undefined {
  return gatewayEndpoint ?? process.env['MARKUS_AGENT_ENDPOINT']?.replace(/\/+$/, '');
}

export function agentToolGatewayEnv(
  agentId: string,
  sessionId?: string,
  ttlMs?: number,
): Record<string, string> | undefined {
  const endpoint = getAgentToolGatewayEndpoint();
  if (!endpoint) return undefined;
  return {
    MARKUS_AGENT_ENDPOINT: endpoint,
    MARKUS_AGENT_TOKEN: issueAgentToolToken(agentId, sessionId, ttlMs),
  };
}
