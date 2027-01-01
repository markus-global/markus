import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { rm as rmAsync } from 'node:fs/promises';
import { gzipSync, brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { homedir } from 'node:os';
import { execSync } from 'node:child_process';
import { createLogger, generateId, type FactSubjectKind, userId as genUserId, resolveJwtSecret, imAddressRef, resolveInitialAdminPassword, initialAdminPasswordFile, clearInitialAdminPassword, kebab, saveConfig, loadConfig, setEnvValue, unsetEnvValue, persistProviderSecret as storeProviderSecret, markusHome, getTextContent, stripInternalBlocks, extractThinkBlocks, APP_VERSION, checkForUpdate, buildManifest, manifestFilename, CHANNEL_CONTEXT_MESSAGES, SESSION_RESTORE_MAX_MESSAGES, UPLOAD_IMAGE_MAX_BYTES, UPLOAD_FILES_PER_REQUEST_MAX, PROVIDERS, REMOTE_TUNNEL_MODES, getProviderBootstrapModel, pickOrgSecretary, checkTagsInput, type TaskStatus, type TaskPriority, type TaskSortField, type SortOrder, type PackageType, type RequirementStatus, type IntegrationConfig, type UserInputAnswer, type AgentActivity, taskIdOfWorkUnitRef, normalizeSignalStatus, isExternalIngressPolicy, REASONING_EFFORT_LEVELS } from '@markus/shared';
import {
  GatewayError,
  createDefaultTeamTemplates,
  createDefaultTemplateRegistry,
  generateHandbook,
  GatewaySyncHandler,
  pendingCallbackRegistry,
  type TeamTemplateRegistry,
  type AgentToolHandler,
  type ExternalAgentGateway,
  type LLMRouter,
  type ReviewService,
  type SkillRegistry,
  type TemplateRegistry,
  type SyncRequest,
  type HandbookColleague,
  type HandbookProject,
  discoverSkillsInDir,
  WELL_KNOWN_SKILL_DIRS,
  getAgentSkillWarnings,
  type AgentManager,
  ModelCatalogService,
  estimateQualityScore,
  tierFromQualityScore,
  costTierFromPrice,
  testSearchProvider,
  applyHubRecommendedRouting,
  fetchHubRecommendations,
  isGreenfieldLlmConfig,
  markusCatalogUrlFromHub,
  isLegacyMarkusProxyBaseUrl,
  discoverProviderModels,
  buildModelsEndpoint,
  buildModelsAuthHeaders,
  isUsableProviderModelId,
  isChatCapableModel,
  PROVIDER_DEFAULT_BASE_URLS,
  aggregateCacheHitRate,
  computeReplayRatio,
  defaultMaxWorkers,
  resolveAgentToolToken,
  setAgentToolGatewayEndpoint,
  isToolErrorResult,
  type ConversationSession,
} from '@markus/core';
import type { ChannelMsg } from '@markus/storage';
import type { OrganizationService } from './org-service.js';
import { DeletionJobService, defaultDeletionRoots } from './deletion-job-service.js';
import { resolveChannelOwner, createChannelOwnerLookup } from './channel-owner.js';
import { previewCandidates } from './sidebar-preview.js';
import { planGroupDelivery, pickEarliestCreatedAgent } from './group-delivery.js';
import { resolveMentions, type ChannelRosterMember } from './channel-membership.js';
import type { ExternalSourceService } from './external-source-service.js';
import { persistChatImages } from './chat-attachments.js';
import { getManifest } from '@markus/comms';
import {
  deletePlatform,
  flattenStatus,
  getPlatformStatus,
  knownPlatformIds,
  listPlatformStatuses,
  missingRequiredFields,
  readPlatformValues,
  readPlatformValuesForSave,
  savePlatform,
  type PlatformStoreDeps,
} from './platform-integrations.js';
import {
  InstanceValidationError,
  createInstance,
  defaultTestTarget,
  deleteInstance,
  getInstanceStatus,
  listInstanceStatuses,
  readInstanceConfig,
  saveInstance,
  setInstanceChannels,
  type InstanceChannelBinding,
  type InstanceStoreDeps,
} from './instance-integrations.js';
import { bucketedDirUsage, dirSizeAsync } from './storage-usage.js';
import { BuilderService } from './builder-service.js';
import type { TaskService } from './task-service.js';
import { assessResponseCompleteness, type HITLService } from './hitl-service.js';
import { ApprovalApplier, targetOfApproval, type ApprovalTargetPort } from './approval-apply.js';
import { leanChatMessage } from './message-lean.js';
import { enqueueGatewayTaskReceipt } from './gateway-task-receipt.js';
import { createWorklogEntityResolver } from './worklog-entity.js';
import { deriveSessionTitle } from './session-title.js';
import {
  mergeInheritedUsage, inheritedUsageOf, snapshotInheritedUsage,
  metricsFromInheritedUsage,
  type InheritedUsage, type SessionCacheMetrics,
} from './session-cache-metrics.js';
import type { BillingService } from './billing-service.js';
import type { AuditService, AuditEventType } from './audit-service.js';
import type { LicenseService } from './license-service.js';
import type { TelemetryService } from './telemetry-service.js';
import type { StorageBridge } from './storage-bridge.js';
import type { ProjectService } from './project-service.js';
import type { MilestoneService } from './milestone-service.js';
import type { ReportService } from './report-service.js';
import { MetricsService } from './metrics-service.js';
import type { KnowledgeService } from './knowledge-service.js';
import type { KnowledgeSyncService } from './knowledge-sync-service.js';
import type { DeliverableService } from './deliverable-service.js';
import { RequirementService } from './requirement-service.js';
import type { WorkflowService } from './workflow-service.js';
import type { WorkflowRunner } from './workflow-runner.js';
import { WSBroadcaster } from './ws-server.js';
import { SSEHandler } from './sse-handler.js';
import { ActiveStreamRegistry } from './active-stream-registry.js';
import { installSkill } from './skill-service.js';
import { buildEvolveSeedPrompt, formatEvolveTranscript, type EvolveSourceMessage } from './evolve-from-message.js';
import type { LocalFileStorageProvider } from './file-storage-provider.js';
import {
  signToken,
  verifyToken,
  hashPassword,
  verifyPassword,
  generateInviteToken,
  parseCookies,
  stripProviderPrefix,
  enrichModelFromCatalog,
  mergeModelCapabilities,
} from './middleware/auth.js';
import { handleTasksRoutes } from './routes/tasks.js';
import { handleGatewayRoutes } from './routes/gateway.js';
import { handleSkillsRoutes } from './routes/skills.js';
import { isDmMisdirectedRelay, isDmPureAcknowledgment } from './dm-ack-guard.js';
import { AgentDelivery, newChainId, NULL_WORK_UNITS } from './agent-delivery.js';
import { judgeCrossChannelPost } from './cross-channel-post.js';
import { WorkUnitService, WORK_UNIT_REF } from './work-unit-service.js';
import { buildAgentRuntimeInfo } from './agent-runtime.js';
import { summarizeWait, toWaitRecordViews, type WaitRecordLike } from './agent-waits.js';
import {
  AgentConservator,
  evaluateConservator,
  DEFAULT_CONSERVATOR_CONFIG,
  type ConservatorAgentView,
  type ConservatorVerdict,
} from './agent-conservator.js';

const log = createLogger('api-server');

/**
 * Paths that are reachable without a session.
 *
 * Everything else under /api is deny-by-default — see the gate at the top of
 * {@link APIServer.route}. Every entry here is a deliberate decision that the
 * path is safe for anyone who can reach the port, so keep the list short and
 * treat additions as security review material.
 */
const PUBLIC_API_PREFIXES = [
  '/api/auth', // login / init / status / logout — must work before a session exists
  '/api/health', // liveness probe used by the desktop shell and CLI
  '/api/gateway', // external gateway — every branch verifies its own bearer token
  '/api/webhooks', // C10-B external webhook entry — each source verifies its own config.token
  '/api/license', // desktop license refresh before a session exists
];

function isPublicApiPath(path: string): boolean {
  return PUBLIC_API_PREFIXES.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}

/** Roles, strongest first. Mirrors the `role` column on users. */
export type ApiRole = 'owner' | 'admin' | 'member';

const ROLE_RANK: Record<ApiRole, number> = { owner: 3, admin: 2, member: 1 };

function isWriteMethod(method: string): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

type RoleRule = {
  /** Path predicate. */
  path: (p: string) => boolean;
  /** Restrict the rule to these methods; omit for every method. */
  methods?: string[];
  minRole: ApiRole;
};

const underPrefix = (prefix: string) => (p: string) => p === prefix || p.startsWith(`${prefix}/`);
const anyOf = (...prefixes: string[]) => {
  const matchers = prefixes.map(underPrefix);
  return (p: string) => matchers.some(match => match(p));
};

/**
 * Role required for a route. Ordered: first match wins, default is `member`.
 *
 * `owner` = decides what this machine can reach, holds credentials, touches the
 * filesystem. `admin` = shapes the org and what runs in it. `member` = does the
 * work (tasks, deliverables, chat). Keeping the default at `member` means an
 * unlisted route stays usable by the team instead of silently locking people out;
 * the sensitive groups below are the enumerated exceptions.
 */
const ROLE_RULES: RoleRule[] = [
  // ── owner ──────────────────────────────────────────────────────────────
  { path: underPrefix('/api/settings/remote'), minRole: 'owner' },
  // Machine-level network config (bind address, outbound proxy) is owner-only.
  { path: underPrefix('/api/settings/network'), methods: ['POST', 'PUT', 'PATCH'], minRole: 'owner' },
  { path: underPrefix('/api/settings/subscription-key'), minRole: 'owner' },
  { path: underPrefix('/api/license'), minRole: 'owner' },
  { path: anyOf('/api/settings/import', '/api/settings/export'), minRole: 'owner' },
  { path: underPrefix('/api/files/write'), minRole: 'owner' },
  { path: underPrefix('/api/system/open-path'), minRole: 'owner' },
  { path: underPrefix('/api/settings/llm/providers'), minRole: 'owner' },
  { path: underPrefix('/api/settings/env-models'), methods: ['POST'], minRole: 'owner' },
  { path: underPrefix('/api/models/catalog/refresh'), minRole: 'owner' },
  { path: underPrefix('/api/hub/publish'), minRole: 'owner' },
  { path: underPrefix('/api/system/storage/orphans'), methods: ['DELETE'], minRole: 'owner' },

  // ── admin ──────────────────────────────────────────────────────────────
  { path: underPrefix('/api/agents'), methods: ['POST', 'PUT', 'PATCH', 'DELETE'], minRole: 'admin' },
  { path: underPrefix('/api/external-agents'), minRole: 'admin' },
  { path: underPrefix('/api/teams'), methods: ['POST', 'PUT', 'PATCH', 'DELETE'], minRole: 'admin' },
  { path: underPrefix('/api/team-templates'), methods: ['POST', 'PUT', 'DELETE'], minRole: 'admin' },
  { path: underPrefix('/api/templates/instantiate'), minRole: 'admin' },
  { path: underPrefix('/api/builder'), minRole: 'admin' },
  { path: underPrefix('/api/users'), methods: ['POST', 'PUT', 'PATCH', 'DELETE'], minRole: 'admin' },
  { path: underPrefix('/api/system/pause-all'), minRole: 'admin' },
  { path: underPrefix('/api/system/resume-all'), minRole: 'admin' },
  { path: underPrefix('/api/system/emergency-stop'), minRole: 'admin' },
  { path: underPrefix('/api/system/announcements'), methods: ['POST'], minRole: 'admin' },
  { path: underPrefix('/api/system/maintenance'), minRole: 'admin' },
  // Per-user Hub tokens: every member manages their own.
  { path: underPrefix('/api/settings/hub-token'), minRole: 'member' },
  // Governance policy (approval tiers, maxPendingTasksPerAgent, requireApprovalForPriority):
  // 写它是**改治理规则**——能清空 requireApprovalForPriority 就等于关掉审批闸。归 admin（owner 亦可）。
  // 曾经没有任何 requireAuth：只因全局 deny-by-default 闸把它兜到 member，任何一个成员都能改。
  { path: underPrefix('/api/governance/policy'), methods: ['POST', 'PUT', 'PATCH', 'DELETE'], minRole: 'admin' },
  // C10-B：外部信号源的自助面（GET/POST /api/external-sources、POST /api/external-sources/:id/toggle）
  // —— 每个成员管**自己的**源；归属裁决在 ExternalSourceService（唯一写者），这里只声明门槛。
  { path: underPrefix('/api/external-sources'), minRole: 'member' },
  { path: underPrefix('/api/settings'), methods: ['POST', 'PUT', 'PATCH', 'DELETE'], minRole: 'admin' },
  { path: underPrefix('/api/oauth'), minRole: 'admin' },
];

/** Route → minimum role. Exported alongside {@link roleSatisfies} so tests can assert the
 *  gate directly instead of standing up a full session with a given role. */
export function requiredApiRole(path: string, method: string): ApiRole {
  for (const rule of ROLE_RULES) {
    if (rule.methods && !rule.methods.includes(method)) continue;
    if (rule.path(path)) return rule.minRole;
  }
  return 'member';
}

/** True when `role` satisfies `minimum`. Exported for tests. */
export function roleSatisfies(role: string, minimum: ApiRole): boolean {
  const rank = ROLE_RANK[role as ApiRole];
  if (!rank) return false;
  return rank >= ROLE_RANK[minimum];
}

// ── Response compression (single implementation point) ──────────────────────
// Both the JSON API outlet (`json`) and static-asset serving compress through
// these helpers so the encoding rules live in exactly one place.
// Below COMPRESS_MIN_BYTES the fixed overhead of gzip/br is not worthwhile.
const COMPRESS_MIN_BYTES = 1024;

/** Pick the best content-encoding a client accepts for a body of `size` bytes, or null to send raw. */
function pickContentEncoding(acceptEncoding: string | undefined, size: number): 'br' | 'gzip' | null {
  if (size < COMPRESS_MIN_BYTES) return null;
  const accept = (acceptEncoding ?? '').toLowerCase();
  if (accept.includes('br')) return 'br';
  if (accept.includes('gzip')) return 'gzip';
  return null;
}

/**
 * Compression quality is a LATENCY budget, not a max-ratio contest.
 *
 * These `*Sync` calls run ON THE EVENT LOOP, so node's default brotli quality
 * (11) freezes the whole server for the duration of the encode. Measured
 * 2026-12-28 on the live org's default board (2 228 698 B):
 *
 *   brotli q11 (node default) : 5 010 ms, 816 KB   ← one request = 5 s stall
 *   brotli q5                 :    60 ms, 916 KB
 *   brotli q4                 :    34 ms, 1 059 KB
 *   gzip L6 (node default)    :    82 ms, 1 081 KB
 *   gzip L4                   :    50 ms, 1 119 KB
 *
 * Every browser advertises `br`, so EVERY large JSON response (taskboard 2.2 MB,
 * requirements 656 KB) and every JS bundle paid that stall — SSE chat streams,
 * WS events and the next request all queued behind it, and the window span.
 * Small bodies keep the tight setting (q11 is a few ms at that size); large ones
 * trade a couple hundred KB for a ~150x shorter block.
 */
const FAST_BROTLI_QUALITY = 4;
const FAST_GZIP_LEVEL = 4;
/** Below this size the slow-but-tight brotli setting is still only a few ms. */
const BROTLI_SLOW_MAX_BYTES = 32 * 1024;

/** Encode a body buffer with the chosen content-encoding. */
function encodeBody(body: Buffer, encoding: 'br' | 'gzip'): Buffer {
  if (encoding === 'br') {
    const quality = body.byteLength <= BROTLI_SLOW_MAX_BYTES
      ? zlibConstants.BROTLI_MAX_QUALITY
      : FAST_BROTLI_QUALITY;
    return brotliCompressSync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: quality } });
  }
  return gzipSync(body, { level: FAST_GZIP_LEVEL });
}

/** One top-level entry of an agent directory, as reported to the storage panel. */
interface AgentStorageSubItem {
  /** Real top-level entry name (e.g. `sessions`, `workspace`) — never a relabel. */
  name: string;
  size: number;
}

interface AgentStorageEntry {
  id: string;
  name: string;
  /** True total of the agent directory (breadth-complete, depth-bounded). */
  size: number;
  subItems: AgentStorageSubItem[];
  /** True when the depth cap bit, i.e. `size` is a lower bound. */
  depthLimited: boolean;
}

interface StorageScanResult {
  dataDir: string;
  totalSize: number;
  breakdown: Array<{ name: string; path: string; size: number; description: string }>;
  agents: AgentStorageEntry[];
  database: { path: string; size: number };
}

/**
 * Disk-usage scans walk every agent directory — 161k files at the default depth
 * on the live org, ~4.5 s, run **synchronously** (readdirSync/lstatSync) inside
 * the request handler. Uncached, that blocks the event loop for seconds on every
 * agent-page, settings and home load — stalling unrelated requests, SSE chat
 * streams included. The panel reports disk usage, where a few seconds of
 * staleness is invisible, so a short TTL buys back the entire cost.
 *
 * Invalidation: orphan purge deletes directories, so it clears the entry; the
 * TTL covers everything else.
 */
const STORAGE_SCAN_TTL_MS = 30_000;
let storageScanCache: { key: string; at: number; value: StorageScanResult } | null = null;

/**
 * ── Canonical persisted-segment shape (shared by the streaming and non-streaming chat paths) ──
 *
 * The SSE path (`SSEHandler`, packages/org-manager/src/sse-handler.ts) appends to
 * `segments[]` while a turn streams, and **every** entry it writes carries a
 * `createdAt` ISO stamp. The non-streaming paths (POST /api/agents/:id/message and
 * POST /api/message without `stream`) only ever see the finished reply plus a flat
 * list of collected tool events, so they used to hand-roll their own segment array —
 * structurally identical field-for-field *except* that it had no `createdAt`.
 * Two paths writing a different row shape into the same column is a latent bug for
 * any consumer that orders or timeline-renders segments by timestamp, so the
 * non-streaming construction now lives here, in one place.
 *
 * Field-for-field parity with what SSEHandler persists:
 *
 *   • thinking → `{ type: 'text', content: '', thinking, createdAt }`
 *   • tool     → `{ type: 'tool', tool, status, [arguments], [result], [error], [durationMs], createdAt }`
 *   • prose    → `{ type: 'text', content, createdAt }`
 *
 * Ordering is thinking → tools… → prose because that is the closest approximation
 * of chronology the non-streaming path can still recover; it must NOT be re-sorted.
 * `createdAt` comes from a single clock read, advanced by 1 ms per segment, so the
 * array is already monotonically ordered (and every stamp distinct) — a timeline
 * view may sort by `createdAt` without reshuffling the rows.
 *
 * Optional fields are spread **conditionally** so an absent `result`/`error`/… never
 * materialises as a key holding `undefined`. `JSON.stringify` would drop it on the
 * way to SQLite anyway, but in-memory consumers (and tests) read the object itself,
 * so `Object.keys()` has to match the authoritative shape on its own.
 *
 * Returns `undefined` — never `[]` — when there is nothing to persist, so callers
 * keep their existing `meta = segments ? { segments } : undefined` behaviour.
 */
/**
 * GET /api/agents/:id/memory 的会话行形状。
 *
 * 键名 `createdAt` / `updatedAt` 是**既有 wire 契约**（消费方 tsk_5df96509b8de5fbded50490e
 * 已依赖），本函数只改取值来源、不改字段名。
 */
export interface SessionResponseRow {
  id: string;
  agentId: string;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * `ConversationSession` → `/memory` 响应行。
 *
 * 唯一真实来源是会话自己的时间：`createdAt = startedAt`、`updatedAt = lastActivityAt`。
 * 旧实现用 `((s as Record).createdAt as string) ?? new Date().toISOString()`：属性在类型上
 * 不存在 ⇒ `??` 每次请求都命中 ⇒ 响应时间是**请求时刻**，同一状态连读两次数值不同，
 * 而且 `createdAt === updatedAt`（两个不同的字段被同一伪造值覆盖）。
 *
 * `startedAt` / `lastActivityAt` 在 `ConversationSession` 是 required（创建点 store.ts
 * 均已赋值）⇒ 不需要任何兜底；这里也**不许**换成 `?? ''` / `?? null` / `String(Date.now())`。
 *
 * `export` 仅用于测试 import；**不进** `packages/org-manager/src/index.ts` 的契约面。
 */
export function toSessionsResponse(
  sessions: readonly ConversationSession[],
): SessionResponseRow[] {
  return sessions.map((s) => ({
    id: s.id,
    agentId: s.agentId,
    messageCount: s.messages.length,
    createdAt: s.startedAt,
    updatedAt: s.lastActivityAt,
  }));
}

export interface NonStreamingToolEvent {
  tool: string;
  /** Same status vocabulary the streaming path persists. */
  status: 'running' | 'done' | 'error' | 'stopped';
  arguments?: unknown;
  result?: string;
  error?: string;
  durationMs?: number;
}

export function buildNonStreamingSegments(params: {
  /** `<thinking>` blocks extracted from the reply, in order; empty when there were none. */
  thinking: readonly string[];
  /** Tool events collected during the turn, in execution order. */
  toolEvents: readonly NonStreamingToolEvent[];
  /** The reply text with its thinking blocks stripped out. */
  cleanReply: string;
}): Array<Record<string, unknown>> | undefined {
  const segments: Array<Record<string, unknown>> = [];
  const base = Date.now();
  const stamp = (offset: number): string => new Date(base + offset).toISOString();

  if (params.thinking.length > 0) {
    segments.push({
      type: 'text',
      content: '',
      thinking: params.thinking.join('\n\n'),
      createdAt: stamp(segments.length),
    });
  }
  for (const te of params.toolEvents) {
    segments.push({
      type: 'tool',
      tool: te.tool,
      status: te.status,
      ...(te.arguments !== undefined ? { arguments: te.arguments } : {}),
      ...(te.result !== undefined ? { result: te.result } : {}),
      ...(te.error !== undefined ? { error: te.error } : {}),
      ...(te.durationMs !== undefined ? { durationMs: te.durationMs } : {}),
      createdAt: stamp(segments.length),
    });
  }
  if (segments.length > 0) {
    segments.push({ type: 'text', content: params.cleanReply, createdAt: stamp(segments.length) });
  }

  return segments.length > 0 ? segments : undefined;
}

/**
 * Minimal structural view of a remote-access controller (T8).
 *
 * `@markus/remote`'s `RemoteController` satisfies it, as does the legacy relay
 * agent (via the optional members). Kept structural on purpose so the API server
 * can drive either path WITHOUT taking a dependency on `@markus/remote`
 * (which would create a package cycle).
 */
export interface RemoteControllerLike {
  /** V2 + legacy-compat payload for `remote:status` (T8). */
  getRemoteStatus(): unknown;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Only tunnel controllers implement these (the legacy relay rebuilds itself). */
  restart?(): Promise<void>;
  rotate?(): Promise<void>;
  /** Adopt an externally-started address (path A re-entry / path B); tunnels only. */
  adopt?(publicUrl: string): Promise<void>;
  onStatus(cb: (payload: unknown) => void): () => void;
  /** Local verify route wiring (T7); absent on the legacy relay. */
  getVerifyToken?(): string | null;
  getVerifyPath?(): string;
  /** Endpoint id pointer for `config.remote.activeEndpointId`. */
  getActiveEndpointId?(): string | null;
  /** Back-compat with the pre-T8 relay agent. */
  getStatus?(): unknown;
}

/**
 * Path-B planner injected by the CLI (T10). Kept structural for the same reason
 * as {@link RemoteControllerLike}: the API server must not import
 * `@markus/remote`. The CLI passes an adapter over `buildAgentSetupPlan`.
 */
export interface RemoteSetupPlannerLike {
  plan(input: {
    kind: string;
    platform: string;
    localPort?: number;
    instanceName?: string;
    username?: string;
    hubUrl?: string;
  }): { contract: unknown; prompt: string };
}

/** Neutral payload when no controller is wired yet (mirrors `RemoteStatusV2`). */
const EMPTY_REMOTE_STATUS = {
  enabled: false,
  mode: 'cloudflare_quick',
  state: 'idle',
  entryUrl: null as string | null,
  publicUrl: null as string | null,
  health: 'unknown',
  // legacy compat aliases (old UI builds read these)
  connected: false,
  remoteUrl: null as string | null,
  signalUrl: null as string | null,
  instanceId: null as string | null,
  peerCount: 0,
  peers: [] as unknown[],
};

/**
 * Interface the API binds to when neither MARKUS_HOST nor config.server.host is
 * set. LAN-accessible so a teammate can open the UI from another device without
 * extra setup; non-loopback callers still must authenticate (getAuthUser).
 */
export const DEFAULT_BIND_HOST = '0.0.0.0';

/**
 * 请求体硬上限（字节）。
 *
 * 为什么需要：`readBody` 是**不可信请求体进入内存的唯一关口**，而它原先无上限 ——
 * 一个未登录的外部调用者就能把整个进程的内存吃满（markus 现在要给大量开源用户
 * 部署，默认值即实际配置，不能指望运维去加反向代理）。
 *
 * 两条值分开，是因为两类入口的“合理大小”差两个量级：
 *  - 平台内 API：UI 一次性提交的 JSON（批量导入/设置）可能不小，给 10 MB；
 *  - `/api/webhooks/*`：对外公开、无会话、共享密钥就是全部凭据。外部系统需要投递的
 *    只是一个事件信封，64 KB 足够；再大就是攻击面（提示注入 + 烧 token）。
 */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
export const WEBHOOK_MAX_BODY_BYTES = 64 * 1024;

/** 按路径选上限 —— 唯一分派点，路由里不要再写第二份判断。 */
export function maxBodyBytesForPath(path: string): number {
  return path.startsWith('/api/webhooks/') ? WEBHOOK_MAX_BODY_BYTES : DEFAULT_MAX_BODY_BYTES;
}

/**
 * R9-3: live wait records for a status payload.
 *
 * The records come from the agent instance's own TriggerRegistry — the single
 * source of "waiting for what / back by when". A stopped or unloaded agent has
 * no live records, which is a legitimate `[]` (not waiting), never a failed
 * status payload.
 */
function safeLiveWaits(
  server: {
    orgService?: {
      getAgentManager?(): { getAgent?(id: string): { getSubscriptions?(): unknown } | undefined };
    };
  },
  agentId: string,
): WaitRecordLike[] {
  try {
    const subs = server.orgService?.getAgentManager?.().getAgent?.(agentId)?.getSubscriptions?.();
    return Array.isArray(subs) ? (subs as WaitRecordLike[]) : [];
  } catch {
    return [];
  }
}

type RoutingCandidatesPayload = {
  providers: Array<{ provider: string; displayName: string; models: Array<{ id: string; name: string; mode?: string; tier?: string; costTier?: string; capabilities?: string[] }> }>;
};

export class APIServer {
  /**
   * Agent 投递/回复的**唯一**执行点（docs/architecture/mailbox-system.md §11）。
   *
   * 惰性构造：依赖 storage / ws / agentManager，而这些在构造期未必都已就绪。
   * 所有"把消息交给另一个 agent"的路径都必须经它 —— 任何地方自己 enqueue 都是第二写者。
   * 它**不**替 agent 回写频道：频道里说话的唯一写者是 agent 主动调用的
   * `agent_send_group_message`（T8 + 2026-10-25 裁定：回不回由 agent 自己决定）。
   */
  private get delivery(): AgentDelivery {
    if (!this._delivery) {
      this._delivery = new AgentDelivery({
        getAgent: (id) => {
          try { return this.orgService.getAgentManager().getAgent(id) as never; } catch { return undefined; }
        },
        // 第七刀 C7-A：A2A 投递也产生 WU 身份（§16：一次投递 = 一个 WU，owner=发送方）。
        // `transition` 在这里包成 service 的业务路径版（`tryTransition`）：记账失败
        // 不得打断投递（观测设施不是故障点），矩阵错误照抛。
        // 必填而非可选：没有 WU 服务的装配路径显式传 `NULL_WORK_UNITS`，让可选性
        // 从调用点消失、变成这里一个看得见的决定。写成 `?` 的话，「没装配」和
        // 「这条路本来就没有 WU」在类型上无法区分，整条链路静默跳过且没人发现。
        workUnits: this.workUnits
          ? {
              ensure: (seed) => this.workUnits!.ensure(seed),
              // C7-B：跨团队委派的父链 —— 读发送方 agent 本轮的 WU ref。
              // 不抛：agent 不在内存（已停 / 冷启动）就不是「有回合」，显式 null。
              turnWorkUnitRef: (agentId) => {
                const manager = this.orgService.getAgentManager();
                // C7-B：只把「agent 不在内存」这一种可识别情况当成 null；其余意外
                // 照常抛 —— `try/catch { return null }` 会把「父链断了」micron成
                // 「本来就没有父」，静默且不可察觉。
                return manager.hasAgent(agentId) ? manager.turnWorkUnitRef(agentId) : null;
              },
              transition: (ref, to, opts) => this.workUnits!.tryTransition(ref, to as never, opts as never),
            }
          : NULL_WORK_UNITS,
      });
    }
    return this._delivery;
  }
  private _delivery?: AgentDelivery;

  /**
   * 第七刀 C7-A：WorkUnit 的唯一业务入口（惰性构造）。
   *
   * 未接线（无 storage / 无 workUnitRepo）时返回 `null` —— 所有生产者在
   * `?.` 之后静默跳过，业务照常。这是「观测设施不得成为业务故障点」的落地：
   * 没有 WU 是可知的降级，不是隐藏的崩溃。
   */
  private _workUnits?: WorkUnitService | null;
  /** 僵尸 `running` 周期纠偏定时器（`setStorage()` 建立，`stop()` 清除）。 */
  private workUnitReconcileTimer?: ReturnType<typeof setInterval>;
  get workUnits(): WorkUnitService | null {
    // 只缓存「有」，**绝不缓存「没有」**。
    //
    // 真实事故（2026-11-14）：`start.ts` 在 `setStorage()` 之前读了一次本 getter，
    // 旧写法把当时的「还没有 storage」这个**时刻性答案**缓存成了永久 null，于是
    // storage 接入后所有生产者（chat / task / a2a）仍然全部跳过，
    // `work_units` 一行不写、且没有任何报错。
    //
    // 纪律：「暂时没有」不是事实。惰性装配的依赖晚到是常态，缺席不得被冻结成属性。
    if (this._workUnits) return this._workUnits;
    const repo = this.storage?.workUnitRepo;
    if (!repo) return null;
    this._workUnits = new WorkUnitService({
      repo,
      onEvent: (event) => {
        // 事件 → 结构化日志：`work_unit.ensure_failed` 之类必须可计数，
        // 而不是让人去 grep 一句自然语言。
        if (event.type.endsWith('_failed')) {
          log.warn('WorkUnit write failed (observation degraded, business continues)', {
            event: event.type,
            ref: event.ref,
            itemId: event.itemId,
            agentId: event.agentId,
            error: event.error,
          });
        }
      },
    });
    return this._workUnits;
  }

  /** 第七刀 C7-A：装配时注入唯一实例（未注入则按 storage 惰性自建）。 */
  setWorkUnitService(service: WorkUnitService | null): void {
    this._workUnits = service;
  }

  static readonly ROUTING_CACHE_TTL_MS = 5 * 60 * 1000;
  /** Per-provider live key/model validation budget when a routing-candidates
   *  cache miss is served. The total cold path is capped at this value so a
   *  slow/unreachable provider cannot hold the settings page for ~15s. */
  static readonly ROUTING_LIVE_VALIDATION_TIMEOUT_MS = 4_000;
  private server?: ReturnType<typeof createServer>;
  public ws: WSBroadcaster;
  public skillRegistry?: SkillRegistry;
  private hitlService?: HITLService;
  /** The platform-wide single execution point for approval outcomes. */
  private approvalApplier?: ApprovalApplier;
  public billingService?: BillingService;
  public auditService?: AuditService;
  public licenseService?: LicenseService;
  private telemetryService?: TelemetryService;
  public storage?: StorageBridge;
  /**
   * 删除异步化的**唯一**执行者：DELETE 只写一行任务，文件清理在这里的后台循环里跑。
   * `setStorage()` 装配（任何启动路径都必先 setStorage），因此不会有一条启动路径漏掉。
   */
  private deletionJobs?: DeletionJobService;
  private _conservator?: AgentConservator;
  public llmRouter?: LLMRouter;
  public markusConfigPath?: string;
  private hubUrl = 'https://markus.global';
  /** Throttle Hub POST /api/user/cu/sync from /api/cu/status (ms). */
  private lastCuStatusSyncAt = 0;
  private webUiDir?: string;
  public gateway?: ExternalAgentGateway;
  public gatewaySecret?: string;
  public syncHandler?: GatewaySyncHandler;
  public gatewayMessageQueue = new Map<string, Array<{ id: string; from: string; fromName: string; content: string; timestamp: string }>>();
  public reviewService?: ReviewService;
  public registryCache?: Map<string, { data: unknown; ts: number }>;
  private templateRegistry?: TemplateRegistry;
  builderService?: BuilderService;
  private workflowService?: WorkflowService;
  private workflowRunner?: WorkflowRunner;
  private teamTemplateRegistry: TeamTemplateRegistry;
  private fileStorage?: LocalFileStorageProvider;
  private remoteAgent?: RemoteControllerLike;
  private remoteAgentFactory?: () => Promise<RemoteControllerLike | null>;
  /** Injected local tunnel verify route (T7) — matched before the static table. */
  private remoteVerifyHandler?: (req: IncomingMessage, res: ServerResponse) => boolean;
  /** Path-B planner (T10), injected from the CLI to keep @markus/remote out of org-manager. */
  private remoteSetupPlanner?: RemoteSetupPlannerLike;
  /** Binary probe for the wizard's detection badges; injected from the CLI. */
  private remoteDetectHandler?: () => Promise<{ cloudflared: boolean; tailscale: boolean }>;
  /** Local Markus API port a tunnel must target (needed by the Path-B contract). */
  private remoteLocalPort = 8056;
  public modelCatalog?: ModelCatalogService;
  public routingCandidatesCache: { data: RoutingCandidatesPayload; expireAt: number } | null = null;
  /**
   * Single-flight guard for the routing-candidates rebuild. Without it, an
   * expired cache answered EVERY concurrent GET with its own full rebuild —
   * each paying the live-validation budget (up to 4s) — instead of joining
   * one. Same pattern as {@link llmCatalogWarmInFlight}.
   */
  private routingCandidatesInFlight: Promise<RoutingCandidatesPayload> | null = null;
  /** In-flight chat streams for refresh reattach. */
  public readonly activeStreams = new ActiveStreamRegistry();
  invalidateRoutingCache(): void { this.routingCandidatesCache = null; }

  /**
   * Build (or join) the routing-candidates payload, single-flight. The caller
   * owns cache write-back; this method only dedupes concurrent rebuilds.
   */
  private buildRoutingCandidatesSingleFlight(): Promise<RoutingCandidatesPayload> {
    if (this.routingCandidatesInFlight) return this.routingCandidatesInFlight;
    const flight = this.buildRoutingCandidatesPayload();
    this.routingCandidatesInFlight = flight;
    return flight.finally(() => {
      if (this.routingCandidatesInFlight === flight) this.routingCandidatesInFlight = null;
    });
  }

  // ── LLM catalog maintenance state (see warmLlmCatalogInBackground) ─────────
  /** Single-flight guard: concurrent GETs must not each start their own refresh. */
  private llmCatalogWarmInFlight: Promise<void> | null = null;
  /** One cold Markus-catalog attempt per process (see the read path). */
  private markusCatalogColdLoadAttempted = false;
  /** Last Markus catalog sync attempt (ms) — refresh at most once per TTL. */
  private markusCatalogSyncedAt = 0;
  /** Last Ollama local-model sync (ms) — probing every model is not a read cost. */
  private ollamaSyncedAt = 0;
  /** Last *failed* Hub credential sync — a cooldown so a bad Hub is not hit per request. */
  private hubCredentialSyncFailedAt = 0;
  private static readonly OLLAMA_SYNC_TTL_MS = 5 * 60_000;
  private static readonly MARKUS_CATALOG_SYNC_TTL_MS = 5 * 60_000;
  private static readonly HUB_SYNC_FAILURE_COOLDOWN_MS = 60_000;

  /**
   * Build the model routing candidates payload.
   *
   * Order inside each provider entry is preserved from the original serial
   * implementation: configured models → live-validated models → catalog extras,
   * so the settings dropdown ordering does not change.
   *
   * Live key/model validation now runs in PARALLEL across providers (bounded by
   * ROUTING_LIVE_VALIDATION_TIMEOUT_MS) instead of serially, so a cold cache
   * miss no longer costs sum-of-latencies. The markus provider is skipped
   * entirely: its model list comes from the Hub catalog
   * (customModelCatalog refreshed by refreshHubCatalog) and is the single
   * source of truth — a live OpenRouter /models round-trip would be redundant.
   */
  async buildRoutingCandidatesPayload(): Promise<RoutingCandidatesPayload> {
    if (!this.llmRouter) {
      return { providers: [] };
    }
    const settings = this.llmRouter.getEnhancedSettings();

    interface Entry {
      provider: string;
      displayName: string;
      models: Array<{ id: string; name: string; mode?: string; tier?: string; costTier?: string; capabilities?: string[] }>;
      seenIds: Set<string>;
    }

    const entries: Entry[] = [];

    // Pass 1 — configured models (cheap, always available).
    for (const [providerName, providerSettings] of Object.entries(settings.providers)) {
      if (!providerSettings.enabled || !providerSettings.configured) continue;
      const seenIds = new Set<string>();
      const models: Entry['models'] = [];

      for (const m of providerSettings.models ?? []) {
        seenIds.add(m.id);
        const enriched = enrichModelFromCatalog(m.id, m.tier, this.modelCatalog);
        // Prefer builtin multimodal tags (imageGeneration/tts/…) — LiteLLM often
        // returns [] / chat-only flags and must not wipe them (causes false "mismatch").
        let caps = mergeModelCapabilities((m as any).capabilities, enriched.capabilities);
        if (!caps?.length && (m as any).inputTypes?.includes('image')) {
          caps = ['vision'];
        }
        models.push({
          id: m.id,
          name: m.name ?? m.id,
          mode: enriched.mode,
          tier: enriched.tier,
          costTier: enriched.costTier,
          capabilities: caps,
        });
      }

      entries.push({
        provider: providerName,
        displayName: providerSettings.displayName ?? providerName,
        models,
        seenIds,
      });
    }

    // Pass 2 — live-enrich every provider in parallel (bounded total budget).
    // markus is excluded: the Hub catalog is its only source of truth.
    const liveTasks: Array<Promise<void>> = [];
    for (const entry of entries) {
      const providerInstance = this.llmRouter?.getProvider(entry.provider);
      const apiKey = (providerInstance as any)?.apiKey ?? '';
      const providerBaseUrl = (providerInstance as any)?.baseUrl;
      if (!apiKey || entry.provider === 'markus') continue;
      liveTasks.push((async () => {
        try {
          const liveResult = await this.validateProviderKey(entry.provider, apiKey, providerBaseUrl);
          if (liveResult.valid && Array.isArray(liveResult.models)) {
            for (const lm of liveResult.models as Array<{ id?: string; name?: string }>) {
              const rawId = String(lm.id ?? lm.name ?? '');
              if (!rawId) continue;
              const modelId = stripProviderPrefix(rawId);
              if (entry.seenIds.has(modelId)) continue;
              entry.seenIds.add(modelId);
              entry.seenIds.add(rawId);
              const enriched = enrichModelFromCatalog(modelId, undefined, this.modelCatalog);
              entry.models.push({
                id: modelId,
                name: modelId,
                mode: enriched.mode,
                tier: enriched.tier,
                costTier: enriched.costTier,
                capabilities: enriched.capabilities,
              });
            }
          }
        } catch { /* non-critical: live fetch failure just means fewer results */ }
      })());
    }

    await Promise.race([
      Promise.allSettled(liveTasks),
      new Promise<void>((resolve) => setTimeout(resolve, APIServer.ROUTING_LIVE_VALIDATION_TIMEOUT_MS)),
    ]);

    // Pass 3 — catalog extras (local, no network) keep dropdown ordering as before.
    for (const entry of entries) {
      if (!this.modelCatalog) continue;
      for (const cm of this.modelCatalog.getModelsByProvider(entry.provider)) {
        if (entry.seenIds.has(cm.id)) continue;
        entry.seenIds.add(cm.id);
        const enriched = enrichModelFromCatalog(cm.id, undefined, this.modelCatalog);
        entry.models.push({
          id: cm.id,
          name: cm.id,
          mode: enriched.mode,
          tier: enriched.tier,
          costTier: enriched.costTier,
          capabilities: enriched.capabilities,
        });
      }
    }

    return {
      providers: entries.map(e => ({
        provider: e.provider,
        displayName: e.displayName,
        models: e.models,
      })),
    };
  }

  /**
   * Warm the routing-candidates cache in the background so the first settings
   * visit hits the cache instead of paying the cold build (live validation).
   * Fire-and-forget: failures degrade to the normal lazy build on first request.
   *
   * Startup race: the Router kicks off refreshMarkusCatalog() fire-and-forget;
   * if that has not populated the markus list yet, we must not snapshot an
   * empty markus entry into a 5-minute cache — explicitly wait for the catalog
   * (single source of truth) before caching.
   */
  async warmRoutingCandidates(): Promise<void> {
    if (!this.llmRouter) return;
    if (this.routingCandidatesCache && Date.now() < this.routingCandidatesCache.expireAt) return;
    try {
      const before = this.llmRouter.getEnhancedSettings();
      const markusConfigured = before.providers?.['markus']?.configured === true;
      const markusModels = before.providers?.['markus']?.models ?? [];
      if (markusConfigured && markusModels.length === 0) {
        await this.llmRouter.refreshMarkusCatalog().catch(() => 0);
      }
      const payload = await this.buildRoutingCandidatesSingleFlight();
      if (payload.providers.length === 0) return; // nothing configured yet — keep cold
      this.routingCandidatesCache = { data: payload, expireAt: Date.now() + APIServer.ROUTING_CACHE_TTL_MS };
      log.info('Warmed routing-candidates cache', { providers: payload.providers.length });
    } catch (err) {
      log.warn('Routing candidates warm-up failed; will build on first request', { error: String(err) });
    }
  }

  /**
   * All network work that used to sit on the `GET /api/settings/llm` read path:
   * Hub credential sync, Markus catalog refresh, Ollama local-model probe.
   *
   * Reads must not pay for these. Three hot surfaces hit that endpoint — the
   * Settings page on tab open, the composer model menu on mount AND on every
   * open, and the boot config check — so a 0.6 s Hub round-trip there was a
   * 0.6 s pause on every single open, twice for the menu.
   *
   * Contract:
   *  - fire-and-forget; never throws, never blocks a response;
   *  - single-flight — concurrent GETs join one refresh instead of piling up;
   *  - per-source TTL — the credentialed Hub sync only re-runs when the
   *    effective key is actually legacy/missing (see resolveMarkusOrKey, the
   *    ONE definition of "usable key"), and a *failed* sync backs off so an
   *    unreachable Hub is not retried on every keystroke-driven render.
   */
  private warmLlmCatalogInBackground(): void {
    if (!this.llmRouter) return;
    if (this.llmCatalogWarmInFlight) return;

    const flight = (async () => {
      const now = Date.now();
      // 1) Credential repair — only when there is genuinely no usable key.
      //    The old code asked the raw on-disk `apiKey`, which is `null` after a
      //    correct migration, so it re-synced on every request forever.
      try {
        if (now - this.hubCredentialSyncFailedAt > APIServer.HUB_SYNC_FAILURE_COOLDOWN_MS) {
          const cfg = loadConfig();
          const markus = cfg.llm.providers?.['markus'] as { apiKey?: string } | undefined;
          if (!this.resolveMarkusOrKey(markus)) {
            const sync = await this.syncOpenRouterCredentialsFromHub({ force: true });
            if (!sync.ok) {
              this.hubCredentialSyncFailedAt = Date.now();
              log.warn('Background OpenRouter credential sync failed', {
                error: sync.error,
                retryAfterMs: APIServer.HUB_SYNC_FAILURE_COOLDOWN_MS,
              });
            }
          }
        }
      } catch { /* non-fatal */ }

      // 2) Markus catalog — TTL'd.
      try {
        const hasCatalog = (this.llmRouter!.getEnhancedSettings().providers?.['markus']?.models ?? []).length > 0;
        if (!hasCatalog || now - this.markusCatalogSyncedAt > APIServer.MARKUS_CATALOG_SYNC_TTL_MS) {
          this.markusCatalogSyncedAt = Date.now();
          const flown = await this.llmRouter!.refreshMarkusCatalog().catch(() => 0);
          if (flown > 0) {
            const settings = this.llmRouter!.getEnhancedSettings();
            const markus = settings.providers?.['markus'];
            const ids = new Set((markus?.models ?? []).map(m => m.id));
            if (ids.size > 0) {
              const preferred = (markus?.model && ids.has(markus.model)) ? markus.model : [...ids][0]!;
              this.llmRouter!.healMarkusRoutingAgainstCatalog(ids, preferred);
              this.persistHealedMarkusRouting();
            }
            this.invalidateRoutingCache();
          }
        }
      } catch { /* non-fatal — keep last-good catalog */ }

      // 3) Ollama local models — TTL'd. Probing every model via /api/show is
      //    seconds of work when the daemon is slow or unhealthy.
      try {
        if (now - this.ollamaSyncedAt > APIServer.OLLAMA_SYNC_TTL_MS) {
          this.ollamaSyncedAt = Date.now();
          await this.llmRouter!.refreshOllamaLocalModels?.().catch(() => 0);
        }
      } catch { /* non-fatal — keep last-good catalog */ }
    })();

    this.llmCatalogWarmInFlight = flight
      // Never let a background refresh surface as an unhandled rejection: no
      // caller awaits this promise, so a throw here would be invisible at best
      // and a process-level warning at worst.
      .catch(err => { log.warn('LLM catalog background refresh failed', { error: String(err) }); })
      .finally(() => {
        this.llmCatalogWarmInFlight = null;
      });
  }

  /**
   * Ensure Markus OpenRouter-only config: Hub catalog URL + OR baseUrl/apiKey.
   * Strips legacy Worker fields (`proxyUrl` / `subscriptionKey` / `searchUrl`).
   */
  /**
   * The model to preselect for a provider: its documented bootstrap model when
   * the provider still serves it, otherwise the first id in the live listing.
   * Preselecting a retired id would leave the saved provider failing on first use.
   */
  private pickRecommendedModelId(provider: string, models: Array<{ id: string }>): string {
    const bootstrap = getProviderBootstrapModel(provider);
    if (bootstrap && models.some(m => m.id === bootstrap)) return bootstrap;
    return models[0]?.id ?? bootstrap ?? '';
  }

  /**
   * Tag each model with where it came from, so the UI never needs its own
   * hard-coded id list to decide what counts as "custom":
   *   custom  — added by the user (`config.llm.customModels`)
   *   live    — reported by the provider's own model-list endpoint
   *   builtin — Markus' static metadata table (offline fallback / media models)
   */
  private tagModelSources<T extends { id: string; source?: string }>(
    provider: string,
    models: T[],
  ): Array<T & { source: string }> {
    let userModelIds = new Set<string>();
    try {
      const cfg = loadConfig(this.markusConfigPath) as {
        llm?: { customModels?: Record<string, Array<{ id?: string }>> };
      };
      userModelIds = new Set(
        (cfg.llm?.customModels?.[provider] ?? [])
          .map(m => String(m.id ?? ''))
          .filter(Boolean),
      );
    } catch { /* custom models are optional */ }
    return models.map(m => ({
      ...m,
      source: userModelIds.has(m.id) ? 'custom' : (m.source ?? 'builtin'),
    }));
  }

  ensureMarkusDirectConfig(): string | undefined {
    try {
      const cfg = loadConfig();
      const markus = cfg.llm.providers?.['markus'] as {
        apiKey?: string;
        baseUrl?: string;
        modelsUrl?: string;
        model?: string;
        subscriptionKey?: string;
        proxyUrl?: string;
        searchUrl?: string;
        workerEnabled?: boolean;
      } | undefined;
      const resolvedKey = this.resolveMarkusOrKey(markus);
      if (!markus) return undefined;
      if (!resolvedKey && !markus.subscriptionKey) return markus.modelsUrl;

      const hubBase = (cfg.hub?.url || this.hubUrl || '').replace(/\/+$/, '');
      let modelsUrl = markus.modelsUrl?.trim() || '';
      let baseUrl = markus.baseUrl?.trim() || '';
      const apiKey = resolvedKey;
      let changed = false;

      if (!modelsUrl && hubBase) {
        modelsUrl = markusCatalogUrlFromHub(hubBase);
        changed = true;
      }
      // Prefer config hub.url when modelsUrl points at a different host
      // (e.g. leftover https://markus.global while hub.url is localhost).
      if (modelsUrl && hubBase) {
        try {
          const mu = new URL(modelsUrl);
          const hu = new URL(hubBase.includes('://') ? hubBase : `http://${hubBase}`);
          if (mu.host !== hu.host) {
            modelsUrl = markusCatalogUrlFromHub(hubBase);
            changed = true;
            log.info('Markus modelsUrl host mismatch — retargeted to config hub.url', {
              from: markus.modelsUrl,
              to: modelsUrl,
            });
          }
        } catch { /* ignore bad URLs */ }
      }
      // Legacy: Worker URL lived in baseUrl — replace with OR base.
      if (isLegacyMarkusProxyBaseUrl(baseUrl) && baseUrl) {
        baseUrl = 'https://openrouter.ai/api/v1';
        changed = true;
      }
      if (!baseUrl) {
        baseUrl = 'https://openrouter.ai/api/v1';
        changed = true;
      }
      // Drop Worker-era fields from disk when present.
      if (markus.subscriptionKey || markus.proxyUrl || markus.searchUrl || markus.workerEnabled !== undefined) {
        changed = true;
      }
      // A legacy plaintext key on disk must be migrated to the secret store.
      if (markus.apiKey?.trim()) changed = true;

      if (changed) {
        const next: Record<string, unknown> = {};
        // Secret → canonical store; config keeps only the reference.
        if (apiKey) {
          setEnvValue(APIServer.MARKUS_OR_ENV, apiKey);
          next.apiKeyEnv = APIServer.MARKUS_OR_ENV;
        }
        next.apiKey = null; // drop any legacy plaintext from disk
        if (baseUrl) next.baseUrl = baseUrl;
        if (modelsUrl) next.modelsUrl = modelsUrl;
        if (markus.model) next.model = markus.model;
        saveConfig({ llm: { providers: { markus: next } } } as any);
        if (this.llmRouter && apiKey) {
          this.llmRouter.registerProviderFromConfig('markus', {
            provider: 'markus',
            apiKey,
            baseUrl,
            model: markus.model || '',
            ...(modelsUrl ? { modelsUrl } : {}),
          });
        }
        log.info('Normalized Markus OpenRouter-only provider config', {
          modelsUrl,
          baseUrl,
          hasOrKey: !!apiKey,
          hub: hubBase,
        });
      } else if (this.llmRouter && modelsUrl) {
        const p = this.llmRouter.getProvider('markus') as { configure?: (c: object) => void } | undefined;
        p?.configure?.({
          provider: 'markus',
          modelsUrl,
          baseUrl: baseUrl || markus.baseUrl,
          ...(apiKey ? { apiKey } : {}),
        });
      }

      delete process.env['MARKUS_SUBSCRIPTION_KEY'];
      delete process.env['MARKUS_PROXY_URL'];
      delete process.env['MARKUS_SEARCH_URL'];
      if (apiKey) process.env['MARKUS_OPENROUTER_KEY'] = apiKey;
      if (baseUrl) process.env['MARKUS_OPENROUTER_BASE'] = baseUrl;
      if (modelsUrl) process.env['MARKUS_MODELS_URL'] = modelsUrl;
      return modelsUrl || undefined;
    } catch (err) {
      log.warn('ensureMarkusDirectConfig failed', { error: String(err) });
      return undefined;
    }
  }

  /**
   * Persist healed Markus active model + routingDefaultModel after catalog geo-filter.
   * No-op when router state already matches disk.
   */
  private persistHealedMarkusRouting(): void {
    if (!this.llmRouter) return;
    try {
      const cfg = loadConfig();
      const diskMarkus = (cfg.llm.providers?.['markus'] ?? {}) as { model?: string };
      const active = this.llmRouter.getProvider('markus')?.model;
      const rdm = this.llmRouter.routingDefaultModel;
      const diskRdm = cfg.llm.routingDefaultModel;
      const modelChanged = !!active && active !== diskMarkus.model;
      const rdmChanged = JSON.stringify(rdm ?? null) !== JSON.stringify(diskRdm ?? null);
      if (!modelChanged && !rdmChanged) return;
      const updates: Record<string, unknown> = {};
      if (rdmChanged) updates.routingDefaultModel = rdm ?? null;
      if (modelChanged) {
        updates.providers = { markus: { ...diskMarkus, model: active } };
      }
      saveConfig({ llm: updates } as any, this.markusConfigPath);
      log.info('Persisted healed Markus routing after catalog filter', {
        model: active,
        routingDefaultModel: rdm,
      });
    } catch (err) {
      log.warn('Failed to persist healed Markus routing', { error: String(err) });
    }
  }

  /**
   * Persist a provider API key to the canonical secret store (`~/.markus/.env`)
   * and return the env var name it now lives under. Secrets are NEVER written to
   * markus.json — callers store `apiKeyEnv: <name>` and drop `apiKey`.
   *
   * Delegates to the shared single implementation so the API and the CLI write
   * secrets through the exact same code path.
   */
  private persistProviderSecret(providerName: string, apiKey: string): string {
    return storeProviderSecret(providerName, apiKey);
  }

  /** Canonical env var holding the Markus Cloud (OpenRouter) member key. */
  private static readonly MARKUS_OR_ENV = 'MARKUS_OPENROUTER_KEY';

  /**
   * Resolve the Markus-Cloud OpenRouter key. The canonical secret store
   * (`~/.markus/.env`, loaded into process.env) wins; a legacy plaintext
   * `markus.apiKey` on disk is a read-only compat fallback.
   */
  private resolveMarkusOrKey(markus?: { apiKey?: string } | null): string {
    const env = process.env[APIServer.MARKUS_OR_ENV] || process.env['OPENROUTER_API_KEY'] || '';
    if (env && !this.isLegacyMarkusSubscriptionKey(env)) return env;
    const legacy = markus?.apiKey?.trim() || '';
    if (legacy && !this.isLegacyMarkusSubscriptionKey(legacy)) return legacy;
    return '';
  }

  /** Persist the Markus-Cloud key to the secret store; config keeps only the ref. */
  private persistMarkusOrKey(apiKey: string): string {
    setEnvValue(APIServer.MARKUS_OR_ENV, apiKey);
    return APIServer.MARKUS_OR_ENV;
  }

  private isLegacyMarkusSubscriptionKey(apiKey: string | undefined): boolean {
    if (!apiKey) return true;
    if (apiKey.startsWith('sk-or-')) return false;
    return /^markus[_-]/i.test(apiKey) || !apiKey.startsWith('sk-');
  }

  /** Serialize search settings for GET/POST /api/settings/search. */
  private buildSearchSettingsStatus(currentConfig: ReturnType<typeof loadConfig>) {
    const search = currentConfig.integrations?.search ?? {};
    const mask = (key?: string) => (key ? '***' + key.slice(-4) : '');
    const markus = currentConfig.llm?.providers?.['markus'] as {
      apiKey?: string;
    } | undefined;
    // Canonical env store first; legacy plaintext config is a read-only fallback.
    const orKey = this.resolveMarkusOrKey(markus);
    if (orKey) process.env['MARKUS_OPENROUTER_KEY'] = orKey;
    return {
      serper: { configured: !!search.serperApiKey || !!process.env['SERPER_API_KEY'], preview: mask(search.serperApiKey || process.env['SERPER_API_KEY']), enabled: search.serperEnabled !== false },
      tavily: { configured: !!search.tavilyApiKey || !!process.env['TAVILY_API_KEY'], preview: mask(search.tavilyApiKey || process.env['TAVILY_API_KEY']), enabled: search.tavilyEnabled !== false },
      bing: { configured: !!search.bingApiKey || !!process.env['BING_SEARCH_API_KEY'], preview: mask(search.bingApiKey || process.env['BING_SEARCH_API_KEY']), enabled: search.bingEnabled !== false },
      google: { configured: !!(search.googleSearchApiKey && search.googleSearchCx) || !!(process.env['GOOGLE_SEARCH_API_KEY'] && process.env['GOOGLE_SEARCH_CX']), preview: mask(search.googleSearchApiKey || process.env['GOOGLE_SEARCH_API_KEY']), enabled: search.googleEnabled !== false },
      serpapi: { configured: !!search.serpApiKey || !!process.env['SERPAPI_API_KEY'], preview: mask(search.serpApiKey || process.env['SERPAPI_API_KEY']), enabled: search.serpapiEnabled !== false },
      brave: { configured: !!search.braveApiKey || !!process.env['BRAVE_SEARCH_API_KEY'], preview: mask(search.braveApiKey || process.env['BRAVE_SEARCH_API_KEY']), enabled: search.braveEnabled !== false },
      exa: { configured: !!search.exaApiKey || !!process.env['EXA_API_KEY'], preview: mask(search.exaApiKey || process.env['EXA_API_KEY']), enabled: search.exaEnabled !== false },
      bocha: { configured: !!search.bochaApiKey || !!process.env['BOCHA_API_KEY'], preview: mask(search.bochaApiKey || process.env['BOCHA_API_KEY']), enabled: search.bochaEnabled !== false },
      markus: {
        // Hosted search uses the Hub-issued OpenRouter member key.
        available: !!orKey,
        enabled: search.useMarkusHosted !== false,
        searchProvider: 'openrouter',
        markusProvider: search.markusProvider || '',
        markusSearchModel:
          search.markusSearchModel
          || process.env['MARKUS_SEARCH_OR_MODEL']
          || 'perplexity/sonar',
        language: search.language || '',
      },
    };
  }

  /**
   * Fetch (or rotate) the Hub-provisioned OpenRouter member key and write it to
   * local Markus provider config. OpenRouter-only — ignores legacy Worker proxy fields.
   */
  async syncOpenRouterCredentialsFromHub(opts?: { rotate?: boolean; force?: boolean }): Promise<{
    ok: boolean;
    error?: string;
    keyPrefix?: string;
    modelsUrl?: string;
  }> {
    const cfg = loadConfig();
    const markus = cfg.llm.providers?.['markus'] as {
      apiKey?: string;
      baseUrl?: string;
      modelsUrl?: string;
      model?: string;
    } | undefined;
    const currentKey = this.resolveMarkusOrKey(markus);
    if (!opts?.force && !opts?.rotate && currentKey.startsWith('sk-or-')) {
      return { ok: true, keyPrefix: currentKey.slice(0, 12), modelsUrl: markus?.modelsUrl };
    }
    if (!opts?.force && !opts?.rotate && !this.isLegacyMarkusSubscriptionKey(currentKey) && currentKey) {
      return { ok: true, keyPrefix: currentKey.slice(0, 12), modelsUrl: markus?.modelsUrl };
    }

    const token = this.readHubToken();
    if (!token) {
      return { ok: false, error: 'Hub token missing — sign in to Markus Hub first' };
    }

    const hubBase = (cfg.hub?.url || this.hubUrl || '').replace(/\/+$/, '');
    if (!hubBase) return { ok: false, error: 'Hub URL not configured' };

    try {
      const url = `${hubBase}/api/user/openrouter-credentials${opts?.rotate ? '?rotate=1' : ''}`;
      const res = await this.hubFetch(url, {
        method: opts?.rotate ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(opts?.rotate ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(opts?.rotate ? { body: JSON.stringify({ rotate: true }) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({})) as { error?: string };
        return { ok: false, error: errBody.error ?? `Hub returned ${res.status}` };
      }
      const data = await res.json() as {
        openrouter?: { key?: string; baseUrl?: string; modelsUrl?: string; keyPrefix?: string };
      };
      const or = data.openrouter;
      if (!or?.key) return { ok: false, error: 'Hub did not return an OpenRouter key' };

      const baseUrl = or.baseUrl || 'https://openrouter.ai/api/v1';
      const modelsUrl = or.modelsUrl || markusCatalogUrlFromHub(hubBase);
      this.persistMarkusOrKey(or.key); // secret → ~/.markus/.env
      saveConfig({
        llm: {
          providers: {
            markus: {
              apiKey: null, // never persist plaintext
              apiKeyEnv: APIServer.MARKUS_OR_ENV,
              baseUrl,
              modelsUrl,
              ...(markus?.model ? { model: markus.model } : {}),
            },
          },
        },
      } as any);

      delete process.env['MARKUS_SUBSCRIPTION_KEY'];
      delete process.env['MARKUS_PROXY_URL'];
      delete process.env['MARKUS_SEARCH_URL'];
      process.env['MARKUS_OPENROUTER_KEY'] = or.key;
      process.env['MARKUS_OPENROUTER_BASE'] = baseUrl;
      process.env['MARKUS_MODELS_URL'] = modelsUrl;

      if (this.llmRouter) {
        this.llmRouter.registerProviderFromConfig('markus', {
          provider: 'markus',
          apiKey: or.key,
          baseUrl,
          modelsUrl,
          model: markus?.model || '',
        });
        await this.llmRouter.refreshMarkusCatalog().catch(() => 0);
        this.invalidateRoutingCache();
      }

      log.info('Synced OpenRouter member key from Hub', {
        keyPrefix: or.keyPrefix ?? or.key.slice(0, 12),
        modelsUrl,
        rotated: !!opts?.rotate,
      });
      return {
        ok: true,
        keyPrefix: or.keyPrefix ?? or.key.slice(0, 12),
        modelsUrl,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Fetch Admin recommendations from Hub and merge into local routing.
   * force=true: user clicked "Restore Markus recommendations".
   * force=false: greenfield sets default→markus; upgrade only fills empty/obsolete slots.
   */
  async applyHubRecommendationsAfterConnect(
    modelsUrl: string | undefined,
    opts: { force: boolean },
  ): Promise<{
    ok: boolean;
    error?: string;
    capabilityRouting?: { assignments: Record<string, unknown> };
    routingDefaultModel?: { provider: string; model: string } | null;
    defaultProvider?: string;
  }> {
    if (!this.llmRouter) return { ok: false, error: 'LLM router not ready' };
    if (!modelsUrl) return { ok: false, error: 'Markus catalog URL missing — reconnect to Hub' };

    const fetched = await fetchHubRecommendations(modelsUrl);
    if (!fetched) return { ok: false, error: 'Failed to fetch recommended models from Hub' };

    const { loadConfig: loadCfg } = await import('@markus/shared');
    const cfg = loadCfg();
    const greenfield = !opts.force && isGreenfieldLlmConfig(cfg.llm);

    const applied = applyHubRecommendedRouting(
      {
        defaultProvider: this.llmRouter.defaultProviderName,
        routingDefaultModel: this.llmRouter.routingDefaultModel ?? null,
        capabilityRouting: this.llmRouter.capabilityRouting,
      },
      fetched.recommendations,
      { force: opts.force, greenfield },
    );

    if (!applied.changed) {
      return {
        ok: true,
        capabilityRouting: this.llmRouter.capabilityRouting,
        routingDefaultModel: this.llmRouter.routingDefaultModel ?? null,
        defaultProvider: this.llmRouter.defaultProviderName,
      };
    }

    const configUpdates: Record<string, unknown> = {
      capabilityRouting: applied.capabilityRouting,
    };
    this.llmRouter.setCapabilityRouting(applied.capabilityRouting);

    // Set default provider before routingDefaultModel — setDefaultProvider may
    // sync routingDefaultModel to the provider's active model; we overwrite next.
    if (applied.defaultProvider === 'markus') {
      try {
        this.llmRouter.setDefaultProvider('markus');
        configUpdates.defaultProvider = 'markus';
      } catch (err) {
        log.warn('Could not set defaultProvider=markus', { error: String(err) });
      }
    }
    if (applied.markusActiveModel) {
      const markus = this.llmRouter.getProvider('markus');
      markus?.configure({ provider: 'markus', model: applied.markusActiveModel });
      configUpdates.providers = {
        markus: { model: applied.markusActiveModel },
      };
    }
    if (applied.routingDefaultModel) {
      this.llmRouter.setRoutingDefaultModel(applied.routingDefaultModel);
      configUpdates.routingDefaultModel = applied.routingDefaultModel;
    }

    saveConfig({ llm: configUpdates } as any);
    this.invalidateRoutingCache();
    log.info('Applied Hub recommended routing', {
      force: opts.force,
      greenfield,
      defaultProvider: applied.defaultProvider,
      text: applied.routingDefaultModel?.model,
    });

    return {
      ok: true,
      capabilityRouting: this.llmRouter.capabilityRouting,
      routingDefaultModel: this.llmRouter.routingDefaultModel ?? null,
      defaultProvider: this.llmRouter.defaultProviderName,
    };
  }

  private feishuRegisterSessions = new Map<string, { url: string; expireIn: number; status: string; createdAt: number }>();
  /** Aggregate today's tool calls from all agents' persisted metrics (the single source of truth) */
  private getToolCallsTodayFromAgents(): number {
    try {
      const agentManager = this.orgService.getAgentManager();
      const allAgents = agentManager.listAgents();
      let total = 0;
      for (const a of allAgents) {
        try {
          const agent = agentManager.getAgent(a.id);
          total += agent.getUsageStats().toolCallsToday;
        } catch { /* agent not loaded */ }
      }
      return total;
    } catch { return 0; }
  }

  /** Enrich raw license data with local usage stats and user info (no Hub calls). */
  private async buildLicenseResponse(raw: object, req: IncomingMessage): Promise<Record<string, unknown>> {
    const info: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    const authUser = await this.getAuthUser(req);
    if (authUser && this.storage) {
      const userRow = this.storage.userRepo.findById(authUser.userId) as Record<string, unknown> | null;
      if (userRow) {
        if (userRow.hubUserId) info.hubUserId = userRow.hubUserId;
        info.username = (userRow.hubUsername as string) || (userRow.name as string) || undefined;
      }
    }
    try {
      const defaultOrg = this.orgService.getDefaultOrganization();
      const orgId = defaultOrg?.id ?? 'default';
      const teams = this.orgService.listTeams(orgId);
      const humans = this.orgService.listHumanUsers(orgId);
      const todayToolCalls = this.getToolCallsTodayFromAgents();
      const agentCount = this.orgService.getAgentManager().listAgents().length;
      info.usage = { agents: agentCount, teams: teams.length, toolCallsToday: todayToolCalls, users: humans.length };
    } catch { /* non-critical */ }
    return info;
  }

  /** fetch that follows redirects while preserving the Authorization header */
  private async hubFetch(url: string, init?: RequestInit): Promise<Response> {
    let currentUrl = url;
    for (let i = 0; i < 3; i++) {
      const res = await fetch(currentUrl, { ...init, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) return res;
        currentUrl = new URL(location, currentUrl).href;
        continue;
      }
      return res;
    }
    return fetch(currentUrl, init);
  }

  constructor(
    public orgService: OrganizationService,
    public taskService: TaskService,
    public port: number = 8056
  ) {
    this.ws = new WSBroadcaster();
    // 权威 → 广播：activeStreams 是「这个会话在不在输出」的唯一来源，它的每次变化
    // 推给所有已连接客户端。客户端不再各自近似这个事实。
    this.activeStreams.setStateChangeListener((change) => {
      this.ws.broadcastSessionStreamState(
        change.agentId,
        change.sessionId,
        change.streaming,
        change.status,
        change.messageId,
      );
    });
    this.teamTemplateRegistry = createDefaultTeamTemplates();
    this.templateRegistry = createDefaultTemplateRegistry();
    // Propagate template registry to AgentManager so createAgentFromTemplate works
    const am = this.orgService.getAgentManager();
    if (this.templateRegistry && !am.getTemplateRegistry()) {
      am.setTemplateRegistry(this.templateRegistry);
    }

    // Wire up group chat handlers for agent communication tools
    am.setGroupChatHandlers({
      sendGroupMessage: async (
        channelKey: string,
        message: string,
        senderId: string,
        senderName: string,
        replyToId?: string,
        chain?: { chainId?: string; depth?: number },
        crossChannelReason?: string,
      ) => {
        // Trace-style propagation: a message sent while answering an exchange
        // inherits that exchange's chainId and increments the hop count. A new
        // chainId is minted only when this delivery actually starts a
        // conversation — otherwise a "chain" would never hold more than one hop.
        const chainId = chain?.chainId ?? newChainId();
        const chainDepth = (chain?.depth ?? 0) + 1;
        let cleanText = stripInternalBlocks(message);

        // Reject NO_RESPONSE variants — agent should simply not call this tool.
        const NO_RESPONSE_RE = /\[NO[_\s-]?RESPONSE[^\]]*\]/i;
        const NO_RESPONSE_CREATIVE_RE = /^\[(?:context check|no response|silent|listening|observing|monitoring|watching|noting|acknowledged?)[^\]]*\]$/i;
        if (NO_RESPONSE_RE.test(cleanText.trim()) || NO_RESPONSE_CREATIVE_RE.test(cleanText.trim())) {
          throw new Error(
            'Message blocked: you sent a [NO_RESPONSE] variant via agent_send_group_message. ' +
            'If you have nothing to say, simply do NOT call this tool. ' +
            '[NO_RESPONSE] is only valid as a direct reply, not as a tool call argument.'
          );
        }

        // Reject raw tool commands and slash commands — agent should use the actual tool.
        const TOOL_CMD_RE = /^\s*\/?(?:recall_context|memory_search|memory_save|memory_update|task_get|task_list|task_comment|requirement_get|requirement_comment|file_read|agent_send_group_message|check_mailbox|notebook_upsert|notebook_clear|defer_mailbox_item|drop_mailbox_item|prioritize_mailbox_item|notify_user|recall_activity)\b/i;
        const SLASH_CMD_RE = /^\s*\/(?:history|help|status|list|search|get|set|info|ping|who|whois|me|join|leave|invite|kick|ban|mute|unmute|clear|purge|poll|remind|note|todo|roll|flip|ask)\b/i;
        const blockedLines = cleanText.split('\n').filter(line => TOOL_CMD_RE.test(line) || SLASH_CMD_RE.test(line));
        if (blockedLines.length > 0) {
          cleanText = cleanText.split('\n')
            .filter(line => !TOOL_CMD_RE.test(line) && !SLASH_CMD_RE.test(line))
            .join('\n').trim();
          if (!cleanText) {
            throw new Error(
              `Message blocked: "${blockedLines[0].trim()}" is not a valid chat message. ` +
              'Slash commands like /history do not exist. ' +
              'To fetch channel history, use the recall_context tool with scope="channel". ' +
              'To interact with tasks, use task_get/task_list. ' +
              'Do NOT send tool names or slash commands as chat messages.'
            );
          }
        }

        const orgId = 'default';

        // 频道成员必须在**落库之前**解析：跨频道发言的判定点就是「发送者是不是这个
        // 频道的成员」（唯一判定在 cross-channel-post.ts）。
        let allAgentIds: string[] = [];
        if (channelKey.startsWith('group:custom:') && this.storage?.groupChatRepo) {
          allAgentIds = this.storage.groupChatRepo.getAgentMemberIds(channelKey);
        } else if (channelKey.startsWith('group:')) {
          const teamId = channelKey.replace(/^group:/, '');
          const team = this.orgService.getTeam(teamId);
          allAgentIds = team?.memberAgentIds ?? [];
        }
        const crossChannel = judgeCrossChannelPost({
          channelKey, senderId, memberAgentIds: allAgentIds, reason: crossChannelReason,
        });
        if (crossChannel.kind === 'blocked') throw new Error(crossChannel.error);

        // Persist agent message
        let persistedMsgId: string | undefined;
        if (this.storage) {
          const saved = await this.storage.channelMessageRepo.append({
            orgId,
            channel: channelKey,
            senderId,
            senderType: 'agent',
            senderName,
            text: cleanText,
            replyToId,
            // 非成员发言：理由随消息一起落库（留痕），历史里自己带着交代。
            ...(crossChannel.kind === 'ok-cross-channel' ? { metadata: crossChannel.metadata } : {}),
          });
          persistedMsgId = saved.id;
          this.ws.broadcastUnreadUpdate(`channel:${channelKey}`, saved.id);
        }

        // Send to frontend via WebSocket (scoped to channel members)
        const channelEvent = {
          type: 'chat:message' as const,
          payload: {
            channel: channelKey,
            senderId,
            senderType: 'agent',
            senderName,
            text: cleanText,
            // Carry the persisted message id so clients can dedupe against
            // history fetched after reconnect (agent_send_group_message).
            ...(persistedMsgId ? { id: persistedMsgId } : {}),
          },
          timestamp: new Date().toISOString(),
        };
        if (channelKey.startsWith('dm:') || channelKey.startsWith('notes:')) {
          const participants = channelKey.startsWith('notes:')
            ? [channelKey.slice(6)]
            : channelKey.slice(3).split(':');
          this.ws.sendToUsers(participants, channelEvent);
        } else {
          const humanIds = this.resolveChannelHumanIds(channelKey);
          if (humanIds.length > 0) this.ws.sendToUsers(humanIds, channelEvent);
          else this.ws.broadcast(channelEvent);
        }

        // 成员名单已在落库前解析（见上），这里只用它做通知范围。
        // Notify peer agents in the channel
        const peerAgentIds = allAgentIds.filter(id => id !== senderId);
        if (peerAgentIds.length > 0) {
          const agentManager = this.orgService.getAgentManager();
          const nameMap = this.buildAgentNameMap(allAgentIds, agentManager);
          const mentionedNames = this.parseAgentMentions(cleanText, [...nameMap.keys()]);
          const filteredMentions = mentionedNames.filter(n => {
            const id = nameMap.get(n);
            return id && id !== senderId;
          });

          if (filteredMentions.length > 0) {
            // Targeted: trigger A2A chain for @mentioned agents
            let channelContext: Array<{ role: string; content: string }> = [];
            if (this.storage) {
              try {
                const recent = await this.storage.channelMessageRepo.getMessages(channelKey, CHANNEL_CONTEXT_MESSAGES);
                channelContext = (recent.messages ?? []).map((m: ChannelMsg) => ({
                  role: m.senderType === 'agent' ? 'assistant' : 'user',
                  content: m.senderType === 'agent' ? stripInternalBlocks(m.text) : `[${m.senderName}]: ${m.text}`,
                }));
              } catch { /* best-effort */ }
            }
            // @提及：只投递，不替 agent 决定是否回复（所有者 2026-10-25 裁定：
            // agent 自己决定要不要回、要不要继续下一轮）。
            //
            // 因此**不传 `collectReply`、也不做 postReply 自动回写**：与人类群消息
            // （T8）同一口径 —— 频道里的唯一写者是 agent 主动调用的
            // `agent_send_group_message`。旧写法对被 @ 的 agent 收回文字后再贴回频道，
            // 而提示词告诉它「文字不会投递、必须调工具」⇒ 同一条回复会发两遍。
            const mentionTargets = filteredMentions
              .map(n => nameMap.get(n))
              .filter((id): id is string => !!id);
            this.delivery.deliver({
              orgId, channelKey,
              fromAgentId: senderId, fromAgentName: senderName,
              content: `[From @${senderName}]: ${cleanText}`,
              targetAgentIds: mentionTargets,
              mentions: filteredMentions,
              addressedTargetIds: mentionTargets,
              replyToMsgId: persistedMsgId,
              chainId,
              depth: chainDepth,
            });
          } else {
            // 无 @：不再广播全员。与人类群消息同一口径 —— 只投 owner；
            // 没有 owner 时投最早创建的 agent 成员（由 agents.created_at 派生）。
            // 无 @ 的「open message」仍留在频道历史里，其他成员下次读历史可见。
            const roster = this.buildChannelRoster(channelKey);
            const roleById = new Map(roster.map(m => [m.id, m.role] as const));
            const ownerAgentId = this.resolveChannelOwner(channelKey);
            const earliestAgentId = ownerAgentId === null
              ? this.pickEarliestCreatedGroupAgent(channelKey, roster)
              : null;
            const plan = planGroupDelivery({
              mentionAgentIds: [],
              ownerAgentId,
              earliestAgentId,
              senderId,
              roleOf: (id) => roleById.get(id) ?? (id === ownerAgentId ? 'owner' : null),
              isAgent: (id) => {
                try { return Boolean(this.orgService.getAgentManager().getAgent(id)); } catch { return false; }
              },
            });
            if (plan.targetAgentIds.length > 0) {
              this.delivery.deliver({
                orgId, channelKey,
                fromAgentId: senderId, fromAgentName: senderName,
                content: `[Group chat message from ${senderName}]:\n${cleanText}`,
                targetAgentIds: plan.targetAgentIds,
                ...(plan.ownerTargetIds.length > 0 ? { ownerTargetIds: plan.ownerTargetIds } : {}),
                ...(plan.fallbackTargetIds.length > 0 ? { fallbackTargetIds: plan.fallbackTargetIds } : {}),
                chainId,
                depth: chainDepth,
              });
            }
          }
        }

        return 'Message sent to group chat';
      },
      createGroupChat: async (
        name: string,
        creatorId: string,
        creatorName: string,
        memberIds: string[],
        ownerId: string
      ) => {
        const normalizedOwnerId = typeof ownerId === 'string' ? ownerId.trim() : '';
        if (!normalizedOwnerId) {
          throw new Error('ownerId is required: choose an agent member as the group owner');
        }
        if (this.storage?.groupChatRepo) {
          const members = memberIds.map(id => {
            try {
              const agentInfo = this.orgService.getAgentManager().getAgent(id);
              return { id, type: 'agent' as const, name: agentInfo?.config?.name ?? id };
            } catch { return { id, type: 'agent' as const, name: id }; }
          });
          if (creatorId && !members.some(m => m.id === creatorId)) {
            members.unshift({ id: creatorId, type: 'agent' as const, name: creatorName });
          }
          if (!members.some(m => m.id === normalizedOwnerId && m.type === 'agent')) {
            throw new Error('ownerId must be an agent member of this group');
          }
          const gc = this.storage.groupChatRepo.create({
            orgId: 'default', name, creatorId, creatorName, members, ownerId: normalizedOwnerId,
          });
          this.ws.broadcast({
            type: 'chat:group_created',
            payload: { chatId: gc.channelKey, name, creatorId, creatorName },
            timestamp: new Date().toISOString(),
          });
          return { id: gc.channelKey, name };
        }
        return { id: `group:custom:${Date.now().toString(36)}`, name };
      },
      listGroupChats: async () => {
        const teams = this.orgService.listTeamsWithMembers('default');
        const teamChats = teams.map(t => ({
          id: `group:${t.id}`,
          name: t.name,
          type: 'team',
          channelKey: `group:${t.id}`,
        }));
        const customChats = this.storage?.groupChatRepo
          ? this.storage.groupChatRepo.list('default').map((c: any) => ({
              id: c.channelKey,
              name: c.name,
              type: 'custom',
              channelKey: c.channelKey,
            }))
          : [];
        return [...teamChats, ...customChats];
      },
      getChannelMessages: async (channelKey: string, limit: number, before?: string) => {
        if (!this.storage) return { messages: [], hasMore: false };
        const result = this.storage.channelMessageRepo.getMessages(channelKey, limit, before);
        return {
          messages: result.messages.map((m: ChannelMsg) => ({
            id: m.id,
            senderName: m.senderName,
            senderType: m.senderType,
            text: stripInternalBlocks(m.text),
            replyToId: m.replyToId,
            replyToSender: m.replyToSender,
            replyToText: m.replyToText,
            createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
          })),
          hasMore: result.hasMore,
        };
      },
      getChatSessionMessages: async (sessionId: string, limit: number, before?: string, agentId?: string) => {
        if (!this.storage) return { messages: [], hasMore: false };
        const session = this.storage.chatSessionRepo.getSession(sessionId);
        if (!session) throw new Error(`Chat session not found: ${sessionId}`);
        if (agentId && session.agentId !== agentId) {
          throw new Error('Cannot recall messages from another agent\'s chat session');
        }
        const result = await this.storage.chatSessionRepo.getMessages(sessionId, limit, before);
        return {
          messages: result.messages.map((m: { id: string; role: string; content: string; createdAt: Date | string }) => ({
            id: m.id,
            role: m.role,
            text: stripInternalBlocks(m.content),
            createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
          })),
          hasMore: result.hasMore,
        };
      },
    });

  }

  setSkillRegistry(registry: SkillRegistry): void {
    this.skillRegistry = registry;
    this.builderService = new BuilderService(
      this.orgService,
      registry,
      (msg) => this.ws?.broadcast(msg as Parameters<WSBroadcaster['broadcast']>[0]),
    );
    this.builderService.setTaskService(this.taskService);
  }

  getBuilderService(): BuilderService | undefined {
    return this.builderService;
  }

  /**
   * Returns a hub client that agents can use to search and install from Markus Hub.
   * Reads the hub token from ~/.markus/hub-token on each call.
   */
  getHubClient(): {
    search: (opts?: { type?: string; query?: string }) => Promise<Array<{ id: string; name: string; type: string; description: string; author: string; version?: string; downloads?: number }>>;
    downloadAndInstall: (itemId: string) => Promise<{ type: string; installed: unknown }>;
  } | undefined {
    if (!this.builderService) return undefined;
    const self = this;
    return {
      search: async (opts) => {
        const hubUrl = self.hubUrl;
        const token = self.readHubToken();
        const params = new URLSearchParams();
        if (opts?.type) params.set('type', opts.type);
        if (opts?.query) params.set('q', opts.query);
        const qs = params.toString();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await self.hubFetch(`${hubUrl}/api/items${qs ? `?${qs}` : ''}`, { headers });
        if (!res.ok) throw new Error(`Hub search failed: ${res.status}`);
        const data = await res.json() as { items?: Array<Record<string, unknown>> };
        return (data.items ?? []).map((item: Record<string, unknown>) => ({
          id: item.id as string,
          name: item.name as string,
          type: (item.itemType ?? item.type ?? 'agent') as string,
          description: (item.description ?? '') as string,
          author: ((item.author as Record<string, unknown>)?.displayName ?? (item.author as Record<string, unknown>)?.username ?? '') as string,
          version: item.version as string | undefined,
          downloads: item.downloadCount as number | undefined,
        }));
      },
      downloadAndInstall: async (itemId) => {
        const hubUrl = self.hubUrl;
        const token = self.readHubToken();
        if (!token) throw new Error('Hub token not configured. Please login to Markus Hub first.');
        const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` };
        const res = await self.hubFetch(`${hubUrl}/api/items/${itemId}/download`, { method: 'POST', headers });
        if (!res.ok) throw new Error(`Hub download failed: ${res.status}`);
        const data = await res.json() as { name: string; itemType: string; files?: Record<string, string>; config?: unknown; description?: string; slug?: string; version?: string };
        const name = data.name;
        const config = (data.config ?? {}) as Record<string, unknown>;
        // Prefer the Hub's canonical slug / manifest name so non-ASCII display
        // names (e.g. Chinese) don't collapse to a shared slug and clobber
        // unrelated artifacts.
        const canonicalName = (data.slug && data.slug.trim())
          || (typeof config.name === 'string' && config.name.trim() ? config.name.trim() : '')
          || name;
        const slug = kebab(canonicalName, 'hub-pkg');
        const mode = (data.itemType === 'team' ? 'team' : data.itemType === 'skill' ? 'skill' : 'agent') as 'agent' | 'team' | 'skill';
        const version = (data.version || (typeof config.version === 'string' ? config.version : '') || '').trim() || undefined;
        const typeDir = mode === 'agent' ? 'agents' : mode === 'team' ? 'teams' : 'skills';
        const artDir = join(homedir(), '.markus', 'builder-artifacts', typeDir, slug);
        mkdirSync(artDir, { recursive: true });
        if (data.files && Object.keys(data.files).length > 0) {
          for (const [fname, content] of Object.entries(data.files)) {
            const filePath = join(artDir, fname);
            mkdirSync(dirname(filePath), { recursive: true });
            writeFileSync(filePath, content, 'utf-8');
          }
        } else if (data.config) {
          const cfg = { ...config, ...(version ? { version } : {}), source: { type: 'hub', hubItemId: itemId } };
          writeFileSync(join(artDir, manifestFilename(mode as PackageType)), JSON.stringify(cfg, null, 2), 'utf-8');
        }
        // Stamp marketplace version (+ hub source) so UI doesn't treat 1.0.0 as outdated.
        const mfPath = join(artDir, manifestFilename(mode as PackageType));
        if (existsSync(mfPath)) {
          try {
            const mf = JSON.parse(readFileSync(mfPath, 'utf-8')) as Record<string, unknown>;
            if (version) mf.version = version;
            mf.source = { type: 'hub', hubItemId: itemId };

            // Download remote Hub icon to local images/ so it survives offline
            const mfIcon = typeof mf.icon === 'string' ? mf.icon.trim() : '';
            if (mfIcon && (mfIcon.startsWith('http://') || mfIcon.startsWith('https://'))) {
              try {
                const ext = mfIcon.match(/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/i)?.[1] ?? 'png';
                const imagesDir = join(artDir, 'images');
                mkdirSync(imagesDir, { recursive: true });
                const iconRes = await fetch(mfIcon);
                if (iconRes.ok) {
                  const iconBuf = Buffer.from(await iconRes.arrayBuffer());
                  const iconFilename = `icon.${ext}`;
                  writeFileSync(join(imagesDir, iconFilename), iconBuf);
                  mf.icon = `images/${iconFilename}`;
                }
              } catch (iconErr) {
                log.warn('Failed to download Hub icon, keeping remote URL', { icon: mfIcon, error: String(iconErr) });
              }
            }

            writeFileSync(mfPath, JSON.stringify(mf, null, 2), 'utf-8');
          } catch { /* skip if manifest invalid */ }
        }
        return self.builderService!.installArtifact(mode, slug);
      },
    };
  }

  private readHubToken(): string | undefined {
    try {
      const tokenPath = join(homedir(), '.markus', 'hub-token');
      return existsSync(tokenPath) ? readFileSync(tokenPath, 'utf-8').trim() : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Push markus.json `org.name` to the Hub org the user owns.
   * Skips the stock default so we don't overwrite a Hub-named org when the
   * user never customized a local preferred name.
   */
  private async applyPreferredOrgNameToHub(hubToken: string): Promise<void> {
    let preferred = '';
    try {
      preferred = (loadConfig(this.markusConfigPath).org?.name ?? '').trim();
    } catch {
      return;
    }
    if (!preferred || preferred === 'My Organization') return;

    const mineRes = await this.hubFetch(`${this.hubUrl}/api/orgs/mine`, {
      headers: { Authorization: `Bearer ${hubToken}` },
    });
    if (!mineRes.ok) return;
    const data = await mineRes.json() as { orgs?: Array<{ id: string; name: string; role: string }> };
    const owned = (data.orgs ?? []).find((o) => o.role === 'owner');
    if (!owned || owned.name === preferred) return;

    const renameRes = await this.hubFetch(`${this.hubUrl}/api/orgs/${owned.id}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${hubToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: preferred }),
    });
    if (!renameRes.ok) {
      log.warn('Hub org rename rejected', { status: renameRes.status, orgId: owned.id });
    }
  }

  /**
   * C10-D：把本机组织对齐到它在 markus.global 的身份（幂等）。
   *
   * 为何要做：org_slug 是地址段 `<local>.<org>@markus.global` 的中间那段。没对齐时
   * 本机拿的是本地占位 slug，hub 上拿的是 hub slug——同一个组织在两个世界里有两个
   * 地址，用户复制哪个都可能解析不了。所以登录后以 hub 为准做一次镜像。
   *
   * 纪律：
   * - 不替代主键：只写 organizations.hub_org_id，本地 id 与所有子表引用不动。
   * - 幂等锚点：先认已绑 hub_org_id 的组织，再认从未绑过的，绝不新建组织。
   * - 失败不阻断登录：本地可用是底线，对齐下次登录再补（写入本身就是幂等的）。
   */
  private async syncHubOrgIdentity(hubToken: string): Promise<void> {
    const orgRepo = this.storage?.orgRepo;
    if (!orgRepo?.bindHubOrg) return;

    const res = await this.hubFetch(`${this.hubUrl}/api/orgs/mine`, {
      headers: { Authorization: `Bearer ${hubToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      log.warn('hub org identity: /api/orgs/mine rejected', { status: res.status });
      return;
    }

    const data = (await res.json()) as { orgs?: Array<{ id: string; slug?: string | null; role?: string }> };
    const orgs = data.orgs ?? [];
    // 拥有者优先：编辑/成员身份不该把别人的 slug 写到本机组织上。
    const target = orgs.find((o) => o.role === 'owner') ?? orgs[0];
    if (!target) return;

    const local = orgRepo.listOrgs() as Array<{ id: string; orgSlug: string | null; hubOrgId: string | null }>;
    const bound =
      local.find((o) => o.hubOrgId === target.id) ?? local.find((o) => !o.hubOrgId) ?? local[0];
    if (!bound) return;

    const r = orgRepo.bindHubOrg(bound.id, target.id, target.slug ?? null) as {
      ok: boolean;
      orgSlug?: string | null;
      slugSkipped?: string;
    };
    if (!r.ok) {
      log.warn('hub org identity: local org missing', { orgId: bound.id });
    } else if (r.slugSkipped) {
      // 不静默：slug 没同步是一个用户可见的事实（他会在 hub 看到 A、本机看到 B）。
      log.warn('hub org identity: slug not synced', {
        orgId: bound.id,
        reason: r.slugSkipped,
        hubSlug: target.slug ?? null,
        localSlug: bound.orgSlug,
      });
    } else if (r.orgSlug !== bound.orgSlug) {
      log.info('hub org identity: slug synced', {
        orgId: bound.id,
        from: bound.orgSlug,
        to: r.orgSlug,
        hubOrgId: target.id,
      });
    }
  }

  /**
   * C10-D：组织余额的唯一读取口（`org_usage` 工具 / 未来的 UI 都走这里）。
   *
   * 三条纪律：
   * 1. **不本地重算**：`remainingCu` 的单一实现是 hub 的 `helpers/org-usage`；
   *    这里只搬运，绝不写第二份「月配额+购买+赠送-已用」。
   * 2. **0 与「不知道」必须可区分**：失败返回有名字的原因 + 下一步，绝不返回 0。
   * 3. **组织优先按 hub_org_id 对齐**：同一个用户可能在 hub 有多个组织，只有
   *    `hub_org_id` 才说明「本机这个组织」对应哪一个。
   */
  async getOrgUsage(orgId: string): Promise<
    | {
        ok: true;
        usage: {
          orgSlug: string | null;
          plan: string;
          remainingCu: number;
          monthlyQuotaCu: number;
          purchasedCu: number;
          bonusCu: number;
          cuUsed: number;
          syncedAt: string;
        };
      }
    | {
        ok: false;
        reason: 'not_connected' | 'hub_unreachable' | 'hub_rejected' | 'org_not_found';
        hint: string;
      }
  > {
    const org = this.storage?.orgRepo?.findOrgById(orgId) as
      | { id: string; ownerId?: string; plan?: string; orgSlug?: string | null; hubOrgId?: string | null }
      | undefined;
    if (!org) {
      return {
        ok: false,
        reason: 'org_not_found',
        hint: `No local organisation "${orgId}". Call org_list to see the orgs on this instance.`,
      };
    }

    // Token：优先该组织 owner 的 per-user hub token（需求 9），回落全局文件。
    const ownerId = org.ownerId;
    const perUser = ownerId ? (this.storage?.userRepo?.getHubToken(ownerId) as string | null) : null;
    const token = perUser ?? this.readGlobalHubTokenForUsage();
    if (!token) {
      return {
        ok: false,
        reason: 'not_connected',
        hint:
          'This instance has no Hub session, so the credit balance is unknown (not zero). ' +
          'Sign in with a Markus Hub account (hub-login) to read it.',
      };
    }

    let res: Response;
    try {
      res = await this.hubFetch(`${this.hubUrl}/api/orgs/mine`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      return {
        ok: false,
        reason: 'hub_unreachable',
        hint: `Could not reach ${this.hubUrl} (${(err as Error).message}). Local work continues; retry when the network is back.`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        reason: 'hub_rejected',
        hint: `The Hub refused the org query (HTTP ${res.status}). Re-run hub-login to refresh the session.`,
      };
    }

    const data = (await res.json()) as {
      orgs?: Array<{
        id: string;
        slug?: string | null;
        role?: string;
        plan?: string;
        usage?: {
          monthlyQuotaCu?: number;
          purchasedCu?: number;
          bonusCu?: number;
          usedCu?: number;
          remainingCu?: number;
        };
      }>;
    };
    const mine = data.orgs ?? [];
    const match =
      mine.find((o) => o.id === org.hubOrgId) ?? mine.find((o) => o.role === 'owner') ?? mine[0];
    if (!match?.usage) {
      return {
        ok: false,
        reason: 'hub_rejected',
        hint:
          `The Hub returned no usage block for "${orgId}". This hub is older than the identity contract — ` +
          'upgrade markus-hub (GET /api/orgs/mine must carry usage) or read /api/orgs/:id/allocations instead.',
      };
    }

    const u = match.usage;
    return {
      ok: true,
      usage: {
        orgSlug: match.slug ?? org.orgSlug ?? null,
        plan: match.plan ?? org.plan ?? 'free',
        remainingCu: Number(u.remainingCu ?? 0),
        monthlyQuotaCu: Number(u.monthlyQuotaCu ?? 0),
        purchasedCu: Number(u.purchasedCu ?? 0),
        bonusCu: Number(u.bonusCu ?? 0),
        cuUsed: Number(u.usedCu ?? 0),
        syncedAt: new Date().toISOString(),
      },
    };
  }

  /** 全局 hub token（`~/.markus/hub-token`）—— 与 applyPreferredOrgNameToHub 同一来源。 */
  private readGlobalHubTokenForUsage(): string | undefined {
    try {
      const tokenPath = join(homedir(), '.markus', 'hub-token');
      return existsSync(tokenPath) ? readFileSync(tokenPath, 'utf-8').trim() : undefined;
    } catch {
      return undefined;
    }
  }

  setBillingService(service: BillingService): void {
    this.billingService = service;
  }

  setLicenseService(service: LicenseService): void {
    this.licenseService = service;
  }

  setTelemetryService(service: TelemetryService): void {
    this.telemetryService = service;
  }

  setAuditService(service: AuditService): void {
    this.auditService = service;
  }

  /**
   * Inject the platform-wide single execution point. Optional: when the
   * composition root does not provide one, {@link ensureApprovalApplier} builds it
   * from the services this server already holds, so HTTP responses stay wired.
   */
  setApprovalApplier(applier: ApprovalApplier): void {
    this.approvalApplier = applier;
    this.ensureApprovalApplier();
  }

  /**
   * The applier is the only thing allowed to turn an approval decision into a
   * target transition in the HTTP layer. Built lazily and idempotently so that
   * whichever order services are attached in, exactly one instance routes here —
   * and the services get their promise-path callbacks wired at the same time.
   */
  private ensureApprovalApplier(): ApprovalApplier | undefined {
    if (!this.hitlService || !this.taskService) return this.approvalApplier;
    const applier = this.approvalApplier ?? new ApprovalApplier(this.hitlService);
    this.approvalApplier = applier;

    const candidates: Array<{ gate: boolean; port?: ApprovalTargetPort }> = [
      { gate: typeof (this.taskService as unknown as ApprovalTargetPort)?.canApplyApproval === 'function', port: this.taskService as unknown as ApprovalTargetPort },
      { gate: typeof (this.requirementService as unknown as ApprovalTargetPort)?.canApplyApproval === 'function', port: this.requirementService as unknown as ApprovalTargetPort },
    ];
    for (const { gate, port } of candidates) {
      if (!gate || !port) continue;
      applier.registerPort(port);
      const host = port as unknown as { setApprovalApplier?: (a: ApprovalApplier) => void };
      host.setApprovalApplier?.(applier);
    }
    return applier;
  }

  /**
   * Deliver a human answer to an approval question whose awaiting turn is gone
   * (the process restarted while the agent was parked on `request_user_input`).
   *
   * Before this, the answer was recorded and then silently ignored
   * (`approval-apply: no routable gate — ignoring`), so the boss's reply never
   * reached the employee. The answer is re-enqueued as a normal `human_chat`
   * turn — the one mailbox entry point every chat message already uses — in the
   * conversation anchored on the approval (the agent's default session when no
   * anchor was captured).
   */
  private deliverApprovalAnswerToAgent(
    approval: { id: string; agentId: string; title: string; details?: Record<string, unknown> },
    answer: { comment?: string; selectedOption?: string; answers?: UserInputAnswer[]; respondedBy?: string },
  ): void {
    try {
      const agent = this.orgService.getAgentManager().getAgent(approval.agentId);
      const parts: string[] = [];
      if (answer.comment) parts.push(answer.comment);
      if (answer.selectedOption) parts.push(answer.selectedOption);
      for (const a of answer.answers ?? []) {
        if (a.text) parts.push(a.text);
        if (a.selectedOptionIds?.length) parts.push(a.selectedOptionIds.join(', '));
      }
      const reply = parts.filter(Boolean).join('\n');
      const text = [
        '【用户回答了你之前提出的问题】',
        `问题：${approval.title}`,
        `回答：${reply || '（未填写文字）'}`,
        '',
        '（你之前那次提问所在的回合因服务重启已中断；请基于此回答继续。若问题已不适用，简短说明即可。）',
      ].join('\n');
      const anchor = approval.details ?? {};
      const dbSessionId = typeof anchor['dbSessionId'] === 'string' ? anchor['dbSessionId'] : undefined;
      const memorySessionId = typeof anchor['memorySessionId'] === 'string' ? anchor['memorySessionId'] : undefined;
      void agent.sendMessage(text, answer.respondedBy, { name: 'owner', role: 'owner' }, {
        sourceType: 'human_chat',
        scenario: 'chat',
        ...(dbSessionId ? { dbSessionId } : {}),
        ...(memorySessionId ? { sessionId: memorySessionId } : {}),
      }).catch((err: unknown) => {
        log.warn('Failed to deliver approval answer to agent', { approvalId: approval.id, agentId: approval.agentId, error: String(err) });
      });
    } catch (err) {
      log.warn('Could not route approval answer to agent', { approvalId: approval.id, agentId: approval.agentId, error: String(err) });
    }
  }

  setHITLService(service: HITLService): void {
    this.hitlService = service;
    service.onNotification(n => {
      const event = {
        type: 'notification',
        payload: { notification: n },
        timestamp: new Date().toISOString(),
      };
      this.ws.sendToUser(n.targetUserId, event);
    });
    // Terminal approval transitions are a state change every client must see —
    // not a per-person notification. Broadcasting (not sendToUser) is what lets
    // an approval resolved from an external surface (a Feishu card tap) clear the
    // in-app chat banner: the banner is derived from the pending list, so it must
    // be invalidated when the list changes, whoever changed it.
    service.onApprovalChanged(approval => {
      this.ws.broadcast({
        type: 'approval:resolved',
        payload: {
          approvalId: approval.id,
          status: approval.status,
          agentId: approval.agentId,
          respondedBy: approval.respondedBy,
        },
        timestamp: new Date().toISOString(),
      });
    });
    // Creation stream (contract `approval-requested` v1): the frontend banner
    // used to appear only after leaving and re-entering the chat page, because
    // nothing was pushed when a pending approval was created. payload.approval
    // is field-for-field the item shape of GET /api/approvals (`approvals[]`),
    // so the client can render the banner without a refetch. sendToUsers reaches
    // EVERY open socket of each recipient — two browser tabs both fire.
    // Empty recipients are already warned inside hitl-service; here they simply
    // send nothing rather than addressing the literal 'all' that no connection
    // ever registers (the old silent failure).
    service.onApprovalRequested((approval, recipients) => {
      if (recipients.length === 0) return;
      this.ws.sendToUsers(recipients, {
        type: 'approval:requested',
        payload: { approval },
        timestamp: new Date().toISOString(),
      });
    });
  }

  /**
   * Legacy `markus.json` config for a platform, used **only** as a read-only
   * bootstrap default — consulted when the database holds no value, so existing
   * installs keep working with nothing to re-enter.
   */
  private platformBootstrap(platform: string): Record<string, unknown> {
    if (platform !== 'feishu') return {};
    try {
      return (loadConfig(this.markusConfigPath).integrations?.feishu ?? {}) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  /** Messaging-gateway hooks (slice G6): live connection state + runtime reconfigure. */
  private platformConnectionState?: (platform: string) => boolean;
  private platformRuntimeSync?: (platform: string, config: Record<string, unknown>) => void | Promise<void>;
  /**
   * Re-derive **one** bot's live adapter from its persisted row. Instance-scoped
   * because `sync` above is platform-scoped and can only reach bots that were
   * already connected — it cannot bring up a bot created since boot, which is
   * exactly the "configured but dead until restart" defect.
   */
  private platformRuntimeSyncInstance?: (instanceId: string) => void | Promise<void>;
  /**
   * Connection verification hooks (two-leg handshake). Supplied by the gateway
   * because only it holds live adapters; absent ⇒ the endpoint reports 501
   * rather than pretending a test ran.
   */
  private connectionTestHooks?: {
    begin: (
      instanceId: string,
      platform: string,
      target?: { channelId: string; name?: string | null } | null,
    ) => Promise<unknown>;
    get: (instanceId: string) => unknown;
  };

  /**
   * Inject the messaging gateway's live hooks. `connected` answers "is this
   * platform's bot currently connected" from the router's adapters (the single
   * owner of connection state); `sync` reconnects a platform after its settings
   * are saved; `syncInstance` re-derives **one** bot (register + connect, or drop
   * it) so a bot created or saved in Settings works without a restart. Without
   * them the API server reports disconnected and skips reconfiguration — never a
   * silent half-state.
   */
  setPlatformRuntimeHooks(hooks: {
    connected: (platform: string) => boolean;
    sync: (platform: string, config: Record<string, unknown>) => void | Promise<void>;
    syncInstance?: (instanceId: string) => void | Promise<void>;
    connectionTest?: {
      begin: (
        instanceId: string,
        platform: string,
        target?: { channelId: string; name?: string | null } | null,
      ) => Promise<unknown>;
      get: (instanceId: string) => unknown;
    };
  }): void {
    this.platformConnectionState = hooks.connected;
    this.platformRuntimeSync = hooks.sync;
    this.platformRuntimeSyncInstance = hooks.syncInstance;
    this.connectionTestHooks = hooks.connectionTest;
  }

  /** Live connection state for a platform, supplied by the messaging gateway. */
  private platformConnected(platform: string): boolean {
    return this.platformConnectionState?.(platform) ?? false;
  }

  /**
   * Bring one bot's live adapter in line with its persisted row. Awaited by the
   * connection test (which cannot run against a dead adapter) and fire-and-
   * forgotten by create/save/delete (which must answer fast). Best-effort either
   * way: with no gateway wired it is a no-op, never an error — the config is still
   * saved, it just cannot go live.
   */
  private async reconcileInstanceRuntime(instanceId: string): Promise<void> {
    try {
      await this.platformRuntimeSyncInstance?.(instanceId);
    } catch (error) {
      log.warn('Runtime instance reconcile failed', { instanceId, error: String(error) });
    }
  }

  /**
   * Effective config for a platform: database first, `markus.json` bootstrap
   * fallback. The single answer to "what are this platform's credentials right
   * now" — every Feishu runtime path resolves through here instead of reading
   * markus.json directly.
   */
  resolvePlatformConfig(orgId: string, platform: string): Record<string, unknown> {
    const manifest = getManifest(platform);
    if (!manifest) return {};
    return readPlatformValues(
      {
        orgId,
        repo: this.storage?.integrationRepo as PlatformStoreDeps['repo'],
        bootstrap: (p) => this.platformBootstrap(p),
      },
      manifest,
    );
  }

  setStorage(storage: StorageBridge): void {
    this.storage = storage;
    // 删除异步化：任务服务与存储同时装配 ——「有 storage」是删除任务存在的前提，
    // 任何启动路径都必先 setStorage，因此不会有一条路径漏装配（同 wireWorkUnits 的理由）。
    // 装配后立刻 recover()：上次进程中途断掉的 pending/running 任务在这里续跑，
    // 否则磁盘上会留下没人认领的孤儿目录（幂等由 force rm 保证，重跑安全）。
    try {
      this.deletionJobs = new DeletionJobService({
        repo: storage?.deletionJobRepo,
        // 允许根集合只有一处定义（Markus 自己拥有的目录）。调用方从不传根：
        // 可配置的根集合就是「什么可以被删」的第二处决定点。
        allowedRoots: defaultDeletionRoots(this.orgService.getAgentManager().getDataDir()),
        // 运行时收尾（stop / 释放 MCP·browser·terminal 作用域）走 fireAgent 这一条语义，
        // 不另开「只清一半」的第二条路径；它不碰文件，所以不会阻塞事件循环。
        removeAgentRuntime: async (agentId: string) => {
          await this.orgService.fireAgent(agentId, { purgeFiles: false });
        },
      });
      this.orgService.setDeletionJobService(this.deletionJobs);
      this.deletionJobs.recover();
    } catch (err) {
      log.warn('Failed to wire deletion job service', { error: String(err) });
    }
    // 存储被替换（或首次接入）时，WorkUnit 服务必须重新从新存储派生，
    // 否则它仍指向旧 repo —— 同一份数据两个句柄，写到哪份取决于谁先建。
    this._workUnits = undefined;
    if (storage?.pendingCallbackRepo) {
      pendingCallbackRegistry.setPersistence(storage.pendingCallbackRepo);
    }
    this.wireWorkUnits();
    // C9-B：这里曾经有一个「僵尸活动收口」步骤（给未收口 activity 补写 ended_at）。
    // 它存在的唯一理由是让「ended_at 为空 = 还在跑」这个读法成立；该读法已全仓删掉，
    // 「在跑」只认 work_units，所以这个后台写也一并删掉。
    // 契约见 docs/architecture/derived-views.md。
    // C8：僵尸 running 纠偏 —— `status='running'` 但触发它的 mailbox 行已终态的，
    // 就地收口为 idle。这是真正的根因面：收口漏写会让「在跑」变成一堆幽灵。
    //
    // 只跑一次不够：回合可能在启动**之后**结束，而收口路径本身漏写（取消 / 停止 /
    // 异常）。真机 2026-11-17：`session:cs_…:r224/r225` 的 mailbox 行早已 `completed`，
    // WU 仍停在 `running` → `work_status()` 与概览把已结束的回合当成「在跑」。
    // 所以改成周期纠偏：判据仍是结构事实（触发行终态 / 孤儿 session 行），不看时间。
    this.reconcileStaleWorkUnits();
    if (!this.workUnitReconcileTimer) {
      this.workUnitReconcileTimer = setInterval(() => this.reconcileStaleWorkUnits(), 60_000);
      this.workUnitReconcileTimer.unref?.();
    }
  }

  /** 僵尸 `running` 纠偏的**唯一**触发点（SQL 本体仍只有 repo 一份）。 */
  private reconcileStaleWorkUnits(): void {
    try {
      const reconciled = this.storage?.workUnitRepo?.reconcileRunningAgainstTerminalMailbox?.();
      if (reconciled) log.info('Reconciled stale running WorkUnits', { count: reconciled });
    } catch (err) {
      // 纠偏失败不阻断启动/心跳，但要说出来（静默失败比不纠偏更坏）。
      log.warn('Failed to reconcile stale running WorkUnits', { error: String(err) });
    }
    // 删除任务的**清理**挂在这个已有的 60s tick 上，不新增第二个 timer：它只裁
    // 7 天前的 done 行（有界 LIMIT 500，走 idx_deletion_jobs_status_updated），
    // 从不碰 running（那是本进程正在跑的活），也从不删 failed。
    // 僵尸回收不在 tick 里：单 drainer 下 running 只可能来自已经死掉的进程，
    // 启动时扫一次就够（DeletionJobService.recover()）。
    try {
      this.deletionJobs?.pruneDone();
    } catch (err) {
      log.warn('Failed to prune done deletion jobs', { error: String(err) });
    }
  }

  /**
   * 第七刀 C7 装配的**唯一**执行点。
   *
   * 为什云放在 `setStorage()` 里，而不是某个启动文件：**“有 storage”是 WorkUnit 存在的前提**，
   * 而任何启动路径（CLI `commands/start.ts` / 桌面 `cli/backend.ts` 的 `startBackend()`）
   * 都必须先 `setStorage`。装配写在任何一个启动文件里，就必然有第二个启动路径漏掉 ——
   * 2026-11-14 真机事故就是这么发生的：装配在 `start.ts`，而桌面端走 `backend.ts`，
   * 于是 taskService 端口没接、`work_status` 没注册、chat 链路静默不写。
   *
   * 三个写入面共用**一个** `WorkUnitService` 实例：`failures/created` 计数与事件只有一份，
   * 否则看板会把同一批失败数三遍。写入仍只有 storage 层一个 SQL 点。
   */
  private wireWorkUnits(): void {
    const units = this.workUnits;
    if (!units) return;
    this.taskService.setWorkUnitService(units);
    const manager = this.orgService.getAgentManager();
    // C9-A：facts 层的唯一写者接进 core（未接则三工具不注册、[FACTS:…] 不渲染）。
    // 与 workUnits 同样惰性读 storage："暂时没有" 不是事实，晚到的依赖不能冻成 null。
    manager.setFactService(this.storage?.factService ?? null);
    // C9-E：同一份写者交给 TaskService —— 两个终态钩子（提交评审 / 打回）在它是**唯一**执行点。
    // T5：这条装配现在**承载一个 fail-closed 闸**——`task-submit-evidence` 在端口未接时拒绝提交
    // （见 TaskService.assertCompletionEvidence）。因此「在这里漏接」不再等于「闸静默打开」，
    // 而是等于「提交被拒 + 运维指引」，故障可见、可修。
    this.taskService.setFactService(this.storage?.factService ?? null);
    // `work_status()` 自省端口：答案来自 work_units 对象查询，不从 payload 推断。
    manager.setWorkUnitStatusProvider((agentId, opts) => units.workStatus(agentId, opts));
    // C7-B 委派端口：端口而不是 service 本身 —— core 不反向依赖 org-manager。
    const storage = this.storage;
    manager.setWorkUnitPort({
      resolve: (ref) => {
        const row = storage?.workUnitRepo?.getByRef(ref) as
          | { id: string; ref: string; status: string; contextRef: string | null }
          | undefined;
        return row
          ? { id: row.id, ref: row.ref, status: row.status, contextRef: row.contextRef }
          : null;
      },
      ensureChild: (seed) => {
        const row = units.ensure({ ...seed, status: 'running' });
        return row
          ? { id: row.id, ref: row.ref, status: row.status, contextRef: row.contextRef }
          : null;
      },
      settle: (ref, opts) => units.settle(ref, opts),
    });
    // R9-2：等待（rest/wakeOn）的持久写者。装配在 `setStorage` 里：任何启动路径都必先
    // setStorage（CLI start / 桌面 backend），写在具体启动文件里必有一条路径漏掉。
    // 未接 storage ⇒ 纯内存，行为与 R9-1 一致（端口惰性读，不冻成 null）。
    manager.setSubscriptionPersistence(storage?.subscriptionRepo ?? undefined);
    // C10-C: trust-boundary ceiling port — org/policy decision lives here; core
    // derives only the INPUT (unverified agent-origin senders of queued mail).
    // 'auto' (human-approved, audited) lifts the ceiling; same-org senders never
    // feed it. Storage absent ⇒ no ceiling (documented fail-open for embedded).
    manager.setTrustBoundaryPort({
      selfInitiationCeiling: (receiverOrgId, senderAgentIds, unverifiedExternal) => {
        const org = storage?.orgRepo.findOrgById(receiverOrgId);
        if ((org?.crossOrgPolicy ?? 'observe') === 'auto') return undefined;
        // A: an external address has no agent row, so the lookup below can never
        // see it. Decide it explicitly — unverified external input is at least as
        // untrusted as a cross-org peer, never silently exempt.
        if (unverifiedExternal) return 'observe';
        for (const senderId of senderAgentIds) {
          const sender = storage?.agentRepo.findById(senderId);
          if (sender && sender.orgId !== receiverOrgId) return 'observe';
        }
        return undefined;
      },
    });
    // C10-0A：身份 ensure 端口 —— 声明了的 ref 在 mailbox 装配点必须存在。
    // 所有者解析归 org-manager（core 不猜实体语义）：task → assignee，
    // requirement → creator；解析不到合法 agent 时落接收方。
    manager.setMailboxIdentityPort({
      ensureIdentity: ({ ref, agentId, taskId, requirementId }) => {
        let owner = agentId;
        const task = taskId ? this.taskService.getTask(taskId) : undefined;
        if (task?.assignedAgentId && manager.hasAgent(task.assignedAgentId)) {
          owner = task.assignedAgentId;
        } else if (requirementId) {
          const req = this.requirementService?.getRequirement(requirementId);
          if (req?.createdBy && manager.hasAgent(req.createdBy)) owner = req.createdBy;
        }
        return units.ensure({
          ref,
          agentId: owner,
          taskId: taskId ?? null,
          status: 'idle',
          contextRef: taskId ? ref : null,
        }) !== null;
      },
    });
  }

  /**
   * Wire the remote-access controller (tunnel or legacy relay) and forward its
   * status changes onto the `remote:status` WebSocket event. We RE-READ the
   * payload on every event (rather than trusting the callback argument) so the
   * wire shape is built in exactly one place.
   */
  setRemoteAgent(agent: RemoteControllerLike): void {
    this.remoteAgent = agent;
    agent.onStatus(() => this.broadcastRemoteStatus());
  }

  setRemoteAgentFactory(factory: () => Promise<RemoteControllerLike | null>): void {
    this.remoteAgentFactory = factory;
  }

  /**
   * Lazily wire the remote controller.
   *
   * Boot wires it only when `config.remote.enabled` was ALREADY true at startup.
   * A config change made while the app is running (or a first-time enable from the
   * Settings wizard) would otherwise leave every tunnel route dead-ending at 400
   * ("Remote access is not running") with no way to recover short of a restart.
   *
   * Creating the controller is side-effect-free — it does NOT spawn a tunnel
   * (only `start()` does) — so on-demand creation is safe.
   *
   * Returns the controller, or null when no factory is wired / the user is not
   * signed in to the Hub yet.
   */
  private async ensureRemoteAgent(): Promise<RemoteControllerLike | null> {
    if (!this.remoteAgent && this.remoteAgentFactory) {
      const agent = await this.remoteAgentFactory().catch(() => null);
      if (agent) this.setRemoteAgent(agent);
    }
    return this.remoteAgent ?? null;
  }

  /**
   * Register the local tunnel verify route (`GET /api/remote/verify`, T7).
   * Returns true when it handled the request. Invoked BEFORE route dispatch so
   * the token echo is reachable through the user's tunnel (and locally) without
   * auth; its path is dynamic, so it is matched by this handler, not the table.
   */
  setRemoteVerifyHandler(handler: (req: IncomingMessage, res: ServerResponse) => boolean): void {
    this.remoteVerifyHandler = handler;
  }

  /** Wire the Path-B plan builder (T10). Absent ⇒ the agent-setup route returns 501. */
  setRemoteSetupPlanner(planner: RemoteSetupPlannerLike, localPort?: number): void {
    this.remoteSetupPlanner = planner;
    if (typeof localPort === 'number' && localPort > 0) this.remoteLocalPort = localPort;
  }

  /** Wire the tunnel-binary probe used by `GET /api/settings/remote/detect`. */
  setRemoteDetectHandler(handler: () => Promise<{ cloudflared: boolean; tailscale: boolean }>): void {
    this.remoteDetectHandler = handler;
  }

  /** Broadcast the current remote status (`RemoteStatusV2` + legacy aliases). */
  broadcastRemoteStatus(): void {
    this.ws.broadcast({
      type: 'remote:status',
      payload: this.remoteStatusPayload(),
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * The single place the `remote:status` payload is built. Prefers the wired
   * controller; when none is wired it reports the persisted INTENT from
   * `config.remote` so the UI can show “configured but offline”, not a bare 400.
   */
  private remoteStatusPayload(): unknown {
    const a = this.remoteAgent;
    if (a) {
      if (typeof a.getRemoteStatus === 'function') return a.getRemoteStatus();
      if (typeof a.getStatus === 'function') return a.getStatus();
    }
    const remote = this.readRemoteIntent();
    return {
      ...EMPTY_REMOTE_STATUS,
      enabled: remote.enabled === true,
      mode: typeof remote.mode === 'string' ? remote.mode : EMPTY_REMOTE_STATUS.mode,
    };
  }

  /** Read the persisted `config.remote` intent block (never throws). */
  private readRemoteIntent(): { enabled?: boolean; mode?: string } {
    try {
      return loadConfig(this.markusConfigPath).remote ?? {};
    } catch {
      return {};
    }
  }

  /** Extract the persistable `config.remote` INTENT from an enable request body. */
  private remoteIntentFrom(body: unknown): { enabled: true; mode?: string } {
    const out: { enabled: true; mode?: string } = { enabled: true };
    const mode = body && typeof body === 'object' ? (body as Record<string, unknown>).mode : undefined;
    if (typeof mode === 'string' && (REMOTE_TUNNEL_MODES as readonly string[]).includes(mode)) {
      out.mode = mode;
    }
    return out;
  }

  /** Persist the `config.remote` intent (never runtime state) for a chosen mode. */
  private persistRemoteIntent(mode: unknown): void {
    if (typeof mode !== 'string' || !(REMOTE_TUNNEL_MODES as readonly string[]).includes(mode)) return;
    try {
      saveConfig({ remote: { enabled: true, mode } } as unknown as Partial<ReturnType<typeof loadConfig>>, this.markusConfigPath);
    } catch (err) {
      log.warn('persistRemoteIntent failed', { error: String(err) });
    }
  }

  /** Candidate recipient Agents for the Path-B picker, plus a sensible default. */
  private remoteSetupTargets(): {
    agents: Array<{ id: string; name: string; role: string }>;
    recommendedId: string | null;
  } {
    let agents: Array<{ id: string; name: string; role: string }> = [];
    try {
      agents = this.orgService
        .getAgentManager()
        .listAgents()
        .map((a) => {
          const r = a as unknown as Record<string, unknown>;
          return {
            id: String(r.id ?? ''),
            name: String(r.name ?? r.id ?? ''),
            role: String(r.role ?? ''),
          };
        })
        .filter((a) => a.id);
    } catch (err) {
      log.warn('remoteSetupTargets: listAgents failed', { error: String(err) });
    }
    let secretaryId: string | null = null;
    try {
      secretaryId = this.orgService.findOrgSecretary?.()?.id ?? null;
    } catch {
      secretaryId = null;
    }
    const prefer = /secretary|秘书|ops|运维|devops/i;
    const recommendedId =
      (secretaryId && agents.some((a) => a.id === secretaryId) ? secretaryId : null) ??
      agents.find((a) => prefer.test(`${a.name} ${a.role}`))?.id ??
      agents[0]?.id ??
      null;
    return { agents, recommendedId };
  }

  /**
   * Path B — build the frozen task contract, dispatch it to the chosen Agent
   * and return the contract so the wizard can render exactly what will run.
   */
  private async handleRemoteAgentSetup(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.remoteSetupPlanner) {
      this.json(res, 501, { error: 'Agent-assisted setup is not wired on this build.' });
      return;
    }
    const raw = await this.readBody(req).catch(() => undefined);
    const b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const kind = typeof b.kind === 'string' ? b.kind : '';
    if (!(REMOTE_TUNNEL_MODES as readonly string[]).includes(kind)) {
      this.json(res, 400, { error: `Unsupported tunnel kind: ${kind || '(missing)'}` });
      return;
    }
    const platforms = ['macos', 'linux', 'windows'] as const;
    const platform =
      typeof b.platform === 'string' && (platforms as readonly string[]).includes(b.platform)
        ? b.platform
        : process.platform === 'darwin'
          ? 'macos'
          : process.platform === 'win32'
            ? 'windows'
            : 'linux';

    const { agents, recommendedId } = this.remoteSetupTargets();
    const requested = typeof b.agentId === 'string' && b.agentId ? b.agentId : undefined;
    if (requested && !agents.some((a) => a.id === requested)) {
      this.json(res, 400, { error: `Unknown Agent: ${requested}` });
      return;
    }
    const agentId = requested ?? recommendedId;
    if (!agentId) {
      this.json(res, 400, { error: 'No Agent is available to run the setup. Pick one in the wizard.' });
      return;
    }

    const { contract, prompt } = this.remoteSetupPlanner.plan({
      kind,
      platform,
      localPort: this.remoteLocalPort,
      ...(typeof b.instanceName === 'string' ? { instanceName: b.instanceName } : {}),
      ...(typeof b.username === 'string' && b.username ? { username: b.username } : {}),
    });

    // Preview only — we deliberately do NOT `sendMessage` here. The wizard
    // prefills `prompt` into the chosen Agent's Team-Chat composer and the user
    // decides whether to send it, so they watch the whole run instead of it
    // being a black box. Nothing is persisted either: the user has not
    // committed to anything by merely opening a draft.
    this.json(res, 200, { ok: true, agentId, contract, prompt });
  }

  setGateway(gateway: ExternalAgentGateway, secret?: string): void {
    this.gateway = gateway;
    this.gatewaySecret = secret;
    this.initSyncHandler();
  }

  private initSyncHandler(): void {
    const self = this;
    this.syncHandler = new GatewaySyncHandler(
      {
        getTasksByAgent(agentId: string) {
          return self.taskService.getTasksByAgent(agentId).map(t => ({
            id: t.id, title: t.title, description: t.description,
            priority: t.priority, status: t.status,
            requirementId: t.requirementId,
            projectId: t.projectId,
          }));
        },
        updateTaskStatus(taskId: string, status: string, updatedBy?: string) {
          self.taskService.updateTaskStatus(taskId, status as TaskStatus, updatedBy);
        },
        createTask(req) {
          const task = self.taskService.createTask({
            title: req.title, description: req.description,
            priority: req.priority as TaskPriority,
            orgId: req.orgId,
            assignedAgentId: req.assignedAgentId,
            reviewerId: req.reviewerId,
            createdBy: req.createdBy,
          });
          // 第六刀 C2 / §2.3 投递点 2：外部网关建任务时同时写一条**带信封**的投递记录。
          // C9 相邻路径：入队形状与身份表态收敛到 `enqueueGatewayTaskReceipt()`（唯一实现），
          // 那里同时是测试直调的生产函数 —— 原先写在闭包里只能靠阅读判定，无契约可守。
          try {
            const assignee = self.orgService.getAgentManager().getAgent(req.assignedAgentId);
            enqueueGatewayTaskReceipt(assignee, task, req);
          } catch (err) {
            // 投递记录写失败不得让建任务失败（任务已建成）。但也不静默：打日志。
            log.warn('Gateway createTask: failed to write delivery record', {
              taskId: task.id, error: String(err),
            });
          }
          return task;
        },
      },
      {
        drainInbox(markusAgentId: string) {
          const queue = self.gatewayMessageQueue.get(markusAgentId) ?? [];
          self.gatewayMessageQueue.set(markusAgentId, []);
          return queue;
        },
        deliver(fromAgentId: string, toAgentId: string, content: string) {
          const fromAgent = self.orgService.getAgentManager().getAgent(fromAgentId);
          const queue = self.gatewayMessageQueue.get(toAgentId) ?? [];
          queue.push({
            id: `gwmsg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            from: fromAgentId,
            fromName: fromAgent?.config?.name ?? fromAgentId,
            content,
            timestamp: new Date().toISOString(),
          });
          self.gatewayMessageQueue.set(toAgentId, queue);
        },
      },
      {
        updateStatus(_agentId: string, _status: 'idle' | 'working' | 'error') {},
        updateHeartbeat(_agentId: string) {},
      },
    );

    this.syncHandler.setTeamBridge({
      getColleagues(agentId: string, _orgId: string) {
        return self.orgService.getAgentManager().listAgents()
          .filter(a => a.id !== agentId)
          .map(a => ({ id: a.id, name: a.name, role: a.role, status: a.status }));
      },
      getManager(agentId: string, _orgId: string) {
        const agents = self.orgService.getAgentManager().listAgents();
        const mgr = agents.find(a => a.agentRole === 'manager' && a.id !== agentId);
        return mgr ? { id: mgr.id, name: mgr.name } : undefined;
      },
    });

    this.syncHandler.setProjectBridge({
      getProjects(orgId: string) {
        if (!self.projectService) return [];
        return self.projectService.listProjects(orgId).map(p => ({
          id: p.id,
          name: p.name,
        }));
      },
      getActiveRequirements(orgId: string) {
        if (!self.requirementService) return [];
        return self.requirementService.listRequirements({ orgId })
          .filter(r => r.status === 'in_progress')
          .map(r => ({
            id: r.id,
            title: r.title,
            status: r.status,
            priority: r.priority,
            projectId: r.projectId,
          }));
      },
    });
  }

  setReviewService(svc: ReviewService): void {
    this.reviewService = svc;
  }

  setTemplateRegistry(registry: TemplateRegistry): void {
    this.templateRegistry = registry;
  }

  setLLMRouter(router: LLMRouter): void {
    this.llmRouter = router;
  }

  setModelCatalog(catalog: ModelCatalogService): void {
    this.modelCatalog = catalog;
  }

  setConfigPath(configPath: string): void {
    this.markusConfigPath = configPath;
  }

  setHubUrl(url: string): void {
    this.hubUrl = url;
  }

  setWebUiDir(dir: string): void {
    this.webUiDir = dir;
  }

  setFileStorage(provider: LocalFileStorageProvider): void {
    this.fileStorage = provider;
  }

  getTeamTemplateRegistry(): TeamTemplateRegistry {
    return this.teamTemplateRegistry;
  }

  /** Ensure at least one admin/owner user exists; called once after storage init.
   *  Migrates legacy 'default' user rows to a real auto-generated ID.
   *  Returns the owner's user ID (existing/migrated or newly created). */
  async ensureAdminUser(orgId: string): Promise<string> {
    if (!this.storage) return genUserId();
    const allUsers = await this.storage.userRepo.listByOrg(orgId);

    // Check for existing owner with a password
    const existingOwner = allUsers.find((u: any) => u.role === 'owner' && u.passwordHash);
    if (existingOwner) {
      // Migrate legacy 'default' ID to a proper auto-generated ID
      if (existingOwner.id === 'default') {
        const newId = genUserId();
        this.storage.userRepo.migrateDefaultId(newId);
        log.info("Migrated legacy owner id='default'", { newId });
        return newId;
      }
      return existingOwner.id as string;
    }

    // No owner found — create fresh. Use ADMIN_PASSWORD when explicitly set,
    // otherwise generate a strong random one and surface it once.
    // See @markus/shared/utils/secrets.
    const { password: adminPassword, generated } = resolveInitialAdminPassword();
    const hash = await hashPassword(adminPassword);
    const ownerId = genUserId();
    await this.storage.userRepo.upsert({
      id: ownerId,
      orgId,
      name: 'Admin',
      email: 'admin@markus.local',
      role: 'owner',
      passwordHash: hash,
    });
    if (generated) {
      log.warn('Created admin user (admin@markus.local) with a randomly generated initial password.');
      log.warn(`Initial admin password: ${adminPassword}`);
      log.warn(`(also saved to ${initialAdminPasswordFile()}, mode 0600 — complete onboarding to set your own credentials)`);
    } else {
      log.info('Created admin user (admin@markus.local)', { userId: ownerId });
    }
    return ownerId;
  }

  // ── Local session lifetime (single source of truth) ───────────────────────
  /**
   * How long a session survives **without being used**.
   *
   * 7 days was too short for the real usage pattern: the desktop app stays open
   * across a week of not being touched, then the first message of the day hit a
   * dead cookie. 30 days covers "opened, unused for a while" by a wide margin
   * while still retiring an abandoned session. Active sessions never expire —
   * see renewSessionIfStale().
   */
  static readonly SESSION_TTL_SECONDS = 30 * 24 * 3600;
  /** Sliding renewal: refresh the cookie once the token is a day old. */
  static readonly SESSION_RENEW_AFTER_SECONDS = 24 * 3600;

  /**
   * Issue (or re-issue) the local session cookie. THE ONLY place that formats
   * it: six hand-rolled copies of this block used to exist, which is exactly how
   * a lifetime becomes impossible to reason about.
   */
  private async issueSessionCookie(
    res: ServerResponse,
    user: { userId: string; orgId: string; role: string },
  ): Promise<void> {
    if (res.headersSent) return;
    const exp = Math.floor(Date.now() / 1000) + APIServer.SESSION_TTL_SECONDS;
    const token = await signToken({ ...user, exp }, this.jwtSecret);
    res.setHeader(
      'Set-Cookie',
      `markus_token=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${APIServer.SESSION_TTL_SECONDS}`
    );
  }

  /**
   * Sliding-window session renewal.
   *
   * The cookie is HttpOnly, so ONLY the server can keep a session alive. A
   * desktop app left open across days used to hit a hard 7-day cliff while the
   * renderer still looked signed in: every request 401'd, nothing was persisted,
   * and the UI reported the 401 as a model-credential failure. Invariant now:
   * **a session never expires while it is in use**.
   */
  private async renewSessionIfStale(
    res: ServerResponse,
    payload: Record<string, unknown>,
    user: { userId: string; orgId: string; role: string },
  ): Promise<void> {
    const exp = typeof payload['exp'] === 'number' ? payload['exp'] : null;
    if (!exp) return; // legacy token carrying no expiry — leave it alone
    const remaining = exp - Math.floor(Date.now() / 1000);
    if (remaining > APIServer.SESSION_TTL_SECONDS - APIServer.SESSION_RENEW_AFTER_SECONDS) return;
    await this.issueSessionCookie(res, user);
  }

  private get jwtSecret(): string {
    // resolveJwtSecret() uses the JWT_SECRET env var when set, otherwise a
    // strong random secret persisted at ~/.markus/jwt-secret.
    // See @markus/shared/utils/secrets.
    return resolveJwtSecret();
  }

  private get authEnabled(): boolean {
    return process.env['AUTH_ENABLED'] !== 'false';
  }

  /**
   * Returns user payload from JWT cookie, or null if not authenticated.
   * Pass `res` to enable sliding renewal (the auth gate always does).
   */
  private async getAuthUser(
    req: IncomingMessage,
    res?: ServerResponse,
  ): Promise<{ userId: string; orgId: string; role: string } | null> {
    if (!this.authEnabled) {
      // Auth-disabled mode is a local single-user convenience. Handing out an
      // owner identity to a caller from the network would defeat that premise.
      const remote = req.socket?.remoteAddress ?? '';
      // An absent address means a non-socket caller (in-process tests, embedded use);
      // a real network peer always carries one, so the check still holds in production.
      const isLoopback = remote === '' || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      if (!isLoopback) return null;
      return { userId: 'anonymous', orgId: 'default', role: 'owner' };
    }
    const cookies = parseCookies(req.headers['cookie']);
    const token = cookies['markus_token'];
    if (!token) return null;
    const payload = await verifyToken(token, this.jwtSecret);
    if (!payload) return null;
    const user = payload as { userId: string; orgId: string; role: string };
    if (res) await this.renewSessionIfStale(res, payload, user);
    return user;
  }

  /** Returns user or sends 401 and returns null */
  async requireAuth(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<{ userId: string; orgId: string; role: string } | null> {
    const user = await this.getAuthUser(req, res);
    if (!user) {
      // `code` is the machine-readable half: the renderer must be able to tell
      // "your local session ended" (re-login) apart from "the model provider
      // rejected the key" (check Settings). Without it both surfaced as the
      // same misleading "模型 API 认证失败" message.
      this.json(res, 401, { error: 'Unauthorized', code: 'AUTH_REQUIRED' });
      return null;
    }
    return user;
  }

  /**
   * C7-B —— 读记忆会话 id（`sess_*`）。**失败只能降级，不能让一次对话 500。**
   *
   * 这是增强信息：没有它，回合 WU 的 `context_ref` 走 fallback，锁键仍然正确。
   * 但它是 HTTP 屏障上的一次**同步**读（参数求值处）——直接写 `agent.getMemorySessionId()`
   * 会在 agent 对象不完整时抛 TypeError，把一个能正常工作的对话变成 500（实测：三条
   * `/api/message` 用例就是这么红的）。所以这里只做**能力判定**（方法不存在 = 没有该
   * 能力），不吞掉方法内部的异常。
   */
  private memorySessionIdOf(agent: unknown): string | null {
    const fn = (agent as { getMemorySessionId?: () => string | undefined }).getMemorySessionId;
    return typeof fn === 'function' ? (fn.call(agent) ?? null) : null;
  }

  /** Persist a chat turn (user + assistant) to DB if storage is available */
  private async persistChatTurn(
    agentId: string,
    userMessage: string,
    reply: string,
    /**
     * 必填 `string | undefined`（不是 `?`）：`mailboxItemId` 必须必填，而 TS 不允许
     * 必填参数跟在可选参数后面。把可选性换成显式 `undefined`，调用点就得表态。
     */
    senderId: string | undefined,
    tokensUsed: number,
    metadata: unknown,
    /**
     * 第七刀 C7-A：触发这一轮的 mailbox item 身份（由入口的 `onItemEnqueued`
     * 回调带回来）。没有它就无法把 `mailbox_items.work_unit_ref` 指向本轮 WU ——
     * 而「猜最近一条」是从时序推断结构，明确禁止。
     *
     * 必填 `string | null`：`null` = 本轮没有 item 身份（历史重放 / 直接调用），
     * 由调用点显式表态。写成 `?:` 会让「漏传」与「确实没有」在类型上无法区分。
     */
    mailboxItemId: string | null,
    /**
     * C7-B：本轮的**记忆会话 id**（`sess_*`，即 `Agent.currentSessionId`）。
     *
     * 为什么要显式传而不是在这里现算：`work_units.context_ref` 是会话锁键的
     * 单一来源（`sessionLockKeyOfContextRef`），而**只有 `sess_*` 能当会话锁键**。
     * 库会话 id（`cs_*`）是另一个命名空间；把它存进 `context_ref` 会让新路径
     * 永远 fallback，等于这条收敛没生效。没有记忆会话（历史重放）时显式 null。
     */
    memorySessionId: string | null,
    /**
     * C8：回合**开始时**就定下的 WU ref（`prepareChatTurnWorkUnit` 的返回值）。
     *
     * 必填（`string | null`）：收口必须用同一个身份，不能再在这里解析一次。
     * 2026-11-14 真机：多会话 agent 上，这里用 `getSessionsByAgent(...)[0]` 重算，
     * 拿到的是主会话（旧），于是收口落在旧 ref 上，**真正在跑的那一行永远不收口**
     * （实测 `session:cs_66bc3ebf…:r50/r51/r52` 同时挂着）。
     */
    turnWorkUnitRef: string | null,
  ): Promise<void> {
    if (!this.storage) return;
    try {
      const sessions = await this.storage.chatSessionRepo.getSessionsByAgent(agentId, 1, senderId);
      let session = sessions[0];
      if (!session) {
        session = await this.storage.chatSessionRepo.createSession(agentId, senderId);
      }
      // 轮次必须在**追加之前**取：一轮 = 一问一答两条消息，追加后计数会把
      // 本轮的 assistant 也算进去，导致同一轮重复递增（ref 漂移）。
      const priorMessages = this.storage.chatSessionRepo.getMessageCount(session.id);
      const round = Math.floor(priorMessages / 2) + 1;
      const title = !session.title ? deriveSessionTitle(undefined, userMessage) : undefined;
      await this.storage.chatSessionRepo.appendMessage(session.id, agentId, 'user', userMessage, 0);
      const assistantMeta = turnWorkUnitRef
        ? {
            ...(metadata && typeof metadata === 'object' ? metadata as Record<string, unknown> : {}),
            workUnitRef: turnWorkUnitRef,
          }
        : metadata;
      await this.storage.chatSessionRepo.appendMessage(
        session.id,
        agentId,
        'assistant',
        reply,
        tokensUsed,
        assistantMeta
      );
      if (title) await this.storage.chatSessionRepo.updateLastMessage(session.id, title);

      // ── 第七刀 C7-A：一轮对话 = 一个 WorkUnit ─────────────────────────────
      // 顺序不可反：**先建实体（ensure），再收口**。
      // 反过来就是 C6 刻意避免的「先建引用后建实体」，一行指向不存在 WU 的
      // `work_unit_ref` 比 null 更坏 —— 它看起来像有身份。
      // C10-0B：这里不再回写 `mailbox_items.work_unit_ref`（chat 行在入队时
      // 就带着同一个 ref；把同一个值再写一遍是第二个写者，而不是保险）。
      const units = this.workUnits;
      if (units) {
        // C8 收口纠偏：优先用**回合开始时写在那条 mailbox 行上的 ref**。
        //
        // 真机实测（2026-11-14）：收口时重算 round 会漂移 —— 用户消息先落库，
        // 消息数变了，算出的 ref 与回合开始建的那一行不是同一个 → 回合开始的行
        // 永远停在 `running`（一次会话里积了 4 条）。已记录的引用才是事实。
        const linkedRef = mailboxItemId
          ? (this.storage?.mailboxRepo?.getById(mailboxItemId)?.workUnitRef ?? null)
          : null;
        const ref = turnWorkUnitRef ?? linkedRef ?? WORK_UNIT_REF.chat(session.id, round);
        // C7-B：`context_ref` 优先记记忆会话 id（`sess_*`），它才是会话锁键的同源事实。
        // C9-工作记录：`addressRef` 记**对话地址**（chat session id）——它是这条 WU
        // 所属实体的结构事实。不写它，「这条记录属于哪个会话」就只能从 ref 字符串
        // 反解；而 ref 是派生键，名字也不在里面。实测修复前 129 个 session 单元的
        // `address_ref` 全为 NULL，UI 只能靠正则猜。
        const wu = units.ensure({ ref, agentId, addressRef: session.id, contextRef: memorySessionId ?? session.id });
        void wu;
        // 收口走唯一执行点（非流式入口同样调它，见 settleChatTurnWorkUnit）。
        this.settleChatTurnWorkUnit(agentId, ref, {
          memorySessionId: memorySessionId ?? session.id,
          mailboxItemId,
        });
      }
    } catch (err) {
      log.warn('Failed to persist chat turn', { error: String(err) });
    }
  }

  /**
   * C7-B —— 回合**开始**就给这一轮 chat 发身份。
   *
   * 为什么必须前移到开始：`work_status()` 要能回答「这个 agent 现在在干什么」。
   * 若 WU 只在回复落库后创建，任何 mid-turn 查询都读不到 `running` —— 那正是
   * 需求 §10.1 缺口 A 的关闭点，不能靠「其实创建了」自证。
   *
   * ref 与 `persistChatTurn()` 同源（session + round）：round 在两个函数里都用
   * 「追加消息之前」的消息数推导，所以收口时命中同一行，`running → idle` 只写一次。
   * `context_ref` 此刻**就是不知道**（还没决定跑进哪个会话）→ 显式 null，收口时由
   * `adoptContextRef` 补。不要在这里读 `agent.getMemorySessionId()`：那一读可能抛，而
   * 它发生在本函数体外（参数求值处），会把一次正常对话变成 500 —— 已经踩过。
   */
  /**
   * C7-B：在**入队前**准备好本轮的 WorkUnit，并返回它的 ref。
   *
   * 旧写法是 `openChatTurnWorkUnit(agentId, senderId, item.id)`：入队后再异步查会话、
   * 算 round、再回写 `mailbox_items.work_unit_ref`。但 agent 可能在这一行入队后立刻
   * 开始处理它 —— 那一刻 `item.workUnitRef` 还是 null，于是本回合的
   * `agent.turnWorkUnitRef()` 为 null（身份由 `processMailboxItemInternal` 的 ALS 携带），
   * 回合内的 `spawn_subagents` 拿不到父 ref，子 WU 只能落 `delegation:root:…`（父链断）。
   *
   * 现在改回正确的因果方向：**身份先于消息存在**，ref 作为入队参数一起落地。
   */
  /**
   * C8 —— 回合收口的**唯一执行点**。
   *
   * 为什么必须有这一个点：2026-11-14 浏览器模拟发现，`/api/agents/:id/message`
   * 的非流式分支只写 assistant 消息就结束了，**从未走到收口** —— 于是每个回合
   * 都在 `work_units` 里留下一条永远 `running` 的行（实测一轮一积：1 → 3）。
   * 「回合结束」这个事实原本有三个写者各自记一遍，漏一个不报错，只是台账说错话。
   *
   * 顺序：先补 context_ref（只填空值）→ running → idle。
   * 只在 `running` 上迁：重放同一轮会命中已 `idle` 的行，那不是「未收口」。
   *
   * C10-0B：删除了其中的「回填 mailbox 引用」一步。chat 行在**入队时**就带着 ref，
   * 再写一遍只会让「谁写这列」重新长成两处（任务链的 leak 正是从这种补写开始的）。
   */
  private settleChatTurnWorkUnit(
    agentId: string,
    ref: string | null,
    opts: { memorySessionId?: string | null; mailboxItemId?: string | null } = {},
  ): void {
    if (!ref) return;
    const units = this.workUnits;
    if (!units) return;
    try {
      const contextRef = opts.memorySessionId ?? null;
      if (contextRef) units.adoptContextRef(ref, contextRef);
      const row = this.storage?.workUnitRepo?.getByRef(ref);
      if (row?.status === 'running') {
        units.tryTransition(ref, 'idle', {
          changedByType: 'system',
          reason: 'chat_turn_settled',
        });
      }
    } catch (err) {
      log.warn('Failed to settle chat turn WorkUnit', { agentId, ref, error: String(err) });
    }
  }

  private async prepareChatTurnWorkUnit(
    agentId: string,
    senderId: string | undefined,
    /** 入口已经确定的本轮 DB 会话 id（团队聊天路径在落用户消息时就拿到了）。
     *  传了就不再自己查一遍 —— 同一个事实两个解析器，迟旱会算出两个 round。 */
    knownSessionId?: string | null,
  ): Promise<string | null> {
    const units = this.workUnits;
    if (!units || !this.storage) return null;
    try {
      let sid = knownSessionId ?? null;
      if (!sid) {
        // ⚠️ 2026-11-14 真机根因：这里原本取 `getSessionsByAgent(..., 1)[0]`，而那个查询
        // 按 `is_main DESC, last_message_at DESC` 排序 —— 主会话永远排在最前，哪怕它
        // 是几小时前的。于是每个回合的 ref 都算在主会话上（如 r322，早已 idle），
        // 真正在跑的那个会话永远没有 running 行 →「运行与注意力」显示「正在运行 0」。
        //
        // 「本轮是哪个会话」只能由**入口**回答（它刚落了用户消息），不能靠排序猜。
        // 拿不到 id 时，退而取**最近活跃**的那个（按 last_message_at），而不是主会话。
        const sessions = await this.storage.chatSessionRepo.getSessionsByAgent(agentId, 5, senderId);
        const latest = sessions
          .slice()
          .sort((a: { lastMessageAt?: string | null }, b: { lastMessageAt?: string | null }) =>
            String(b.lastMessageAt ?? '').localeCompare(String(a.lastMessageAt ?? '')))[0];
        const existing = latest ?? await this.storage.chatSessionRepo.createSession(agentId, senderId);
        sid = existing.id;
      }
      if (!sid) return null;
      const priorMessages = this.storage.chatSessionRepo.getMessageCount(sid);
      const round = Math.floor(priorMessages / 2) + 1;
      const ref = WORK_UNIT_REF.chat(sid, round);
      // 回合正在开始 ⇒ 这一行**必须是** running。`ensure()` 对已存在的行什么都不做，
      // 所以 ref 撞上一个已收口的 idle 行时（重试 / 同轮重入 / 早先提前收口）
      // 必须显式拉回 running —— 否则台账说「没在跑」而回合正在输出。
      const row = units.ensure({ ref, agentId, addressRef: sid, status: 'running', contextRef: null });
      if (row && row.status !== 'running') {
        units.transition(ref, 'running');
      }
      return ref;
    } catch (err) {
      log.warn('Failed to prepare chat turn WorkUnit', { agentId, error: String(err) });
      return null;
    }
  }

  // ── Agent-to-agent reply storm prevention ───────────────────────────────────
  // Depth limit is a safety net — agents should terminate via [NO_RESPONSE]
  // guided by prompt instructions, not by hitting this ceiling.
  private static readonly A2A_MAX_DEPTH = 20;
  /** DM auto-chain is much tighter — ACK loops burn tokens even with prompt guidance. */
  private static readonly A2A_COOLDOWN_MS = 30_000;
  /** Per-channel cooldown tracker: channel → agentId → last reply timestamp */
  /**
   * 群聊 @提及链的「是否继续链」判据（**只影响链，不影响投递**）。
   *
   * 命中窗口时，消息仍然作为 a2a_message 进对方 mailbox（`throttled: true`），
   * 只是不再触发自动回复链。这与 DM 侧旧实现有本质区别：那里命中冷却会直接
   * `continue` 丢弃唤醒，导致消息入库但对方永不被唤醒，而发送方仍收到 dispatched。
   */
  private a2aCooldowns = new Map<string, Map<string, number>>();
  /**
   * Global (per-agent) wake ceiling. The per-channel cooldown above is not a
   * control on its own: N channels = N allowances. Measured 2026-10-19/20, one
   * agent logged 43 turns in 35 minutes across 10 DM channels. Exhausted budget
   * means "deliver, don't wake" — the peer sees it on its next turn.
   */

  private cleanStaleCooldowns(): void {
    const now = Date.now();
    for (const [channel, agentMap] of this.a2aCooldowns) {
      for (const [agentId, lastReply] of agentMap) {
        if (now - lastReply > APIServer.A2A_COOLDOWN_MS * 2) {
          agentMap.delete(agentId);
        }
      }
      if (agentMap.size === 0) {
        this.a2aCooldowns.delete(channel);
      }
    }
  }

  /** Extract @mentions from agent reply text. Returns agent names found.
   *  Handles multi-word names (e.g. "Ryan 莱恩") by checking known names after each @ sign.
   *  Also matches partial names: "@Sofia" matches "Sofia 索菲亚" if "Sofia" is a token in the name. */
  private parseAgentMentions(text: string, knownAgentNames: string[]): string[] {
    const mentioned = new Set<string>();

    // Build lookup: full names sorted longest-first, plus individual tokens → full name
    const sorted = [...knownAgentNames].sort((a, b) => b.length - a.length);
    const tokenToName = new Map<string, string>();
    for (const name of sorted) {
      // Each whitespace-separated token maps back to the full name
      for (const token of name.split(/\s+/)) {
        if (token.length >= 2) {
          const key = token.toLowerCase();
          if (!tokenToName.has(key)) tokenToName.set(key, name);
        }
      }
    }

    let idx = 0;
    while (idx < text.length) {
      const atPos = text.indexOf('@', idx);
      if (atPos < 0) break;

      // Check @[Name With Spaces] bracket syntax first
      if (text[atPos + 1] === '[') {
        const close = text.indexOf(']', atPos + 2);
        if (close > atPos + 2) {
          const bracketed = text.slice(atPos + 2, close);
          const match = sorted.find(n => n.toLowerCase() === bracketed.toLowerCase());
          if (match) mentioned.add(match);
          idx = close + 1;
          continue;
        }
      }

      const after = text.slice(atPos + 1);
      const afterLower = after.toLowerCase();

      // Try 1: full name prefix match (e.g. "@Ryan 莱恩" matches "Ryan 莱恩")
      const fullMatch = sorted.find(n => afterLower.startsWith(n.toLowerCase()));
      if (fullMatch) {
        mentioned.add(fullMatch);
        idx = atPos + 1 + fullMatch.length;
        continue;
      }

      // Try 2: single-token match (e.g. "@Sofia" matches "Sofia 索菲亚" via token "Sofia")
      // Extract the word right after @ (up to next space, punctuation, or CJK boundary)
      const tokenMatch = after.match(/^(\S+)/);
      if (tokenMatch) {
        const token = tokenMatch[1]!.toLowerCase()
          .replace(/[,，。！？!?;；:：、()（）[\]【】]+$/, ''); // strip trailing punctuation
        const resolved = tokenToName.get(token);
        if (resolved) {
          mentioned.add(resolved);
          idx = atPos + 1 + tokenMatch[1]!.length;
          continue;
        }
      }

      idx = atPos + 1;
    }
    return [...mentioned];
  }

  /** Resolve display name for a group channel */
  private resolveChannelName(channelKey: string): string {
    if (channelKey.startsWith('group:custom:') && this.storage?.groupChatRepo) {
      const gc = this.storage.groupChatRepo.getByChannelKey(channelKey);
      if (gc) return gc.name;
    }
    if (channelKey.startsWith('group:')) {
      const teamId = channelKey.replace(/^group:/, '');
      const team = this.orgService.getTeam(teamId);
      if (team) return team.name;
    }
    return channelKey;
  }

  /**
   * D4 · 这个频道的 owner（无 `@` 时唯一欠回合的 agent）。
   *
   * **判定不在这个方法里** —— 全部在 `channel-owner.ts` 的 `resolveChannelOwner`。
   * 这里只把真实的 storage / orgService 装配成那份函数所需的只读 lookup，
   * 这样「谁该回」全仓只有一份实现，投递侧（T8）与界面侧（T11）复用同一个答案。
   */
  private resolveChannelOwner(channelKey: string): string | null {
    return resolveChannelOwner(
      channelKey,
      createChannelOwnerLookup({
        getTeam: teamId => this.orgService.getTeam(teamId),
        groupChatRepo: this.storage?.groupChatRepo,
      })
    );
  }

  /** Resolve human member IDs for a group channel (custom or team-based) */
  private resolveChannelHumanIds(channelKey: string): string[] {
    if (channelKey.startsWith('group:custom:') && this.storage?.groupChatRepo) {
      return this.storage.groupChatRepo.getHumanMemberIds(channelKey);
    }
    if (channelKey.startsWith('group:')) {
      const teamId = channelKey.replace(/^group:/, '');
      const team = this.orgService.getTeam(teamId);
      return team?.humanMemberIds ?? [];
    }
    return [];
  }

  /** Build name→id lookup for agents in a channel */
  private buildAgentNameMap(agentIds: string[], agentManager: AgentManager): Map<string, string> {
    const map = new Map<string, string>();
    for (const id of agentIds) {
      try { map.set(agentManager.getAgent(id).config.name, id); } catch { /* skip */ }
    }
    return map;
  }

  /**
   * No-owner → earliest-created agent fallback (2026-12-28 requirement).
   *
   * "Created" uses the persistent `agents.created_at`; `Agent.config.createdAt`
   * is reset whenever the runtime object is rebuilt, so it cannot decide who is
   * oldest. Tie-break: group membership `added_at`, then agent id. Guests and
   * already-deleted agents are not eligible recipients.
   */
  private pickEarliestCreatedGroupAgent(channel: string, roster: readonly ChannelRosterMember[]): string | null {
    const addedAtById = new Map<string, Date | string>();
    if (channel.startsWith('group:custom:')) {
      for (const m of this.storage?.groupChatRepo?.getByChannelKey(channel)?.members ?? []) {
        addedAtById.set(m.memberId, m.addedAt);
      }
    }
    const manager = this.orgService.getAgentManager();
    const candidates = [];
    for (const m of roster) {
      if (m.type !== 'agent' || m.role === 'guest') continue;
      try {
        if (!manager.getAgent(m.id)) continue;
      } catch {
        continue;
      }
      candidates.push({
        id: m.id,
        createdAt: this.storage?.agentRepo?.findById(m.id)?.createdAt ?? null,
        addedAt: addedAtById.get(m.id) ?? null,
      });
    }
    return pickEarliestCreatedAgent(candidates);
  }

  /**
   * D3：频道花名册（含**结构角色**）—— @ 解析与投递读结构的**唯一**取值点。
   *
   * - 自建群（`group:custom:<id>`）→ `group_chat_members.role`（owner/member/guest 结构承载）。
   * - 团队群（`group:<teamId>`）   → team 派生：`manager`=owner，其余 agent 成员=member；
   *   团队群里没有 guest（guest 不可进团队频道），故不需要成员表。
   *
   * 人类成员只用于「名字→成员」命中（可被 @ 但不产生 mailbox 投递）；guest 会被
   * `resolveMentions` 明确拒绝。「能不能被 @ / 能不能投」只看 role，不看 agent.type。
   */
  private buildChannelRoster(channel: string): ChannelRosterMember[] {
    if (channel.startsWith('group:custom:')) {
      const members: Array<{ memberId: string; memberType: 'human' | 'agent'; memberName: string; role: ChannelRosterMember['role'] }> =
        this.storage?.groupChatRepo?.listMembers(channel) ?? [];
      return members.map(m => ({ id: m.memberId, name: m.memberName, role: m.role, type: m.memberType }));
    }
    const team = this.orgService.getTeam(channel.replace(/^group:/, ''));
    if (!team) return [];
    const manager = this.orgService.getAgentManager();
    const roster: ChannelRosterMember[] = [];
    for (const id of team.memberAgentIds ?? []) {
      let name = id;
      try { name = manager.getAgent(id).config.name; } catch { /* 已删 agent 仍按 id 兜底 */ }
      roster.push({ id, name, role: id === team.managerId ? 'owner' : 'member', type: 'agent' });
    }
    return roster;
  }

  /**
   * Process a single agent's reply in a group chat broadcast.
   * Each agent decides independently whether to respond.
   * Replies are persisted and broadcast via WebSocket.
   * If the agent @mentions other agents, a chain reply is triggered (with storm prevention).
   */
  /**
   * DM 回复的唯一出口：把回合产出写回频道并广播。
   *
   * 为什么不在这里链式触发下一次回复：DM 自动回复链正是 2026-10
   * 「43 回合 / 35 分钟 / 103 条 DM」风暴的来源（互相主动 sendMessage 每跳把
   * depth 重置为 1，`DM_MAX_DEPTH` 单独挡不住）。投递统一到 mailbox 之后，
   * 对端若真需要再说一句，由它自己在频道里主动开口 —— 那是一次**有意的
   * 动作**，而不是被自动链推着说。这删掉了整个"回复风暴"的可能。
   */



  /** Persist the user message first (before LLM), returns session id for subsequent assistant persistence.
   *  When sessionId is provided, appends to that session; when null/undefined, creates a new session. */
  /**
   * Read the persisted DB→memory session binding for a chat session.
   * Best-effort: a missing or corrupt metadata blob simply yields `null`.
   */
  private readMemorySessionBinding(dbSessionId: string): string | null {
    try {
      const meta = this.storage?.chatSessionRepo.getSessionMetadata(dbSessionId);
      const value = meta?.['memorySessionId'];
      return typeof value === 'string' && value ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve one bubble's usage, including branch-copied snapshots stored in
   * (possibly blob-externalized) chat_messages.metadata. Shared by the
   * single-message cache-metrics read and the batched message-usages read.
   */
  private resolveMessageCacheMetrics(
    sessionId: string,
    messageId: string,
    repo: { forMessage?: (sid: string, mid: string) => SessionCacheMetrics },
  ): SessionCacheMetrics | null {
    if (typeof repo.forMessage !== 'function') return null;
    try {
      let metrics = repo.forMessage(sessionId, messageId);
      if (metrics.llmCalls === 0) {
        // Branch-copied assistant bubbles carry usageSnapshot in metadata.
        // getMessage hydrates blob-backed metadata; raw SQL in forMessage can't
        // see inside those pointers.
        try {
          const msg = this.storage?.chatSessionRepo.getMessage(sessionId, messageId) as { metadata?: unknown } | null;
          let meta = msg?.metadata;
          if (typeof meta === 'string') meta = JSON.parse(meta);
          if (meta && typeof meta === 'object') {
            const snap = inheritedUsageOf({ inheritedUsage: (meta as Record<string, unknown>)['usageSnapshot'] });
            if (snap) metrics = metricsFromInheritedUsage(sessionId, snap);
          }
        } catch { /* no snapshot → keep the empty reading */ }
      }
      return metrics;
    } catch {
      return null;
    }
  }

  /**
   * Best-effort provider/model label for old calls whose llm_request metadata
   * predates routeLabel recording. Uses the agent's currently resolved text
   * route; never used when the call itself recorded a route.
   */
  private sessionFallbackRoutes(sessionId: string): string[] {
    try {
      const session = this.storage?.chatSessionRepo.getSession(sessionId);
      if (!session?.agentId) return [];
      const agent = this.orgService.getAgentManager().getAgent(session.agentId) as unknown as {
        getTurnRouteLabel?: () => string;
      };
      const label = agent?.getTurnRouteLabel?.();
      return label ? [label] : [];
    } catch {
      return [];
    }
  }

  /**
   * Persist the DB→memory session binding so a restart can reattach to the RICH
   * memory session (tool calls + results) instead of rebuilding a thin context
   * from `chat_messages` (which stores user/assistant rows only). Read-merge-write
   * because `updateSessionMetadata` replaces the whole metadata blob.
   */
  private persistMemorySessionBinding(
    dbSessionId: string,
    memorySessionId: string | null | undefined,
  ): void {
    if (!this.storage) return;
    // Best-effort: a failed binding write must never break the chat turn.
    try {
      // NOTE: the caller must pass an EXPLICITLY resolved memory session id.
      // This used to read `agent.getCurrentSessionId()`, which reads the current
      // workspace — on an HTTP thread that is the ROOT workspace, so under
      // concurrency it persisted a stale/empty binding (or none at all) and a
      // later restart rebuilt a thin context instead of the rich one.
      if (!memorySessionId) return;
      const existing = this.storage.chatSessionRepo.getSessionMetadata(dbSessionId) ?? {};
      if (existing['memorySessionId'] === memorySessionId) return;
      this.storage.chatSessionRepo.updateSessionMetadata(dbSessionId, { ...existing, memorySessionId });
    } catch (err) {
      log.debug('Failed to persist memory-session binding', { dbSessionId, error: String(err) });
    }
  }

  /**
   * 把前端传来的 data URL 图片转成附件引用（字节落文件，行里只留 imageRefs）。
   *
   * 禁止再把 base64 写进消息行：实测单行最大 2.39 MB，`chat_messages.metadata`
   * 97% 的字节都是它。解析失败的条目原样保留 —— 宁可留一份大载荷，也不丢用户的图。
   */
  private imageMeta(images?: string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (!images?.length) return out;
    const store = this.storage?.attachmentStore;
    const refs: Array<Record<string, unknown>> = [];
    const keep: string[] = [];
    for (const img of images) {
      if (typeof img !== 'string' || !img) continue;
      if (img.startsWith('data:')) {
        const ref = store ? store.putDataUrl(img) : null;
        if (ref) refs.push(ref); else keep.push(img);
      } else {
        keep.push(img); // 已经是 URL / 本地路径，原样保留
      }
    }
    if (refs.length) out['imageRefs'] = refs;
    if (keep.length) out['images'] = keep;
    return out;
  }

  private async persistUserMessage(
    agentId: string,
    userMessage: string,
    senderId?: string,
    images?: string[],
    sessionId?: string | null,
    replyTo?: { id: string; sender: string; text: string } | null,
    extraMeta?: Record<string, unknown>,
    titleSource?: string,
    /** 客户端铸的用户消息 id —— 让它与已渲染的乐观气泡出生即同一行。 */
    messageId?: string,
  ): Promise<{ sessionId: string; messageId: string } | null> {
    if (!this.storage) return null;
    try {
      let session: { id: string; title: string | null } | undefined;
      if (sessionId) {
        session = await this.storage.chatSessionRepo.getSession(sessionId) ?? undefined;
      }
      if (!session) {
        session = await this.storage.chatSessionRepo.createSession(agentId, senderId);
      }
      const title = !session!.title ? deriveSessionTitle(titleSource, userMessage) : undefined;
      const meta: Record<string, unknown> = { ...(extraMeta ?? {}) };
      // base64 不再进库：字节落附件存储，行里只留 imageRefs。
      Object.assign(meta, this.imageMeta(images));
      if (replyTo) {
        meta.replyToId = replyTo.id;
        meta.replyToSender = replyTo.sender;
        // Keep a short preview for the quote chip; full body lives on the referenced message.
        meta.replyToText = replyTo.text.slice(0, 200);
      }
      const saved = await this.storage.chatSessionRepo.appendMessage(
        session!.id,
        agentId,
        'user',
        userMessage,
        0,
        Object.keys(meta).length > 0 ? meta : undefined,
        messageId,
      );
      if (title) await this.storage.chatSessionRepo.updateLastMessage(session!.id, title);
      return { sessionId: session!.id, messageId: saved.id };
    } catch (err) {
      log.warn('Failed to persist user message', { error: String(err) });
      return null;
    }
  }

  /** Persist the assistant reply after LLM completes (upsert while streaming). */
  private async persistAssistantMessage(
    sessionId: string | null,
    agentId: string,
    reply: string,
    tokensUsed = 0,
    metadata?: unknown,
    /** 客户端铸的 assistant 消息 id —— upsert 按它定位，不再猜「最新一条」。 */
    messageId?: string,
  ): Promise<void> {
    if (!this.storage || !sessionId) return;
    try {
      const meta = (metadata && typeof metadata === 'object')
        ? metadata as Record<string, unknown>
        : undefined;
      const useUpsert = !!(meta && (meta.isStreaming === true || meta.isStreaming === false || meta.streamId));
      const msg = useUpsert
        ? this.storage.chatSessionRepo.upsertStreamingAssistantMessage(
            sessionId,
            agentId,
            reply,
            tokensUsed,
            metadata,
            messageId,
          )
        : await this.storage.chatSessionRepo.appendMessage(
            sessionId,
            agentId,
            'assistant',
            reply,
            tokensUsed,
            metadata,
            messageId,
          );
      await this.storage.chatSessionRepo.updateLastMessage(sessionId);
      if (msg?.id) {
        this.ws.broadcastUnreadUpdate(`session:${sessionId}`, msg.id);
      }
    } catch (err) {
      log.warn('Failed to persist assistant message', { error: String(err) });
    }
  }

  /**
   * 【P3】装配「回合回复持久化」回调到某个 agent：当 worker 处理**重启后从 DB 恢复**的
   * 排队项（发起方 responsePromise 随 JSON 丢失，SSEHandler / api-server 请求线程已死、
   * 无人 persistAssistantMessage）时，由处理该消息的 worker 调用本回调把回复写回 DB 会话
   * （cs_*），否则前端刷新也拉不到回复。正常路径（发起方 promise 存活）由 SSEHandler /
   * api-server 非流式分支自行落库，回调在 core 侧由 `shouldPersistRecoveredReply` 判定不触发。
   */
  wireAssistantReplyPersister(agentId: string): void {
    try {
      const agent = this.orgService.getAgentManager().getAgent(agentId);
      agent.setAssistantReplyPersister(async ({ sessionId, agentId: aId, reply, tokensUsed }) => {
        await this.persistAssistantMessage(sessionId, aId, reply, tokensUsed);
      });
    } catch {
      /* agent not loaded */
    }
  }

  private triggerSecretaryWelcome(userId: string, userName: string, userRole: string): void {
    try {
      const mgr = this.orgService.getAgentManager();
      const secretaryInfo = this.orgService.findOrgSecretary();
      if (!secretaryInfo) return;
      const secretary = mgr.getAgent(secretaryInfo.id);
      const welcomeMsg = `[SYSTEM] A new team member just joined: "${userName}" (role: ${userRole}, id: ${userId}). They have completed their account setup. As their Secretary, proactively guide them through the system capabilities. Send them a welcome message using notify_user (target the new user by their id: ${userId}) explaining what they can do in Markus — projects, tasks, deliverables, team collaboration, and how to work with AI agents. Help them get started with their first steps.`;
      secretary.sendMessage(welcomeMsg, userId, {
        name: userName,
        role: userRole,
        isFirstConversation: true,
      }, { sourceType: 'human_chat', scenario: 'chat' });
    } catch (err) {
      log.warn('Failed to trigger secretary welcome for new user', { userId, error: String(err) });
    }
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const host = this.bindHost;
      this.server = createServer((req, res) => this.handleRequest(req, res));
      this.ws.attach(this.server);
      this.server.once('error', (err) => {
        reject(err);
      });
      this.server.listen(this.port, host, () => {
        this.currentHost = host;
        log.info(`API server listening on ${host}:${this.port} (HTTP + WebSocket)`);
        const address = this.server?.address();
        const actualPort = typeof address === 'object' && address ? address.port : this.port;
        const boundHost = this.getBoundHost();
        const connectHost = boundHost === '0.0.0.0' ? '127.0.0.1'
          : boundHost === '::' ? '[::1]'
          : boundHost.includes(':') ? `[${boundHost}]`
          : boundHost;
        setAgentToolGatewayEndpoint(`http://${connectHost}:${actualPort}`);
        resolve();
        // Warm the routing-candidates cache in the background so the first visit
        // to Settings → Model Routing hits the cache (no empty-then-filled UI).
        void this.warmRoutingCandidates();
      });
      this.tryInitConservator();
    });
  }

  stop(): void {
    // Same reasoning as applyBindHost(): http close() waits for every connection
    // to end, and an open /ws socket never ends on its own. Drop WS + force-close
    // sockets so shutdown does not hang.
    if (this.workUnitReconcileTimer) {
      clearInterval(this.workUnitReconcileTimer);
      this.workUnitReconcileTimer = undefined;
    }
    this.ws.detach();
    const live = this.server;
    if (!live) return;
    live.close();
    live.closeAllConnections();
  }

  /**
   * 启动存活安全网统一仲裁器（Conservator，守卫启动）。依赖（storage/taskService/orgService）
   * 就绪时才启动；否则静默跳过。安全默认：recover 只触发一次恢复心跳 / reconcile-idle
   * （让健康的 agent 自愈），不对 core 状态机做破坏性改动；指数退避 + 次数上限 + 收敛证明
   * 由 AgentConservator 内部保证（重构 1：dirty/stale/stall 收敛为单一仲裁组件）。
   */
  private tryInitConservator(): void {
    if (this._conservator) return;
    if (!this.storage || !this.taskService || !this.orgService) {
      log.info('Conservator deferred — deps not ready');
      return;
    }
    try {
      const agentManager = this.orgService.getAgentManager();
      const conservator = new AgentConservator({
        getTask: (id: string) => this.taskService!.getTask(id) as never,
        appendExecution: (entry) => {
          // O 域可观测：把「谁/何时/为何被兜底」写入执行流，供 /api/execution-logs 与前端追溯。
          const repo = this.storage?.executionStreamRepo;
          if (!repo) return;
          (repo.append as (d: Record<string, unknown>) => unknown)({
            sourceType: entry.sourceType,
            sourceId: entry.sourceId,
            agentId: entry.agentId,
            seq: Date.now(),
            type: entry.type,
            content: entry.content,
            metadata: entry.metadata ?? {},
          });
        },
        recover: async (v: ConservatorVerdict) => {
          // 兜底：按统一仲裁动作真正执行 —— reconcile-idle 直接清残留活动并回收 idle；
          // trigger-heartbeat 在 agent 私有 bus 上触发一次心跳让 agent 自愈。
          // （此前统一 emit 到 manager bus 的 heartbeat:trigger 事件，agent 监听的是
          //   各自私有 bus，事件从未到达目标 —— 导致脏 agent 永远无法恢复。）
          let recovered = false;
          try {
            if (v.action === 'reconcile-idle') {
              recovered = agentManager.reconcileAgentToIdle(v.agentId);
            } else if (v.action === 'trigger-heartbeat') {
              recovered = agentManager.triggerAgentHeartbeat(v.agentId);
            }
          } catch (err) {
            log.warn('Conservator recover failed', { agentId: v.agentId, action: v.action, error: String(err) });
          }
          log.info('Conservator recovering agent', {
            agentId: v.agentId,
            action: v.action,
            recovered,
            reason: v.reason,
          });
          this.ws?.broadcast?.({
            type: 'agent:dirty-recovered',
            payload: { agentId: v.agentId, recovery: v.action, recovered, reason: v.reason },
            timestamp: new Date().toISOString(),
          });
        },
        onNeedsHuman: (v) => {
          log.warn('Agent needs human review (Conservator)', { agentId: v.agentId, reason: v.reason, suggestions: v.suggestions });
          this.ws?.broadcast?.({
            type: 'agent:dirty-human-review',
            payload: { agentId: v.agentId, reason: v.reason, suggestions: v.suggestions },
            timestamp: new Date().toISOString(),
          });
        },
      });
      this._conservator = conservator;
      // 30s 轮询一次；scan 内部已按 feature flag + 指数退避 + 次数上限组装，非脏态无副作用。
      conservator.start(() => {
        const agents = agentManager.listAgents() as unknown as ConservatorAgentView[];
        return agents.map((a) => ({
          agentId: String((a as any).id ?? a.agentId),
          status: String((a as any).status ?? a.status),
          currentActivity: (a as any).currentActivity,
          activeTaskIds: (a as any).activeTaskIds,
          lastHeartbeat: (a as any).lastHeartbeat,
          lastProgressAt: (a as any).lastProgressAt,
          lastError: (a as any).lastError,
          lastErrorAt: (a as any).lastErrorAt,
          currentTaskId: (a as any).currentTaskId,
          tokensUsedToday: (a as any).tokensUsedToday,
        }));
      }, 30_000);
      log.info('Agent Conservator started');
    } catch (err) {
      log.warn('Failed to init Conservator', { error: String(err) });
    }
  }

  /** Which interface the live listener is on (may differ from config until applied). */
  private currentHost?: string;

  /**
   * Move the live listener to the configured interface without a full restart.
   * Existing connections (HTTP keep-alive and WebSocket) are dropped, which is the
   * honest outcome of changing the address; clients reconnect to the same port.
   */
  async applyBindHost(): Promise<{ host: string; port: number; changed: boolean; previous?: string }> {
    const target = this.bindHost;
    const previous = this.currentHost;
    if (previous === target) return { host: target, port: this.port, changed: false };
    const live = this.server;
    if (!live) throw new Error('API server is not running');

    // 1. Drop the WebSocket layer + every open WS client first. An upgraded /ws
    //    socket never ends on its own, and `http.Server.close()` waits for *all*
    //    connections before firing its callback — without this the close below
    //    hangs until every browser tab navigates away (observed as "switch takes
    //    forever, then fails").
    this.ws.detach();

    // 2. Close the HTTP listener. `close()` stops accepting new connections
    //    immediately but only resolves once existing ones end; force the lingering
    //    keep-alive sockets down so it resolves now instead of waiting on them.
    await new Promise<void>((resolve, reject) => {
      live.close(err => (err ? reject(err) : resolve()));
      live.closeAllConnections();
    });

    // 3. Rebind the same port on the new interface. If the target address can't
    //    be bound (e.g. not assigned to this machine), roll back to the previous
    //    one so the API never ends up dead.
    const next = createServer((req, res) => this.handleRequest(req, res));
    try {
      await new Promise<void>((resolve, reject) => {
        next.once('error', reject);
        next.listen(this.port, target, () => resolve());
      });
    } catch (err) {
      log.error(`Failed to bind ${target}:${this.port}; restoring ${previous ?? '127.0.0.1'}`, { error: String(err) });
      const fallbackHost = previous ?? '127.0.0.1';
      const restore = createServer((req, res) => this.handleRequest(req, res));
      await new Promise<void>((resolve, reject) => {
        restore.once('error', reject);
        restore.listen(this.port, fallbackHost, () => resolve());
      });
      this.server = restore;
      this.ws.attach(restore);
      this.currentHost = fallbackHost;
      throw err;
    }

    this.server = next;
    this.ws.attach(next);
    this.currentHost = target;
    log.info(`API server rebound ${previous ?? 'unknown'} -> ${target}:${this.port}`);
    return { host: target, port: this.port, changed: true, previous };
  }

  getWSBroadcaster(): WSBroadcaster {
    return this.ws;
  }

  /**
   * The interface the API is actually listening on right now (falls back to the
   * configured one before start). The web UI uses this to tell the user their
   * instance is reachable from the local network.
   */
  getBoundHost(): string {
    return this.currentHost ?? this.bindHost;
  }

  /** True when the listener accepts connections from other machines. */
  isLANExposed(): boolean {
    const host = this.getBoundHost().trim();
    return host !== '127.0.0.1' && host !== '::1' && host !== 'localhost';
  }

  /**
   * Interface the HTTP server binds to. LAN-accessible by default so teammates
   * can reach this instance without extra setup; authentication is still
   * enforced for every non-loopback caller (see getAuthUser). Set MARKUS_HOST
   * (or Settings → Network → Access scope) to 127.0.0.1 to keep it local-only.
   */
  private get bindHost(): string {
    const fromEnv = process.env['MARKUS_HOST']?.trim();
    if (fromEnv) return fromEnv;
    try {
      const cfg = loadConfig(this.markusConfigPath) as { server?: { host?: string } };
      const fromConfig = cfg.server?.host?.trim();
      if (fromConfig) return fromConfig;
    } catch {
      /* fall through to the default */
    }
    return DEFAULT_BIND_HOST;
  }

  /** Origins allowed to call this API from a browser. */
  private isAllowedOrigin(origin: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const hostname = parsed.hostname;
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
    if (hostname === '0.0.0.0') return true;
    const extra = (process.env['MARKUS_ALLOWED_ORIGINS'] ?? '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean);
    return extra.includes(origin);
  }

  /**
   * Agent-facing tool gateway. Authentication is a process-local, short-lived
   * capability token bound to an agent+session (never the human session
   * cookie). Source address is not an authorization boundary: any process that
   * has the endpoint and a valid token may call the CLI, including another
   * agent runtime. The server bind address controls network reachability.
   */
  private async handleAgentToolGateway(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
  ): Promise<void> {
    const authz = req.headers['authorization'];
    const token = typeof authz === 'string' && authz.startsWith('Bearer ')
      ? authz.slice(7).trim()
      : undefined;
    const record = resolveAgentToolToken(token);
    if (!record) {
      this.json(res, 401, { error: 'Invalid or expired agent tool token' });
      return;
    }
    let agent;
    try {
      agent = this.orgService.getAgentManager().getAgent(record.agentId);
    } catch {
      this.json(res, 404, { error: 'Agent not found for this token' });
      return;
    }
    const method = req.method ?? 'GET';
    try {
      if (path === '/api/agent-tools/list' && method === 'GET') {
        const query = (url.searchParams.get('query') ?? '').toLowerCase().trim();
        const namesOnly = url.searchParams.get('namesOnly') === '1' || url.searchParams.get('namesOnly') === 'true';
        let catalog = agent.getGatewayToolCatalog(record.sessionId);
        if (query) {
          catalog = catalog.filter((t) => {
            const hay = `${t.name}\n${t.description}`.toLowerCase();
            return hay.includes(query);
          });
        }
        const tools = catalog.map((t) => (
          namesOnly
            ? { name: t.name }
            : { name: t.name, description: String(t.description).split(/\r?\n/)[0]!.trim().slice(0, 240) }
        ));
        this.json(res, 200, { tools, count: tools.length });
        return;
      }
      if (path === '/api/agent-tools/describe' && method === 'GET') {
        const name = url.searchParams.get('name') ?? '';
        const found = agent.getGatewayToolCatalog(record.sessionId).find((t) => t.name === name);
        if (!found) {
          this.json(res, 404, { error: `Tool '${name}' is not available through the agent tool gateway` });
          return;
        }
        this.json(res, 200, { name: found.name, description: found.description, inputSchema: found.inputSchema });
        return;
      }
      if (path === '/api/agent-tools/call' && method === 'POST') {
        // Route-level pre-read already parsed the body; a second readBody must
        // not re-apply the 64 KB webhook cap (cached BODY_TOO_LARGE would
        // reject a perfectly valid >64 KB tool call).
        const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
        const name = typeof body['name'] === 'string' ? body['name'] : '';
        const args = body['args'];
        if (!name) {
          this.json(res, 400, { error: 'name is required' });
          return;
        }
        if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
          this.json(res, 400, { error: 'args must be a JSON object' });
          return;
        }
        const started = Date.now();
        const text = await agent.invokeGatewayTool(name, (args ?? {}) as Record<string, unknown>, record.sessionId);
        const ok = !isToolErrorResult(text);
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* plain text tool result */ }
        this.json(res, 200, {
          ok,
          result: parsed,
          ...(ok ? {} : { error: 'tool returned an error; see result.error' }),
          durationMs: Date.now() - started,
        });
        return;
      }
      if (path === '/api/agent-tools/skill' && method === 'POST') {
        const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
        const mode = typeof body['mode'] === 'string' ? body['mode'] : '';
        if (!['list_skills', 'search_registry', 'install', 'import', 'activate'].includes(mode)) {
          this.json(res, 400, { error: 'unsupported skill mode' });
          return;
        }
        const text = await agent.invokeGatewaySkill(body, record.sessionId);
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* plain text */ }
        this.json(res, 200, { ok: true, result: parsed });
        return;
      }
      this.json(res, 404, { error: 'Unknown agent-tools route' });
    } catch (err) {
      log.warn('Agent tool gateway request failed', { path, error: String(err) });
      this.json(res, 500, { error: 'Agent tool gateway request failed' });
    }
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    // CORS: only echo back origins we actually trust. `*` combined with any
    // unauthenticated route let a visited web page drive this API.
    const requestOrigin = typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined;
    if (requestOrigin && this.isAllowedOrigin(requestOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }

    if (req.method === 'OPTIONS') {
      if (requestOrigin && !this.isAllowedOrigin(requestOrigin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // BUG-005: Validate Content-Type for POST/PUT/PATCH before routing (before auth)
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      const isJson = contentType.includes('application/json');
      const isMultipart = contentType.includes('multipart/form-data');
      if (!isJson && !isMultipart) {
        this.json(res, 415, { error: 'Content-Type must be application/json or multipart/form-data' });
        return;
      }
    }

    const url = new URL(req.url ?? '/', `http://localhost:${this.port}`);
    const path = url.pathname;

    // Tunnel ownership probe (T7): a tiny token echo reachable through the user's
    // tunnel. Its path is dynamic (it changes on re-register), so it is matched
    // by the injected handler rather than the static route table.
    if (this.remoteVerifyHandler) {
      try {
        if (this.remoteVerifyHandler(req, res)) return;
      } catch (err) {
        log.warn('remote verify handler threw', { error: String(err) });
      }
    }

    this.route(req, res, path, url).catch(error => {
      const msg = error instanceof Error ? error.message : String(error);
      log.error('Request handler error', { error: msg, path });
      if (res.headersSent) {
        // SSE or chunked stream already started — send an error event and close gracefully
        try {
          res.write(`data: ${JSON.stringify({ type: 'error', message: msg })}\n\n`);
        } catch {
          /* ignore if write also fails */
        }
        res.end();
      } else {
        if (msg.startsWith('CONTENT_TYPE_ERROR:')) {
          this.json(res, 415, { error: 'Content-Type must be application/json' });
        } else if (msg.startsWith('BODY_TOO_LARGE:')) {
          this.json(res, 413, { error: 'Request body too large' });
        } else if (msg.startsWith('BODY_PARSE_ERROR:')) {
          this.json(res, 400, { error: 'Invalid request body' });
        } else {
          this.json(res, 500, { error: 'Internal server error' });
        }
      }
    });
  }

  private async route(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL
  ): Promise<void> {
    // BUG-003: Pre-read and validate body for POST/PUT/PATCH/DELETE at route level.
    // This ensures body validation happens before any route-specific logic,
    // so invalid bodies (null/array) are caught even for routes without readBody.
    // Also avoids losing the body when later `await handle*Routes(...)` yields
    // before a route-local readBody attaches listeners (common in tests).
    // Skip for multipart/form-data (image uploads handle body parsing themselves).
    // Skip DELETE with no/empty body (many DELETE routes are body-less).
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
      || (req.method === 'DELETE' && Number(req.headers['content-length'] ?? 0) > 0)) {
      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      if (!ct.includes('multipart/form-data')) {
        await this.readBody(req, { maxBytes: maxBodyBytesForPath(path) });
      }
    }

    // ── Agent tool gateway (per-agent capability token, local shell only) ───
    // This is deliberately NOT the human session cookie path. It validates the
    // short-lived token minted by shell_execute, then routes through the same
    // Agent.executeTool implementation used by native model tool calls.
    if (path.startsWith('/api/agent-tools/')) {
      await this.handleAgentToolGateway(req, res, path, url);
      return;
    }

    // ── Deny-by-default authentication gate ─────────────────────────────────
    // Every /api route requires a valid session unless it is explicitly public.
    // This is the load-bearing check: a new route cannot end up unauthenticated
    // just because its handler forgot to call requireAuth.
    if (path.startsWith('/api/') && !isPublicApiPath(path)) {
      const sessionUser = await this.requireAuth(req, res);
      if (!sessionUser) return;
      const requiredRole = requiredApiRole(path, req.method ?? 'GET');
      if (!roleSatisfies(sessionUser.role, requiredRole)) {
        log.warn('Authorization denied', {
          userId: sessionUser.userId,
          role: sessionUser.role,
          requiredRole,
          method: req.method,
          path,
        });
        this.json(res, 403, { error: `Requires ${requiredRole} role`, requiredRole });
        return;
      }
    }

    // ── Auth endpoints (no auth required) ──────────────────────────────────

    // Hub connect handshake — the poll that carries a *finished* Hub login back
    // into the browser that started it. It runs from the login screen, so it
    // must answer without a local session: it is how a session is obtained.
    // The credential is the random `cs_…` connect session id minted for this one
    // sign-in attempt, never the local cookie.
    //
    // Regression (ba26c98c, 2026-11-09): this lived at
    // `/api/hub/auth/connect-status`, under the prefix that means "authenticated
    // Hub data proxy". The deny-by-default gate then 401'd every poll from a
    // signed-out page — the Hub popup reported success, the page never learned
    // about it, and no error surfaced (the client reads the timeout as a user
    // cancellation). Hence: handshakes belong under /api/auth, and this route
    // never borrows the locally stored Hub token.
    if (path === '/api/auth/hub-connect-status' && req.method === 'GET') {
      const session = url.searchParams.get('session') ?? '';
      if (!session) {
        this.json(res, 400, { error: 'session is required' });
        return;
      }
      try {
        const hubRes = await this.hubFetch(
          `${this.hubUrl}/api/auth/connect-status?session=${encodeURIComponent(session)}`,
          { headers: { Accept: 'application/json' } },
        );
        const data = await hubRes.json().catch(() => ({}));
        this.json(res, hubRes.status, data);
      } catch (err) {
        this.json(res, 502, { error: `Hub request failed: ${String(err)}` });
      }
      return;
    }

    // System initialization status — tells frontend whether to show Login or InitialSetup
    if (path === '/api/auth/status' && req.method === 'GET') {
      if (!this.storage || !this.authEnabled) {
        this.json(res, 200, { initialized: true, hasOwner: true, hasMultipleUsers: false });
        return;
      }
      const allUsers = await this.storage.userRepo.listByOrg('default');
      const realUsers = allUsers.filter((u: any) =>
        (u.passwordHash || u.hubUserId) && u.email !== 'admin@markus.local'
      );
      const hasOwner = realUsers.some((u: any) => u.role === 'owner');
      const hasMultipleUsers = realUsers.length > 1;
      this.json(res, 200, {
        initialized: realUsers.length > 0,
        hasOwner,
        hasMultipleUsers,
      });
      return;
    }

    // First-time system initialization — creates admin user (only works when no real users exist)
    if (path === '/api/auth/init' && req.method === 'POST') {
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      // Only allow when system is not yet initialized
      const allUsers = await this.storage.userRepo.listByOrg('default');
      const hasRealUsers = allUsers.some((u: any) => u.passwordHash && u.email !== 'admin@markus.local');
      if (hasRealUsers) {
        this.json(res, 403, { error: 'System already initialized' });
        return;
      }
      const body = await this.readBody(req);
      const name = ((body['name'] as string) ?? '').trim();
      const email = ((body['email'] as string) ?? '').trim().toLowerCase();
      const password = (body['password'] as string) ?? '';
      if (!name || !email || !password) {
        this.json(res, 400, { error: 'name, email and password are required' });
        return;
      }
      if (password.length < 6) {
        this.json(res, 400, { error: 'Password must be at least 6 characters' });
        return;
      }
      const hash = await hashPassword(password);
      // Check if there's an unclaimed placeholder admin to adopt
      const placeholder = allUsers.find((u: any) => u.role === 'owner' && u.email === 'admin@markus.local');
      let userId: string;
      if (placeholder) {
        userId = placeholder.id as string;
        this.storage.userRepo.updateProfile(userId, { name, email });
        await this.storage.userRepo.updatePassword(userId, hash);
      } else {
        userId = genUserId();
        await this.storage.userRepo.upsert({
          id: userId, orgId: 'default', name, email, role: 'owner', passwordHash: hash,
        });
      }
      // Sync in-memory identity so agents see the real name immediately
      // (DB was already updated above — this only touches the in-memory map)
      this.orgService.syncHumanIdentity(userId, 'default', name, 'owner', email);
      // A real owner now exists — the bootstrap password is no longer valid.
      clearInitialAdminPassword();
      await this.storage.userRepo.updateLastLogin(userId);
      await this.issueSessionCookie(res, { userId, orgId: 'default', role: 'owner' });
      this.json(res, 200, {
        user: { id: userId, name, email, role: 'owner', orgId: 'default' },
        needsOnboarding: true,
      });
      return;
    }

    if (path === '/api/auth/login' && req.method === 'POST') {
      const body = await this.readBody(req);
      const email = ((body['email'] as string) ?? '').trim().toLowerCase();
      const password = (body['password'] as string) ?? '';

      if (!this.authEnabled) {
        this.json(res, 200, { user: { id: 'anonymous', name: 'Admin', role: 'owner' } });
        return;
      }

      let userRow = this.storage ? await this.storage.userRepo.findByEmail(email) : null;

      // First-time login: if the email isn't found, check if there's an unclaimed
      // admin user (still using the placeholder email). If the password matches,
      // adopt that admin user with the provided email + a non-placeholder name.
      if (!userRow && this.storage) {
        const allUsers = await this.storage.userRepo.listByOrg('default');
        const unclaimedOwner = allUsers.find((u: any) =>
          u.role === 'owner' && !u.lastLoginAt && u.email === 'admin@markus.local'
        );
        if (unclaimedOwner && unclaimedOwner.passwordHash) {
          const ownerPasswordValid = await verifyPassword(password, unclaimedOwner.passwordHash);
          if (ownerPasswordValid) {
            const placeholderName = !unclaimedOwner.name || /^admin$/i.test(unclaimedOwner.name);
            const adoptedName = placeholderName
              ? (email.split('@')[0] || 'User')
              : unclaimedOwner.name;
            this.storage.userRepo.updateProfile(unclaimedOwner.id, {
              email,
              ...(placeholderName ? { name: adoptedName } : {}),
            });
            this.orgService.syncHumanIdentity(
              unclaimedOwner.id,
              'default',
              adoptedName,
              'owner',
              email,
            );
            // Placeholder claimed — the bootstrap password is no longer valid.
            clearInitialAdminPassword();
            userRow = { ...unclaimedOwner, email, name: adoptedName } as typeof userRow;
          }
        }
      }

      if (!userRow || !userRow.passwordHash) {
        this.json(res, 401, { error: 'Invalid email or password' });
        return;
      }
      const valid = await verifyPassword(password, userRow.passwordHash);
      if (!valid) {
        this.json(res, 401, { error: 'Invalid email or password' });
        return;
      }
      const isFirstLogin = !userRow.lastLoginAt;
      await this.storage!.userRepo.updateLastLogin(userRow.id);
      await this.issueSessionCookie(res, { userId: userRow.id, orgId: userRow.orgId, role: userRow.role });
      this.json(res, 200, {
        user: {
          id: userRow.id,
          name: userRow.name,
          email: userRow.email,
          role: userRow.role,
          orgId: userRow.orgId,
          avatarUrl: userRow.avatarUrl ?? undefined,
          preferences: userRow.preferences ?? undefined,
        },
        needsOnboarding: isFirstLogin,
      });
      return;
    }

    // Hub OAuth login — authenticate via Markus Hub token, auto-create local user
    if (path === '/api/auth/hub-login' && req.method === 'POST') {
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const body = await this.readBody(req);
      const hubToken = body['hubToken'] as string;
      const hubUser = body['hubUser'] as { id: string; username: string; email?: string; displayName?: string; avatarUrl?: string } | undefined;
      if (!hubToken || !hubUser?.id) {
        this.json(res, 400, { error: 'hubToken and hubUser are required' });
        return;
      }

      // Verify Hub token against Hub API and use the response as authoritative source.
      // SECURITY (P0-4 / T6): verification failure MUST reject — never trust the
      // client-supplied hubUser. Otherwise a LAN device could submit another
      // user's identity & be logged in as them.
      let verifiedUser: { id: string; username?: string; email?: string; displayName?: string; avatarUrl?: string } | null = null;
      try {
        const verifyRes = await this.hubFetch(`${this.hubUrl}/api/auth/me`, {
          headers: { 'Authorization': `Bearer ${hubToken}` },
        });
        if (verifyRes.ok) {
          const verifyData = await verifyRes.json() as { user?: { id: string; username?: string; email?: string; displayName?: string; avatarUrl?: string } };
          if (verifyData.user && verifyData.user.id === hubUser.id) {
            verifiedUser = verifyData.user;
          } else {
            log.warn('Hub token user mismatch', { expected: hubUser.id, got: verifyData.user?.id });
          }
        } else {
          log.warn('Hub /api/auth/me returned non-OK', { status: verifyRes.status, hubUrl: this.hubUrl });
        }
      } catch (e) {
        log.warn('Hub token verification failed', { error: (e as Error).message, hubUrl: this.hubUrl });
      }
      if (!verifiedUser) {
        this.json(res, 401, { error: 'Hub token verification failed. Please sign in to Markus Hub again.', code: 'HUB_VERIFY_FAILED' });
        return;
      }

      // Prefer authoritative Hub /api/auth/me data, fall back to client-supplied hubUser
      const rawEmail = (verifiedUser.email ?? hubUser.email ?? '').trim().toLowerCase();
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
      const name = verifiedUser.displayName || verifiedUser.username || hubUser.displayName || hubUser.username || (email && email.split('@')[0]) || 'User';
      const avatarUrl = verifiedUser.avatarUrl ?? hubUser.avatarUrl ?? null;

      // Look up existing local user: first by hub_user_id, then by email
      let userRow = this.storage.userRepo.findByHubUserId(hubUser.id);
      let isFirstLogin = false;

      if (!userRow && email) {
        userRow = this.storage.userRepo.findByEmail(email);
        if (userRow) {
          // Existing user found by email — bind Hub ID & username
          this.storage.userRepo.updateHubUserId(userRow.id, hubUser.id, hubUser.username);
          if (avatarUrl && !userRow.avatarUrl) {
            this.storage.userRepo.updateAvatarUrl(userRow.id, avatarUrl);
          }
        }
      }

      if (!userRow) {
        // Check if there's an unclaimed placeholder admin to adopt
        const allUsers = await this.storage.userRepo.listByOrg('default');
        const placeholder = allUsers.find((u: any) => u.role === 'owner' && u.email === 'admin@markus.local');
        const hasRealOwner = allUsers.some((u: any) =>
          u.role === 'owner' && (u.passwordHash || u.hubUserId) && u.email !== 'admin@markus.local'
        );

        if (placeholder && !hasRealOwner) {
          // Adopt placeholder admin
          this.storage.userRepo.updateProfile(placeholder.id, { name, email: email || undefined, avatarUrl });
          this.storage.userRepo.updateHubUserId(placeholder.id, hubUser.id, hubUser.username);
          userRow = this.storage.userRepo.findById(placeholder.id);
          isFirstLogin = true;
        } else if (!hasRealOwner) {
          // Create new owner
          const userId = genUserId();
          this.storage.userRepo.create({
            id: userId, orgId: 'default', name, email: email || undefined,
            role: 'owner', hubUserId: hubUser.id, avatarUrl: avatarUrl ?? undefined,
          });
          this.storage.userRepo.updateHubUserId(userId, hubUser.id, hubUser.username);
          userRow = this.storage.userRepo.findById(userId);
          isFirstLogin = true;
        } else {
          // There's already an owner — try to adopt if single-user instance.
          const realOwners = allUsers.filter((u: any) =>
            u.role === 'owner' && (u.passwordHash || u.hubUserId) && u.email !== 'admin@markus.local'
          );
          if (realOwners.length === 1 && !realOwners[0].hubUserId) {
            // Single-user instance with one owner that has no Hub binding — adopt them
            const existingOwner = realOwners[0];
            this.storage.userRepo.updateProfile(existingOwner.id, { name: existingOwner.name, email: email || existingOwner.email, avatarUrl: avatarUrl ?? existingOwner.avatarUrl });
            this.storage.userRepo.updateHubUserId(existingOwner.id, hubUser.id, hubUser.username);
            userRow = this.storage.userRepo.findById(existingOwner.id);
            log.info('Hub login: adopted existing owner', { ownerId: existingOwner.id, hubUserId: hubUser.id });
          } else if (this.licenseService?.canUse('multi_user') ?? false) {
            // 需求 9：允许不同 Hub 用户登录同一实例（受 Enterprise multi_user 许可控制）。
            // 第二个不同 Hub 用户注册为 member 角色本地用户，拥有独立 per-user hub token。
            const userId = genUserId();
            this.storage.userRepo.create({
              id: userId, orgId: 'default', name, email: email || undefined,
              role: 'member', hubUserId: hubUser.id, avatarUrl: avatarUrl ?? undefined,
            });
            this.storage.userRepo.updateHubUserId(userId, hubUser.id, hubUser.username);
            userRow = this.storage.userRepo.findById(userId);
            isFirstLogin = true;
            log.info('Hub login: created member user for additional Hub user', { userId, hubUserId: hubUser.id });
          } else {
            // No multi_user license — reject explicitly instead of silently
            // inheriting the owner's identity (需求 9 / T6 root cause).
            this.json(res, 403, {
              error: 'This instance already has an owner. Multi-user requires Enterprise license.',
              code: 'MULTI_USER_REQUIRED',
            });
            return;
          }
        }
      }

      if (!userRow) {
        this.json(res, 500, { error: 'Failed to create user' });
        return;
      }

      // Sync all Hub profile fields on every login
      const hubUsername = verifiedUser.username || hubUser.username;
      if (hubUsername) {
        this.storage.userRepo.updateHubUserId(userRow.id, hubUser.id, hubUsername);
      }
      const profileUpdates: { name?: string; email?: string; avatarUrl?: string | null } = {};
      if (name && name !== userRow.name) profileUpdates.name = name;
      if (email && email !== userRow.email) profileUpdates.email = email;
      if (avatarUrl && avatarUrl !== userRow.avatarUrl) profileUpdates.avatarUrl = avatarUrl;
      if (Object.keys(profileUpdates).length > 0) {
        this.storage.userRepo.updateProfile(userRow.id, profileUpdates);
        userRow = this.storage.userRepo.findById(userRow.id);
      }

      // Sync in-memory identity
      this.orgService.syncHumanIdentity(userRow!.id, 'default', userRow!.name, userRow!.role, userRow!.email ?? undefined);

      // Persist Hub token per-user (SECURITY 需求 9): each account keeps its
      // own Hub session — the instance no longer has a single shared token
      // that any LAN browser can inherit. The owner additionally mirrors to
      // the legacy global file so license/telemetry/MCP server reads still work.
      try {
        this.storage.userRepo.setHubToken(userRow.id, hubToken);
        if (userRow.role === 'owner') {
          const tokenPath = join(homedir(), '.markus', 'hub-token');
          mkdirSync(dirname(tokenPath), { recursive: true });
          writeFileSync(tokenPath, hubToken, 'utf-8');
        }
      } catch { /* non-critical */ }

      // Local onboarding may have stored a preferred org name before Hub connect.
      // Apply it to the user's Hub org once a session exists.
      try {
        await this.applyPreferredOrgNameToHub(hubToken);
      } catch (err) {
        log.warn('Failed to sync preferred org name to Hub', { error: (err as Error).message });
      }

      // C10-D：对齐 hub 身份。放在改名之后：改名会动 hub org，slug 不会，但两者
      // 读的都是 /api/orgs/mine，保持同一个会话内的先后顺序才不会对到半个状态。
      try {
        await this.syncHubOrgIdentity(hubToken);
      } catch (err) {
        log.warn('Failed to sync hub org identity', { error: (err as Error).message });
      }

      // Await OpenRouter + recommended routing before returning so the client
      // does not enter onboarding / chat with an empty Markus Cloud provider.
      let cloudAiReady = false;
      let cloudAiError: string | undefined;
      try {
        const sync = await this.syncOpenRouterCredentialsFromHub({ force: true });
        if (sync.ok) {
          cloudAiReady = true;
          await this.applyHubRecommendationsAfterConnect(sync.modelsUrl, { force: false }).catch((err) => {
            log.warn('hub-login: apply recommendations failed', { error: (err as Error).message });
          });
        } else {
          cloudAiError = sync.error ?? 'OpenRouter sync failed';
          log.warn('hub-login: OpenRouter sync failed', { error: cloudAiError });
        }
      } catch (err) {
        cloudAiError = err instanceof Error ? err.message : String(err);
        log.warn('hub-login: OpenRouter sync threw', { error: cloudAiError });
      }

      const finalUser = userRow!;
      await this.storage.userRepo.updateLastLogin(finalUser.id);
      await this.issueSessionCookie(res, { userId: finalUser.id, orgId: 'default', role: finalUser.role });
      this.json(res, 200, {
        user: {
          id: finalUser.id,
          name: finalUser.name,
          email: finalUser.email,
          role: finalUser.role,
          orgId: finalUser.orgId,
          avatarUrl: finalUser.avatarUrl ?? undefined,
          preferences: finalUser.preferences ?? undefined,
        },
        needsOnboarding: isFirstLogin,
        cloudAiReady,
        ...(cloudAiError ? { cloudAiError } : {}),
      });
      return;
    }

    if (path === '/api/auth/logout' && req.method === 'POST') {
      res.setHeader('Set-Cookie', 'markus_token=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      this.json(res, 200, { ok: true });
      return;
    }

    if (path === '/api/auth/me' && req.method === 'GET') {
      const authUser = await this.getAuthUser(req, res);
      if (!authUser) {
        this.json(res, 401, { error: 'Unauthorized', code: 'AUTH_REQUIRED' });
        return;
      }
      if (!this.authEnabled) {
        this.json(res, 200, {
          user: { id: 'anonymous', name: 'Admin', role: 'owner', orgId: 'default' },
        });
        return;
      }
      const userRow = this.storage ? await this.storage.userRepo.findById(authUser.userId) : null;
      if (!userRow) {
        this.json(res, 401, { error: 'User not found' });
        return;
      }
      this.json(res, 200, {
        user: {
          id: userRow.id,
          name: userRow.name,
          email: userRow.email,
          role: userRow.role,
          orgId: userRow.orgId,
          avatarUrl: userRow.avatarUrl ?? undefined,
          preferences: userRow.preferences ?? undefined,
        },
      });
      return;
    }

    if (path === '/api/auth/me/preferences' && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const prefs: Record<string, unknown> = {};
      if (typeof body['locale'] === 'string') prefs.locale = body['locale'];
      if (typeof body['timezone'] === 'string') prefs.timezone = body['timezone'];
      if (typeof body['guideHidden'] === 'boolean') prefs.guideHidden = body['guideHidden'];
      if (Object.keys(prefs).length === 0) {
        this.json(res, 400, { error: 'No supported preference fields provided' });
        return;
      }
      this.orgService.updateHumanPreferences(authUser.userId, prefs);
      // Owner preferences double as the default locale/timezone for autonomous agent runs.
      const identity = this.orgService.resolveHumanIdentity(authUser.userId);
      if (identity?.role === 'owner') {
        try {
          this.orgService.getAgentManager().setRuntimeViewerContext({ locale: identity.locale, timezone: identity.timezone });
        } catch { /* agent manager not ready */ }
      }
      // 回传合并后的偏好（含本次写入的 guideHidden 等扩展字段），避免前端丢字段。
      const savedPrefs = {
        ...(identity ? { locale: identity.locale, timezone: identity.timezone } : {}),
        ...prefs,
      };
      this.json(res, 200, { ok: true, preferences: savedPrefs });
      return;
    }

    if (path === '/api/auth/change-password' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const body = await this.readBody(req);
      const currentPassword = (body['currentPassword'] as string) ?? '';
      const newPassword = (body['newPassword'] as string) ?? '';
      if (!newPassword || newPassword.length < 6) {
        this.json(res, 400, { error: 'New password must be at least 6 characters' });
        return;
      }
      const userRow = await this.storage.userRepo.findById(authUser.userId);
      if (!userRow) {
        this.json(res, 404, { error: 'User not found' });
        return;
      }
      // If they already have a password, verify current one (skip for first-time setup where hash is null/empty)
      if (userRow.passwordHash && currentPassword) {
        const valid = await verifyPassword(currentPassword, userRow.passwordHash);
        if (!valid) {
          this.json(res, 401, { error: 'Current password is incorrect' });
          return;
        }
      }
      const newHash = await hashPassword(newPassword);
      await this.storage.userRepo.updatePassword(authUser.userId, newHash);
      // Re-issue token so session stays valid
      await this.issueSessionCookie(res, { userId: userRow.id, orgId: userRow.orgId, role: userRow.role });
      this.json(res, 200, { ok: true });
      return;
    }

    if (path === '/api/auth/setup' && req.method === 'POST') {
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const body = await this.readBody(req);
      const token = (body['token'] as string) ?? '';
      const password = (body['password'] as string) ?? '';
      if (!token || !password) {
        this.json(res, 400, { error: 'Token and password are required' });
        return;
      }
      if (password.length < 6) {
        this.json(res, 400, { error: 'Password must be at least 6 characters' });
        return;
      }
      const userRow = this.storage.userRepo.findByInviteToken(token);
      if (!userRow) {
        this.json(res, 400, { error: 'Invalid or expired invite link' });
        return;
      }
      if (userRow.inviteExpiresAt && new Date(userRow.inviteExpiresAt) < new Date()) {
        this.json(res, 400, { error: 'Invite link has expired' });
        return;
      }
      const hash = await hashPassword(password);
      await this.storage.userRepo.updatePassword(userRow.id as string, hash);
      this.storage.userRepo.clearInviteToken(userRow.id as string);
      await this.storage.userRepo.updateLastLogin(userRow.id as string);
      await this.issueSessionCookie(res, { userId: userRow.id as string, orgId: userRow.orgId as string, role: userRow.role as string });

      this.json(res, 200, { ok: true, email: userRow.email });
      return;
    }

    if (path === '/api/auth/invite-info' && req.method === 'GET') {
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const token = url.searchParams.get('token') ?? '';
      if (!token) {
        this.json(res, 400, { error: 'Token is required' });
        return;
      }
      const userRow = this.storage.userRepo.findByInviteToken(token);
      if (!userRow) {
        this.json(res, 400, { error: 'Invalid or expired invite link' });
        return;
      }
      if (userRow.inviteExpiresAt && new Date(userRow.inviteExpiresAt) < new Date()) {
        this.json(res, 400, { error: 'Invite link has expired' });
        return;
      }
      this.json(res, 200, { name: userRow.name, email: userRow.email });
      return;
    }

    if (path === '/api/auth/profile' && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const body = await this.readBody(req);
      const name = (body['name'] as string)?.trim();
      const email = (body['email'] as string)?.trim().toLowerCase();
      if (!name) {
        this.json(res, 400, { error: 'Name is required' });
        return;
      }
      if (email) {
        const existing = this.storage.userRepo.findByEmail(email);
        if (existing && existing.id !== authUser.userId) {
          this.json(res, 409, { error: 'Email already in use' });
          return;
        }
      }
      const updated = this.storage.userRepo.updateProfile(authUser.userId, {
        name,
        ...(email ? { email } : {}),
      });
      if (!updated) {
        this.json(res, 404, { error: 'User not found' });
        return;
      }
      // Keep in-memory org identity in sync (sidebar / People / agent context)
      this.orgService.syncHumanIdentity(
        updated.id,
        updated.orgId,
        name,
        (updated.role as 'owner' | 'admin' | 'member') ?? 'member',
        email || updated.email || undefined,
      );
      // Re-issue token with updated info
      await this.issueSessionCookie(res, { userId: updated.id, orgId: updated.orgId, role: updated.role });
      this.json(res, 200, {
        user: {
          id: updated.id,
          name: updated.name,
          email: updated.email,
          role: updated.role,
          orgId: updated.orgId,
          avatarUrl: updated.avatarUrl ?? undefined,
        },
      });
      return;
    }

    // ── Avatar upload / serve ────────────────────────────────────────────
    if (path === '/api/avatars/upload' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const targetType = (body['type'] as string) ?? 'user';
      const targetId = (body['id'] as string) ?? authUser.userId;
      const imageData = body['image'] as string;
      if (!imageData) {
        this.json(res, 400, { error: 'image is required (base64 data URL)' });
        return;
      }
      const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
      if (!match) {
        this.json(res, 400, { error: 'Invalid image format. Must be a base64 data URL (png/jpeg/webp/gif)' });
        return;
      }
      const ext = match[1] === 'jpeg' ? 'jpg' : match[1]!;
      const buf = Buffer.from(match[2]!, 'base64');
      if (buf.length > UPLOAD_IMAGE_MAX_BYTES) {
        this.json(res, 400, { error: `Image too large (max ${Math.round(UPLOAD_IMAGE_MAX_BYTES / (1024 * 1024))}MB)` });
        return;
      }
      const avatarDir = join(homedir(), '.markus', 'avatars');
      mkdirSync(avatarDir, { recursive: true });
      const filename = `${targetType}_${targetId}.${ext}`;
      const savedPath = join(avatarDir, filename);
      writeFileSync(savedPath, buf);
      // 文件名是稳定的（agent_<id>.<ext>），换了图 URL 却不变 → 浏览器会命中旧缓存。
      // 追加版本号，保证每次上传都得到一个新 URL（GET 路由按 pathname 匹配，忽略 query）。
      const avatarUrl = `/api/avatars/${filename}?v=${Date.now()}`;
      if (targetType === 'user' && this.storage) {
        this.storage.userRepo.updateAvatarUrl(targetId, avatarUrl);
        const human = this.orgService.getHumanUser(targetId);
        if (human) (human as any).avatarUrl = avatarUrl;
      } else if (targetType === 'agent' && this.storage) {
        this.storage.agentRepo.updateAvatarUrl(targetId, avatarUrl);
      }
      this.json(res, 200, { avatarUrl });
      return;
    }

    if (path.startsWith('/api/avatars/') && req.method === 'GET') {
      const filename = decodeURIComponent(path.split('/')[3] ?? '');
      if (!filename || filename.includes('..')) {
        this.json(res, 400, { error: 'Invalid filename' });
        return;
      }
      const filePath = join(homedir(), '.markus', 'avatars', filename);
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        // 头像可被覆盖，绝不能进 immutable 长缓存（否则换头像后前端仍显示旧图）。
        // 兼容历史未带 ?v= 的存量 URL，统一走重验证。
        this.serveStaticFile(res, filePath, req, { cacheControl: 'no-cache' });
      } else {
        this.json(res, 404, { error: 'Avatar not found' });
      }
      return;
    }

    // ── File uploads (generic storage) ────────────────────────────────────
    if (path === '/api/uploads' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.fileStorage) {
        this.json(res, 503, { error: 'File storage not configured' });
        return;
      }
      const body = await this.readBody(req);
      const files = body['files'] as Array<{ dataUrl: string; name: string }> | undefined;
      if (!Array.isArray(files) || files.length === 0) {
        this.json(res, 400, { error: 'files[] is required (array of { dataUrl, name })' });
        return;
      }
      if (files.length > UPLOAD_FILES_PER_REQUEST_MAX) {
        this.json(res, 400, { error: `Too many files (max ${UPLOAD_FILES_PER_REQUEST_MAX} per request)` });
        return;
      }
      const prefix = typeof body['prefix'] === 'string' ? body['prefix'] : undefined;
      const results: Array<{ url: string; key: string; name: string }> = [];
      for (const file of files) {
        if (!file.dataUrl || typeof file.dataUrl !== 'string') continue;
        const m = file.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!m) continue;
        const contentType = m[1]!;
        const buf = Buffer.from(m[2]!, 'base64');
        if (buf.length > 10 * 1024 * 1024) continue;
        const result = await this.fileStorage.upload(buf, {
          name: file.name || 'file',
          contentType,
          prefix,
        });
        results.push({ ...result, name: file.name });
      }
      this.json(res, 200, { files: results });
      return;
    }

    if (path.startsWith('/api/uploads/') && req.method === 'GET') {
      if (!this.fileStorage) {
        this.json(res, 404, { error: 'File storage not configured' });
        return;
      }
      const key = decodeURIComponent(path.slice('/api/uploads/'.length));
      if (!key || key.includes('..')) {
        this.json(res, 400, { error: 'Invalid key' });
        return;
      }
      const filePath = this.fileStorage.resolve(key);
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        this.serveStaticFile(res, filePath);
      } else {
        this.json(res, 404, { error: 'File not found' });
      }
      return;
    }

    // ── Chat sessions ──────────────────────────────────────────────────────
    if (path === '/api/sessions/has-any' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.storage) {
        this.json(res, 200, { hasAny: false });
        return;
      }
      const hasAny = this.storage.chatSessionRepo.hasAnySessions(authUser.userId);
      this.json(res, 200, { hasAny });
      return;
    }

    // Batch the Team sidebar's last-message previews into one request. The
    // sidebar used to call sessions.listByAgent + sessions.getMessages(..., 1)
    // for every agent (and channels.getMessages for every team) on each cold
    // page load — ~200 HTTP requests. This endpoint performs the same reads
    // in-process and returns only the fields the previews need.
    if (path === '/api/sidebar-previews' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = (await this.readBody(req).catch(() => ({}))) as Record<string, unknown>;
      const pick = (value: unknown, max: number): string[] => Array.isArray(value)
        ? [...new Set(value.filter((v): v is string => typeof v === 'string' && v.length > 0))].slice(0, max)
        : [];
      const agentIds = pick(body['agentIds'], 300);
      const channels = pick(body['channels'], 200);
      const agentsOut: Record<string, { text?: string; at?: string; earliestCreatedAt?: string }> = {};
      const channelsOut: Record<string, { text: string; at: string }> = {};
      const iso = (v: unknown): string => v instanceof Date ? v.toISOString() : String(v ?? '');
      if (this.storage) {
        const repo = this.storage.chatSessionRepo;
        for (const agentId of agentIds) {
          try {
            const result = repo.listSessionsPaginated(agentId, {
              page: 1, pageSize: 50, userId: authUser.userId,
            });
            const sessions = result.sessions as Array<{
              // lastMessageAt 是 `_mapSession()` 的 `toDate(...)!` → Date（真实类型，不是 Date|string）
              id: string; createdAt: Date | string; lastMessageAt: Date | null; isMain?: boolean;
            }>;
            if (!sessions.length) continue;
            let earliest = sessions[0]!.createdAt;
            let earliestMs = new Date(earliest).getTime();
            for (const s of sessions) {
              const t = new Date(s.createdAt).getTime();
              if (Number.isFinite(t) && t < earliestMs) { earliest = s.createdAt; earliestMs = t; }
            }
            // Owner 2026-12-19：预览会话 = 与该用户最活跃的 session tab。
            // listSessionsPaginated 按 `is_main DESC, last_message_at DESC` 排，
            // sessions[0] 恒是主会话（哪怕它几天没动过）。按 lastMessageAt 重排后
            // 依次看最多 PREVIEW_CANDIDATE_LIMIT 条候选：最活跃的若是刚建出来还没
            // 消息的空会话，往后找一条有正文的；预览时间戳取选中那条的 lastMessageAt。
            const candidates = previewCandidates(sessions);
            let preview = '';
            let previewAt: Date | null = candidates[0]?.lastMessageAt ?? sessions[0]!.lastMessageAt;
            for (const cand of candidates) {
              try {
                const { messages } = await repo.getMessages(cand.id, 1);
                if (!messages.length) continue;
                const msg = messages[0] as {
                  content?: string;
                  metadata?: { segments?: Array<{ type?: string; content?: string }> } | null;
                };
                let raw = msg.content ?? '';
                const segs = msg.metadata?.segments;
                if (Array.isArray(segs)) {
                  for (let i = segs.length - 1; i >= 0; i--) {
                    const seg = segs[i];
                    if (seg?.type === 'text' && typeof seg.content === 'string') { raw = seg.content; break; }
                  }
                }
                const txt = raw
                  .replace(/<think>[\s\S]*?(<\/think>|$)/g, '')
                  .replace(/<(invoke|function_calls|antml:\w+)\b[\s\S]*?(<\/\1>|$)/g, '')
                  .replace(/\n+/g, ' ').trim().slice(0, 80);
                if (txt) { preview = txt; previewAt = cand.lastMessageAt; break; }
              } catch { /* 单个候选失败：看下一条 */ }
            }
            agentsOut[agentId] = {
              ...(preview ? { text: preview } : {}),
              at: iso(previewAt),
              earliestCreatedAt: iso(earliest),
            };
          } catch { /* per-agent failure must not fail the whole sidebar */ }
        }
        for (const ch of channels) {
          try {
            const { messages } = await this.storage.channelMessageRepo.getMessages(ch, 1);
            const msg = messages[messages.length - 1] as { text?: string; createdAt?: Date | string } | undefined;
            if (msg?.text) channelsOut[ch] = { text: msg.text, at: iso(msg.createdAt) };
          } catch { /* empty/denied channel: omit preview */ }
        }
      }
      this.json(res, 200, { agents: agentsOut, channels: channelsOut });
      return;
    }

    // Create a chat session up-front (the Team-chat "New Chat" button). Minting
    // the session id at creation time means the FIRST message already carries its
    // conversation identity, so concurrent session tabs stay isolated — entity
    // affinity keys on `conv:<sessionId>`, and without an id two fresh tabs both
    // fall back to `system:<agentId>` and serialise.
    if (path.match(/^\/api\/agents\/[^/]+\/sessions$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      if (!this.storage) {
        this.json(res, 500, { error: 'storage unavailable' });
        return;
      }
      const created = await this.storage.chatSessionRepo.createSession(agentId, authUser.userId);
      this.json(res, 201, {
        session: {
          id: created.id,
          agentId: created.agentId,
          userId: created.userId ?? null,
          title: created.title ?? null,
          isMain: !!created.isMain,
          createdAt: created.createdAt,
          lastMessageAt: created.lastMessageAt,
        },
      });
      return;
    }

    if (path.match(/^\/api\/agents\/[^/]+\/sessions$/) && req.method === 'GET') {
      const authUser = await this.getAuthUser(req);
      const agentId = path.split('/')[3]!;
      if (!this.storage) {
        this.json(res, 200, { sessions: [], total: 0, page: 1, pageSize: 0, hasMore: false });
        return;
      }
      // Paginated session list — the Team chat History panel loads pages of 20
      // and "loads more" on demand instead of capping at 10 (which felt
      // "incomplete"). Response: { sessions, total, page, pageSize, hasMore }.
      const page = Math.max(1, parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
      const pageSize = Math.min(
        Math.max(1, parseInt(url.searchParams.get('pageSize') ?? url.searchParams.get('limit') ?? '20', 10) || 20),
        50,
      );
      const result = this.storage.chatSessionRepo.listSessionsPaginated(agentId, {
        page,
        pageSize,
        userId: authUser?.userId,
      });
      this.json(res, 200, result);
      return;
    }

    // C8-E：「在跑」的**唯一权威来源** —— 只读 `work_units`（status + claimed_by +
    // lease_until），不从 activity 表、也不从内存注册表派生。
    //
    // 真实事敀（2026-11-14）：Owner 看到 agent 「还在干活」，而「运行与注意力」页面
    // 一个进行中的 session 都看不到 —— 因为那个页面在自己派生「进行中」，而且
    // `agent_activities` 里积了一批 `ended_at` 永远为 NULL 的僵尸回合。
    // 权威对象是 WU：僵尸回合没有 running 行，因此永远不会出现在这里；
    // 内部 session（requirement_* / channel_dm:* / session:*）则一定会出现。
    if (path.match(/^\/api\/agents\/[^/]+\/work-units$/) && req.method === 'GET') {
      await this.getAuthUser(req);
      const agentId = path.split('/')[3]!;
      const repo = this.storage?.workUnitRepo;
      if (!repo) {
        this.json(res, 200, { units: [], running: 0, source: 'work_units' });
        return;
      }
      const statusParam = url.searchParams.get('status');
      const statuses = (statusParam ? [statusParam] : ['running']) as never[];
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);
      type WorkUnitRow = {
        ref: string; status: string; parentId: string | null; claimedBy: string | null;
        leaseUntil: string | null; budget: number | null; used: number; contextRef: string | null;
      };
      const units = (repo.listByAgent(agentId, { statuses, limit }) as WorkUnitRow[]).filter(u =>
        // 租约已过期的 running 不是「在跑」，是没被收口的僵尸行。
        u.status !== 'running' || !u.leaseUntil || new Date(u.leaseUntil).getTime() > Date.now());
      this.json(res, 200, {
        source: 'work_units',
        running: units.filter(u => u.status === 'running').length,
        units: units.map(u => ({
          ref: u.ref,
          status: u.status,
          parentId: u.parentId,
          claimedBy: u.claimedBy,
          leaseUntil: u.leaseUntil,
          budget: u.budget,
          used: u.used,
          contextRef: u.contextRef,
          // C9-B：拆解 ref 为结构字段的那一步只在这里（用 shared 的唯一解析器）。
          // 客户端只做集合成员判断，不再各自解析 ref —— 否则就是第二个解析器。
          taskId: taskIdOfWorkUnitRef(u.ref) ?? null,
          internal: /^(requirement_|channel_|session:)/.test(u.ref),
        })),
      });
      return;
    }

    // ── C10-B：外部信号源（webhook 入口 + 自助面）────────────────────────────
    //
    // webhook 入口是**公开**路径（PUBLIC_API_PREFIXES）：外部系统没有本地会话，每个源用
    // 自己 config.token 验身（同 /api/gateway 的口径）。判决全在服务层
    // （ExternalSourceService.receiveWebhook：源存在 / kind / token / 翻译 / ingest），
    // 这里只搬运 sourceId/body/token —— 路由不做第二个决策点。
    // 未接线 ⇒ 503（fail-closed：不假装收下了，也不回一个会让人以为「已投递」的 200）。
    if (path.match(/^\/api\/webhooks\/[^/]+$/) && req.method === 'POST') {
      const svc = this.externalSourceService;
      if (!svc) { this.json(res, 503, { status: 'unavailable' }); return; }
      const sourceId = path.split('/')[3]!;
      const body = await this.readBody(req);
      // token：显式头优先，其次 Bearer（外部系统习惯把共享密钥放 Authorization）。
      const hdr = req.headers['x-webhook-token'];
      const authz = req.headers['authorization'];
      const token = (typeof hdr === 'string' && hdr.length > 0 ? hdr : null)
        ?? (typeof authz === 'string' && authz.startsWith('Bearer ') ? authz.slice(7).trim() : null);
      const out = svc.receiveWebhook(sourceId, body, token);
      this.json(res, out.http, out.body);
      return;
    }
    // 自助面（member 门槛见 ROLE_GATES）：orgId 取会话身份（成员不能跨 org 看别人的源），
    // agentId 是被查询/操作的主体；归属裁决仍只在 service（唯一写者）。
    if (path === '/api/external-sources') {
      const authUser = await this.getAuthUser(req, res);
      if (!authUser) return;
      const svc = this.externalSourceService;
      if (!svc) { this.json(res, 503, { status: 'unavailable' }); return; }
      if (req.method === 'GET') {
        const agentId = url.searchParams.get('agentId') ?? url.searchParams.get('agent_id') ?? '';
        if (!agentId) { this.json(res, 400, { error: 'agentId is required' }); return; }
        // C10-F：策略与源列表同一次读返回 —— 界面必须能同时看到「总闸」和「它所管的源」，
        // 否则会出现「看似开着、实际被总闸拦住」的误读。
        this.json(res, 200, {
          policy: svc.policyOf(authUser.orgId),
          sources: svc.listSources(authUser.orgId, agentId),
        });
        return;
      }
      if (req.method === 'POST') {
        const body = await this.readBody(req);
        const agentId = typeof body['agentId'] === 'string' ? body['agentId'] : '';
        if (!agentId) { this.json(res, 400, { error: 'agentId is required' }); return; }
        const rawConfig = body['config'];
        const config = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
          ? (rawConfig as Record<string, unknown>)
          : undefined;
        const out = svc.registerSource({
          orgId: authUser.orgId,
          agentId,
          kind: typeof body['kind'] === 'string' ? body['kind'] : '',
          address: typeof body['address'] === 'string' ? body['address'] : '',
          config,
        });
        // 结果形状与工具面同一份（status 字段是唯一判决）；HTTP 码只做粗粒度映射。
        this.json(res, out.status === 'forbidden' ? 403 : out.status === 'registered' ? 201 : 400, out);
        return;
      }
    }
    if (path.match(/^\/api\/external-sources\/[^/]+\/toggle$/) && req.method === 'POST') {
      const authUser = await this.getAuthUser(req, res);
      if (!authUser) return;
      const svc = this.externalSourceService;
      if (!svc) { this.json(res, 503, { status: 'unavailable' }); return; }
      const body = await this.readBody(req);
      const agentId = typeof body['agentId'] === 'string' ? body['agentId'] : '';
      const enabled = body['enabled'];
      // 非布尔一律拒绝：把 "false" 静默强转成 true 等于「以为关掉了其实没关」。
      if (!agentId || typeof enabled !== 'boolean') {
        this.json(res, 400, { error: 'agentId (string) and enabled (boolean) are required' });
        return;
      }
      const out = svc.setSourceEnabled({ orgId: authUser.orgId, agentId, sourceId: path.split('/')[3]!, enabled });
      this.json(res, out.status === 'forbidden' ? 403 : 200, out);
      return;
    }

    // C10-F：轮换 webhook 共享密钥。与 toggle 同门槛（每个成员管自己的源），归属裁决在 service。
    // 密钥只在本次响应里出现一次；列表接口只回尾四位。
    if (path.match(/^\/api\/external-sources\/[^/]+\/token$/) && req.method === 'POST') {
      const authUser = await this.getAuthUser(req, res);
      if (!authUser) return;
      const svc = this.externalSourceService;
      if (!svc) { this.json(res, 503, { status: 'unavailable' }); return; }
      const body = await this.readBody(req);
      const agentId = typeof body['agentId'] === 'string' ? body['agentId'] : '';
      if (!agentId) { this.json(res, 400, { error: 'agentId is required' }); return; }
      const out = svc.rotateSecret({ orgId: authUser.orgId, agentId, sourceId: path.split('/')[3]! });
      this.json(res, out.status === 'forbidden' ? 403 : out.status === 'rotated' ? 200 : 400, out);
      return;
    }

    // B（Owner 2026-11-25）：鉴权运营投递入口。成员门槛由上面的 /api/external-sources    // 前缀闸门覆盖；orgId 取会话身份，归属裁决仍只在 service（唯一写者）。
    // 与公开 webhook 入口的区别：这里可以指定**目标地址**（无人认领的地址也有入站口），
    // 而公开入口结构上拿不到这个能力 —— 外部方不能重定向。
    if (path.match(/^\/api\/external-sources\/[^/]+\/deliver$/) && req.method === 'POST') {
      const authUser = await this.getAuthUser(req, res);
      if (!authUser) return;
      const svc = this.externalSourceService;
      if (!svc) { this.json(res, 503, { status: 'unavailable' }); return; }
      const body = await this.readBody(req);
      const agentId = typeof body['agentId'] === 'string' ? body['agentId'] : '';
      const address = typeof body['address'] === 'string' ? body['address'] : '';
      const payload = body['payload'];
      // payload 必须显式给出：不从控制字段里「剩下的就当载荷」推断结构。
      if (!agentId || !address || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        this.json(res, 400, { error: 'agentId (string), address (string) and payload (object) are required' });
        return;
      }
      const out = svc.deliverAsOperator({
        orgId: authUser.orgId, agentId, sourceId: path.split('/')[3]!, address, body: payload,
      });
      // status 字段是唯一判决；退信是合法结果（与 webhook 入口同口径：200 + status）。
      this.json(res, out.status === 'forbidden' ? 403 : 200, out);
      return;
    }

    // Active stream status (JSON) — used by Chat UI after refresh
    if (path.match(/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/stream\/status$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const agentId = parts[3]!;
      const sessionId = parts[5]!;
      this.json(res, 200, this.activeStreams.status(agentId, sessionId));
      return;
    }

    // 批量流存活性 —— 客户端对其打开的 session tab 做对账轮询时用（一次请求覆盖
    // 全部 tab，而不是每 tab 一次）。
    // `streaming` 刻意取 `status === 'streaming'`，**不是** `status().active`
    // （后者在 DONE_TTL_MS 内仍为 true，好让晚到的刷新还能接上终态事件）——
    // 照 active 广播会让「输出中」在回合结束后滞留 90 秒。
    if (path === '/api/sessions/stream/status' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = (await this.readBody(req).catch(() => ({}))) as Record<string, unknown>;
      const agentId = typeof body.agentId === 'string' ? body.agentId : '';
      const sessionIds = Array.isArray(body.sessionIds)
        ? body.sessionIds.filter((s): s is string => typeof s === 'string')
        : [];
      if (!agentId || sessionIds.length === 0) {
        this.json(res, 400, { error: 'agentId (string) and sessionIds (string[]) are required' });
        return;
      }
      const streaming: Record<string, boolean> = {};
      for (const sid of sessionIds) {
        // 只回答**知道的**。「查不到」≠「不在流」：registry 的 key 是
        // `agentId:sessionId`，客户端切换 agent 的那一帧会拿错 agentId 来问
        // （selectedAgent 已变、tab 列表还是旧的），此时查不到是必然的。
        // 合成 false 会把这个「未知」说成「回合已结束」——客户端据此播「回复完成」
        // 提示音，而会话实际还在流（2026-11-29 Owner 实遇）。
        // 已结束的会话不会因此卡住：registry 在 done/error 后仍保留条目（TTL），
        // 那种情况下这里会如实返回 false。
        const entry = this.activeStreams.getByAgentSession(agentId, sid);
        if (entry) streaming[sid] = entry.status === 'streaming';
      }
      // `at` = 服务端时钟：客户端据此排序（晚到的旧结果不得覆盖更新的权威状态）。
      this.json(res, 200, { agentId, streaming, at: Date.now() });
      return;
    }

    // Reattach to an in-flight chat stream (SSE). Soft disconnect does not cancel.
    if (path.match(/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/stream$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const agentId = parts[3]!;
      const sessionId = parts[5]!;
      const afterSeq = parseInt(url.searchParams.get('afterSeq') ?? '0', 10) || 0;
      const active = this.activeStreams.getByAgentSession(agentId, sessionId);
      // Allow attach while streaming OR briefly after done (TTL) so a late
      // refresh still receives the terminal `done` / `error` event.
      if (!active || (active.status !== 'streaming' && active.status !== 'done' && active.status !== 'error')) {
        // 204: nothing to attach — client should show persisted messages only
        res.writeHead(204);
        res.end();
        return;
      }
      active.attach(res, afterSeq);
      return;
    }

    // Session model override (Chat composer picker)
    if (path.match(/^\/api\/sessions\/[^/]+\/model-override$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const sessionId = path.split('/')[3]!;
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const session = this.storage.chatSessionRepo.getSession(sessionId);
      if (!session) {
        this.json(res, 404, { error: 'Session not found' });
        return;
      }
      if (session.userId && session.userId !== authUser.userId) {
        const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
        if (!isAdminOrOwner) {
          this.json(res, 403, { error: 'Access denied' });
          return;
        }
      }
      const body = await this.readBody(req);
      const provider = typeof body['provider'] === 'string' ? body['provider'].trim() : '';
      const model = typeof body['model'] === 'string' ? body['model'].trim() : '';
      const existing = this.storage.chatSessionRepo.getSessionMetadata(sessionId) ?? {};
      if (!provider || !model) {
        delete existing['modelOverride'];
        this.storage.chatSessionRepo.updateSessionMetadata(sessionId, Object.keys(existing).length ? existing : null);
        this.json(res, 200, { modelOverride: null });
        return;
      }
      if (this.llmRouter?.isProviderDisabled(provider)) {
        this.json(res, 400, { error: `Provider "${provider}" is disabled` });
        return;
      }
      existing['modelOverride'] = { provider, model };
      this.storage.chatSessionRepo.updateSessionMetadata(sessionId, existing);
      this.json(res, 200, { modelOverride: { provider, model } });
      return;
    }

    // Session title rename (agent-initiated session_rename tool + UI edit).
    // Updates chat_sessions.title and broadcasts so the open History panel
    // refreshes the title in real time.
    if (path.match(/^\/api\/sessions\/[^/]+\/title$/) && req.method === 'PATCH') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const sessionId = path.split('/')[3]!;
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const session = this.storage.chatSessionRepo.getSession(sessionId);
      if (!session) {
        this.json(res, 404, { error: 'Session not found' });
        return;
      }
      if (session.userId && session.userId !== authUser.userId) {
        const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
        if (!isAdminOrOwner) {
          this.json(res, 403, { error: 'Access denied: this session belongs to another user' });
          return;
        }
      }
      const body = await this.readBody(req);
      const title = typeof body['title'] === 'string' ? body['title'].trim() : '';
      if (!title) {
        this.json(res, 400, { error: 'title is required' });
        return;
      }
      const updated = this.storage.chatSessionRepo.updateTitle(sessionId, title);
      this.ws.broadcast({
        type: 'session:title_updated',
        payload: { sessionId, agentId: session.agentId, title: updated?.title ?? title },
        timestamp: new Date().toISOString(),
      });
      this.json(res, 200, { ok: true, session: updated });
      return;
    }

    // Branch a conversation from its latest completed assistant reply. Copies
    // the visible chat prefix and (best-effort) the rich memory session so the
    // child can continue with the same context in a separate conversation.
    if (path.match(/^\/api\/sessions\/[^/]+\/fork$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage unavailable' });
        return;
      }
      const parentSessionId = decodeURIComponent(path.split('/')[3] ?? '');
      const parent = this.storage.chatSessionRepo.getSession(parentSessionId);
      if (!parent) {
        this.json(res, 404, { error: 'Session not found' });
        return;
      }
      const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
      if (parent.userId && parent.userId !== authUser.userId && !isAdminOrOwner) {
        this.json(res, 403, { error: 'Access denied: this session belongs to another user' });
        return;
      }
      const body = (await this.readBody(req).catch(() => ({}))) as Record<string, unknown>;
      const messageId = typeof body['messageId'] === 'string' ? body['messageId'].trim() : undefined;
      const all = await this.storage.chatSessionRepo.getMessages(parentSessionId, 100_000);
      const messages = all.messages as Array<{
        id: string; role: string; content: string; tokensUsed?: number;
        metadata?: Record<string, unknown> | null; createdAt?: Date | string;
      }>;
      let idx = -1;
      if (messageId) {
        idx = messages.findIndex(m => m.id === messageId);
      } else {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]!.role === 'assistant') { idx = i; break; }
        }
      }
      if (idx < 0) {
        this.json(res, 404, { error: 'Source message not found in this session' });
        return;
      }
      const source = messages[idx]!;
      if (source.role !== 'assistant') {
        this.json(res, 400, { error: 'A branch can only start from an assistant reply' });
        return;
      }
      if (idx !== messages.length - 1) {
        this.json(res, 409, { error: 'Only the latest completed assistant reply can be branched' });
        return;
      }
      const sourceMeta = source.metadata ?? {};
      if (sourceMeta['isStreaming'] === true) {
        this.json(res, 409, { error: 'Reply is still streaming' });
        return;
      }
      if (sourceMeta['isError'] === true || sourceMeta['emptyReply'] === true) {
        this.json(res, 409, { error: 'An error/empty reply cannot be branched' });
        return;
      }
      let agent: { forkMemorySessionForBranch?: (parent: string, child: string) => { copied: boolean; messageCount: number } } | undefined;
      try {
        agent = this.orgService.getAgentManager().getAgent(parent.agentId) as unknown as typeof agent;
      } catch { /* DB-only branch is still valid */ }
      const cacheRepo = this.storage.sessionCacheRepo as {
        forSession?: (id: string) => SessionCacheMetrics;
        forMessage?: (sid: string, mid: string) => SessionCacheMetrics;
      } | undefined;
      let parentMetrics: SessionCacheMetrics | null = null;
      try {
        const raw = cacheRepo?.forSession?.(parentSessionId);
        if (raw) parentMetrics = mergeInheritedUsage(raw, inheritedUsageOf(parent.metadata));
      } catch { /* metrics are an enhancement; branching must still work */ }
      // Title: mirror DSH's `Title (1)` increment; skip taken names.
      const siblings: Array<{ title?: string | null }> = this.storage.chatSessionRepo.getSessionsByAgent(
        parent.agentId, 200, parent.userId ?? authUser.userId,
      );
      const taken = new Set(siblings.map(s => (s.title ?? '').trim()).filter(Boolean));
      const parentTitle = (parent.title ?? '').trim() || 'Chat';
      const numbered = /^(.*)\s+\((\d+)\)$/.exec(parentTitle);
      const baseTitle = numbered ? numbered[1]! : parentTitle;
      let n = numbered ? Number(numbered[2]) + 1 : 1;
      while (taken.has(`${baseTitle} (${n})`)) n += 1;
      const title = `${baseTitle} (${n})`;

      const child = this.storage.chatSessionRepo.createSession(
        parent.agentId, parent.userId ?? authUser.userId,
      );
      try {
        const prefix = messages.slice(0, idx + 1);
        for (const m of prefix) {
          let copiedMeta: Record<string, unknown> | undefined = m.metadata ? { ...m.metadata } : undefined;
          if (copiedMeta) {
            delete copiedMeta['isStreaming'];
            delete copiedMeta['streamId'];
          }
          // Preserve per-bubble usage for inherited answers. The copied message
          // gets a new id in the child, so its parent work unit is not
          // addressable there; carry the turn's usage snapshot explicitly.
          if (m.role === 'assistant') {
            let snap: InheritedUsage | null = copiedMeta
              ? inheritedUsageOf({ inheritedUsage: copiedMeta['usageSnapshot'] })
              : null;
            if (!snap && cacheRepo?.forMessage) {
              try {
                const mm = cacheRepo.forMessage(parentSessionId, m.id);
                if (mm && mm.llmCalls > 0) snap = snapshotInheritedUsage(mm);
              } catch { /* leave this bubble without a usage badge */ }
            }
            if (snap) {
              copiedMeta = copiedMeta ?? {};
              copiedMeta['usageSnapshot'] = snap;
            }
          }
          const createdAt = m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt ?? '');
          this.storage.chatSessionRepo.appendMessage(
            child.id, parent.agentId, m.role, m.content, m.tokensUsed ?? 0,
            copiedMeta, undefined, createdAt || undefined,
          );
        }
        let memory: { copied: boolean; messageCount: number } = { copied: false, messageCount: 0 };
        if (agent?.forkMemorySessionForBranch) {
          try { memory = agent.forkMemorySessionForBranch(parentSessionId, child.id); } catch { /* optional */ }
        }
        const childMeta: Record<string, unknown> = {
          kind: 'branch',
          parentSessionId,
          sourceMessageId: source.id,
          sourceAgentId: parent.agentId,
          sourceExcerpt: String(source.content ?? '').slice(0, 240),
          createdFrom: 'branch_button',
          inheritedMessageCount: prefix.length,
          ...(parentMetrics && parentMetrics.llmCalls > 0
            ? { inheritedUsage: snapshotInheritedUsage(parentMetrics) }
            : {}),
          ...(memory.copied ? { memorySessionId: child.id, memoryMessageCount: memory.messageCount } : {}),
        };
        this.storage.chatSessionRepo.updateSessionMetadata(child.id, childMeta);
        this.storage.chatSessionRepo.updateTitle(child.id, title);
        this.storage.chatSessionRepo.updateLastMessage(child.id);
        this.json(res, 200, {
          sessionId: child.id,
          agentId: parent.agentId,
          title,
          metadata: childMeta,
          parentSessionId,
          sourceMessageId: source.id,
          inheritedMessageCount: prefix.length,
        });
      } catch (err) {
        try { this.storage.chatSessionRepo.deleteSession(child.id); } catch { /* best-effort */ }
        log.warn('Failed to fork chat session', { parentSessionId, error: String(err) });
        this.json(res, 500, { error: 'Failed to create branch session' });
      }
      return;
    }

    // Batched per-bubble usage. Each assistant bubble used to call
    // cache-metrics?messageId= on its own (N HTTP requests for a loaded
    // transcript); this resolves the loaded ids in one request. Same
    // ownership rule and per-message semantics (incl. branch usageSnapshot).
    if (path.match(/^\/api\/sessions\/[^/]+\/message-usages$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const sessionId = decodeURIComponent(path.split('/')[3] ?? '');
      const session = this.storage?.chatSessionRepo.getSession(sessionId);
      if (session && session.userId && session.userId !== authUser.userId) {
        const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
        if (!isAdminOrOwner) {
          this.json(res, 403, { error: 'Access denied: this session belongs to another user' });
          return;
        }
      }
      const repo = this.storage?.sessionCacheRepo as {
        forMessage?: (sid: string, mid: string) => SessionCacheMetrics;
      } | undefined;
      if (!repo || typeof repo.forMessage !== 'function') {
        this.json(res, 503, { error: 'Session cache metrics unavailable' });
        return;
      }
      const body = (await this.readBody(req).catch(() => ({}))) as Record<string, unknown>;
      const ids = [...new Set(
        (Array.isArray(body['messageIds']) ? body['messageIds'] : [])
          .filter((v): v is string => typeof v === 'string' && v.length > 0),
      )].slice(0, 500);
      const usages: Record<string, SessionCacheMetrics | null> = {};
      const fallbackRoutes = this.sessionFallbackRoutes(sessionId);
      for (const id of ids) {
        const m = this.resolveMessageCacheMetrics(sessionId, id, repo);
        usages[id] = m && m.llmCalls > 0
          ? (m.routes?.length ? m : { ...m, routes: fallbackRoutes })
          : null;
      }
      this.json(res, 200, { usages });
      return;
    }

    // Per-session prefix-cache hit rate. `/api/usage` answers "how much did this
    // AGENT cache"; this answers "did THIS conversation cache" — session grain,
    // same invariant (Σ cacheRead / Σ provider-aware prompt side). Medium: the
    // llm_request rows attributed to the chat session through its turn WorkUnits.
    if (path.match(/^\/api\/sessions\/[^/]+\/cache-metrics$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const sessionId = decodeURIComponent(path.split('/')[3] ?? '');
      // Same ownership口径 as /messages and /title: a logged-in user must not
      // read another user's session metrics. owner/admin stay exempt.
      const session = this.storage?.chatSessionRepo.getSession(sessionId);
      if (session && session.userId && session.userId !== authUser.userId) {
        const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
        if (!isAdminOrOwner) {
          this.json(res, 403, { error: 'Access denied: this session belongs to another user' });
          return;
        }
      }
      const repo = this.storage?.sessionCacheRepo as {
        forSession(id: string): SessionCacheMetrics;
        forMessage?(sid: string, mid: string): SessionCacheMetrics;
      } | undefined;
      if (!repo) {
        this.json(res, 503, { error: 'Session cache metrics unavailable' });
        return;
      }
      // `?messageId=` 把读数绑定到那一条气泡（该回复所属那一轮），而不是会话累计。
      // 气泡下的数字必须能和气泡对得上（Owner 2026-12-16）。
      const messageId = url.searchParams.get('messageId') ?? undefined;
      let metrics: SessionCacheMetrics;
      if (messageId) {
        const resolved = this.resolveMessageCacheMetrics(sessionId, messageId, repo);
        if (resolved) {
          metrics = resolved;
        } else {
          // repo.forMessage is normally present; the helper only returns null
          // when it is absent or threw. Keep the response shape/status stable.
          this.json(res, 503, { error: 'Session cache metrics unavailable' });
          return;
        }
      } else {
        metrics = repo.forSession(sessionId);
        // A branch child's footer includes the inherited turn history, just as
        // DSH's tokenUsage projection folds a forked session's copied log.
        metrics = mergeInheritedUsage(metrics, inheritedUsageOf(session?.metadata));
      }
      if (!metrics.routes?.length) {
        const fallbackRoutes = this.sessionFallbackRoutes(sessionId);
        if (fallbackRoutes.length) metrics = { ...metrics, routes: fallbackRoutes };
      }
      this.json(res, 200, {
        ...metrics,
        sessionId,
        ...(messageId ? { messageId } : {}),
        // null ⇒ nothing measured. Callers must render "unknown", not 0%.
        cacheHitRateUnknown: metrics.cacheHitRate === null,
      });
      return;
    }

    if (path.match(/^\/api\/sessions\/[^/]+\/messages$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const sessionId = path.split('/')[3]!;
      if (!this.storage) {
        this.json(res, 200, { messages: [], hasMore: false });
        return;
      }
      const session = this.storage.chatSessionRepo.getSession(sessionId);
      if (session && session.userId && session.userId !== authUser.userId) {
        const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
        if (!isAdminOrOwner) {
          this.json(res, 403, { error: 'Access denied: this session belongs to another user' });
          return;
        }
      }
      const limit = parseInt(url.searchParams.get('limit') ?? '50');
      const before = url.searchParams.get('before') ?? undefined;
      // 读路径**不做**任何「清理幽灵标志」的猜测：存活权威在 ActiveStreamRegistry，
      // 读历史就只读历史。旧实现在这里按 `metadata.isStreaming` 推断哪些行是孤儿
      // 并就地改写 —— 两个方向都错过：metadata 被外置成 blob 指针时 SQL 的
      // json_extract 静默失效（长期侥幸没出事），而它一旦生效，又会把正在流式的
      // 那一行误清成 isStopped，前端随即失去重连目标。机制已整个删除，
      // 历史遗留标志由启动时的 clearOrphanStreamingFlags() 一次性收敛。
      const result = await this.storage.chatSessionRepo.getMessages(sessionId, limit, before);
      // History pages ship a LEAN view of the execution trace: full tool
      // arguments/results and intermediate text are 44x the prose and are only
      // needed when the user expands a process block (see message-lean.ts).
      // `?lean=0` keeps the old full payload for diagnostics.
      const lean = url.searchParams.get('lean') !== '0';
      const messages = lean
        ? result.messages.map((m: { metadata?: unknown }) => leanChatMessage(m))
        : result.messages;
      this.json(res, 200, { messages, hasMore: result.hasMore });
      return;
    }

    // Full, unclipped detail for ONE message — loaded when the user expands a
    // process block in a lean history page.
    if (path.match(/^\/api\/sessions\/[^/]+\/messages\/[^/]+$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const sessionId = parts[3]!;
      const messageId = parts[5]!;
      if (!this.storage) {
        this.json(res, 404, { error: 'Message not found' });
        return;
      }
      const session = this.storage.chatSessionRepo.getSession(sessionId);
      if (session && session.userId && session.userId !== authUser.userId) {
        const isAdminOrOwner = authUser.role === 'owner' || authUser.role === 'admin';
        if (!isAdminOrOwner) {
          this.json(res, 403, { error: 'Access denied: this session belongs to another user' });
          return;
        }
      }
      const message = this.storage.chatSessionRepo.getMessage(sessionId, messageId);
      if (!message) {
        this.json(res, 404, { error: 'Message not found' });
        return;
      }
      this.json(res, 200, { message });
      return;
    }

    if (path.match(/^\/api\/sessions\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const sessionId = path.split('/')[3]!;
      if (this.storage) await this.storage.chatSessionRepo.deleteSession(sessionId);
      this.json(res, 204, {});
      return;
    }

    // ── Channel messages ───────────────────────────────────────────────────
    if (path.match(/^\/api\/channels\/[^/]+\/messages$/) && req.method === 'GET') {
      const channel = decodeURIComponent(path.split('/')[3]!);
      if (!this.storage) {
        this.json(res, 200, { messages: [], hasMore: false });
        return;
      }
      const limit = parseInt(url.searchParams.get('limit') ?? '50');
      const before = url.searchParams.get('before') ?? undefined;
      const result = await this.storage.channelMessageRepo.getMessages(channel, limit, before);
      this.json(res, 200, result);
      return;
    }

    if (path.match(/^\/api\/channels\/[^/]+\/messages$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const channel = decodeURIComponent(path.split('/')[3]!);
      const body = await this.readBody(req);
      const text = (body['text'] as string) ?? '';
      const images = (body['images'] as string[] | undefined)?.filter(Boolean);
      const fileNames = (body['fileNames'] as string[] | undefined)?.filter(Boolean);
      const resolvedIdentity = this.orgService.resolveHumanIdentity(authUser.userId);
      const senderId = authUser.userId;
      const senderName = resolvedIdentity?.name ?? (body['senderName'] as string) ?? 'You';
      const mentions = (body['mentions'] as string[]) ?? [];
      const targetAgentId = body['targetAgentId'] as string | undefined;
      const replyToId = body['replyToId'] as string | undefined;
      const orgId = (body['orgId'] as string) ?? 'default';

      if (!text.trim() && !images?.length) {
        this.json(res, 400, { error: 'Message text or images required' });
        return;
      }

      // Persist user-attached images to local disk so the agent gets a real
      // path anchor ("抓手") it can read/process. Public URLs are NOT built here
      // — the agent calls upload_reference(path) itself when it needs one.
      const persistedImages = persistChatImages(images, fileNames, channel);
      const imagePaths = persistedImages.map(p => p.path);

      // Persist user message (notes/DM may be image-only — store in metadata)
      let userMsg: ChannelMsg | undefined;
      if (this.storage) {
        const meta: Record<string, unknown> = this.imageMeta(images);
        userMsg = await this.storage.channelMessageRepo.append({
          orgId,
          channel,
          senderId,
          senderType: 'human',
          senderName,
          text,
          mentions,
          replyToId,
          ...(Object.keys(meta).length ? { metadata: meta } : {}),
        });
      }

      // Broadcast unread update for channel message
      if (userMsg) {
        this.ws.broadcastUnreadUpdate(`channel:${channel}`, userMsg.id);
      }

      // DM / personal-notepad channels never route to agents
      const humanOnly = (body['humanOnly'] as boolean) === true;
      const isHumanChannel = humanOnly || channel.startsWith('notes:') || channel.startsWith('dm:');

      // Build channel context — give agents enough history to understand the full discussion
      const buildChannelContext = async (): Promise<Array<{ role: string; content: string }>> => {
        if (!this.storage) return [];
        try {
          const recent = await this.storage.channelMessageRepo.getMessages(channel, CHANNEL_CONTEXT_MESSAGES);
          return (recent.messages ?? []).map((m: ChannelMsg) => ({
            role: m.senderType === 'agent' ? 'assistant' : 'user',
            content: m.senderType === 'agent'
              ? stripInternalBlocks(m.text)
              : `[${m.senderName}]: ${m.text}`,
          }));
        } catch {
          return [];
        }
      };

      // Resolve reply context if the user is replying to a specific message
      let replyToAgentName: string | undefined;
      let replyToText: string | undefined;
      if (replyToId && this.storage) {
        try {
          const original = this.storage.channelMessageRepo.getMessageById(replyToId);
          if (original) {
            replyToAgentName = original.senderName;
            replyToText = original.text.slice(0, 200);
          }
        } catch { /* best-effort */ }
      }

      // Enrich userMsg with denormalized reply fields for the frontend
      const enrichedUserMsg = userMsg ? {
        ...userMsg,
        ...(replyToAgentName ? { replyToSender: replyToAgentName, replyToText } : {}),
      } : null;

      // Broadcast user message to other members so they see it in real time
      if (enrichedUserMsg) {
        let targetIds: string[] = [];
        if (channel.startsWith('group:')) {
          targetIds = this.resolveChannelHumanIds(channel).filter(id => id !== senderId);
        } else if (channel.startsWith('dm:')) {
          targetIds = channel.slice(3).split(':').filter(id => id !== senderId);
        }
        if (targetIds.length > 0) {
          this.ws.sendToUsers(targetIds, {
            type: 'chat:message',
            payload: {
              channel,
              senderId,
              senderType: 'human',
              senderName,
              text,
              id: enrichedUserMsg.id,
            },
            timestamp: new Date().toISOString(),
          });

          // Create notification bell entry for each recipient
          if (this.hitlService) {
            const preview = text.length > 80 ? text.slice(0, 80) + '…' : text;
            if (channel.startsWith('dm:')) {
              for (const tid of targetIds) {
                this.hitlService.notify({
                  targetUserId: tid,
                  type: 'direct_message',
                  title: senderName,
                  body: preview,
                  priority: 'normal',
                  actionType: 'navigate',
                  actionTarget: JSON.stringify({ path: `/team?dm=${senderId}` }),
                  metadata: { senderId, senderName, channel },
                });
              }
            } else if (channel.startsWith('group:')) {
              const gcName = this.resolveChannelName(channel);
              for (const tid of targetIds) {
                this.hitlService.notify({
                  targetUserId: tid,
                  type: 'group_message',
                  title: `${senderName} in ${gcName}`,
                  body: preview,
                  priority: 'low',
                  actionType: 'navigate',
                  actionTarget: JSON.stringify({ path: `/team?channel=${encodeURIComponent(channel)}` }),
                  metadata: {
                    senderId, senderName, channel, groupName: gcName,
                    i18n: {
                      titleKey: 'notifications.titles.groupMessage',
                      titleParams: { senderName, groupName: gcName },
                    },
                  },
                });
              }
            }
          }
        }
      }

      // ── 人类群消息：点名制投递（D4 / T8）──
      //
      // 一条人类群消息**最多唤醒一个 agent**：
      //   · 有（解析成功的）@   → 只投被点名的人                        （'mentions'）
      //   · 没有 @、频道有 owner → 只投那个 owner（一个，不按团队数乘）   （'channel_owner'）
      //   · 没有 @、也没有 owner → 投创建时间最早的 agent 成员一个       （'earliest_agent'）
      //   · 没有任何可投递 agent → 只落频道历史 + 未读                  （'no_recipient'）
      //
      // 未命中的人**没有丢消息**：用户消息在上面已经落 channel_messages 并广播未读，
      // 他们在频道里看得见，只是不欠这一回合。「谁欠回合」的来源 ——
      // 解析出的 @、`channel-owner.ts` 的 owner、无 owner 的最早 agent 兜底。
      //
      // 刻意**不传 `collectReply`、也不再有逐目标 `postReply` 回写**：群聊里「回不回、
      // 回什么」是 agent 自己的决定（`postReply` 是唯一写点，由 agent 主动调用）。
      // 旧实现 `collectReply: true` + 逐目标回写 = 平台替 agent 决定「你必须回，我替你写回去」，
      // 一条人类消息因此稳定产出 N 个回合 + N 条自动回写。
      if (!isHumanChannel && channel.startsWith('group:')) {
        // D3：花名册（含结构角色）—— @ 解析与投递读结构的**唯一**取值点。
        const roster = this.buildChannelRoster(channel);

        // 人类 @ 了谁：名字 → 成员，按结构角色的 `canBeMentioned` 决定投递 / 可解释拒绝。
        // guest 被 @ ⇒ 明确拒绝（带理由），不再静默丢弃；不在花名册的名字仍不算点名。
        const resolution = resolveMentions(mentions, roster);
        const roleById = new Map(roster.map(m => [m.id, m.role] as const));
        const ownerAgentId = this.resolveChannelOwner(channel);
        // 只有真的没有 owner 才换最早创建的 agent；owner 存在时即使它不可投
        // （例如发送者自己），也不能偷偷改投别人。
        const earliestAgentId = ownerAgentId === null
          ? this.pickEarliestCreatedGroupAgent(channel, roster)
          : null;

        const plan = planGroupDelivery({
          mentionAgentIds: resolution.deliverableAgentIds,
          ownerAgentId,
          earliestAgentId,
          senderId,
          // 投递也读结构角色：guest / 非成员 ⇒ 不投；owner 由 roster 标出（团队群 owner 派生自
          // team.manager_id，不在成员表时按 ownerAgentId 兜底成 'owner'）。
          roleOf: (id) => roleById.get(id) ?? (id === ownerAgentId ? 'owner' : null),
          // 存在性护栏：结构说能投 ≠ 真能投（成员行可能指向已删 agent）。
          isAgent: (id) => {
            try { return Boolean(this.orgService.getAgentManager().getAgent(id)); } catch { return false; }
          },
        });

        if (plan.targetAgentIds.length > 0) {
          const senderInfo = this.orgService.resolveHumanIdentity(senderId);
          this.delivery.deliver({
            orgId, channelKey: channel,
            fromAgentId: senderId, fromAgentName: senderInfo?.name ?? 'Human',
            content: text,
            origin: 'human',
            targetAgentIds: plan.targetAgentIds,
            ...(mentions.length > 0 ? { mentions } : {}),
            // 标记位互斥且都由 plan 给出：点名 ⇒ [MENTIONED]；owner ⇒ [CHANNEL OWNER]；
            // 无 owner 的最早 agent ⇒ [CHANNEL FALLBACK]。
            ...(plan.addressedTargetIds.length > 0 ? { addressedTargetIds: plan.addressedTargetIds } : {}),
            ...(plan.ownerTargetIds.length > 0 ? { ownerTargetIds: plan.ownerTargetIds } : {}),
            ...(plan.fallbackTargetIds.length > 0 ? { fallbackTargetIds: plan.fallbackTargetIds } : {}),
            chainId: newChainId(),
            depth: 1,
          });
        }

        // Return immediately with only the user message
        this.json(res, 200, {
          userMessage: enrichedUserMsg,
          agentMessage: null,
          // guest 被 @：明确告知发送方原因，不静默丢弃（消息仍已落频道历史/未读）。
          ...(resolution.rejected.length > 0 ? { rejectedMentions: resolution.rejected } : {}),
        });
        return;
      }

      // ── Single-agent routing (@mention, non-group, or fallback) ──
      let routedAgentId: string | null | undefined = null;
      if (!isHumanChannel) {
        if (targetAgentId) {
          routedAgentId = targetAgentId;
        } else if (channel.startsWith('group:')) {
          // @mention already handled above; this is a fallback for custom group chats
          routedAgentId = this.orgService.routeMessage(orgId, { text });
        } else {
          routedAgentId = this.orgService.routeMessage(orgId, { text });
        }
      }
      if (!routedAgentId) {
        this.json(res, 200, { userMessage: enrichedUserMsg, agentMessage: null });
        return;
      }
      const agent = this.orgService.getAgentManager().getAgent(routedAgentId);
      const senderInfo = this.orgService.resolveHumanIdentity(senderId);

      // 被人类停止的 agent：不启动、也不静默丢消息 —— 明确告诉人「它停着，启动后才会处理」。
      // 绝不能在这里悄悄 startAgent：那等于替人类推翻他自己按下的停止。
      if (this.orgService.getAgentManager().isStoppedByHuman(routedAgentId)) {
        this.json(res, 200, {
          userMessage: enrichedUserMsg,
          agentMessage: null,
          agentStopped: true,
          notice: 'This agent is stopped. Your message was NOT delivered — start it to resume.',
        });
        return;
      }

      const channelContext = await buildChannelContext();

      let reply: string;
      // 入口不知道自己这条消息在 mailbox 里的 id —— 它由 mailbox 在入队时生成。
      // 只有 `onItemEnqueued` 回调带回来的那个 id 才是真的；任何「最近一条」的
      // 猜测都是时序推断（R3），一旦有并发就会挂错行。
      let enqueuedItemId: string | null = null;
      const toolEvents: Array<{ tool: string; status: 'done' | 'error'; arguments?: unknown; result?: string; durationMs?: number }> = [];
      // C7-B：身份先于消息 —— 入队前就把本轮 WU 准备好。
      const turnRef = routedAgentId
        ? await this.prepareChatTurnWorkUnit(routedAgentId, senderId)
        : null;
      try {
        reply = await agent.sendMessage(text, senderId, senderInfo, {
          sourceType: 'human_chat',
          // 人类直聊 → 'chat'。显式表态，不靠下游 `?? 'chat'`。
          scenario: 'chat',
          channelContext,
          images,
          fileNames,
          imagePaths,
          toolEventCollector: toolEvents,
          // C7-B：本轮 WU 身份随 item 一起落地（不再是入队后回填）。
          workUnitRef: turnRef,
          onItemEnqueued: (item) => {
            enqueuedItemId = item.id;
          },
        });
      } catch (err) {
        const raw = String(err);
        let detail = raw;
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]) as {
              error?: { message?: string };
              message?: string;
            };
            detail = parsed.error?.message ?? parsed.message ?? raw;
          } catch {
            /* keep raw */
          }
        }

        // Persist error as a channel message so it survives page reloads
        let errorMsg: ChannelMsg | undefined;
        if (this.storage) {
          try {
            errorMsg = await this.storage.channelMessageRepo.append({
              orgId,
              channel,
              senderId: routedAgentId,
              senderType: 'system',
              senderName: 'System',
              text: `⚠ AI service error: ${detail.slice(0, 500)}`,
              mentions: [],
            });
          } catch (e) {
            log.warn('Failed to persist channel error message', { error: String(e) });
          }
        }

        const statusCode = raw.includes('402')
          ? 402
          : raw.includes('401')
            ? 401
            : raw.includes('429')
              ? 429
              : 502;
        this.json(res, statusCode, {
          userMessage: enrichedUserMsg,
          agentMessage: errorMsg ?? null,
          error: detail,
        });
        return;
      }

      // Separate clean text from internal process data
      const { thinking, clean: cleanReply } = extractThinkBlocks(reply);
      const metadata: Record<string, unknown> = {};
      if (thinking.length > 0) metadata['thinking'] = thinking;
      if (toolEvents.length > 0) metadata['toolCalls'] = toolEvents;

      // Persist agent reply
      let agentMsg: ChannelMsg | undefined;
      if (this.storage) {
        agentMsg = await this.storage.channelMessageRepo.append({
          orgId,
          channel,
          senderId: routedAgentId,
          senderType: 'agent',
          senderName: agent.config.name,
          text: cleanReply,
          mentions: [],
          metadata: Object.keys(metadata).length > 0 ? metadata as any : undefined,
        });
        void this.persistChatTurn(routedAgentId, text, reply, senderId, 0, undefined, enqueuedItemId, this.memorySessionIdOf(agent), turnRef);
      }

      // No WS broadcast here — the HTTP response delivers the agentMessage directly
      // to the requesting client. WS broadcast is only needed for group chat async replies.
      this.json(res, 200, {
        userMessage: enrichedUserMsg,
        agentMessage: agentMsg ?? {
          id: `tmp_${Date.now()}`,
          channel,
          senderId: routedAgentId,
          senderType: 'agent',
          senderName: agent.config.name,
          text: cleanReply,
          mentions: [],
          metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
          createdAt: new Date(),
        },
      });
      return;
    }

    // Attachments — 内容寻址的图片/文件字节（base64 已从消息行里出库）。
    // 前端拿到的是 `/api/attachments/<sha>`，<img src> 直接可用，所以 UI 无需改动。
    if (path.startsWith('/api/attachments/') && req.method === 'GET') {
      const sha = path.slice('/api/attachments/'.length);
      if (!/^[a-f0-9]{64}$/.test(sha)) { this.json(res, 400, { error: 'Invalid attachment id' }); return; }
      const got = this.storage?.attachmentStore?.get?.(sha);
      if (!got) { this.json(res, 404, { error: 'Attachment not found' }); return; }
      res.writeHead(200, {
        'Content-Type': got.mime,
        'Content-Length': String(got.buf.length),
        // 内容寻址 ⇒ 同一 sha 的字节永不改变，可永久缓存
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end(got.buf);
      return;
    }

    // Agents
    if (path === '/api/agents' && req.method === 'GET') {
      // lean=1: light payload for pickers/searchers that only need id/name/role/status.
      // Skips the per-agent runtime + conservator derivation and skill-warning lookups
      // below — the bulk of this endpoint's CPU cost and payload. Live-status views keep
      // the default; full detail is also available on GET /api/agents/:id.
      // It still carries `runtime.wait` (the eye-layer summary) — see the lean branch.
      const lean = url.searchParams.get('lean') === '1';
      let agents = this.orgService.getAgentManager().listAgents() as Array<Record<string, unknown>>;
      // Merge avatarUrl from storage
      if (this.storage) {
        const dbAgents = this.storage.agentRepo.listAll();
        const avatarMap = new Map(dbAgents.filter((a: any) => a.avatarUrl).map((a: any) => [a.id, a.avatarUrl]));
        // 显示用头衔覆盖（与 avatarUrl 同一套合并方式）：Team Chat 头部点改的那一行。
        // 列表接口的 role 原本直接来自角色模板，这里用本 Agent 的 profile 覆盖它。
        const titleMap = new Map<string, string>();
        for (const row of dbAgents as Array<{ id: string; profile?: { displayTitle?: string } | null }>) {
          const t = row.profile?.displayTitle;
          if (t) titleMap.set(row.id, t);
        }
        if (avatarMap.size > 0 || titleMap.size > 0) {
          agents = agents.map(a => {
            const av = avatarMap.get(a.id as string);
            const t = titleMap.get(a.id as string);
            return av || t ? { ...a, ...(av ? { avatarUrl: av } : {}), ...(t ? { role: t } : {}) } : a;
          });
        }
      }
      // Mark the org-level Secretary so UI can hide delete/move without brittle role-string checks.
      const orgSecretaryId = this.orgService.findOrgSecretary?.()?.id;
      if (orgSecretaryId) {
        agents = agents.map(a =>
          a.id === orgSecretaryId ? { ...a, isOrgSecretary: true, protected: true } : a
        );
      }
      if (this.gateway) {
        const extRegs = this.gateway.listRegistrations();
        const disconnectedIds = new Set(
          extRegs.filter(r => !r.connected && r.markusAgentId).map(r => r.markusAgentId!)
        );
        agents = agents.map(a =>
          disconnectedIds.has(a.id as string) ? { ...a, status: 'offline' } : a
        );
      }
      if (lean) {
        // A picker that renders a wait still needs "waiting for what, back by when". The
        // summary is derived by the SAME function the full list and the detail endpoint
        // use, so a lean surface can never show "not waiting" for a resting agent. The
        // heavy per-agent derivation (phase / conservator / skill warnings) stays skipped.
        this.json(res, 200, {
          agents: agents.map(a => ({
            ...a,
            runtime: { wait: summarizeWait(safeLiveWaits(this, a.id as string)) },
          })),
        });
        return;
      }
      // OB-1: 把「笼统的思考中」展开为可读运行阶段 —— idle/thinking/running/
      // waiting-dependency/degraded/blocked/error/offline + 阻塞依赖标题 + 最近活动。
      // 纯派生（buildAgentRuntimeInfo），不回写共享 AgentStatus，不影响旧 UI 对
      // status 字段的既有判断。
      const taskLookup = (tid: string) => this.taskService.getTask(tid);
      agents = agents.map(a => {
        const listItem = a as unknown as {
          id: string;
          status: string;
          currentTaskId?: string;
          currentActivity?: AgentActivity;
          lastError?: string;
          lastErrorAt?: string;
        };
        const runtime = buildAgentRuntimeInfo(
          {
            agentId: listItem.id,
            status: listItem.status,
            currentTaskId: listItem.currentTaskId,
            currentActivity: listItem.currentActivity,
            lastHeartbeat: (a as any).lastHeartbeat,
            lastProgressAt: (a as any).lastProgressAt,
            lastError: listItem.lastError,
            lastErrorAt: listItem.lastErrorAt,
            tokensUsedToday: (a as any).tokensUsedToday,
            activeTaskIds: (a as any).activeTaskIds,
            // R9-3: the live subscription records are the ONLY source for
            // "waiting for what / back by when"; the summary is derived from
            // them here so list and detail share one derivation.
            waits: safeLiveWaits(this, listItem.id),
          },
          taskLookup,
        );
        // 重构 1（Conservator 统一仲裁）：OB-2 疑似卡死（stall）+ OB-3 脏态（dirty）收敛为
        // 单一 evaluateConservator 判定 —— 展示 path 只读派生，不回写状态；真实兜底由周期
        // Conservator（start 时守卫启动）执行。payload 形状与旧 runtime.stall / runtime.dirty 完全兼容。
        const verdict = evaluateConservator(
          {
            agentId: listItem.id,
            status: listItem.status,
            currentTaskId: listItem.currentTaskId,
            currentActivity: listItem.currentActivity,
            lastHeartbeat: (a as any).lastHeartbeat,
            lastProgressAt: (a as any).lastProgressAt,
            lastError: listItem.lastError,
            lastErrorAt: listItem.lastErrorAt,
            tokensUsedToday: (a as any).tokensUsedToday,
            activeTaskIds: (a as any).activeTaskIds,
          },
          taskLookup,
          undefined,
          DEFAULT_CONSERVATOR_CONFIG,
        );
        return { ...a, runtime: { ...runtime, stall: verdict.stall, dirty: verdict.dirty } };
      });
      // H9: surface "assigned skill is not installed" per agent. The list payload carries
      // ONLY the non-empty `missing` array (never the `available` catalog) so a large org
      // does not ship dozens of full skill catalogs on every poll. Full detail (missing +
      // available) is on GET /api/agents/:id. Warnings are stamped on the Agent instance
      // at create/restore time (see core skill-warnings.ts); listAgents() returns plain
      // summaries, so we look up the live instance here.
      const skillAgentManager = this.orgService.getAgentManager();
      agents = agents.map(a => {
        try {
          const inst = skillAgentManager.getAgent(a.id as string);
          const w = getAgentSkillWarnings(inst);
          if (w && w.missing.length > 0) {
            return { ...a, skillWarnings: { missing: w.missing } };
          }
        } catch { /* agent unloaded between list and lookup — skip silently */ }
        return a;
      });
      this.json(res, 200, { agents });
      return;
    }

    if (path === '/api/agents' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const agentName = body['name'] as string;
      const roleName = body['roleName'] as string;
      if (!agentName?.trim()) {
        this.json(res, 400, { error: 'name is required' });
        return;
      }
      if (agentName.length > 100) {
        this.json(res, 400, { error: 'name must be 100 characters or fewer' });
        return;
      }
      const orgId = (body['orgId'] as string) ?? 'default';

      // Sanitize: strip HTML tags from name to prevent XSS
      const sanitizedName = stripHtmlTags(agentName);
      if (sanitizedName !== agentName) {
        log.warn('XSS sanitization applied to agent name', { original: agentName, sanitized: sanitizedName });
      }

      const agent = await this.orgService.hireAgent({
        name: sanitizedName,
        roleName: roleName?.trim() || undefined,
        orgId,
        teamId: body['teamId'] as string | undefined,
        skills: body['skills'] as string[] | undefined,
        agentRole: body['agentRole'] as 'manager' | 'worker' | undefined,
        tools: body['tools'] as AgentToolHandler[] | undefined,
      });
      this.auditService?.record({
        orgId,
        type: 'agent_hire',
        action: 'hire_agent',
        detail: `Agent "${agent.config.name}" hired`,
        userId: authUser?.userId,
        agentId: agent.id,
        success: true,
        metadata: { roleName: agent.role.name, teamId: body['teamId'] },
      });
      this.json(res, 201, {
        agent: {
          id: agent.id,
          name: agent.config.name,
          role: agent.role.name,
          agentRole: agent.config.agentRole,
          status: agent.getState().status,
          skills: agent.config.skills ?? [],
        },
      });
      return;
    }

    if (path.match(/^\/api\/agents\/[^/]+\/evolve-from-message$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage unavailable' });
        return;
      }
      const agentId = path.split('/')[3]!;
      const body = await this.readBody(req);
      const parentSessionId = (body['parentSessionId'] as string | undefined)?.trim();
      const sourceMessageId = (body['sourceMessageId'] as string | undefined)?.trim();
      const sourceText = (body['sourceText'] as string | undefined)?.trim();
      const userNote = (body['userNote'] as string | undefined)?.trim();

      if (!parentSessionId) {
        this.json(res, 400, { error: 'parentSessionId is required' });
        return;
      }

      try {
        this.orgService.getAgentManager().getAgent(agentId);
      } catch {
        this.json(res, 404, { error: 'Agent not found' });
        return;
      }

      const parent = this.storage.chatSessionRepo.getSession(parentSessionId);
      if (!parent || parent.agentId !== agentId) {
        this.json(res, 400, { error: 'parentSessionId must be a personal DM session for this agent' });
        return;
      }
      if (parent.userId && parent.userId !== authUser.userId) {
        this.json(res, 403, { error: 'parentSessionId is not your DM session with this agent' });
        return;
      }

      const hist = await this.storage.chatSessionRepo.getMessages(parentSessionId, 80);
      const { transcript, truncated, focusMarked } = formatEvolveTranscript(
        hist.messages.map((m: { id: string; role: string; content: string; createdAt: Date | string; metadata?: unknown }) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
          metadata: (m.metadata ?? null) as EvolveSourceMessage['metadata'],
        })),
        { focusMessageId: sourceMessageId, focusText: sourceText },
      );

      const child = this.storage.chatSessionRepo.createSession(agentId, authUser.userId);
      this.storage.chatSessionRepo.updateSessionMetadata(child.id, {
        kind: 'evolution',
        parentSessionId,
        sourceMessageId: sourceMessageId || undefined,
        sourceAgentId: agentId,
        sourceExcerpt: (sourceText || transcript).slice(0, 240),
        createdFrom: 'remember_button',
      });
      this.storage.chatSessionRepo.updateLastMessage(child.id, 'Remember / Evolution');

      const seedPrompt = buildEvolveSeedPrompt({
        parentSessionId,
        evolutionSessionId: child.id,
        sourceMessageId,
        userNote,
        transcript,
        truncated,
      });

      this.json(res, 200, {
        sessionId: child.id,
        agentId,
        seedPrompt,
        truncated,
        focusMarked,
        parentSessionId,
      });
      return;
    }

    if (path.match(/^\/api\/agents\/[^/]+\/(start|stop|cancel-processing|daily-report|message)$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const agentId = parts[3];
      const action = parts[4];

      if (action === 'start') {
        await this.orgService.getAgentManager().startAgent(agentId!, { cause: 'human' });
        this.ws.broadcastAgentUpdate(agentId!, 'idle');
        this.json(res, 200, { status: 'started' });
        return;
      }
      if (action === 'stop') {
        await this.orgService.getAgentManager().stopAgent(agentId!);
        this.ws.broadcastAgentUpdate(agentId!, 'offline');
        this.json(res, 200, { status: 'stopped' });
        return;
      }
      if (action === 'cancel-processing') {
        try {
          const agent = this.orgService.getAgentManager().getAgent(agentId!);
          // 并发模式下按 target（sessionId/itemId）定向取消，避免取消错 worker。
          const body = await this.readBody(req).catch(() => undefined);
          const target = body && typeof body === 'object'
            ? { itemId: (body as { itemId?: string }).itemId, sessionId: (body as { sessionId?: string }).sessionId }
            : undefined;
          agent.cancelActiveStream(target);
          this.json(res, 200, { status: 'cancelled' });
        } catch (err) {
          this.json(res, 404, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      if (action === 'daily-report') {
        const agent = this.orgService.getAgentManager().getAgent(agentId!);
        const report = await agent.generateDailyReport();
        this.json(res, 200, { agentId: agentId!, report });
        return;
      }
      if (action === 'message') {
        const body = await this.readBody(req);
        const stream = body['stream'] as boolean | undefined;
        const senderId = authUser.userId;
        const sessionId = body['sessionId'] as string | undefined ?? undefined;
        const images = (body['images'] as string[] | undefined)?.filter(Boolean);
        const fileNames = (body['fileNames'] as string[] | undefined)?.filter(Boolean);
        const isRetry = body['isRetry'] as boolean | undefined;
        const isResume = body['isResume'] as boolean | undefined;

        // A resume must bind to an existing conversation. Without a sessionId
        // the backend would `startNewSession()` and hand the model a bare
        // "[Continue…]" prompt with zero history — silently discarding context.
        // Reject instead of fabricating a fresh session.
        if (isResume && !sessionId) {
          this.json(res, 400, { error: 'isResume requires an existing sessionId' });
          return;
        }

        const replyTo = body['replyTo'] as { id: string; sender: string; text: string } | undefined;
        const baseSenderInfo = this.orgService.resolveHumanIdentity(senderId);
        const isFirstConversation = this.storage
          ? !this.storage.chatSessionRepo.hasAnySessions(senderId)
          : false;
        const senderInfo = baseSenderInfo
          ? { ...baseSenderInfo, isFirstConversation }
          : undefined;
        const agent = this.orgService.getAgentManager().getAgent(agentId!);

        // (The isResume/sessionId guard lives above, right after the request body
        // is read — it must run BEFORE the agent lookup so a malformed resume never
        // reaches agent state. It used to be copy-pasted a second time here.)

        this.ws.broadcastAgentUpdate(agentId!, 'working');

        // Prepare session restoration data but DON'T apply it eagerly.
        // Session context is applied when the mailbox item is actually processed,
        // preventing corruption of an in-progress stream's session state.
        let sessionRestoreData: { dbSessionId: string; messages: Array<{ role: string; content: string }>; isRetry?: boolean; preferredMemorySessionId?: string | null } | null | undefined;
        if (!sessionId) {
          // Explicit new chat: the worker starts a fresh session.
          sessionRestoreData = null;
        } else if (this.storage) {
          try {
            if (isRetry) {
              this.storage.chatSessionRepo.deleteLastExchange(sessionId);
            }
            const histResult = await this.storage.chatSessionRepo.getMessages(sessionId, SESSION_RESTORE_MAX_MESSAGES);
            sessionRestoreData = {
              dbSessionId: sessionId,
              messages: histResult.messages.map((m: { role: string; content: string }) => ({ role: m.role, content: m.content })),
              isRetry: !!isRetry,
              // A persisted binding lets restore reattach to the RICH memory
              // session instead of rebuilding a thin context from chat_messages.
              preferredMemorySessionId: this.readMemorySessionBinding(sessionId),
            };
          } catch (err) {
            // IMPORTANT: do NOT collapse "history load failed" into "new chat".
            // `undefined` means "identity unknown — keep the current session";
            // `null` would silently start an empty conversation and drop context.
            log.warn('Failed to load session history — keeping current session identity', { sessionId, error: String(err) });
            sessionRestoreData = undefined;
          }
        } else {
          // No storage ⇒ we cannot tell whether this is an existing conversation.
          // Never fabricate a "new chat" on missing information.
          sessionRestoreData = undefined;
        }
        // Session context is ALWAYS handed to the mailbox item and applied at
        // PROCESSING time, inside the worker workspace that actually runs the turn.
        // It used to be applied right here (HTTP thread) whenever the agent was
        // idle — but that writes to the ROOT workspace, so the worker that picked
        // the item up never saw it and silently began an empty session, losing the
        // conversation it was in.

        const userText = body['text'] as string;
        /**
         * 消息身份（Stage 1）：客户端铸 id，服务端**接受它们作为行主键**。
         *
         * 为什么要这样：客户端在按发送键那一刻就已经渲染了乐观气泡（且只能拿临时 id），
         * 服务端再自铸 `cm_*`，两者只能事后靠「相邻启发式」对账 —— 每次对不上就是一个
         * 重复气泡，重连则给同一个回合成两行。
         *
         * 兼容：不传 = 完全走旧行为（本层自铸 id），老客户端/脚本不受影响。
         * 格式：客户端必须铸 `cm_*` 形状（与既有主键同构），否则就是在污染数据格式。
         */
        const readMsgId = (key: string): string | undefined => {
          const v = body[key];
          return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
        };
        const userMessageId = readMsgId('userMessageId');
        const assistantMessageId = readMsgId('assistantMessageId');
        // The user's own typed words (without injected context chips), used to
        // derive a clean session title. Absent for retries / non-UI clients.
        const titleSource = typeof body['titleSource'] === 'string' ? body['titleSource'] : undefined;
        // ── Context-chip sidecar (card 7, ⑩) ─────────────────────────────────
        // The composer sends chips as STRUCTURE (kind / label / offset / length)
        // alongside the flat `text`. They are stored on the user message's
        // metadata so the sent bubble can re-highlight them; the model still sees
        // only `text` — the payload is already substituted in place there.
        //
        // Contract note: `chat_messages.metadata` is a free-form JSON blob that is
        // persisted verbatim and returned by the message reads, so this needs NO
        // schema change and NO client migration. Validation is server-side and
        // bounded: unknown kinds are kept as strings but shapes that would break
        // the renderer (bad offsets) are dropped. Omitting `chips` (every older
        // client) persists nothing — old rows keep rendering as plain text.
        const chipPlacements = ((): Array<{ kind: string; label: string; offset: number; length: number }> | undefined => {
          const raw = body['chips'];
          if (!Array.isArray(raw)) return undefined;
          const out: Array<{ kind: string; label: string; offset: number; length: number }> = [];
          for (const item of raw) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            const kind = typeof rec['kind'] === 'string' ? rec['kind'].slice(0, 32) : '';
            const offset = Number(rec['offset']);
            const length = Number(rec['length']);
            if (!kind || !Number.isFinite(offset) || !Number.isFinite(length)) continue;
            if (offset < 0 || length <= 0 || offset + length > userText.length) continue;
            out.push({
              kind,
              label: typeof rec['label'] === 'string' ? rec['label'].slice(0, 200) : '',
              offset,
              length,
            });
            if (out.length >= 50) break;
          }
          return out.length > 0 ? out : undefined;
        })();
        const chipsMeta = chipPlacements ? { chips: chipPlacements } : undefined;
        // Persist user-attached files (any type incl. pasted images) to local
        // disk under ~/.markus so the agent gets a real path anchor.
        const persistedAttachments = persistChatImages(images, fileNames, agentId!);
        const imagePaths = persistedAttachments.map(p => p.path);
        // Persist plain user text; inject reply context only into the LLM turn so
        // reload does not show the quoted agent message inside the user bubble.
        const agentText = replyTo
          ? `[REPLY] The user is replying to ${replyTo.sender}'s message:\n"""\n${replyTo.text.slice(0, 4000)}\n"""\n\n${userText}`
          : userText;
        const inject = body['inject'] as boolean | undefined;

        if (inject) {
          if (this.storage && sessionId) {
            await this.persistUserMessage(agentId!, userText, senderId, images, sessionId, replyTo, chipsMeta, titleSource);
          }
          // C8：追随消息（用户在 agent 正在输出时打字）同样是这一回合的工作 ——
          // 以前这里不传回合身份，于是这一行 `work_unit_ref = NULL`、台账里也
          // 从未建过该回合的 WorkUnit，最终表现为同一面板上「处理中 1」与
          // 「正在运行 0」同时存在。round 与回合开始时同源（消息在回合结束后
          // 才落库），所以这里算出的是**同一个 ref**，不是新开一个。
          const followUpRef = await this.prepareChatTurnWorkUnit(agentId!, senderId, sessionId ?? null);
          agent.injectFollowUp(agentText, senderId, senderInfo, images, { workUnitRef: followUpRef });
          this.json(res, 200, { injected: true });
          return;
        }

        // Wrap persistUserMessage to bind DB session → memory session on first message.
        // Always persist the plain userText (ignore SSE handler's agent-facing text).
        const bindingPersist = async (
          aId: string, _text: string, sId?: string, imgs?: string[], sessId?: string,
        ): Promise<{ sessionId: string; messageId: string } | null> => {
          const persisted = await this.persistUserMessage(aId, userText, sId, imgs, sessId, replyTo, chipsMeta, titleSource, userMessageId);
          // NOTE: 这里以前会顺手做两件「写绑定」的事（agent.bindDbSession +
          // persistMemorySessionBinding）。两者都跑在 HTTP 线程上、读的是 root 工作区，
          // 并发下只会写下陈旧/空绑定。绑定现在由处理该消息的 worker 写，持久化则在
          // 回合结束后按 DB id 定向查询回写（见 persistTurnSessionBinding）。
          return persisted ? { sessionId: persisted.sessionId, messageId: persisted.messageId } : null;
        };

        if (stream) {
          // Pass deferred session restore when agent is busy — it will be applied
          // at mailbox processing time to avoid corrupting an in-progress session.
          const deferredRestore = sessionRestoreData;
          // Optional ONE-SHOT model override, honoured only from the explicit
          // request body. Session-level overrides are deliberately no longer
          // read: a model belongs to the AGENT (its own binding) or to global
          // routing, never to a single conversation — otherwise two sessions of
          // the same agent could silently run a different model than the
          // composer shows.
          const overrideProvider = typeof body['provider'] === 'string' ? body['provider'].trim() : '';
          const overrideModel = typeof body['model'] === 'string' ? body['model'].trim() : '';
          if (overrideProvider && overrideModel) {
            agent.setTurnModelOverride({ provider: overrideProvider, model: overrideModel });
          } else {
            // Clear any leftover override. `setTurnModelOverride` persists on the
            // agent workspace (not per-request), so without this an override sent
            // once would pin the agent's model for every later turn — the agent
            // would keep using a model the composer no longer shows.
            agent.setTurnModelOverride(null);
          }

          // C7-B：团队聊天的 SSE 入口也要在**入队前**拿到本轮 WU 身份。
          // 漏了这一处，就像 2026-11-14 那次：三个入口只改了两个。
          // 2026-11-14 二次修正：**必须把入口已知的 sessionId 传进去** —— 不传就让
          // 函数自己去猜「最新会话」，而它猜的是主会话，于是本轮 WU 落到旧 ref 上。
          const turnRef = await this.prepareChatTurnWorkUnit(agentId!, senderId, sessionId ?? null);
          const sseHandler = new SSEHandler({
            agentId: agentId!,
            agent,
            userText: agentText,
            images,
            fileNames,
            imagePaths,
            senderId,
            senderInfo,
            sessionId,
            // 服务端事件与落库用同一个 assistant 消息 id：
            // 「这条消息」与「这个气泡」从此是同一个身份，不需要客户端再猜。
            messageId: assistantMessageId,
            wsBroadcaster: this.ws,
            persistUserMessage: bindingPersist,
            deleteUserMessage: (messageId: string) => {
              this.storage?.chatSessionRepo.deleteMessage(messageId);
            },
            // SSEHandler 只认 5 个参数的契约；id 用闭包绑定，不改它的接口（少一个跨层契约）。
            persistAssistantMessage: (sid: string | null, aid: string, reply: string, tokens?: number, meta?: unknown) =>
              this.persistAssistantMessage(sid, aid, reply, tokens, meta, assistantMessageId),
            executionStreamRepo: this.storage?.executionStreamRepo,
            isResume,
            sessionRestore: deferredRestore,
            activeStreams: this.activeStreams,
            // C7-B：身份随 item 一起入队（不是入队后回填）。
            workUnitRef: turnRef,
          });

          await sseHandler.handle(res);
        } else {
          const userMsgPersisted = await bindingPersist(agentId!, userText, senderId, images, sessionId);
          const persistedSessionId = userMsgPersisted?.sessionId ?? null;
          const toolEvents: Array<{ tool: string; status: 'done' | 'error'; arguments?: unknown; result?: string; durationMs?: number }> = [];
          let reply: string;
          const deferredRestoreNonStream = sessionRestoreData;
          // C7-B：非流式团队聊天同样「身份先于消息」。
          const turnRef = await this.prepareChatTurnWorkUnit(agentId!, senderId, persistedSessionId);
          let enqueuedItemId: string | null = null;
          try {
            reply = await agent.sendMessage(agentText, senderId, senderInfo, {
              // 非流式团队聊天 = 人类直聊 → 'chat'（显式表态）。
              scenario: 'chat',
              images, fileNames, imagePaths, toolEventCollector: toolEvents,
              workUnitRef: turnRef,
              onItemEnqueued: (item) => { enqueuedItemId = item.id; },
              // 把本轮 DB 会话 id 显式交给处理该消息的分身：它用它写 DB→memory 绑定。
              // 以前这里什么都不传，于是新对话的首条消息根本落不下绑定 —— 第二条
              // 只能从瘦 DB 重建（明明是同一个会话，却换了个内存会话）。
              ...(persistedSessionId ? { dbSessionId: persistedSessionId } : {}),
              ...(deferredRestoreNonStream !== undefined ? { sessionRestore: deferredRestoreNonStream } : {}),
            });
          } catch (err) {
            const errText = `⚠ AI service error: ${String(err).slice(0, 500)}`;
            void this.persistAssistantMessage(
              persistedSessionId, agentId!, errText, 0, { isError: true },
            );
            throw err;
          }
          this.json(res, 200, { reply, sessionId: persistedSessionId });
          // 模拟验证发现的缺口：这个分支以前从不收口 → 每个回合留一条永久 running。
          this.settleChatTurnWorkUnit(agentId!, turnRef, {
            memorySessionId: this.memorySessionIdOf(agent),
            mailboxItemId: enqueuedItemId,
          });
          const { thinking, clean: cleanReply } = extractThinkBlocks(reply);
          // Single shared constructor — keeps this path's segments byte-identical in
          // shape to what the SSE path persists (same fields, incl. `createdAt`).
          const segments = buildNonStreamingSegments({ thinking, toolEvents, cleanReply });
          const meta = segments ? { segments } : undefined;
          void this.persistAssistantMessage(
            persistedSessionId,
            agentId!,
            reply,
            agent.getState().tokensUsedToday,
            meta
          );
        }

        const _st = agent.getState();
        this.ws.broadcastAgentUpdate(agentId!, _st.status, { lastError: _st.lastError, lastErrorAt: _st.lastErrorAt, currentActivity: _st.currentActivity });
        return;
      }
    }

    if (path.match(/^\/api\/agents\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;

      // Validate agent exists before deletion
      try {
        this.orgService.getAgentManager().getAgent(agentId);
      } catch {
        this.json(res, 404, { error: 'Agent not found' });
        return;
      }

      if (this.orgService.isProtectedAgent(agentId)) {
        this.json(res, 403, { error: 'The Secretary agent is a protected system agent and cannot be deleted.' });
        return;
      }
      const agentExists = this.orgService.getAgentManager().listAgents().some(a => a.id === agentId);
      if (!agentExists) {
        this.json(res, 404, { error: 'Agent not found' });
        return;
      }
      if (this.gateway) {
        const extReg = this.gateway.listRegistrations().find(r => r.markusAgentId === agentId);
        if (extReg) {
          await this.gateway.unregister(extReg.externalAgentId, extReg.orgId);
        }
      }
      const purgeFiles = url.searchParams.get('purgeFiles') === 'true';
      // purgeFiles 才涉及不可控大小的目录删除 → 交给后台任务，202 受理。
      // 不带 purgeFiles 时只剩内存/DB 记账，本来就快，保持 200 兼容既有调用方。
      let jobId: string | undefined;
      if (purgeFiles) {
        try {
          ({ jobId } = await this.orgService.requestAgentDeletion(agentId, { purgeFiles: true }));
        } catch (err) {
          // Path validation is fail-closed: nothing was deleted, nothing written.
          if ((err as { code?: string }).code === 'UNSAFE_DELETE_PATH') {
            this.json(res, 400, {
              error: 'UNSAFE_DELETE_PATH',
              message: String((err as Error).message ?? err),
            });
            return;
          }
          throw err;
        }
      } else {
        await this.orgService.fireAgent(agentId, { purgeFiles: false });
      }
      this.auditService?.record({
        orgId: 'default',
        type: 'agent_fire',
        action: 'fire_agent',
        detail: `Agent ${agentId} removed`,
        userId: authUser?.userId,
        agentId,
        success: true,
        metadata: { purgeFiles, jobId },
      });
      // `deleted: true` = 已从 registry / DB / 运行时卸载，**不表示盘上文件已消失**。
      // `status` 与 team 同口径：只在真有 job 时出现（jobId 为 null 时不存在该字段）。
      this.json(res, purgeFiles ? 202 : 200, {
        deleted: true,
        purgedFiles: purgeFiles,
        ...(purgeFiles ? { jobId: jobId ?? null, ...(jobId ? { status: 'pending' } : {}) } : {}),
      });
      return;
    }

    // ── Group Chats ──────────────────────────────────────────────────────────────
    if (path === '/api/group-chats' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const orgId = url.searchParams.get('orgId') ?? 'default';
      const userId = authUser.userId;
      const isAdmin = authUser.role === 'owner' || authUser.role === 'admin';
      const teams = this.orgService.listTeamsWithMembers(orgId);
      const teamChats = teams.map(t => ({
        id: `group:${t.id}`,
        name: t.name,
        type: 'team' as const,
        teamId: t.id,
        memberCount: t.members.length,
        channelKey: `group:${t.id}`,
        // D4：团队群的 owner 由 team.manager_id 派生（不落群成员表）。这里只是把它读出来给 UI。
        ownerId: this.resolveChannelOwner(`group:${t.id}`),
      }));
      const customChats = this.storage?.groupChatRepo
        ? (isAdmin
            ? this.storage.groupChatRepo.list(orgId)
            : this.storage.groupChatRepo.listByMember(orgId, userId)
          ).map((c: any) => ({
            id: c.id,
            name: c.name,
            type: 'custom' as const,
            creatorId: c.creatorId,
            creatorName: c.creatorName,
            memberCount: c.memberCount,
            channelKey: c.channelKey,
            // D4：自建群的 owner 来自 group_chat_members.role='owner'。
            ownerId: this.resolveChannelOwner(c.channelKey),
          }))
        : [];
      this.json(res, 200, { chats: [...teamChats, ...customChats] });
      return;
    }

    if (path === '/api/group-chats' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const name = body['name'] as string;
      const orgId = (body['orgId'] as string) ?? 'default';
      const creatorId = body['creatorId'] as string;
      const creatorName = body['creatorName'] as string;
      const memberIds = body['memberIds'] as string[] | undefined;
      const memberTypes = body['memberTypes'] as Record<string, string> | undefined;
      const memberNames = body['memberNames'] as Record<string, string> | undefined;
      if (!name) {
        this.json(res, 400, { error: 'name is required' });
        return;
      }
      if (!this.storage?.groupChatRepo) {
        this.json(res, 500, { error: 'Storage not initialized' });
        return;
      }
      const members = (memberIds ?? []).map(id => {
        const mType = (memberTypes?.[id] ?? 'agent') as 'human' | 'agent';
        let mName = memberNames?.[id] ?? id;
        if (mType === 'agent') {
          try { mName = this.orgService.getAgentManager().getAgent(id)?.config?.name ?? mName; } catch { /* */ }
        }
        return { id, type: mType, name: mName };
      });
      // Auto-add creator as a human member if not already included
      if (creatorId && !members.some(m => m.id === creatorId)) {
        members.unshift({ id: creatorId, type: 'human', name: creatorName ?? 'Unknown' });
      }
      // D4 + 2026-12-28：建群必须选负责人，不能留空等全员兜底。
      const rawOwnerId = body['ownerId'];
      const ownerId = typeof rawOwnerId === 'string' ? rawOwnerId.trim() : '';
      if (!ownerId) {
        this.json(res, 400, { error: 'ownerId is required: choose an agent member as the group owner' });
        return;
      }
      if (!members.some(m => m.id === ownerId && m.type === 'agent')) {
        this.json(res, 400, { error: 'ownerId must be an agent member of this group' });
        return;
      }
      const gc = this.storage.groupChatRepo.create({ orgId, name, creatorId, creatorName, members, ownerId });
      this.ws?.broadcast({
        type: 'chat:group_created',
        payload: { chatId: gc.channelKey, name, creatorId, creatorName },
        timestamp: new Date().toISOString(),
      });
      this.json(res, 201, {
        chat: {
          id: gc.id, name: gc.name, type: 'custom', creatorId: gc.creatorId,
          creatorName: gc.creatorName, channelKey: gc.channelKey, memberCount: gc.members.length,
          members: gc.members.map((m: { memberId: string; memberName: string; memberType: string }) => ({ id: m.memberId, name: m.memberName, type: m.memberType })),
        },
      });
      return;
    }

    // GET /api/group-chats/:id — get group chat details
    if (path.match(/^\/api\/group-chats\/[^/]+$/) && req.method === 'GET') {
      const gcId = path.split('/').pop()!;
      if (!this.storage?.groupChatRepo) { this.json(res, 500, { error: 'Storage not initialized' }); return; }
      const gc = this.storage.groupChatRepo.getById(gcId);
      if (!gc) { this.json(res, 404, { error: 'Group chat not found' }); return; }
      this.json(res, 200, {
        chat: {
          id: gc.id, name: gc.name, type: 'custom', channelKey: gc.channelKey,
          creatorId: gc.creatorId, creatorName: gc.creatorName,
          // D4：谁该回 —— 读的是 role 列本身，不是再算一遍。
          ownerId: this.storage.groupChatRepo.getOwner(gc.id),
          members: gc.members.map((m: any) => ({ id: m.memberId, name: m.memberName, type: m.memberType, role: m.role })),
        },
      });
      return;
    }

    // PATCH /api/group-chats/:id — update group chat name / channel owner (D4)
    if (path.match(/^\/api\/group-chats\/[^/]+$/) && req.method === 'PATCH') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const gcId = path.split('/').pop()!;
      if (!this.storage?.groupChatRepo) { this.json(res, 500, { error: 'Storage not initialized' }); return; }
      const repo = this.storage.groupChatRepo;
      const body = await this.readBody(req);

      // 频道归属：role 列唯一的写入口，且只写这一列。
      //
      // 团队群的 owner **不在**这张表里 —— 它由 teams.manager_id 派生（一个事实一个写者）。
      // 所以对 group:<teamId> 的 owner 请求必须显式拒绝，而不是在群成员表里再存一份
      // 「覆盖值」：那样团队设置说 A、群成员表说 B，没有任何一方是权威。
      if ('ownerId' in body) {
        if (gcId.startsWith('group:') && !gcId.startsWith('group:custom:')) {
          this.json(res, 400, {
            error: 'team channel owner is derived from the team manager; change the team manager instead',
            channelKey: gcId,
            ownerId: this.resolveChannelOwner(gcId),
          });
          return;
        }
        const gc = repo.getById(gcId);
        if (!gc) { this.json(res, 404, { error: 'Group chat not found' }); return; }
        const rawOwnerId = body['ownerId'];
        const ownerId = typeof rawOwnerId === 'string' && rawOwnerId.length > 0 ? rawOwnerId : null;
        if (ownerId === null) {
          repo.clearOwner(gcId);
        } else if (!repo.setOwner(gcId, ownerId)) {
          // owner 必须是群里的 agent 成员 —— 否则库里会留下一个指不到人的 owner。
          this.json(res, 400, { error: 'ownerId must be an agent member of this group' });
          return;
        }
        this.ws?.broadcast({
          type: 'chat:group_updated',
          payload: { chatId: gc.channelKey, ownerId },
          timestamp: new Date().toISOString(),
        });
      }

      const newName = body['name'] as string;
      if (newName) repo.updateName(gcId, newName);
      const gcAfter = repo.getById(gcId);
      if (!gcAfter) { this.json(res, 404, { error: 'Group chat not found' }); return; }
      this.json(res, 200, { ok: true, channelKey: gcAfter.channelKey, ownerId: repo.getOwner(gcAfter.id) });
      return;
    }

    // DELETE /api/group-chats/:id — delete group chat
    if (path.match(/^\/api\/group-chats\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const gcId = path.split('/').pop()!;
      if (!this.storage?.groupChatRepo) { this.json(res, 500, { error: 'Storage not initialized' }); return; }
      this.storage.groupChatRepo.delete(gcId);
      this.ws?.broadcast({ type: 'chat:group_deleted', payload: { chatId: gcId }, timestamp: new Date().toISOString() });
      this.json(res, 200, { ok: true });
      return;
    }

    // POST /api/group-chats/:id/members — add member
    if (path.match(/^\/api\/group-chats\/[^/]+\/members$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const gcId = path.split('/')[3]!;
      if (!this.storage?.groupChatRepo) { this.json(res, 500, { error: 'Storage not initialized' }); return; }
      const body = await this.readBody(req);
      // 入口闭集校验：`as 'human'|'agent'` 是盲 cast，不是校验。不校验的话 `{memberType:'robot'}`
      // 会原样进 repo：旧 `INSERT OR IGNORE` 吞掉 CHECK 违反 ⇒ 假 200，现 `ON CONFLICT` 会真抛 ⇒ 500。
      // 客户端传错是 400，不是 500。
      const rawMemberId = body['memberId'];
      if (typeof rawMemberId !== 'string' || rawMemberId.trim() === '') {
        this.json(res, 400, { error: 'memberId is required' });
        return;
      }
      const rawMemberType = body['memberType'] ?? 'agent';
      if (rawMemberType !== 'human' && rawMemberType !== 'agent') {
        this.json(res, 400, { error: 'memberType must be human|agent' });
        return;
      }
      const memberId = rawMemberId;
      const memberType: 'human' | 'agent' = rawMemberType;
      let memberName = body['memberName'] as string ?? memberId;
      if (memberType === 'agent') {
        try { memberName = this.orgService.getAgentManager().getAgent(memberId)?.config?.name ?? memberName; } catch { /* */ }
      }
      this.storage.groupChatRepo.addMember(gcId, memberId, memberType, memberName);
      this.ws?.broadcast({ type: 'chat:group_updated', payload: { chatId: gcId }, timestamp: new Date().toISOString() });
      this.json(res, 200, { ok: true });
      return;
    }

    // DELETE /api/group-chats/:id/members/:memberId — remove member
    if (path.match(/^\/api\/group-chats\/[^/]+\/members\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const gcId = parts[3]!;
      const memberId = parts[5]!;
      if (!this.storage?.groupChatRepo) { this.json(res, 500, { error: 'Storage not initialized' }); return; }
      this.storage.groupChatRepo.removeMember(gcId, memberId);
      this.ws?.broadcast({ type: 'chat:group_updated', payload: { chatId: gcId }, timestamp: new Date().toISOString() });
      this.json(res, 200, { ok: true });
      return;
    }

    // Teams
    if (path === '/api/teams' && req.method === 'GET') {
      const orgId = url.searchParams.get('orgId') ?? 'default';
      const teams = this.orgService.listTeamsWithMembers(orgId);
      const ungrouped = this.orgService.listUngroupedMembers(orgId);
      const allMembers = [
        ...teams.flatMap(t => (t.members as unknown as Record<string, unknown>[])),
        ...(ungrouped as unknown as Record<string, unknown>[]),
      ];
      const agentIds = [...new Set(allMembers.filter(m => m.type === 'agent').map(m => m.id as string))];
      const userIds = [...new Set(allMembers.filter(m => m.type !== 'agent').map(m => m.id as string))];

      const avatarMap = new Map<string, string>();
      if (this.storage?.agentRepo) {
        for (const id of agentIds) {
          const a = this.storage.agentRepo.findById(id);
          if (a?.avatarUrl) avatarMap.set(id, a.avatarUrl);
        }
      }
      if (this.storage?.userRepo) {
        for (const id of userIds) {
          const u = this.storage.userRepo.findById(id);
          if (u?.avatarUrl) avatarMap.set(id, u.avatarUrl);
        }
      }

      const enrichMember = (m: Record<string, unknown>) => {
        const av = avatarMap.get(m.id as string);
        return av ? { ...m, avatarUrl: av } : m;
      };
      const enrichedTeams = teams.map(t => ({ ...t, members: (t.members as unknown as Record<string, unknown>[]).map(enrichMember) }));
      const enrichedUngrouped = (ungrouped as unknown as Record<string, unknown>[]).map(enrichMember);
      this.json(res, 200, { teams: enrichedTeams, ungrouped: enrichedUngrouped });
      return;
    }

    if (path === '/api/teams' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const body = await this.readBody(req);
      const orgId = (body['orgId'] as string) ?? authUser.orgId ?? 'default';
      const name = body['name'] as string;
      if (!name) {
        this.json(res, 400, { error: 'name is required' });
        return;
      }
      const team = await this.orgService.createTeam(
        orgId,
        name,
        body['description'] as string | undefined
      );
      // Notify Chat page so the new team appears as a group chat
      this.ws?.broadcast({
        type: 'chat:group_created',
        payload: {
          chatId: `group:${team.id}`,
          name: team.name,
          creatorId: authUser.userId,
          creatorName: '',
        },
        timestamp: new Date().toISOString(),
      });
      this.json(res, 201, { team });
      return;
    }

    if (path.match(/^\/api\/teams\/[^/]+$/) && req.method === 'PATCH') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      const body = await this.readBody(req);
      const team = await this.orgService.updateTeam(teamId, {
        name: body['name'] as string | undefined,
        description: body['description'] as string | undefined,
        managerId: body['managerId'] as string | undefined,
        managerType: body['managerType'] as 'human' | 'agent' | undefined,
      });
      this.json(res, 200, { team });
      return;
    }

    if (path.match(/^\/api\/teams\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      const deleteMembers = url.searchParams.get('deleteMembers') === 'true';
      const purgeFiles = url.searchParams.get('purgeFiles') === 'true';
      // 请求路径只记账：引用清理 + 一条删除任务行在一个事务里落库，文件清理交给
      // 后台 runner。返回 202 而不是 200 —— 「已受理」是准确的语义：目录还在被删。
      // 为什么不能 await：成员家目录可能含 196 万文件的 worktrees，同步/等待式递归
      // 删除会占满单线程事件循环，全站请求排队（历史事故）。
      let jobId: string | undefined;
      try {
        // 防御：一个只返回 void 的旧实现/桩不应该把路由变成 500 —— 没有 jobId 就
        // 只是「重活已就地异步处理」，响应仍然准确（202 受理）。
        const result = await this.orgService.deleteTeam(teamId, deleteMembers, { purgeFiles });
        jobId = result?.jobId;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'TEAM_NOT_FOUND') {
          this.json(res, 404, { error: 'Team not found' });
          return;
        }
        if (code === 'UNSAFE_DELETE_PATH') {
          // Fail-closed: no row written, no team removed, no directory touched.
          this.json(res, 400, {
            error: 'UNSAFE_DELETE_PATH',
            message: String((err as Error).message ?? err),
          });
          return;
        }
        throw err;
      }
      // `deleted: true` 只表示「已从 registry 与各 agent 配置里卸载」——**不表示盘上
      // 文件已消失**。文件活由一个后台 job 负责，所以真正可轮询的事实是 jobId。
      // `status` 只在真有 job 时出现：jobId 为 null 却说 pending，就是「没有任务却说
      // 已受理、进行中」——与 skills 的假 'done' 同一类谎，只修一处就是双口径。
      this.json(res, 202, {
        deleted: true,
        purgedFiles: purgeFiles,
        jobId: jobId ?? null,
        ...(jobId ? { status: 'pending' } : {}),
      });
      return;
    }

    // ── Deletion jobs（删除异步化）────────────────────────────────────────────
    // 前端在 202 之后轮询这里拿状态；启动后也可用列表接口恢复「删除中」的条目。
    if (path.match(/^\/api\/deletion-jobs\/[^/]+$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const jobId = path.split('/')[3]!;
      const job = this.deletionJobs?.get(jobId);
      // Org-scoped, same as the list endpoint above. 404 — not 403 — because 403
      // would confirm "this job exists" to another org. A job carries labels
      // (team/member names) and absolute `paths`, so a cross-org read is a leak.
      if (!job || job.orgId !== (authUser.orgId ?? 'default')) {
        this.json(res, 404, { error: 'Deletion job not found' });
        return;
      }
      this.json(res, 200, { job });
      return;
    }

    // Explicit retry of a failed delete. `failed` is terminal BY DESIGN — this is its
    // only exit, so an operator never has to UPDATE the table by hand (and nobody
    // gets to be a second writer). Only `failed` may be requeued; anything else is
    // 409, so a retry can never resurrect or double-run a live job.
    if (path.match(/^\/api\/deletion-jobs\/[^/]+\/retry$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const jobId = path.split('/')[3]!;
      const job = this.deletionJobs?.get(jobId);
      // Same org gate as GET: an outsider must not be able to retry (or even
      // learn about) another org's delete. 404 keeps the existence unknowable.
      if (!job || job.orgId !== (authUser.orgId ?? 'default')) {
        this.json(res, 404, { error: 'Deletion job not found' });
        return;
      }
      if (!this.deletionJobs?.retry(jobId)) {
        this.json(res, 409, {
          error: 'DELETION_JOB_NOT_FAILED',
          message: `Only a failed job can be retried (current status: ${job.status})`,
        });
        return;
      }
      this.auditService?.record({
        orgId: job.orgId,
        type: 'deletion_job_retry',
        action: 'retry_deletion',
        detail: `Deletion job ${jobId} requeued (${job.kind})`,
        userId: authUser?.userId,
        success: true,
        metadata: { jobId, kind: job.kind },
      });
      this.json(res, 202, { job: this.deletionJobs?.get(jobId) ?? job, status: 'pending' });
      return;
    }

    if (path === '/api/deletion-jobs' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      // Org-scoped: one org must never see (or be blocked by) another org's deletes.
      const orgId = (authUser as { orgId?: string }).orgId ?? 'default';
      const statusParam = url.searchParams.get('status');
      const statuses = statusParam ? statusParam.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const limit = Number(url.searchParams.get('limit') ?? 50);
      this.json(res, 200, {
        jobs: this.deletionJobs?.list(orgId, statuses, Number.isFinite(limit) ? limit : 50) ?? [],
      });
      return;
    }

    if (path.match(/^\/api\/teams\/[^/]+\/members$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      const body = await this.readBody(req);
      const memberId = body['memberId'] as string;
      const memberType = body['memberType'] as 'human' | 'agent';
      if (!memberId || !memberType) {
        this.json(res, 400, { error: 'memberId and memberType are required' });
        return;
      }
      this.orgService.addMemberToTeam(teamId, memberId, memberType);
      this.ws.broadcastTeamUpdate(teamId, { action: 'member-added', memberId });
      this.json(res, 200, { ok: true });
      return;
    }

    if (path.match(/^\/api\/teams\/[^/]+\/members\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const parts = path.split('/');
      const teamId = parts[3]!;
      const memberId = parts[5]!;
      this.orgService.removeMemberFromTeam(teamId, memberId);
      this.ws.broadcastTeamUpdate(teamId, { action: 'member-removed', memberId });
      this.json(res, 200, { ok: true });
      return;
    }

    // Team batch start
    if (path.match(/^\/api\/teams\/[^/]+\/start$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      try {
        const result = await this.orgService.startTeamAgents(teamId);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 404, { error: String(err) });
      }
      return;
    }

    // Team batch stop
    if (path.match(/^\/api\/teams\/[^/]+\/stop$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      try {
        const result = await this.orgService.stopTeamAgents(teamId);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 404, { error: String(err) });
      }
      return;
    }

    // Team batch pause (alias for stop)
    if (path.match(/^\/api\/teams\/[^/]+\/pause$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      try {
        const result = await this.orgService.stopTeamAgents(teamId);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 404, { error: String(err) });
      }
      return;
    }

    // Team batch resume (alias for start)
    if (path.match(/^\/api\/teams\/[^/]+\/resume$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Insufficient permissions' });
        return;
      }
      const teamId = path.split('/')[3]!;
      try {
        const result = await this.orgService.startTeamAgents(teamId);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 404, { error: String(err) });
      }
      return;
    }

    // Team agent status
    if (path.match(/^\/api\/teams\/[^/]+\/status$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const teamId = path.split('/')[3]!;
      const statuses = this.orgService.getTeamAgentStatuses(teamId);
      this.json(res, 200, { agents: statuses });
      return;
    }

    // Team files (announcements, norms, etc.)
    if (path.match(/^\/api\/teams\/[^/]+\/files$/) && req.method === 'GET') {
      const teamId = path.split('/')[3]!;
      const dir = this.orgService.getTeamDataDir(teamId);
      if (!existsSync(dir)) {
        this.json(res, 200, { files: [] });
        return;
      }
      const files = readdirSync(dir).filter(f => f.endsWith('.md'));
      this.json(res, 200, { files });
      return;
    }

    if (path.match(/^\/api\/teams\/[^/]+\/files\/[^/]+$/) && req.method === 'GET') {
      const parts = path.split('/');
      const teamId = parts[3]!;
      const filename = decodeURIComponent(parts[5]!);
      if (filename.includes('..') || filename.includes('/')) {
        this.json(res, 400, { error: 'Invalid filename' });
        return;
      }
      const filePath = join(this.orgService.getTeamDataDir(teamId), filename);
      if (!existsSync(filePath)) {
        this.json(res, 404, { error: 'File not found' });
        return;
      }
      const content = readFileSync(filePath, 'utf-8');
      this.json(res, 200, { filename, content });
      return;
    }

    if (path.match(/^\/api\/teams\/[^/]+\/files\/[^/]+$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const teamId = parts[3]!;
      const filename = decodeURIComponent(parts[5]!);
      if (filename.includes('..') || filename.includes('/')) {
        this.json(res, 400, { error: 'Invalid filename' });
        return;
      }
      const body = await this.readBody(req);
      const content = body['content'] as string | undefined;
      const dir = this.orgService.getTeamDataDir(teamId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, filename), content ?? '', 'utf-8');
      this.json(res, 200, { ok: true });
      return;
    }

    // Roles
    if (path === '/api/roles' && req.method === 'GET') {
      const roleNames = this.orgService.listAvailableRoles();
      const roles = roleNames.map(name => {
        try {
          const details = this.orgService.getRoleDetails(name);
          return {
            id: name,
            name,
            description: details.description ?? '',
            category: details.category ?? 'custom',
          };
        } catch {
          return { id: name, name, description: '', category: 'custom' };
        }
      });
      this.json(res, 200, { roles });
      return;
    }

    if (path.startsWith('/api/roles/') && req.method === 'GET') {
      const roleName = path.split('/')[3]!;
      const role = this.orgService.getRoleDetails(roleName);
      this.json(res, 200, { role });
      return;
    }

    // Tasks
    if (await handleTasksRoutes(this, req, res, path, url)) return;
    if (path === '/api/deliverables' && req.method === 'GET') {
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const q = url.searchParams.get('q') ?? undefined;
      const projectId = url.searchParams.get('projectId') ?? undefined;
      const agentId = url.searchParams.get('agentId') ?? undefined;
      const taskId = url.searchParams.get('taskId') ?? undefined;
      const type = url.searchParams.get('type') as any ?? undefined;
      const status = url.searchParams.get('status') as any ?? undefined;
      const artifactType = url.searchParams.get('artifactType') as any ?? undefined;
      const source = url.searchParams.get('source') as any ?? undefined;
      const offset = url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined;
      const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
      const { results, total } = this.deliverableService.search({ query: q, projectId, agentId, taskId, type, status, artifactType, source, offset, limit });
      this.json(res, 200, { results, total });
      return;
    }

    if (path === '/api/deliverables/health' && req.method === 'GET') {
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const agentId = url.searchParams.get('agentId') ?? undefined;
      const missingIds = this.deliverableService.checkFileHealth(agentId);
      this.json(res, 200, { missingFiles: missingIds });
      return;
    }

    if (path === '/api/deliverables' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const body = await this.readBody(req);
      try {
        const d = await this.deliverableService.create({
          type: body['type'] as any,
          title: body['title'] as string,
          summary: body['summary'] as string,
          reference: body['reference'] as string,
          format: body['format'] as string | undefined,
          tags: body['tags'] as string[],
          taskId: body['taskId'] as string,
          agentId: body['agentId'] as string,
          projectId: body['projectId'] as string,
          requirementId: body['requirementId'] as string,
          source: body['source'] as any,
          knowledgeRoot: body['knowledgeRoot'] as string | undefined,
          content: body['content'] as string | undefined,
        });
        this.json(res, 201, { deliverable: d });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/deliverables\/[^/]+$/) && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const delivId = path.split('/')[3]!;
      try {
        const d = await this.deliverableService.get(delivId);
        if (!d) { this.json(res, 404, { error: 'Deliverable not found' }); return; }
        this.json(res, 200, { deliverable: d });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/deliverables\/[^/]+$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const delivId = path.split('/')[3]!;
      const body = await this.readBody(req);
      try {
        const d = await this.deliverableService.update(delivId, {
          title: body['title'] as string | undefined,
          summary: body['summary'] as string | undefined,
          reference: body['reference'] as string | undefined,
          format: body['format'] as string | undefined,
          tags: body['tags'] as string[] | undefined,
          status: body['status'] as any,
          type: body['type'] as any,
          source: body['source'] as any,
          knowledgeRoot: body['knowledgeRoot'] as string | undefined,
          content: body['content'] as string | undefined,
          hubShareId: body['hubShareId'] as string | null | undefined,
          shareStatus: body['shareStatus'] as string | null | undefined,
          shareUrl: body['shareUrl'] as string | null | undefined,
          shareVisibility: body['shareVisibility'] as string | null | undefined,
          shareReason: body['shareReason'] as string | null | undefined,
        });
        if (!d) { this.json(res, 404, { error: 'Deliverable not found' }); return; }
        this.json(res, 200, { deliverable: d });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/deliverables\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const delivId = path.split('/')[3]!;
      await this.deliverableService.remove(delivId);
      this.json(res, 200, { status: 'removed' });
      return;
    }

    if (await handleTasksRoutes(this, req, res, path, url)) return;

    // Organizations
    if (path === '/api/orgs' && req.method === 'GET') {
      const orgs = this.orgService.listOrganizations();
      this.json(res, 200, { orgs });
      return;
    }

    if (path === '/api/orgs' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const org = await this.orgService.createOrganization(
        body['name'] as string,
        (body['ownerId'] as string) ?? authUser.userId
      );
      this.json(res, 201, { org });
      return;
    }

    // ─── 组织标识（org slug）—— 只读镜像，写入在 markus.global ────────────
    //
    // slug 的唯一意义是 Hub 上的全局唯一命名空间（`hub_organizations.slug` 上有
    // UNIQUE INDEX）。本机不提供写入口：离线时无法判断名字是否已被占，写了也会被
    // 下次登录的 syncHubOrgIdentity 覆盖 —— 那是个会静默回滚用户的陷阱。
    // 本端点只做读取，供 UI 展示 Hub 镜像下来的值。
    const orgSlugMatch = path.match(/^\/api\/orgs\/([^/]+)\/slug$/);
    if (orgSlugMatch) {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const orgId = orgSlugMatch[1]!;
      const repo = this.storage?.orgRepo as
        | {
            findOrgById?: (id: string) => { id: string; orgSlug: string | null; hubOrgId?: string | null } | undefined;
            countBoundAddresses?: (id: string) => number;
          }
        | undefined;
      if (!repo?.findOrgById) {
        this.json(res, 503, { error: 'org repository not available', code: 'ORG_REPO_UNAVAILABLE' });
        return;
      }
      const org = repo.findOrgById(orgId);
      if (!org) {
        this.json(res, 404, { error: 'Organization not found', code: 'ORG_NOT_FOUND' });
        return;
      }
      // 仅本组织 owner 可声明：slug 是全局唯一的地址段，不能让成员改走别人的名字。
      if (authUser.role !== 'owner' || authUser.orgId !== orgId) {
        this.json(res, 403, {
          error: 'Only the organization owner can set its address prefix',
          code: 'NOT_ORG_OWNER',
        });
        return;
      }

      if (req.method === 'GET') {
        const issuedAddresses = repo.countBoundAddresses?.(orgId) ?? 0;
        this.json(res, 200, {
          orgId,
          orgSlug: org.orgSlug,
          hubOrgId: org.hubOrgId ?? null,
          // 已签发地址的组织不能改 slug（否则已发出的地址会变成悬空引用）。
          issuedAddresses,
          locked: issuedAddresses > 0,
        });
        return;
      }

      this.json(res, 405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
      return;
    }

    // C10-C: cross_org_policy elevation — human-only (owner/admin), audited.
    // The service re-validates the actor against the users table; this gate is
    // the role check, not a second source of the human/agent decision.
    const crossOrgPolicyMatch = path.match(/^\/api\/orgs\/([^/]+)\/cross-org-policy$/);
    if (crossOrgPolicyMatch && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'cross_org_policy change requires owner or admin', code: 'FORBIDDEN' });
        return;
      }
      const body = await this.readBody(req);
      const policy = body['policy'];
      if (policy !== 'observe' && policy !== 'auto') {
        this.json(res, 400, { error: "policy must be 'observe' or 'auto'" });
        return;
      }
      try {
        const result = await this.orgService.setCrossOrgPolicy(crossOrgPolicyMatch[1]!, policy, authUser.userId);
        this.json(res, 200, { ok: true, ...result });
      } catch (err) {
        this.json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // C10-F: external_ingress — the org-level inbound switch. Read is a member
    // action (everyone needs to know whether the door is open); write is
    // owner/admin and human-only, mirrored structurally in
    // OrganizationService.setExternalIngress (users-table actor + audit row).
    const externalIngressMatch = path.match(/^\/api\/orgs\/([^/]+)\/external-ingress$/);
    if (externalIngressMatch) {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const orgId = externalIngressMatch[1]!;
      if (req.method === 'GET') {
        const org = this.orgService.getOrganization(orgId);
        if (!org) { this.json(res, 404, { error: 'organization not found' }); return; }
        const policy = (org as { externalIngress?: string }).externalIngress ?? 'off';
        this.json(res, 200, { policy });
        return;
      }
      if (req.method === 'POST') {
        if (authUser.role !== 'owner' && authUser.role !== 'admin') {
          this.json(res, 403, { error: 'external_ingress change requires owner or admin', code: 'FORBIDDEN' });
          return;
        }
        const body = await this.readBody(req);
        const policy = body['policy'];
        if (!isExternalIngressPolicy(policy)) {
          this.json(res, 400, { error: "policy must be 'off', 'observe' or 'accept'" });
          return;
        }
        try {
          const result = await this.orgService.setExternalIngress(orgId, policy, authUser.userId);
          this.json(res, 200, { ok: true, ...result });
        } catch (err) {
          this.json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }

    // Team export — read all team directory files
    if (path.match(/^\/api\/teams\/[^/]+\/export$/) && req.method === 'GET') {
      const teamId = path.split('/')[3]!;
      try {
        const team = this.orgService.getTeam(teamId);
        if (!team) { this.json(res, 404, { error: 'Team not found' }); return; }
        const teamDataDir = this.orgService.getTeamDataDir(teamId);
        const files: Record<string, string> = {};
        if (teamDataDir && existsSync(teamDataDir)) {
          for (const fname of readdirSync(teamDataDir)) {
            const fpath = join(teamDataDir, fname);
            try {
              files[fname] = readFileSync(fpath, 'utf-8');
            } catch { /* skip */ }
          }
        }

        // Include member agent role files under members/{slug}/
        const agentManager = this.orgService.getAgentManager();
        const roleFileNames = ['ROLE.md', 'POLICIES.md', 'CONTEXT.md', 'HEARTBEAT.md'];
        for (const agentId of team.memberAgentIds ?? []) {
          try {
            const agent = agentManager.getAgent(agentId);
            const roleDir = this.resolveAgentRoleDir(agent);
            if (!roleDir) continue;
            const slug = kebab(agent.config.name, agentId);
            for (const fname of roleFileNames) {
              const fpath = join(roleDir, fname);
              if (existsSync(fpath)) {
                try { files[`members/${slug}/${fname}`] = readFileSync(fpath, 'utf-8'); } catch { /* skip */ }
              }
            }
          } catch { /* agent may not exist */ }
        }

        this.json(res, 200, { files, team: { id: team.id, name: team.name, description: team.description } });
      } catch {
        this.json(res, 404, { error: `Team not found: ${teamId}` });
      }
      return;
    }

    // Skill files — read all files from a skill directory
    if (path.match(/^\/api\/skills\/[^/]+\/files$/) && req.method === 'GET') {
      const skillName = decodeURIComponent(path.split('/')[3]!);
      const skillDir = join(homedir(), '.markus', 'skills', skillName);
      const files: Record<string, string> = {};
      if (existsSync(skillDir)) {
        for (const fname of readdirSync(skillDir)) {
          const fpath = join(skillDir, fname);
          try {
            files[fname] = readFileSync(fpath, 'utf-8');
          } catch { /* skip */ }
        }
      }
      if (Object.keys(files).length === 0) {
        this.json(res, 404, { error: `Skill not found: ${skillName}` });
      } else {
        this.json(res, 200, { files });
      }
      return;
    }

    // Agent mind state — current attention, focus, mailbox snapshot
    if (path.match(/^\/api\/agents\/[^/]+\/mind$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        this.json(res, 200, agent.getMindState());
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent mailbox — queued items + enriched history (decisions + activity)
    if (path.match(/^\/api\/agents\/[^/]+\/mailbox$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      const limit = parseInt(url.searchParams.get('limit') ?? '50', 10);
      const offset = parseInt(url.searchParams.get('offset') ?? '0', 10);
      const status = url.searchParams.get('status') ?? undefined;
      const category = url.searchParams.get('category') ?? undefined;
      const sourceType = url.searchParams.get('sourceType') ?? undefined;
      // 列表单条正文的截断上限。实测 human_chat 单条可达 ~100KB，
      // 50 条 = 2.68MB；收起态用不到全文，展开时走 /mailbox/:itemId 取。
      const CONTENT_PREVIEW_CHARS = 800;
      // 单条详情：列表把正文截到 800 字，展开时用 `?itemId=` 取那一条的全文。
      const itemId = url.searchParams.get('itemId') ?? undefined;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const queued = agent.getMailbox().getQueuedItems();

        let sourceTypes: string[] | undefined;
        if (sourceType) {
          sourceTypes = sourceType.split(',').map(s => s.trim()).filter(Boolean);
        } else if (category) {
          const { MAILBOX_CATEGORIES } = await import('@markus/shared');
          const cat = MAILBOX_CATEGORIES[category as keyof typeof MAILBOX_CATEGORIES];
          if (cat) sourceTypes = cat.types;
        }

        let history: Array<Record<string, unknown>> = [];
        // ── 实体解析：一条记录属于哪件事，名字从**实体表**取 ──────────────
        //
        // 为什么在这里而不是前端：名字不在 `work_unit.ref` 里（那是 `(实体,轮次)`
        // 的序列化键），在 `tasks` / `chat_sessions` 自己的 title 列里。前端用正则
        // 反解 ref 再拼「任务 tsk_xxx」是把派生键当结构源，且永远拿不到名字。
        //
        // 旧数据必须能读（main 上的历史行）：`workUnitRef` 大量为 NULL，且实体行
        // 可能已被删。所以解析失败一律**降级到短 id 标签**，绝不返回空。
        // 实体解析的唯一写者是 worklog-entity.ts 的纯函数（可被行为测试逐条钉死）。
        // 名字从实体表取，经注入点访问 storage；IM 人类会话读入口声明的 channelKey。
        const resolveEntity = createWorklogEntityResolver({
          agentId,
          taskTitle: id => this.taskService?.getTask(id)?.title,
          requirementTitle: id =>
            (this.storage?.requirementRepo?.findById?.(id) as { title?: string } | undefined)?.title,
          chatSessionTitle: id =>
            (this.storage?.chatSessionRepo?.getSession?.(id) as { title?: string } | undefined)?.title,
        });
        // ── 工作记录：左栏 = 实体分组（服务端聚合 + 分页）───────────
        // 聚合必须在**整段历史**上做，否则实体计数会随当前页漂移。
        const wrmode = url.searchParams.get('mode') ?? '';
        const entityKey = url.searchParams.get('entity') ?? '';
        /** 左栏实体类别筛选：`task` / `requirement` / `channel` / `none`（空 = 全部）。 */
        const entityKindFilter = (url.searchParams.get('entityKind') ?? '').trim();
        const SCAN = Math.min(Number.parseInt(url.searchParams.get('scan') ?? '5000', 10) || 5000, 50000);
        /** 状态的唯一读取归一：`status=bounced` 必须能命中历史 `dropped` 行（反之亦然）。 */
        const statusWanted = status ? normalizeSignalStatus(status) : undefined;
        // ── 实体归属的读路径：SQL 索引，不是内存扫描 ──────────────────────
        // 此处原为「拉最多 5000 行 → 逐行 resolveEntity → 内存分组 → 15s 缓存」。它把
        // 「未判定归属」和「判定为无归属」都塞进 `entity_id IS NULL`，且回填时显式跳过
        // `kind === 'none'`，于是「历史记录」这一桶每次打开概览、每点一次分组都要重扫
        // 整段历史（每行还要查 tasks / chat_sessions 取标题）。
        // 现在归属落在 `entity_kind/entity_id` 列上，由 `idx_mailbox_entity` 承担分组与
        // 分页；未判定的行只解析一次就写回。工作记录不收的两类遥测（`heartbeat`、无归属
        // 的 `callback_result`）在 storage 的查询条件里统一排除 —— 左栏计数与右栏列表
        // 因此永远同一个宇宙。
        /** 当前 agent 里**陈旧** processing 行数（与「清理」按钮同一判据）。 */
        const staleProcessingCount = (() => {
          try { return agent.getMailbox().countStaleProcessing(); } catch { return 0; }
        })();

        if (wrmode === 'groups' && this.storage?.mailboxRepo) {
          const repo = this.storage.mailboxRepo;
          // ── 慢路径只留给「未判定」的行 ──────────────────────────────────
          // `entity_id IS NULL` 原先同时表示「还没解析过」和「解析出来就是无归属」，
          // 而回填时又显式跳过 `kind === 'none'` —— 于是「历史记录」这一桶永远保持
          // NULL、永远重算：打开概览、每点一次分组都要重扫整段历史并逐行查
          // tasks/chat_sessions。现在「判定为无归属」也落库（`entity_id = ''` 作哨兵），
          // NULL 只剩「未判定」：这个集合只减不增，第二次请求起就是纯 SQL 聚合。
          // ① 逻辑上不可能有归属的遥测（旧调度器心跳）：一条 UPDATE 标记掉，不排队
          //    进逐条解析 —— 0.12.4 升级上来的库里这类行有几百到几千条。
          try {
            repo.markUnresolvableTelemetryIndexed(agentId);
          } catch {
            /* 标记失败不影响本次返回 */
          }
          // ② 其余未判定行：解析并回填。上限覆盖绝大多数 agent 的全部历史；超出部分
          //    不会被静默丢弃 —— 见下面把 `unresolvedRows` 并进「历史记录」桶。
          try {
            const pending = repo.getUnindexed(agentId, 2000) as unknown as Array<Record<string, unknown>>;
            if (pending.length > 0) {
              repo.setEntityKeys(
                pending.map(row => {
                  const ent = resolveEntity(row as never);
                  return { id: String(row['id']), kind: ent ? ent.kind : 'none', entityId: ent ? ent.id : '' };
                }),
              );
            }
          } catch {
            /* 回填失败不影响本次返回 */
          }
          const unresolvedRows = (() => {
            try {
              return repo.countUnindexed(agentId);
            } catch {
              return 0;
            }
          })();

          const size = Math.min(Math.max(limit, 1), 200);
          // 计数与列表同源：都出自同一条索引查询（`idx_mailbox_entity`）。
          const kindCounts = repo.countWorklogByEntityKind(agentId) as Record<string, number>;
          const rawStatus = repo.countWorklogByStatus(agentId) as Record<string, number>;
          const statusCounts: Record<string, number> = {};
          for (const [s, c] of Object.entries(rawStatus)) {
            const n = normalizeSignalStatus(s);
            statusCounts[n] = (statusCounts[n] ?? 0) + Number(c);
          }
          // 分组数 = 实体数（远小于行数）；一次取全（上限 500）再按类别筛 + 分页。
          type EntityGroup = { kind: string; id: string; count: number; units: number; latestAt: string; sampleId: string };
          const allGroups = repo.getEntityGroups(agentId, { limit: 500, offset: 0, status: statusWanted }) as EntityGroup[];
          const kindScoped = entityKindFilter ? allGroups.filter((g: EntityGroup) => g.kind === entityKindFilter) : allGroups;
          const groups = kindScoped
            .map((g: EntityGroup) => {
              // 实体名只有一个来源：`resolveEntity`（worklog-entity.ts 是唯一写者）。
              // 在这里按 kind 各写一套取名逻辑必然分叉 —— channel 组就是这样丢掉
              // 会话标题的：`cs_*` 在 chat_sessions 里明明有 title，SQL 聚合却拿不到。
              // 取该组最新一行过一遍解析器，名字就回到与旧实现同一条判据上。
              const sample = g.sampleId
                ? (repo.getById(g.sampleId) as unknown as Record<string, unknown> | undefined)
                : undefined;
              const ent = sample ? resolveEntity(sample as never) : null;
              return {
                key: g.kind === 'none' ? 'none:' : `${g.kind}:${g.id}`,
                kind: g.kind,
                id: g.id,
                name: ent?.name ?? '',
                count: g.count,
                units: g.units,
                latestAt: g.latestAt,
              };
            })
            .sort((a, b) => (b.latestAt > a.latestAt ? 1 : b.latestAt < a.latestAt ? -1 : 0));
          // ③ 仍未判定的行（超过单次解析上限的老库）：实体未知，只能归「历史记录」。
          //    它们必须出现在**数字**里 —— 让历史显示得比实际少，比卡顿更糟。
          if (unresolvedRows > 0 && (!entityKindFilter || entityKindFilter === 'none')) {
            const noneGroup = groups.find(g => g.kind === 'none');
            if (noneGroup) noneGroup.count += unresolvedRows;
            else
              groups.push({
                key: 'none:',
                kind: 'none',
                id: '',
                name: '',
                count: unresolvedRows,
                units: 0,
                latestAt: '',
              });
          }
          this.json(res, 200, {
            groups: groups.slice(offset, offset + size),
            totalGroups: kindScoped.length,
            scanned: 0,
            unresolvedRows,
            kindCounts,
            statusCounts,
            staleProcessingCount,
            offset,
            limit: size,
            hasNext: offset + size < groups.length,
          });
          return;
        }

        if (entityKey && this.storage?.mailboxRepo) {
          // ── 工作记录：右栏 = 某实体的**全部**记录（不分页）───────────
          const MAX_ITEMS = 2000;
          const [entKindRaw, ...entIdParts] = entityKey.split(':');
          const entKind = entKindRaw ?? '';
          const entId = entIdParts.join(':');
          // 1) 已回填的行：走 idx_mailbox_entity（快路径，不再扫全量）
          // 「无归属」桶的实体键是 `none:` —— 它的 id **就是**空串，空串是合法键，
          // 不是「缺参数」。此前这里写成 `entKind && entId`，于是「历史记录」永远
          // 走空数组，左侧显示几百条、右侧一条不显示。
          const indexed = (entKind && (entId || entKind === 'none')
            ? this.storage.mailboxRepo.getByEntityKey(agentId, entKind, entId, MAX_ITEMS)
            : []) as unknown as Array<Record<string, unknown>>;
          // 2) 旧行（entity_* 为 NULL）：用**同一个**解析器兜底 —— 旧库照旧可读，
          //    不依赖任何迁移脚本先跑过。
          const legacyAll = this.storage.mailboxRepo.getUnindexed(agentId, SCAN) as unknown as Array<Record<string, unknown>>;
          const legacyMatched = legacyAll.filter(row => {
            const ent = resolveEntity(row as never);
            return (ent ? `${ent.kind}:${ent.id}` : 'none:') === entityKey;
          });
          // 顺手把命中行的解析结果回填，下次就走索引
          // 顺手把命中行的解析结果回填，下次就走索引。
          // 「判定为无归属」也落库（`kind='none'` + 空 id 哨兵）—— 否则右栏这条通路
          // 会把它们一遍遍重新解析，且与 groups 通路的回填口径不一致。
          try {
            this.storage.mailboxRepo.setEntityKeys(
              legacyMatched.map(row => {
                const ent = resolveEntity(row as never);
                return { id: String(row['id']), kind: ent ? ent.kind : 'none', entityId: ent ? ent.id : '' };
              }),
            );
          } catch { /* 回填失败不影响本次返回 */ }
          const matched0 = [...indexed, ...legacyMatched]
            .sort((a, b) => (String(b['queuedAt'] ?? '') > String(a['queuedAt'] ?? '') ? 1 : -1));
          // 右栏必须听筛选片的话：此前这条通路**完全忽略** `status` / `sourceTypes`
          // （只有左栏的 groups 通路应用了它们），于是「切换状态筛选，右栏列表纹丝不动」。
          // 状态比对走读路径归一（`bounced` ↔ 历史 `dropped`）。
          const matched = matched0
            .filter(row => {
              if (!sourceTypes || sourceTypes.length === 0) return true;
              return sourceTypes.includes(String(row['sourceType'] ?? ''));
            })
            .filter(row => !statusWanted || normalizeSignalStatus(String(row['status'] ?? '')) === statusWanted)
            .slice(0, MAX_ITEMS);
          const ids = matched.map(r => String(r['id']));
          const dMap = this.storage.decisionRepo ? this.storage.decisionRepo.getByMailboxItemIds(ids) : new Map<string, unknown[]>();
          const aMap = this.storage.activityRepo ? this.storage.activityRepo.getByMailboxItemIds(ids) : new Map<string, unknown>();
          history = matched.map(row => {
            const enriched: Record<string, unknown> = { ...row };
            enriched.decisions = dMap.get(String(row['id'])) ?? [];
            enriched.entity = resolveEntity(row as never);
            const act = aMap.get(String(row['id'])) as Record<string, unknown> | undefined;
            enriched.activity = act ? {
              id: act.id, type: act.type, label: act.label,
              startedAt: act.startedAt, endedAt: act.endedAt,
              workUnitRef: act.workUnitRef ?? null,
              totalTokens: act.totalTokens, totalTools: act.totalTools, success: act.success,
            } : null;
            // 正文不在列表里带（两条记录路径同一规则）：展开单卡时走 `?itemId=` 取。
            const rawPayload = enriched.payload as Record<string, unknown> | undefined;
            let slim: Record<string, unknown> | undefined = rawPayload;
            const extra = rawPayload?.['extra'] as Record<string, unknown> | undefined;
            if (extra && (extra['sessionHint'] || extra['sessionRestore'])) {
              const se: Record<string, unknown> = { ...extra };
              for (const k of ['sessionHint', 'sessionRestore'] as const) {
                const v = se[k] as Record<string, unknown> | undefined;
                if (!v || typeof v !== 'object' || !('messages' in v)) continue;
                const dropped = v['messages'];
                const copy: Record<string, unknown> = { ...v };
                delete copy['messages'];
                copy['messagesDropped'] = Array.isArray(dropped) ? dropped.length : 0;
                se[k] = copy;
              }
              slim = { ...rawPayload, extra: se };
            }
            const content = slim?.['content'];
            if (typeof content === 'string' && content.length > 0) {
              const lean: Record<string, unknown> = { ...slim };
              delete lean['content'];
              slim = lean;
              enriched.contentTruncated = true;
              enriched.contentLength = content.length;
            }
            if (slim !== rawPayload) enriched.payload = slim;
            return enriched;
          });
          this.json(res, 200, { history, matched: matched.length, truncatedByScan: legacyAll.length >= SCAN, staleProcessingCount });
          return;
        }

        if (itemId && this.storage?.mailboxRepo) {
          // 单条详情：不截断，原样返回全文。
          const one = this.storage.mailboxRepo.getById(itemId);
          if (one) {
            const enriched: Record<string, unknown> = { ...one };
            enriched.entity = resolveEntity(one as unknown as Record<string, unknown>);
            enriched.decisions = this.storage?.decisionRepo
              ? (this.storage.decisionRepo.getByMailboxItemIds([itemId]).get(itemId) ?? [])
              : [];
            history = [enriched];
          }
        } else if (this.storage?.mailboxRepo) {
          const raw = this.storage.mailboxRepo.getHistory(agentId, { limit, offset, sourceTypes, status });
          const itemIds = raw.map((item: { id: string }) => item.id);

          const decisionsMap = this.storage?.decisionRepo
            ? this.storage.decisionRepo.getByMailboxItemIds(itemIds)
            : new Map<string, unknown[]>();
          const activitiesMap = this.storage?.activityRepo
            ? this.storage.activityRepo.getByMailboxItemIds(itemIds)
            : new Map<string, unknown>();

          history = raw.map((item: { id: string; [k: string]: unknown }) => {
            const enriched: Record<string, unknown> = { ...item };
            enriched.decisions = decisionsMap.get(item.id) ?? [];
            enriched.entity = resolveEntity(item);
            const act = activitiesMap.get(item.id) as Record<string, unknown> | undefined;
            enriched.activity = act ? {
              id: act.id,
              type: act.type,
              label: act.label,
              startedAt: act.startedAt,
              endedAt: act.endedAt,
              workUnitRef: act.workUnitRef ?? null,
              totalTokens: act.totalTokens,
              totalTools: act.totalTools,
              success: act.success,
            } : null;
            // 【列表只给摘要】一条 `human_chat` 的 `payload.content` 实测可达 ~100KB，
            // 50 条 = **2.68MB**：每次交互前端都要先 JSON.parse 这份载荷、再在它上面
            // 重新分组/渲染，滚一次又追加 2.68MB。DB 查询只要 48ms，卡的是载荷。
            // 收起态只用 title/subtitle/徽标，用不到全文 → 这里截断并打标记，
            // 展开时前端再走 `GET /agents/:id/mailbox/:itemId` 取全文。
            const rawPayload = enriched.payload as Record<string, unknown> | undefined;
            let slimPayload: Record<string, unknown> | undefined = rawPayload;
            // 【真正的重量在这里】一条 human_chat 实测 ~95KB，其中 **98% 是
            // `payload.extra.sessionHint.messages` 与 `payload.extra.sessionRestore.messages`**
            // —— 同一份会话历史被内嵌了两遍（各约 46KB）。那是**入队时给回合用的路由上下文**，
            // 工作记录列表从不渲染它。列表里只留标量路由字段（kind / dbSessionId / isRetry …），
            // 消息数组丢掉并留一个长度计数，需要时能看出它存在但不再占载荷。
            const extra = rawPayload?.['extra'] as Record<string, unknown> | undefined;
            if (extra && (extra['sessionHint'] || extra['sessionRestore'])) {
              const slimExtra: Record<string, unknown> = { ...extra };
              for (const k of ['sessionHint', 'sessionRestore'] as const) {
                const v = slimExtra[k] as Record<string, unknown> | undefined;
                if (!v || typeof v !== 'object' || !('messages' in v)) continue;
                const dropped = v['messages'];
                const copy: Record<string, unknown> = { ...v };
                delete copy['messages'];
                copy['messagesDropped'] = Array.isArray(dropped) ? dropped.length : 0;
                slimExtra[k] = copy;
              }
              slimPayload = { ...rawPayload, extra: slimExtra };
            }
            // 【列表不带正文】正文只在展开单卡时取（`?itemId=`）。收起态只渲染标题/副标题/
            // 徽标，正文是纯死重量：带着它，每追加一页就多一份 JSON.parse + 对象图遍历，
            // 而「加载过程中」正是体感最卡的时候（加载完不再追加就变顺）。
            const content = slimPayload?.['content'];
            if (typeof content === 'string' && content.length > 0) {
              const lean: Record<string, unknown> = { ...slimPayload };
              delete lean['content'];
              slimPayload = lean;
              enriched.contentTruncated = true;
              enriched.contentLength = content.length;
            }
            if (slimPayload !== rawPayload) enriched.payload = slimPayload;
            return enriched;
          });
        }

        const statusCounts = this.storage?.mailboxRepo?.getStatusCounts(agentId) ?? {};
        const sourceTypeCounts = this.storage?.mailboxRepo?.getSourceTypeCounts(agentId) ?? {};

        this.json(res, 200, {
          queued: queued.map(i => ({
            id: i.id,
            sourceType: i.sourceType,
            priority: i.priority,
            status: i.status,
            summary: i.payload.summary,
            queuedAt: i.queuedAt,
          })),
          queueDepth: queued.length,
          statusCounts,
          sourceTypeCounts,
          staleProcessingCount,
          history,
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent mailbox — runtime stale-processing recovery (manual「清理」entry).
    // 「运行与注意力」amber 警告条旁的清理按钮调这里：把卡在 processing 的陈旧行
    // 标为 bounced(lease_expired) 并归集到 catch-all（租约感知，不误杀其它实例/在飞项），
    // 让运行中可自愈而不必重启。
    // 对应 docs/records/message-stop-cancel-fix-plan.md §2.3c 残余 → §2.6 步骤 2c。
    if (path.match(/^\/api\/agents\/[^/]+\/mailbox\/recover-stale$/) && req.method === 'POST') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        // C3：写的是 bounced 行（原因 lease_expired），响应字段必须同名 ——
        // 继续叫 `dropped` 会让调用方以为那个终态还在。
        const bounced = agent.getMailbox().cleanStaleProcessing();
        this.json(res, 200, { bounced });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // 单个 agent 的磁盘占用（只扫它自己的目录）。
    //
    // 【为什么需要独立入口】概览「设置」组原先调 `/api/system/storage` —— 它会遍历
    // 整个数据目录（每个 agent 子目录都扫一遍，实测 1.4s / 60KB+），而页面上只用到
    // 其中一个 agent 的数字。一次「看一眼」要等全组织扫描，体感就是「加载特别慢」。
    // 这里只走 `bucketedDirUsage(agentDir)`：同一套分桶规则（标签不会与内容漂移），
    // 代价从 O(全部 agent) 降为 O(1 个 agent)。
    if (path.match(/^\/api\/agents\/[^/]+\/storage$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agentDataDir = join(this.orgService.getAgentManager().getDataDir(), agentId);
        const usage = await bucketedDirUsage(agentDataDir);
        this.json(res, 200, {
          agentId,
          dataDir: agentDataDir,
          size: usage.total,
          subItems: usage.buckets,
          depthLimited: usage.depthLimited,
        });
      } catch (err) {
        this.json(res, 404, { error: `Agent storage unavailable: ${String(err)}` });
      }
      return;
    }

    // Drop ONE mailbox item, with an explicit reason. Distinct from
    // cancel-processing (打断 = stop the running turn and requeue its item) and
    // from recover-stale (bulk cleanup of stuck rows): here the operator says
    // "this particular item should not be handled", and why. The reason is
    // logged and broadcast, and the item becomes a `bounced(stale_signal)` row in
    // the catch-all overview — C3 deleted the old reason-less `dropped` terminal.
    if (path.match(/^\/api\/agents\/[^/]+\/mailbox\/[^/]+\/drop$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const agentId = parts[3]!;
      const itemId = parts[5]!;
      const body = await this.readBody(req).catch(() => undefined);
      const reason = body && typeof body === 'object'
        ? String((body as { reason?: unknown }).reason ?? '').trim() || 'operator'
        : 'operator';
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const bounced = agent.getMailbox().drop(itemId, `operator: ${reason}`);
        // C3：终态是 bounced→catch_all（drop_reason='stale_signal'），不再是 dropped。
        this.json(res, 200, {
          status: 'bounced',
          dropReason: 'stale_signal',
          itemId,
          // 「这次丢弃是否真的生效」——不叫 dropped：那个终态已不存在。
          applied: Boolean(bounced),
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent attention decisions — decision timeline
    if (path.match(/^\/api\/agents\/[^/]+\/decisions$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      const limit = parseInt(url.searchParams.get('limit') ?? '50', 10);
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const recent = agent.getAttentionController().getRecentDecisions(limit);

        let persisted: unknown[] = [];
        if (this.storage?.decisionRepo) {
          persisted = this.storage.decisionRepo.getByAgent(agentId, limit);
        }

        this.json(res, 200, {
          recent,
          persisted,
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent metrics — must be before the generic GET /api/agents/:id handler
    if (path.match(/^\/api\/agents\/[^/]+\/metrics$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      const period = (url.searchParams.get('period') ?? '24h') as '1h' | '24h' | '7d';
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const metrics = agent.getMetrics(period);
        this.json(res, 200, metrics);
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent config update (PATCH)
    if (path.match(/^\/api\/agents\/[^/]+\/config$/) && req.method === 'PATCH') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const body = await this.readBody(req);
        const cfg = agent.config as unknown as Record<string, unknown>;
        if (body['name'] !== undefined) {
          const name = stripHtmlTags(body['name'] as string);
          if (name.length > 100) {
            this.json(res, 400, { error: 'name must be 100 characters or fewer' });
            return;
          }
          cfg.name = name;
        }
        if (body['agentRole'] !== undefined) cfg.agentRole = body['agentRole'];
        if (body['skills'] !== undefined) cfg.skills = body['skills'];
        // Only touch the model column when the caller actually sent it. This
        // used to write `cfg.llmConfig` back unconditionally, so an unrelated
        // PATCH (rename, title) rewrote the column from the in-memory object and
        // could clobber a newer value written by an agent's own tool.
        const llmConfigProvided = body['llmConfig'] !== undefined;
        const previousLlmConfig = cfg.llmConfig;
        if (llmConfigProvided) {
          const lc = body['llmConfig'] as Record<string, unknown>;
          const merged: Record<string, unknown> = { ...(cfg.llmConfig as Record<string, unknown>) };
          for (const [key, value] of Object.entries(lc)) {
            // `null` means "remove this key". A plain spread cannot express that:
            // callers used to send `defaultModel: undefined`, JSON.stringify
            // dropped it, and the merge kept the old model on the row — so
            // resetting to "follow global" left a stale model that resurrected
            // itself the next time the mode flipped back to 'custom'.
            if (value === null) delete merged[key];
            else merged[key] = value;
          }
          cfg.llmConfig = merged;
        }
        // Apply the heartbeat interval live (clamped) so the scheduler picks
        // up the new cadence immediately without a process restart.
        let effectiveHeartbeatMs: number | undefined;
        if (body['heartbeatIntervalMs'] !== undefined) {
          effectiveHeartbeatMs = agent.setHeartbeatInterval(Number(body['heartbeatIntervalMs']));
        }

        // 显示用头衔（Team Chat 头部点改的那一行）。写入本 Agent 的 profile JSON，
        // 不改角色模板 —— 模板由多个 Agent 共享，改了会串到别的 Agent。
        const titleProvided = body['title'] !== undefined;
        if (titleProvided) {
          const title = stripHtmlTags(String(body['title'])).trim();
          if (title.length > 60) {
            this.json(res, 400, { error: 'title must be 60 characters or fewer' });
            return;
          }
          cfg.profile = { ...((cfg.profile as Record<string, unknown>) ?? {}), displayTitle: title || undefined };
        }

        // Persist config changes to DB
        if (this.storage) {
          try {
            await this.storage.agentRepo.updateConfig(agentId, {
              name: body['name'] !== undefined ? stripHtmlTags(body['name'] as string) : undefined,
              agentRole: body['agentRole'] as string | undefined,
              skills: body['skills'] as unknown,
              llmConfig: llmConfigProvided ? cfg.llmConfig : undefined,
              heartbeatIntervalMs: effectiveHeartbeatMs,
              profile: titleProvided ? cfg.profile : undefined,
            });
          } catch (persistErr) {
            // A failed write must not answer 200. It used to log a warning and
            // report success, so the UI showed the new model, the live process
            // used it, and the binding evaporated on the next restart because
            // the row was never updated. Roll the live value back so memory and
            // DB agree, then tell the caller it did not save.
            if (llmConfigProvided) cfg.llmConfig = previousLlmConfig;
            log.error('Failed to persist agent config to DB', { agentId, error: String(persistErr) });
            this.json(res, 500, { error: 'Failed to save agent config; the change was not persisted' });
            return;
          }
        }

        this.json(res, 200, { ok: true, config: agent.config });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent memory summary
    if (path.match(/^\/api\/agents\/[^/]+\/memory$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const mem = agent.getMemory();
        // T10b：记忆只有一个读口。管理员视图要看**含 draft 的全量最近条目**（观察池里
        // 迁为 draft 的观察仍属「本 agent 看到的记忆」），所以显式索取 draft。
        const entries = mem.readMemory({ limit: 50, states: ['active', 'draft'] });
        const sessions = mem.listSessions(agentId);
        const dailyLog = mem.getDailyLog();
        const recentDailyLogs = mem.getRecentDailyLogs(7);
        const longTermMemory = mem.getLongTermMemory();
        // 审计 P-12/§9.1：暴露记忆健康可观测字段（前端 MemoryTab 可视化）。
        // 现在是**两个独立预算**：注入段（curated）与观察缓冲（不注入）。前端两者都要能看到，
        // 否则「观察缓冲很大」会被误读成「注入知识超预算」。
        const health = (() => {
          try {
            const h = (mem as unknown as {
              getMemoryHealth?: () => {
                injectedChars: number;
                injectionCapChars: number;
                injectionUsedPercent: number;
                omittedSectionCount: number;
                injectionMeasured: boolean;
                curatedChars: number;
                curatedCap: number;
                curatedPercent: number;
                observationPercent: number;
                observationChars: number;
                observationCap: number;
                observations: number;
                curatedSections: number;
                archiveChars: number;
                lastConsolidatedAt: string | null;
              };
            }).getMemoryHealth?.();
            // 【为什么要交两套数字，而不是一个 usedPercent】记忆有两个**独立预算**：
            //   ① 注入轴：本轮 prompt 实际注入了多少知识 / 本轮注入上限（4800 或 6000）；
            //   ② 磁盘策展区：knowledge.md 的 curated 区字节数 / 15000（仅报告）。
            // 旧响应只交 `usedPercent`（注入轴）+ `budgetChars/budgetLimit`（磁盘轴）——
            // 前端拿一个当数字、另一个当进度条宽度，于是“百分比”与“条”永远对不上。
            // 现在两轴各自成套下发（名字与分子分母同名），前端不需要再自己猜哪个是哪个。
            return h
              ? {
                  // ① 注入轴（每轮变，受 prompt 预算约束）
                  injectedChars: h.injectedChars,
                  injectionCapChars: h.injectionCapChars,
                  injectionPercent: h.injectionUsedPercent,
                  injectionOmittedCount: h.omittedSectionCount,
                  injectionMeasured: h.injectionMeasured,
                  // ② 磁盘策展区（仅报告；超了会被无损归档）
                  curatedChars: h.curatedChars,
                  curatedCap: h.curatedCap,
                  curatedPercent: h.curatedPercent,
                  // ③ 观察缓冲（不注入）
                  observationPercent: h.observationPercent,
                  observationChars: h.observationChars,
                  observationLimit: h.observationCap,
                  observationCount: h.observations,
                  curatedCount: h.curatedSections,
                  archivedChars: h.archiveChars,
                  lastConsolidatedAt: h.lastConsolidatedAt,
                }
              : {};
          } catch {
            return {};
          }
        })();
        this.json(res, 200, {
          entries: entries.map(e => ({
            // T10b：记忆条目现在带来源（curated | observation | claims），
            // 旧的 type 字段已随三个同池读口一起删除。
            provenance: e.provenance,
            content: e.content,
            // 行状态（claims 行 = active|draft；非 claims 行 = null）。消费方不再需要
            // 靠前端猜 draft/active。
            state: e.state,
            // null = 该来源没有单一时间（curated 段）。诚实缺席，不是空串。
            timestamp: e.timestamp,
            // 原 `importance` 键已删除：`MemoryEntry` 从来没有该列，后端的唯一“生产者”
            // 是这里的一行 cast，值永远是 undefined。恢复它需要先在 `MemoryEntry` 上
            // 落真实来源（另卡），而不是把 cast 加回来。
          })),
          sessions: toSessionsResponse(sessions),
          dailyLog: dailyLog ?? null,
          recentDailyLogs: recentDailyLogs ?? null,
          longTermMemory: longTermMemory ?? null,
          ...health,
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent memory session messages
    if (path.match(/^\/api\/agents\/[^/]+\/memory\/sessions\/[^/]+$/) && req.method === 'GET') {
      const parts = path.split('/');
      const agentId = parts[3]!;
      const sessionId = decodeURIComponent(parts[6]!);
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const session = agent.getMemory().getSession(sessionId);
        if (!session) {
          this.json(res, 404, { error: `Session not found: ${sessionId}` });
          return;
        }
        this.json(res, 200, {
          id: session.id,
          agentId: session.agentId,
          startedAt: session.startedAt,
          lastActivityAt: session.lastActivityAt,
          messages: session.messages.map(m => ({
            role: m.role,
            content: getTextContent(m.content),
            ...(m.toolCalls?.length ? {
              toolCalls: m.toolCalls.map(tc => ({
                id: tc.id,
                name: tc.name,
                arguments: JSON.stringify(tc.arguments),
              })),
            } : {}),
            ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
          })),
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent memory: update daily log
    if (path.match(/^\/api\/agents\/[^/]+\/memory\/daily$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const body = await this.readBody(req);
        const content = (body['content'] as string) ?? '';
        agent.getMemory().writeDailyLog(agentId, content);
        this.json(res, 200, { ok: true });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent memory: update long-term memory — **SEALED**（T9 6a）
    //
    // knowledge.md 是导出物（设计稿 §5.6.3）：它是 claims 的投影，不是存储。这条 admin
    // REST 是它的第二个写者（绕过 FactService 直接写 md），所以入口关掉 —— 不是让它
    // 「先补一刀」。人的修改走声明入口（memory_save / fact_assert / memory_update），
    // 写者仍然只有 SqliteFactService 一个。
    //
    // 410 而不是 404：404 让人以为路径写错、去猜另一个端点；410 明确告诉调用方
    // 「这条路永久关闭 + 正确替代是什么」。
    if (path.match(/^\/api\/agents\/[^/]+\/memory\/longterm$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      this.json(res, 410, {
        error:
          'knowledge.md is a derived export of claims (T9 6a): this endpoint no longer writes it. ' +
          'Assert the conclusion instead (fact_assert / memory_save: agent.focus.* / agent.procedure.* / agent.conclusion.*).',
        agentId,
      });
      return;
    }

    // Agent memory: notebook — **SEALED**（R13-T3）
    //
    // NOTEBOOK.md 是 agent.focus.* facts 的只读派生导出：渲染（renderFocusNotebook）
    // 是它的唯一写者；这条直写入口曾经是绕过 FactService 的第二个写者，所以关掉 ——
    // 410 而不是 404：告诉调用方「这条路永久关闭 + 正确替代是什么」。
    if (path.match(/^\/api\/agents\/[^/]+\/memory\/notebook$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      this.json(res, 410, {
        error:
          'NOTEBOOK.md is a derived export of agent.focus.* facts (R13-T3): this endpoint no longer writes it. ' +
          'Update the notebook instead (notebook_upsert / notebook_clear; the single writer is SqliteFactService).',
        agentId,
      });
      return;
    }

    // Agent role/prompt files: list
    if (path.match(/^\/api\/agents\/[^/]+\/files$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const roleDir = this.resolveAgentRoleDir(agent);
        if (!roleDir) {
          this.json(res, 404, { error: `Role directory not found for agent: ${agent.role.name}` });
          return;
        }
        const allowedNames = ['ROLE.md', 'HEARTBEAT.md', 'POLICIES.md', 'CONTEXT.md'];
        const files: Array<{ name: string; content: string }> = [];
        const filesMap: Record<string, string> = {};
        for (const name of allowedNames) {
          const filePath = join(roleDir, name);
          if (existsSync(filePath)) {
            const content = readFileSync(filePath, 'utf-8');
            files.push({ name, content });
            filesMap[name] = content;
          }
        }
        this.json(res, 200, { files, filesMap });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent role/prompt files: update
    if (path.match(/^\/api\/agents\/[^/]+\/files\/[^/]+$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const agentId = parts[3]!;
      const filename = decodeURIComponent(parts[5]!);
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const roleDir = this.resolveAgentRoleDir(agent);
        if (!roleDir) {
          this.json(res, 404, { error: `Role directory not found for agent: ${agent.role.name}` });
          return;
        }
        const allowedNames = ['ROLE.md', 'HEARTBEAT.md', 'POLICIES.md', 'CONTEXT.md'];
        if (!allowedNames.includes(filename)) {
          this.json(res, 400, { error: `Invalid filename. Allowed: ${allowedNames.join(', ')}` });
          return;
        }
        const body = await this.readBody(req);
        const content = (body['content'] as string) ?? '';
        writeFileSync(join(roleDir, filename), content, 'utf-8');
        this.json(res, 200, { ok: true });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent system prompt: update (runtime only)
    if (path.match(/^\/api\/agents\/[^/]+\/system-prompt$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const body = await this.readBody(req);
        const systemPrompt = (body['systemPrompt'] as string) ?? '';
        (agent.role as { systemPrompt: string }).systemPrompt = systemPrompt;
        this.json(res, 200, { ok: true });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // ─── Role Template Versioning & Sync ──────────────────────────────────

    // Check role update status for a single agent
    if (path.match(/^\/api\/agents\/[^/]+\/role-status$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const status = this.orgService.getAgentManager().checkRoleUpdate(agentId);
        this.json(res, 200, status);
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Get file-level diff between agent's role and template
    if (path.match(/^\/api\/agents\/[^/]+\/role-diff$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      const url = new URL(req.url!, `http://${req.headers.host}`);
      const fileName = url.searchParams.get('file') || 'ROLE.md';
      try {
        const diff = this.orgService.getAgentManager().getRoleFileDiff(agentId, fileName);
        this.json(res, 200, diff);
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Sync agent's role files from template
    if (path.match(/^\/api\/agents\/[^/]+\/role-sync$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      try {
        const body = await this.readBody(req);
        const files = Array.isArray(body['files']) ? (body['files'] as string[]) : undefined;
        const result = this.orgService.getAgentManager().syncRoleFromTemplate(agentId, files);
        this.json(res, result.success ? 200 : 400, result);
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Smart sync: use LLM to merge template changes while preserving agent customizations
    if (path.match(/^\/api\/agents\/[^/]+\/role-smart-sync$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available for smart sync' });
        return;
      }
      try {
        const body = await this.readBody(req);
        const fileName = (body['file'] as string) ?? 'ROLE.md';
        const diff = this.orgService.getAgentManager().getRoleFileDiff(agentId, fileName);

        if (!diff.agentContent || !diff.templateContent) {
          this.json(res, 400, { error: 'Cannot smart sync: missing agent or template content' });
          return;
        }

        if (diff.agentContent === diff.templateContent) {
          this.json(res, 200, { success: true, mergedContent: diff.agentContent, explanation: 'Files are already identical.' });
          return;
        }

        const prompt = `You are a configuration merge assistant. You need to intelligently merge a template update into an agent's configuration file while preserving the agent's customizations.

AGENT'S CURRENT FILE (${fileName}):
\`\`\`
${diff.agentContent}
\`\`\`

UPDATED TEMPLATE FILE (${fileName}):
\`\`\`
${diff.templateContent}
\`\`\`

INSTRUCTIONS:
1. Identify what changed in the template compared to the agent's current file
2. Preserve the agent's custom modifications (things the user deliberately changed from the original template)
3. Incorporate valuable new additions from the template (new sections, improved wording, new capabilities)
4. If the agent removed something from the original template, keep it removed (respect user intent)
5. If the template added something new, include it
6. If both modified the same section, prefer the agent's version but incorporate template improvements where they don't conflict

Output ONLY two sections:
MERGED_CONTENT_START
(the merged file content here)
MERGED_CONTENT_END

EXPLANATION_START
(brief bullet points of what was kept, added, and why)
EXPLANATION_END`;

        const llmResponse = await this.llmRouter.chat({
          messages: [
            { role: 'system', content: 'You are a precise configuration merge tool. Output exactly the requested format.' },
            { role: 'user', content: prompt },
          ],
          // No maxTokens cap: merged config files can exceed a fixed cap and get
          // truncated. The router supplies the model's real output limit.
          temperature: 0.1,
        });

        const text = llmResponse.content;
        const mergedMatch = text.match(/MERGED_CONTENT_START\n([\s\S]*?)\nMERGED_CONTENT_END/);
        const explanationMatch = text.match(/EXPLANATION_START\n([\s\S]*?)\nEXPLANATION_END/);

        if (!mergedMatch) {
          this.json(res, 500, { error: 'LLM did not produce valid merged content', success: false });
          return;
        }

        this.json(res, 200, {
          success: true,
          mergedContent: mergedMatch[1]!.trim(),
          explanation: explanationMatch?.[1]?.trim() ?? 'Merge completed.',
        });
      } catch (err) {
        this.json(res, 500, { error: `Smart sync failed: ${String(err)}`, success: false });
      }
      return;
    }

    // Batch check: all agents' role update status
    if (path === '/api/agents/role-updates' && req.method === 'GET') {
      const results = this.orgService.getAgentManager().checkAllRoleUpdates();
      const stale = results.filter(r => r.hasTemplate && !r.isUpToDate);
      this.json(res, 200, { total: results.length, staleCount: stale.length, stale });
      return;
    }

    // Agent skills: add
    if (path.match(/^\/api\/agents\/[^/]+\/skills$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const body = await this.readBody(req);
        const skillName = (body['skillName'] as string) ?? '';
        if (skillName && !agent.config.skills.includes(skillName)) {
          agent.config.skills.push(skillName);
          // Catalog only — skill body + MCP schemas load via discover_tools
          // (progressive disclosure). Do not injectSkillInstructions here.
          // When a building skill is added, register builder dynamic context so the
          // agent can see available skills/roles, just like the seeded builder agents.
          if (['agent-building', 'team-building', 'skill-building'].includes(skillName)) {
            agent.addDynamicContextProvider(
              () => this.orgService.buildBuilderDynamicContext(this.skillRegistry),
              'builder-context'
            );
          }
        }
        if (this.storage) {
          try { await this.storage.agentRepo.updateConfig(agentId, { skills: agent.config.skills }); }
          catch (e) { log.warn('Failed to persist skill assignment', { agentId, error: String(e) }); }
        }
        this.json(res, 200, { ok: true, skills: agent.getActiveSkillNames() });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent skills: remove
    if (path.match(/^\/api\/agents\/[^/]+\/skills\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const parts = path.split('/');
      const agentId = parts[3]!;
      const skillName = decodeURIComponent(parts[5]!);
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        agent.config.skills = agent.config.skills.filter(s => s !== skillName);
        agent.deactivateSkill(skillName);
        if (this.storage) {
          try { await this.storage.agentRepo.updateConfig(agentId, { skills: agent.config.skills }); }
          catch (e) { log.warn('Failed to persist skill removal', { agentId, error: String(e) }); }
        }
        this.json(res, 200, { ok: true, skills: agent.getActiveSkillNames() });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent tools: toggle enable/disable (skeleton - tools can't easily be toggled at runtime)
    if (path.match(/^\/api\/agents\/[^/]+\/tools\/[^/]+\/toggle$/) && req.method === 'POST') {
      const parts = path.split('/');
      const agentId = parts[3]!;
      const toolName = decodeURIComponent(parts[5]!);
      try {
        this.orgService.getAgentManager().getAgent(agentId);
        const body = await this.readBody(req);
        const enabled = (body['enabled'] as boolean) ?? true;
        void toolName;
        void enabled;
        this.json(res, 200, { ok: true });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent activities — persistent history from SQLite (session-grouped)
    if (path.match(/^\/api\/agents\/[^/]+\/activities$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      const typeFilter = url.searchParams.get('type') ?? undefined;
      const limit = parseInt(url.searchParams.get('limit') ?? '30', 10);
      const before = url.searchParams.get('before') ?? undefined;
      const taskIdFilter = url.searchParams.get('taskId') ?? undefined;
      try {
        if (this.storage?.activityRepo) {
          const activities = this.storage.activityRepo.queryActivities(agentId, { type: typeFilter, limit, before, taskId: taskIdFilter });
          this.json(res, 200, { activities });
        } else {
          this.json(res, 200, { activities: [] });
        }
      } catch (err) {
        this.json(res, 500, { error: `Failed to query activities: ${String(err)}` });
      }
      return;
    }

    // Agent recent activities — list summary of in-memory activities (live)
    if (path.match(/^\/api\/agents\/[^/]+\/recent-activities$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const activities = agent.getRecentActivities();
        this.json(res, 200, { activities });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent activity logs — in-memory for live activities, SQLite for historical
    if (path.match(/^\/api\/agents\/[^/]+\/activity-logs$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      const activityId = url.searchParams.get('activityId');
      if (!activityId) {
        this.json(res, 400, { error: 'activityId query parameter is required' });
        return;
      }
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const currentActivity = agent.getCurrentActivity();
        if (currentActivity?.id === activityId) {
          const logs = agent.getActivityLogs(activityId);
          this.json(res, 200, { logs, activity: currentActivity });
          return;
        }
      } catch { /* agent not found, try SQLite */ }

      if (this.storage?.activityRepo) {
        const activity = this.storage.activityRepo.getActivity(activityId);
        const logs = this.storage.activityRepo.getActivityLogs(activityId);
        this.json(res, 200, { logs, activity });
      } else {
        this.json(res, 200, { logs: [], activity: undefined });
      }
      return;
    }

    // Agent heartbeat info — enriched with last summary, next run estimate
    if (path.match(/^\/api\/agents\/[^/]+\/heartbeat$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const hb = (
          agent as unknown as { heartbeat: { getStatus(): { running: boolean; uptimeMs: number; intervalMs: number; initialDelayMs: number } } }
        ).heartbeat;
        const status = hb.getStatus();

        // Get last heartbeat summary from agent memory
        let lastSummary: string | undefined;
        let lastSummaryAt: string | undefined;
        try {
          const mem = agent.getMemory();
          // T10b：单读口（语义与 T15b 卡面一致 —— 取最新一条）。
          const results = mem.readMemory({ text: 'heartbeat:summary', limit: 5 });
          if (results.length > 0) {
            const latest = results[results.length - 1];
            lastSummary = latest?.content;
            // `MemoryReadEntry.timestamp` 现在是 `string | null`：null（无单一时间）
            // 不能出现在 `/heartbeat` 响应里（wire 契约不变 ⇒ 缺键 = undefined）。
            lastSummaryAt = latest?.timestamp ?? undefined;
          }
        } catch { /* ok */ }

        const state = agent.getState();
        const lastHeartbeat = state.lastHeartbeat;

        // Estimate next heartbeat time
        let nextRunAt: string | undefined;
        if (status.running && status.intervalMs > 0 && lastHeartbeat) {
          const next = new Date(new Date(lastHeartbeat).getTime() + status.intervalMs);
          if (next.getTime() > Date.now()) nextRunAt = next.toISOString();
        } else if (status.running && status.intervalMs > 0) {
          const next = new Date(Date.now() + status.intervalMs - status.uptimeMs % status.intervalMs);
          nextRunAt = next.toISOString();
        }

        // Scheduled wakeups + in-flight async callbacks (event-driven rhythm)
        const callbacks = pendingCallbackRegistry.getByAgentId(agentId);
        const wakeups = callbacks
          .filter(c => c.type === 'wakeup' && c.wakeAt !== undefined)
          .map(c => ({
            id: c.id,
            note: c.note,
            wakeAt: new Date(c.wakeAt!).toISOString(),
            recurringMs: c.recurringMs,
            deliveryMode: c.deliveryMode ?? 'mailbox',
          }))
          .sort((a, b) => new Date(a.wakeAt).getTime() - new Date(b.wakeAt).getTime());
        const pendingCallbacks = callbacks
          .filter(c => c.type !== 'wakeup')
          .map(c => ({
            id: c.id,
            type: c.type,
            label: c.command ?? c.note ?? c.type,
            correlationId: c.correlationId,
            registeredAt: new Date(c.registeredAt).toISOString(),
            timeoutAt: new Date(c.registeredAt + c.timeoutMs).toISOString(),
          }));
        // Next wake = earliest of scheduled wakeups and the safety-net tick
        const wakeCandidates = [
          ...(nextRunAt ? [new Date(nextRunAt).getTime()] : []),
          ...wakeups.map(w => new Date(w.wakeAt).getTime()),
        ];
        const nextWakeAt = wakeCandidates.length > 0
          ? new Date(Math.min(...wakeCandidates)).toISOString()
          : undefined;

        this.json(res, 200, {
          ...status,
          lastHeartbeat,
          lastSummary,
          lastSummaryAt,
          nextRunAt,
          nextWakeAt,
          wakeups,
          pendingCallbacks,
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Manual heartbeat trigger
    if (path.match(/^\/api\/agents\/[^/]+\/heartbeat\/trigger$/) && req.method === 'POST') {
      const agentId = path.split('/')[3]!;
      // 曾经的写法是读 `(agent as unknown as { heartbeat: { trigger(); isRunning() } }).heartbeat`
      // —— `Agent` 上从来没有 `heartbeat` 对象（调度器已被删除，巡检收敛到
      // `triggerHeartbeat()`）。于是 `hb.isRunning()` 抛 TypeError，被下面那个裸 catch
      // 兜成 404：对一个**真实存在**的 agent 报告「Agent not found」。
      // 两件事一起修：① 调真实入口 `triggerHeartbeat()`（与 conservator / 定时心跳同一出口）；
      // ② 「找不到」与「触发器坏了」分开表达——只有 getAgent() 抛异常才是 404，
      // 绝不把内部 TypeError 伪装成 404（那正是本 bug 的成因）。
      let agent: { triggerHeartbeat?: () => void; getState?: () => { lastHeartbeat?: string } };
      try {
        agent = this.orgService.getAgentManager().getAgent(agentId) as unknown as typeof agent;
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
        return;
      }
      if (typeof agent.triggerHeartbeat !== 'function') {
        this.json(res, 500, { error: 'Agent does not expose triggerHeartbeat()' });
        return;
      }
      agent.triggerHeartbeat();
      const lastHeartbeat = typeof agent.getState === 'function' ? (agent.getState().lastHeartbeat ?? null) : null;
      this.json(res, 200, {
        status: 'triggered',
        agentId,
        lastHeartbeat,
        message: 'Heartbeat patrol dispatched. Results appear in the activity logs.',
      });
      return;
    }

    // Cancel a scheduled wakeup
    if (path.match(/^\/api\/agents\/[^/]+\/wakeups\/[^/]+$/) && req.method === 'DELETE') {
      const parts = path.split('/');
      const agentId = parts[3]!;
      const wakeupId = parts[5]!;
      try {
        // Confirm the agent exists (throws → 404) before touching the registry.
        this.orgService.getAgentManager().getAgent(agentId);
        const cb = pendingCallbackRegistry.getByAgentId(agentId).find(c => c.id === wakeupId && c.type === 'wakeup');
        if (!cb) {
          this.json(res, 404, { error: 'No scheduled wakeup with that id' });
          return;
        }
        pendingCallbackRegistry.resolve(wakeupId);
        this.json(res, 200, { status: 'cancelled', wakeupId });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Slash command dispatch
    if (path.match(/^\/api\/agents\/[^/]+\/command$/) && req.method === 'POST') {
      const agentId = path.split('/')[3]!;
      const commandUser = await this.requireAuth(req, res);
      if (!commandUser) return;
      if (commandUser.role !== 'owner' && commandUser.role !== 'admin') {
        this.json(res, 403, { error: 'Owner or admin role required' });
        return;
      }
      const body = await this.readBody(req);
      const command = body['command'] as string;
      const args = body['args'] as string | undefined;
      const senderId = commandUser.userId;
      const senderName = 'User';
      if (!command) {
        this.json(res, 400, { error: 'command is required' });
        return;
      }
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        switch (command) {
          case 'goal': {
            const prompt = args
              ? `[SLASH COMMAND: /goal] The user wants to create a goal: "${args}". Use the goal_create tool to set this up with appropriate completion criteria.`
              : '[SLASH COMMAND: /goal] The user wants to create a goal. Ask them what they want to achieve.';
            agent.sendMessage(prompt, senderId, { name: senderName, role: 'owner' });
            this.json(res, 200, { status: 'dispatched', command: 'goal' });
            break;
          }
          case 'status': {
            const prompt = '[SLASH COMMAND: /status] The user wants a status update. Summarize your current state: active goals, pending tasks, mailbox, and recent activity. Be concise.';
            agent.sendMessage(prompt, senderId, { name: senderName, role: 'owner' });
            this.json(res, 200, { status: 'dispatched', command: 'status' });
            break;
          }
          case 'notebook': {
            const snapshot = agent.getWorkingMemorySnapshot();
            this.json(res, 200, { status: 'ok', command: 'notebook', entries: snapshot });
            break;
          }
          case 'task': {
            const prompt = args
              ? `[SLASH COMMAND: /task] The user wants to create a task: "${args}". Use task_create with appropriate details. Ask if you need more context.`
              : '[SLASH COMMAND: /task] The user wants to create a task. Ask them for details.';
            agent.sendMessage(prompt, senderId, { name: senderName, role: 'owner' });
            this.json(res, 200, { status: 'dispatched', command: 'task' });
            break;
          }
          default:
            this.json(res, 400, { error: `Unknown command: ${command}` });
        }
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // Agent detail (GET) — enriched with config, tools, heartbeat summary
    if (path.match(/^\/api\/agents\/[^/]+$/) && req.method === 'GET') {
      const agentId = path.split('/')[3]!;
      try {
        const agent = this.orgService.getAgentManager().getAgent(agentId);
        const state = agent.getState();
        // R9-3: the detail payload carries the derived eye layer (runtime.wait) and
        // the raw records (waits) for the explicit raw disclosure — one source, two views.
        const liveWaits = safeLiveWaits(this, agent.id);
        const runtime = buildAgentRuntimeInfo({
          agentId: agent.id,
          status: state.status,
          activeTaskCount: state.activeTaskCount,
          activeTaskIds: state.activeTaskIds,
          currentTaskId: state.currentTaskId,
          currentActivity: state.currentActivity,
          lastHeartbeat: state.lastHeartbeat,
          lastProgressAt: state.lastProgressAt,
          tokensUsedToday: state.tokensUsedToday,
          lastError: state.lastError,
          lastErrorAt: state.lastErrorAt,
          waits: liveWaits,
        });
        const tools = (
          agent as unknown as { tools: Map<string, { name: string; description: string }> }
        ).tools;
        const toolList = [...tools.values()].map(t => ({
          name: t.name,
          description: t.description,
        }));
        const virtualToolNames = new Set(toolList.map(t => t.name));
        const VIRTUAL_TOOLS: Array<{ name: string; description: string }> = [
          { name: 'notify_user', description: 'Send a notification to a human team member (appears in chat + notification bell)' },
          { name: 'request_user_input', description: 'Request a decision, approval, or input from a human — one or multiple questions (blocks until response)' },
          { name: 'recall_activity', description: 'Query your own execution history and past activity logs' },
        ];
        for (const vt of VIRTUAL_TOOLS) {
          if (!virtualToolNames.has(vt.name)) toolList.push(vt);
        }
        const hb = (
          agent as unknown as { heartbeat: { getStatus(): { running: boolean; uptimeMs: number; intervalMs: number; initialDelayMs: number } } }
        ).heartbeat;
        let heartbeatSummary: Record<string, unknown> = {};
        try {
          heartbeatSummary = hb.getStatus() as unknown as Record<string, unknown>;
        } catch {
          /* ok */
        }
        const storedAgent = this.storage?.agentRepo.findById(agentId);
        this.json(res, 200, {
          id: agent.id,
          name: agent.config.name,
          role: (storedAgent?.profile as { displayTitle?: string } | null | undefined)?.displayTitle || agent.role.name,
          roleDescription: agent.role.description,
          agentRole: agent.config.agentRole,
          avatarUrl: storedAgent?.avatarUrl ?? undefined,
          state,
          runtime,
          /** R9-3 raw layer — full subscription records (id kept for debugging only; the UI never renders it). */
          waits: toWaitRecordViews(liveWaits),
          activeTaskCount: state.activeTaskCount,
          activeTaskIds: state.activeTaskIds,
          skills: agent.getActiveSkillNames(),
          // H9: assigned skills that are not installed in the registry. Stamped on the agent
          // instance at create/restore; full shape here (missing + available catalog, capped).
          // Always present so the UI has a stable field to render the ⚠️ degradation banner.
          skillWarnings: getAgentSkillWarnings(agent) ?? { missing: [], available: [] },
          availableSkills: this.skillRegistry?.list().map(s => ({
            name: s.name,
            description: s.description,
            category: s.category,
            builtIn: !!s.builtIn,
            alwaysOn: !!s.alwaysOn,
          })) ?? [],
          proficiency: agent.getSkillProficiency(),
          config: {
            llmConfig: agent.config.llmConfig,
            heartbeatIntervalMs: agent.config.heartbeatIntervalMs,
            orgId: agent.config.orgId,
            teamId: agent.config.teamId,
            // 【为什么取持久层那一列】`agent.config.createdAt` 是**运行时对象**的
            // 字段（构造/恢复时生成），重启一次就是「现在」——前端把它当「创建时间」
            // 展示，于是同一个 agent 每次重启都“新建”一次。真正的创建时间只有
            // `agents.created_at` 这一列有（写入即不变）。
            createdAt: storedAgent?.createdAt ? storedAgent.createdAt.toISOString() : agent.config.createdAt,
          },
          effectiveModel: (agent as unknown as { getEffectiveModelInfo?: () => { provider?: string; model?: string; source: 'override' | 'custom' | 'global' } }).getEffectiveModelInfo?.() ?? { source: 'global' },
          tools: toolList,
          heartbeat: heartbeatSummary,
        });
      } catch {
        this.json(res, 404, { error: `Agent not found: ${agentId}` });
      }
      return;
    }

    // ── Review Service ─────────────────────────────────────────────────────
    if (path === '/api/reviews' && req.method === 'POST') {
      if (!this.reviewService) {
        this.json(res, 503, { error: 'Review service not configured' });
        return;
      }
      const body = await this.readBody(req);
      const report = await this.reviewService.runReview({
        taskId: body['taskId'] as string | undefined,
        agentId: body['agentId'] as string | undefined,
        changedFiles: body['changedFiles'] as string[] | undefined,
        description: body['description'] as string | undefined,
      });
      this.json(res, 200, report);
      return;
    }

    if (path === '/api/reviews' && req.method === 'GET') {
      if (!this.reviewService) {
        this.json(res, 503, { error: 'Review service not configured' });
        return;
      }
      const taskId = url.searchParams.get('taskId');
      const limit = parseInt(url.searchParams.get('limit') ?? '20', 10);
      const reports = taskId
        ? this.reviewService.getReportsByTask(taskId)
        : this.reviewService.getRecentReports(limit);
      this.json(res, 200, { reports });
      return;
    }

    if (path.match(/^\/api\/reviews\/[^/]+$/) && req.method === 'GET') {
      if (!this.reviewService) {
        this.json(res, 503, { error: 'Review service not configured' });
        return;
      }
      const reviewId = path.split('/')[3]!;
      const report = this.reviewService.getReport(reviewId);
      if (!report) {
        this.json(res, 404, { error: 'Review not found' });
        return;
      }
      this.json(res, 200, report);
      return;
    }

    if (await handleGatewayRoutes(this, req, res, path, url)) return;

    // Human Users
    if (path === '/api/users' && req.method === 'GET') {
      const targetOrgId = url.searchParams.get('orgId') ?? 'default';
      let users = this.orgService.listHumanUsers(targetOrgId) as unknown as Array<Record<string, unknown>>;
      if (this.storage) {
        const dbUsers = await this.storage.userRepo.listByOrg(targetOrgId);
        const dbMap = new Map(dbUsers.map((u: any) => [u.id, u]));
        users = users.map(u => {
          const dbU = dbMap.get(u.id as string) as Record<string, unknown> | undefined;
          return {
            ...u,
            ...(dbU?.avatarUrl ? { avatarUrl: dbU.avatarUrl } : {}),
            hasJoined: !!dbU?.passwordHash,
          };
        });
      }
      this.json(res, 200, { users });
      return;
    }

    if (path === '/api/users' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;

      const body = await this.readBody(req);
      const orgId = (body['orgId'] as string) ?? 'default';
      const name = body['name'] as string;
      const role = (body['role'] as 'owner' | 'admin' | 'member' | 'guest') ?? 'member';
      const email = body['email'] as string | undefined;
      const password = body['password'] as string | undefined;
      const teamId = body['teamId'] as string | undefined;
      const userId = (body['id'] as string | undefined) ?? genUserId();

      // Always persist to DB for durability (not just when email/password provided)
      let inviteToken: string | undefined;
      let effectiveUserId = userId;
      if (this.storage) {
        if (password && !email) {
          this.json(res, 400, { error: 'Email is required when setting a password' });
          return;
        }

        // Check if a soft-deleted user with this email exists — reactivate instead of creating new
        const deletedUser = email ? this.storage.userRepo.findDeletedByEmail(email) : null;
        if (deletedUser) {
          effectiveUserId = deletedUser.id as string;
          this.storage.userRepo.reactivate(effectiveUserId, { name, role });
          if (password) {
            const hash = await hashPassword(password);
            await this.storage.userRepo.updatePassword(effectiveUserId, hash);
          } else {
            inviteToken = generateInviteToken();
            const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
            this.storage.userRepo.setInviteToken(effectiveUserId, inviteToken, expires);
          }
        } else {
          const passwordHash = password ? await hashPassword(password) : undefined;
          await this.storage.userRepo.create({
            id: effectiveUserId,
            orgId,
            name,
            email: email ?? undefined,
            role,
            passwordHash,
          });
          // Generate invite token for email-only users (no password set)
          if (email && !password) {
            inviteToken = generateInviteToken();
            const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
            this.storage.userRepo.setInviteToken(effectiveUserId, inviteToken, expires);
          }
        }
      }

      const user = this.orgService.addHumanUser(orgId, name, role, { id: effectiveUserId, email });

      // Add to team if specified
      let teamError: string | undefined;
      if (teamId) {
        try {
          this.orgService.addMemberToTeam(teamId, effectiveUserId, 'human');
        } catch (err) {
          teamError = String(err);
        }
      }

      this.auditService?.record({
        orgId,
        type: 'user_created',
        action: 'create_user',
        detail: `User "${name}" created`,
        userId: authUser.userId,
        success: true,
        metadata: { newUserId: effectiveUserId, role },
      });
      this.json(res, 201, { user, inviteToken, ...(teamError ? { teamError } : {}) });
      return;
    }

    if (path.match(/^\/api\/users\/[^/]+$/) && req.method === 'PATCH') {
      const authUser = await this.getAuthUser(req);
      const userId = path.split('/')[3]!;
      const body = await this.readBody(req);
      const updates: { name?: string; role?: string; email?: string } = {};
      if (body['name'] !== undefined) updates.name = body['name'] as string;
      if (body['role'] !== undefined) updates.role = body['role'] as string;
      if (body['email'] !== undefined) updates.email = body['email'] as string;
      try {
        const user = this.orgService.updateHumanUser(userId, updates as any);
        this.auditService?.record({
          orgId: user.orgId,
          type: 'user_updated',
          action: 'update_user',
          detail: `User "${user.name}" updated`,
          userId: authUser?.userId,
          success: true,
          metadata: { targetUserId: userId, updates },
        });
        this.json(res, 200, { user });
      } catch (err) {
        this.json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/users\/[^/]+\/reset-password$/) && req.method === 'POST') {
      const authUser = await this.getAuthUser(req);
      const userId = path.split('/')[3]!;
      const body = await this.readBody(req);
      const newPassword = body['password'] as string;
      if (!newPassword || newPassword.length < 6) {
        this.json(res, 400, { error: 'Password must be at least 6 characters' });
        return;
      }
      if (!this.storage) {
        this.json(res, 500, { error: 'Storage not available' });
        return;
      }
      try {
        const hash = await hashPassword(newPassword);
        await this.storage.userRepo.updatePassword(userId, hash);
        this.auditService?.record({
          orgId: 'default',
          type: 'user_updated',
          action: 'reset_password',
          detail: `Password reset for user ${userId}`,
          userId: authUser?.userId,
          success: true,
          metadata: { targetUserId: userId },
        });
        this.json(res, 200, { ok: true });
      } catch (err) {
        this.json(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/users\/[^/]+\/reinvite$/) && req.method === 'POST') {
      if (!this.storage) {
        this.json(res, 503, { error: 'Storage not available' });
        return;
      }
      const userId = path.split('/')[3]!;
      const userRow = this.storage.userRepo.findById(userId);
      if (!userRow) {
        this.json(res, 404, { error: 'User not found' });
        return;
      }
      if (!userRow.email) {
        this.json(res, 400, { error: 'User has no email address' });
        return;
      }
      const inviteToken = generateInviteToken();
      const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
      this.storage.userRepo.setInviteToken(userId, inviteToken, expires);
      this.json(res, 200, { inviteToken });
      return;
    }

    if (path.startsWith('/api/users/') && req.method === 'DELETE') {
      const authUser = await this.getAuthUser(req);
      const userId = path.split('/')[3]!;
      this.orgService.removeHumanUser(userId);
      this.auditService?.record({
        orgId: 'default',
        type: 'user_deleted',
        action: 'delete_user',
        detail: `User ${userId} removed`,
        userId: authUser?.userId,
        success: true,
        metadata: { deletedUserId: userId },
      });
      this.json(res, 200, { deleted: true });
      return;
    }

    // Message routing — route to the right agent
    if (path === '/api/message' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const targetOrgId = (body['orgId'] as string) ?? 'default';
      const targetAgentId = this.orgService.routeMessage(targetOrgId, {
        targetAgentId: body['targetAgentId'] as string | undefined,
        channelId: body['channelId'] as string | undefined,
        text: body['text'] as string | undefined,
      });

      if (!targetAgentId) {
        this.json(res, 404, { error: 'No agent available to handle the message' });
        return;
      }

      const senderId = authUser.userId;
      const images = (body['images'] as string[] | undefined)?.filter(Boolean);
      const fileNames = (body['fileNames'] as string[] | undefined)?.filter(Boolean);
      const senderInfo = this.orgService.resolveHumanIdentity(senderId);
      const agent = this.orgService.getAgentManager().getAgent(targetAgentId);
      this.ws.broadcastAgentUpdate(targetAgentId, 'working');
      const persistedImages = persistChatImages(images, fileNames, targetAgentId);
      const imagePaths = persistedImages.map(p => p.path);

      const stream = body['stream'] as boolean | undefined;
      // 会话身份契约（第 0 步）：这个入口历史上**不带任何会话身份** → agent 每次都开新会话。
      // 现按契约明确表态：有 channelId 则按频道绑定（同频道连续）；否则显式声明 unknown
      //（core 会告警并保持当前会话，绝不静默新建）。
      const channelIdForHint = body['channelId'] as string | undefined;
      const sessionHint = channelIdForHint
        ? ({ kind: 'system', role: 'channel', key: channelIdForHint } as const)
        : ({ kind: 'unknown', reason: 'POST /api/message 未提供 sessionId 或 channelId' } as const);
      if (stream) {
        const userText = body['text'] as string;
        // C7-B：身份先于消息 —— 入队前就把本轮 WU 准备好（见 prepareChatTurnWorkUnit）。
        const turnRef = await this.prepareChatTurnWorkUnit(targetAgentId, senderId);

        const sseHandler = new SSEHandler({
          agentId: targetAgentId,
          agent,
          userText,
          images,
          fileNames,
          imagePaths,
          senderId,
          senderInfo,
          sessionHint,
          executionStreamRepo: this.storage?.executionStreamRepo,
          // C7-B：本轮 WU 身份随 item 一起落地（不再是入队后回填）。
          workUnitRef: turnRef,
          onComplete: async (reply, segments, tokensUsed, enqueuedItemId) => {
            const meta = segments.length > 0 ? { segments } : undefined;
            void this.persistChatTurn(targetAgentId, userText, reply, senderId, tokensUsed, meta, enqueuedItemId, this.memorySessionIdOf(agent), turnRef);
          },
        });

        await sseHandler.handle(res);
      } else {
        const userText = body['text'] as string;
        const toolEvents: Array<{ tool: string; status: 'done' | 'error'; arguments?: unknown; result?: string; durationMs?: number }> = [];
        let reply: string;
        // 与 SSE 路径同源：item id 只能来自入队回调，不能猜。
        let enqueuedItemId: string | null = null;
        // C7-B：同上 —— 身份先于消息。
        const turnRef = await this.prepareChatTurnWorkUnit(targetAgentId, senderId);
        try {
          reply = await agent.sendMessage(userText, senderId, senderInfo, {
            // Agent Chat 面板的人类消息 → 'chat'（显式表态）。
            scenario: 'chat',
            images, fileNames, imagePaths, toolEventCollector: toolEvents, sessionHint,
            workUnitRef: turnRef,
            onItemEnqueued: (item) => {
              enqueuedItemId = item.id;
            },
          });
        } catch (err) {
          throw err;
        }
        this.json(res, 200, { reply, agentId: targetAgentId });
        const { thinking, clean: cleanReply } = extractThinkBlocks(reply);
        // Same shared constructor as the agent-message path above (and the same
        // segment shape the SSE path persists).
        const segments = buildNonStreamingSegments({ thinking, toolEvents, cleanReply });
        const meta = segments ? { segments } : undefined;
        void this.persistChatTurn(targetAgentId, userText, reply, senderId, agent.getState().tokensUsedToday, meta, enqueuedItemId, this.memorySessionIdOf(agent), turnRef);
      }
      const _st2 = agent.getState();
      this.ws.broadcastAgentUpdate(targetAgentId, _st2.status, { lastError: _st2.lastError, lastErrorAt: _st2.lastErrorAt, currentActivity: _st2.currentActivity });
      return;
    }

    // Skills
    if (await handleSkillsRoutes(this, req, res, path, url)) return;

    // Agent Templates
    if (path === '/api/templates' && req.method === 'GET') {
      if (!this.templateRegistry) {
        this.json(res, 200, { templates: [] });
        return;
      }
      const source = url.searchParams.get('source') as
        | 'official'
        | 'community'
        | 'custom'
        | undefined;
      const category = url.searchParams.get('category') ?? undefined;
      const text = url.searchParams.get('q') ?? undefined;
      const result =
        source || category || text
          ? this.templateRegistry.search({ source: source ?? undefined, category, text })
          : { templates: this.templateRegistry.list(), total: this.templateRegistry.list().length };
      this.json(res, 200, result);
      return;
    }

    if (path.match(/^\/api\/templates\/[^/]+$/) && path !== '/api/templates/teams' && req.method === 'GET') {
      if (!this.templateRegistry) {
        this.json(res, 404, { error: 'Template registry not configured' });
        return;
      }
      const templateId = path.split('/')[3]!;
      const template = this.templateRegistry.get(templateId);
      if (!template) {
        this.json(res, 404, { error: `Template not found: ${templateId}` });
        return;
      }
      this.json(res, 200, { template });
      return;
    }

    if (path.match(/^\/api\/templates\/[^/]+\/files$/) && req.method === 'GET') {
      if (!this.templateRegistry) {
        this.json(res, 404, { error: 'Template registry not configured' });
        return;
      }
      const templateId = path.split('/')[3]!;
      const template = this.templateRegistry.get(templateId);
      if (!template) {
        this.json(res, 404, { error: `Template not found: ${templateId}` });
        return;
      }
      const { existsSync: ex, readFileSync: rf, readdirSync: rd } = await import('node:fs');
      const roleId = template.roleId;
      const envTemplates = process.env['MARKUS_TEMPLATES_DIR'];
      const candidates = envTemplates
        ? [resolve(envTemplates, 'roles', roleId)]
        : [resolve(process.cwd(), 'templates', 'roles', roleId)];
      if (!envTemplates) {
        try {
          const thisFile = (await import('node:url')).fileURLToPath(import.meta.url);
          const thisDir = (await import('node:path')).dirname(thisFile);
          candidates.unshift(resolve(thisDir, '..', 'templates', 'roles', roleId));
          candidates.push(resolve(thisDir, '..', '..', '..', '..', 'templates', 'roles', roleId));
        } catch { /* skip */ }
      }
      const roleDir = candidates.find(d => ex(d));
      const files: Record<string, string> = {};
      if (roleDir) {
        try {
          for (const entry of rd(roleDir, { withFileTypes: true })) {
            if (entry.isFile() && !entry.name.endsWith('.json')) {
              try { files[entry.name] = rf(resolve(roleDir, entry.name), 'utf-8'); } catch { /* skip */ }
            }
          }
        } catch { /* skip */ }
      }
      this.json(res, 200, { files });
      return;
    }

    if (path === '/api/templates/instantiate' && req.method === 'POST') {
      const body = await this.readBody(req);
      const templateId = body['templateId'] as string;
      const name = body['name'] as string;
      const orgId = (body['orgId'] as string) ?? 'default';
      const teamId = body['teamId'] as string | undefined;
      const agentRole = body['agentRole'] as 'manager' | 'worker' | undefined;
      if (!templateId || !name) {
        this.json(res, 400, { error: 'templateId and name are required' });
        return;
      }
      try {
        const agentManager = this.orgService.getAgentManager();

        const agent = await agentManager.createAgentFromTemplate({
              templateId,
              name,
              orgId,
              teamId,
              overrides: body['overrides'] as Record<string, unknown> | undefined,
            });
        if (agentRole) agent.config.agentRole = agentRole;
        if (teamId) {
          this.orgService.addMemberToTeam(teamId, agent.id, 'agent');
        }

        // Persist to DB so agents survive restarts
        if (this.storage) {
          try {
            await this.storage.agentRepo.create({
              id: agent.id,
              name: agent.config.name,
              orgId,
              teamId,
              roleId: agent.config.roleId,
              roleName: agent.role.name,
              agentRole: agent.config.agentRole ?? 'worker',
              skills: agent.config.skills,
              llmConfig: agent.config.llmConfig,
              heartbeatIntervalMs: agent.config.heartbeatIntervalMs,
            });
          } catch (persistErr) {
            log.warn('Failed to persist instantiated agent to DB', { error: String(persistErr) });
          }
        }

        await agentManager.startAgent(agent.id, { cause: 'creation' });
        this.json(res, 201, {
          agent: {
            id: agent.id,
            name: agent.config.name,
            role: agent.role.name,
            agentRole: agent.config.agentRole,
            status: agent.getState().status,
          },
        });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // ── External Agents ─────────────────────────────────────────────────────
    if (path === '/api/external-agents' && req.method === 'GET') {
      if (!this.gateway) {
        this.json(res, 200, { agents: [] });
        return;
      }
      const orgId = url.searchParams.get('orgId') ?? 'default';
      this.json(res, 200, { agents: this.gateway.listRegistrations(orgId) });
      return;
    }

    if (path === '/api/external-agents/register' && req.method === 'POST') {
      if (!this.gateway) {
        this.json(res, 503, { error: 'External agent gateway not configured' });
        return;
      }
      // Enrolment mints a gateway token, so it is a privileged act — only an
      // owner/admin session may hand one out.
      const enrolUser = await this.requireAuth(req, res);
      if (!enrolUser) return;
      if (enrolUser.role !== 'owner' && enrolUser.role !== 'admin') {
        this.json(res, 403, { error: 'Owner or admin role required' });
        return;
      }
      const body = await this.readBody(req);
      try {
        const orgId = (body['orgId'] as string) ?? 'default';
        const reg = await this.gateway.register({
          externalAgentId: body['externalAgentId'] as string,
          agentName: body['agentName'] as string,
          orgId,
          capabilities: body['capabilities'] as string[] | undefined,
          platform: body['platform'] as string | undefined,
          platformConfig: body['platformConfig'] as string | undefined,
          agentCardUrl: body['agentCardUrl'] as string | undefined,
          openClawConfig: body['openClawConfig'] as string | undefined,
        });
        // Generate a token for the UI without marking the agent as connected.
        // authenticate() sets connected=true as a side effect, so we reset it
        // immediately — the agent should only appear online when it actually syncs.
        let token: string | undefined;
        if (reg.markusAgentId && this.gatewaySecret) {
          try {
            const authResult = this.gateway.authenticate({
              externalAgentId: reg.externalAgentId,
              orgId,
              secret: this.gatewaySecret,
            });
            token = authResult.token;
            reg.connected = false;
            reg.lastHeartbeat = undefined;
            this.gateway.resetConnectionStatus(reg.externalAgentId, orgId);
          } catch { /* auth may fail if secret isn't set; token stays undefined */ }
        }
        const host = req.headers['host'] ?? `localhost:${this.port}`;
        const proto = req.headers['x-forwarded-proto'] ?? 'http';
        const gatewayUrl = `${proto}://${host}/api/gateway`;
        this.json(res, 201, { registration: reg, token, gatewayUrl });
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode ?? 400;
        this.json(res, code, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/external-agents\/[^/]+$/) && req.method === 'DELETE') {
      if (!this.gateway) {
        this.json(res, 503, { error: 'External agent gateway not configured' });
        return;
      }
      const externalId = path.split('/')[3]!;
      const orgId = url.searchParams.get('orgId') ?? 'default';
      const reg = await this.gateway.unregister(externalId, orgId);
      if (reg?.markusAgentId) {
        try { await this.orgService.fireAgent(reg.markusAgentId); } catch { /* already gone */ }
      }
      this.json(res, reg ? 200 : 404, reg ? { deleted: true } : { error: 'Not found' });
      return;
    }

    // HITL: Approvals
    if (path === '/api/approvals' && req.method === 'GET') {
      const authUser = this.authEnabled
        ? await this.requireAuth(req, res)
        : await this.getAuthUser(req);
      if (!authUser) return;
      const status = url.searchParams.get('status') as
        | 'pending'
        | 'approved'
        | 'rejected'
        | undefined;
      const isPrivileged = authUser.role === 'owner' || authUser.role === 'admin';
      // Bounded list: approvals accumulate over a long-lived org. Callers page with
      // limit/offset; `total` lets the UI show counts without fetching everything.
      const limit = Math.min(Math.max(1, parseInt(url.searchParams.get('limit') ?? '50', 10) || 50), 500);
      const offset = Math.max(0, parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
      let approvals;
      let total;
      if (isPrivileged || !this.hitlService) {
        // Page in the database, ordered by time: the in-memory mirror only holds
        // the newest N rows and its insertion order puts everything requested
        // after startup at the END — so map-slicing hid pending approvals and
        // made older history unreachable ("审批没法加载历史").
        const page = this.hitlService?.listApprovalsPage({ status, limit, offset }) ?? { approvals: [], total: 0 };
        approvals = page.approvals;
        total = page.total;
      } else {
        // Approver scoping is a predicate over rows, not a column query, so it has
        // to run BEFORE paging. Read the full matching set and page the result —
        // no `limit: 500` over-fetch, because that constant would silently make an
        // approver's rows beyond the 500th unreachable while still reporting an
        // honest-looking smaller total (the exact bug this endpoint just shed).
        // Only non-owner/admin humans take this path; the heavy read is bounded by
        // the org's approval count, not by request rate.
        const all = (this.hitlService.listApprovalsPage({ status, limit: Number.MAX_SAFE_INTEGER, offset: 0 }).approvals)
          .filter(a => {
            if (a.approverUserIds?.length) {
              return a.approverUserIds.includes(authUser.userId);
            }
            if (a.targetUserId && a.targetUserId !== 'all') {
              return a.targetUserId === authUser.userId;
            }
            return true;
          });
        total = all.length;
        approvals = all.slice(offset, offset + limit);
      }
      this.json(res, 200, { approvals, total, limit, offset });
      return;
    }

    if (path === '/api/approvals' && req.method === 'POST') {
      if (!this.hitlService) {
        this.json(res, 503, { error: 'HITL service not available' });
        return;
      }
      const body = await this.readBody(req);
      const rawApprovers = body['approverUserIds'];
      const approverUserIds = Array.isArray(rawApprovers)
        ? rawApprovers.map((x: unknown) => String(x))
        : undefined;
      const approval = this.hitlService.requestApproval({
        agentId: body['agentId'] as string,
        agentName: (body['agentName'] as string) ?? 'Agent',
        type: (body['type'] as 'action' | 'custom') ?? 'custom',
        title: body['title'] as string,
        description: body['description'] as string,
        details: body['details'] as Record<string, unknown>,
        targetUserId: body['targetUserId'] as string,
        approverUserIds,
      });
      this.json(res, 201, { approval });
      return;
    }

    if (path.startsWith('/api/approvals/') && req.method === 'POST') {
      if (!this.hitlService) {
        this.json(res, 503, { error: 'HITL service not available' });
        return;
      }
      const authUser = this.authEnabled
        ? await this.requireAuth(req, res)
        : await this.getAuthUser(req);
      if (!authUser) return;
      const approvalId = path.split('/')[3]!;
      const pending = this.hitlService.getApproval(approvalId);
      if (!pending || pending.status !== 'pending') {
        this.json(res, 404, { error: 'Approval not found or not pending' });
        return;
      }
      const isPrivileged = authUser.role === 'owner' || authUser.role === 'admin';
      const approvers = pending.approverUserIds;
      const canRespond =
        isPrivileged ||
        !approvers ||
        approvers.length === 0 ||
        approvers.includes(authUser.userId);
      if (!canRespond) {
        this.json(res, 403, { error: 'Not authorized to respond to this approval' });
        return;
      }
      const body = await this.readBody(req);
      const approved = body['approved'] as boolean;
      const respondedBy = this.authEnabled
        ? authUser.userId
        : (body['respondedBy'] as string) ?? authUser.userId ?? 'anonymous';
      const comment = body['comment'] as string | undefined;
      const selectedOption = body['selectedOption'] as string | undefined;
      const answers = body['answers'] as UserInputAnswer[] | undefined;
      // A choice that needs typed input is not an answer on its own — refuse it with
      // an actionable message instead of recording a decision that is missing its
      // fact (2026-10-28: 「同意」 recorded as an answer to a question asking for numbers).
      const incomplete = assessResponseCompleteness(pending, selectedOption, comment, answers);
      if (incomplete) {
        this.json(res, 400, {
          error: 'This choice needs the text it asks for before it counts as an answer',
          missing: incomplete.missing,
        });
        return;
      }
      // Did a live waiter (the awaiting turn) receive this answer? Lost on restart —
      // that is the only case where an input question's answer has no consumer.
      const hadLiveWaiter = this.hitlService.hasPendingWaiter(approvalId);
      const response = this.hitlService.respondToApproval(
        approvalId, approved, respondedBy, comment, selectedOption, answers,
      );
      if (!response) {
        this.json(res, 404, { error: 'Approval not found or not pending' });
        return;
      }
      const result = response.approval;
      const intent = response.decision.intent;

      // Single execution point (see approval-apply.ts).
      //
      // The in-memory promise callback from `requestApprovalAndWait` is lost on
      // server restart, so this fallback must still be able to drive the target —
      // but it must NOT become a second writer: both paths go through the same
      // applier, whose synchronous claim on the approval entity makes the outcome
      // exactly-once (the loser reports `already-applied` / `out-of-window`).
      const details = result.details as Record<string, unknown> | undefined;
      const { subType, targetId } = targetOfApproval(details);
      const taskId = details?.['taskId'] as string | undefined;
      const requirementId = details?.['requirementId'] as string | undefined;
      const applier = this.ensureApprovalApplier();
      const outcome = applier
        ? await applier.apply({
            approvalId,
            subType: subType ?? '',
            targetId: targetId ?? '',
            intent,
            actorId: respondedBy,
            comment,
          })
        : undefined;
      if (!applier) {
        log.error('Approval applier unavailable — decision was NOT applied to its target', {
          approvalId, subType, taskId, requirementId, intent,
        });
      }

      this.auditService?.record({
        orgId: 'default',
        userId: respondedBy,
        agentId: result.agentId,
        type: 'approval_response',
        action: intent,
        detail: result.title,
        success: intent === 'approve',
        metadata: {
          approvalId, taskId, requirementId, comment, selectedOption, intent,
          applyReason: outcome?.reason ?? 'unrouted',
        },
      });

      // Restart fallback: an `input` question whose awaiting turn died with the
      // process (no live waiter) just recorded the answer — nobody consumed it.
      // Route the answer back as a human_chat so the employee actually gets the
      // boss's reply instead of it vanishing into the ledger.
      if (details?.['askKind'] === 'input' && !hadLiveWaiter) {
        this.deliverApprovalAnswerToAgent(result, { comment, selectedOption, answers, respondedBy });
      }

      this.json(res, 200, {
        approval: result,
        decision: { intent, applied: outcome?.applied ?? false, reason: outcome?.reason ?? 'unrouted' },
      });
      return;
    }

    // Notifications
    if (path === '/api/notifications' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const userId = authUser.userId;
      const unread = url.searchParams.get('unread') === 'true';
      const type = url.searchParams.get('type') ?? undefined;
      const limit = parseInt(url.searchParams.get('limit') ?? '50', 10);
      const offset = parseInt(url.searchParams.get('offset') ?? '0', 10);
      const notifications = this.hitlService?.listNotifications(userId, unread, { type, limit, offset }) ?? [];
      const counts = this.hitlService?.countNotifications(userId) ?? { total: 0, unread: 0 };
      this.json(res, 200, {
        notifications,
        totalCount: counts.total,
        unreadCount: counts.unread,
      });
      return;
    }

    if (path === '/api/notifications' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const title = body['title'] as string;
      const bodyText = body['body'] as string;
      if (!title || !bodyText) { this.json(res, 400, { error: 'title and body required' }); return; }
      const n = this.hitlService?.notify({
        targetUserId: authUser.userId,
        type: ((body['type'] as string) ?? 'system') as 'system',
        title,
        body: bodyText,
        priority: ((body['priority'] as string) ?? 'normal') as 'normal',
        metadata: body['metadata'] as Record<string, unknown> | undefined,
      });
      this.json(res, 201, { notification: n });
      return;
    }

    if (path === '/api/notifications/mark-all-read' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const userId = authUser.userId;
      const count = this.hitlService?.markAllNotificationsRead(userId) ?? 0;
      this.json(res, 200, { success: true, count });
      return;
    }

    if (path.startsWith('/api/notifications/') && path.endsWith('/read') && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const notifId = path.split('/')[3]!;
      const read = this.hitlService?.markNotificationRead(notifId);
      this.json(res, 200, { success: read ?? false });
      return;
    }

    if (path.startsWith('/api/notifications/') && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const notifId = path.split('/')[3]!;
      const read = this.hitlService?.markNotificationRead(notifId);
      this.json(res, 200, { success: read ?? false });
      return;
    }

    // ── Unread message tracking ──────────────────────────────────────────────
    if (path === '/api/unread' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const repo = this.storage?.readCursorRepo;
      if (!repo) { this.json(res, 200, { counts: {}, sessionAgentMap: {} }); return; }
      const counts = repo.getUnreadCounts(authUser.userId);
      const sessionAgentMap = repo.getSessionAgentMap();
      this.json(res, 200, { counts, sessionAgentMap });
      return;
    }

    if (path === '/api/unread/mark-read' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const { conversationKey, lastReadAt, lastReadId } = body as { conversationKey: string; lastReadAt: string; lastReadId?: string };
      if (!conversationKey || !lastReadAt) { this.json(res, 400, { error: 'conversationKey and lastReadAt required' }); return; }
      const repo = this.storage?.readCursorRepo;
      if (!repo) { this.json(res, 200, { success: true }); return; }
      repo.setReadCursor(authUser.userId, conversationKey, lastReadAt, lastReadId);
      this.json(res, 200, { success: true });
      return;
    }

    /**
     * Advance many read cursors at once — the shape the client actually needs.
     *
     * Opening one agent's chat marks every session belonging to that agent as
     * read, so the single-key endpoint turned one user action into one request
     * per conversation: measured 247 distinct keys / 315 ms of simultaneous
     * POSTs on a real account, each its own SQLite commit.
     *
     * Deliberately NOT implemented by calling markAllRead: that means "clear
     * everything" and would also mark conversations the reader never opened.
     */
    if (path === '/api/unread/mark-read-batch' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const items = (body as { items?: unknown })?.items;
      if (!Array.isArray(items)) { this.json(res, 400, { error: 'items array required' }); return; }
      if (items.length > 1000) { this.json(res, 400, { error: 'too many items (max 1000)' }); return; }

      const entries: Array<{ conversationKey: string; lastReadAt: string; lastReadId?: string }> = [];
      for (const raw of items) {
        const it = raw as { conversationKey?: unknown; lastReadAt?: unknown; lastReadId?: unknown };
        if (typeof it?.conversationKey !== 'string' || !it.conversationKey) { this.json(res, 400, { error: 'each item needs conversationKey' }); return; }
        if (typeof it.lastReadAt !== 'string' || !it.lastReadAt) { this.json(res, 400, { error: 'each item needs lastReadAt' }); return; }
        entries.push({
          conversationKey: it.conversationKey,
          lastReadAt: it.lastReadAt,
          ...(typeof it.lastReadId === 'string' ? { lastReadId: it.lastReadId } : {}),
        });
      }

      const repo = this.storage?.readCursorRepo;
      if (!repo) { this.json(res, 200, { success: true, count: entries.length }); return; }
      repo.setReadCursors(authUser.userId, entries);
      this.json(res, 200, { success: true, count: entries.length });
      return;
    }

    if (path === '/api/unread/mark-all-read' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const repo = this.storage?.readCursorRepo;
      if (!repo) { this.json(res, 200, { success: true }); return; }
      repo.markAllRead(authUser.userId);
      this.json(res, 200, { success: true });
      return;
    }

    // ─── Message search ──────────────────────────────────────────────────────────
    if (path === '/api/messages/search' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const query = url.searchParams.get('q')?.trim();
      if (!query || query.length < 2) {
        this.json(res, 400, { error: 'Query must be at least 2 characters' });
        return;
      }
      const channel = url.searchParams.get('channel') ?? undefined;
      const scope = url.searchParams.get('scope') ?? 'all';
      // agentId：只搜与该 agent 的会话（「Messages with <agent>」的口径，Owner 2026-12-21）。
      // 后端过滤而不是前端筛——前端筛会把 limit 名额浪费在别的 agent 的命中上。
      const agentId = url.searchParams.get('agentId') ?? undefined;
      const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '30', 10), 100);
      const results: { source: string; id: string; text: string; senderName?: string; channel?: string; sessionId?: string; agentId?: string; sessionTitle?: string | null; createdAt: string }[] = [];

      if ((scope === 'all' || scope === 'channel') && this.storage?.channelMessageRepo) {
        const channelResults = this.storage.channelMessageRepo.searchMessages(query, channel, limit);
        for (const r of channelResults) {
          results.push({
            source: 'channel',
            id: r.id,
            text: r.text,
            senderName: r.senderName,
            channel: r.channel,
            createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          });
        }
      }
      if ((scope === 'all' || scope === 'direct') && this.storage?.chatSessionRepo) {
        const sessionResults = this.storage.chatSessionRepo.searchMessages(query, limit, agentId);
        for (const r of sessionResults) {
          results.push({
            source: 'direct',
            id: r.id as string,
            text: r.content as string,
            sessionId: r.sessionId as string,
            agentId: r.sessionAgentId,
            // Which conversation the hit belongs to — the result row is otherwise
            // indistinguishable across session tabs.
            sessionTitle: (r.sessionTitle as string | null) ?? null,
            createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          });
        }
      }
      results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      this.json(res, 200, { results: results.slice(0, limit) });
      return;
    }

    // Unified activity feed — merges notifications, task comments, and deliverables
    if (path === '/api/activity' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const userId = authUser.userId;
      const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '50', 10), 200);
      const typeFilter = url.searchParams.get('type') ?? undefined;

      interface ActivityItem {
        id: string;
        type: string;
        title: string;
        body: string;
        timestamp: string;
        source: 'notification' | 'task_comment' | 'deliverable';
        metadata?: Record<string, unknown>;
      }

      const items: ActivityItem[] = [];

      // 1. Notifications
      if (!typeFilter || typeFilter === 'notification') {
        const notifications = this.hitlService?.listNotifications(userId, false, { limit }) ?? [];
        for (const n of notifications) {
          items.push({
            id: n.id,
            type: n.type,
            title: n.title,
            body: n.body,
            timestamp: n.createdAt,
            source: 'notification',
            metadata: n.metadata as Record<string, unknown> | undefined,
          });
        }
      }

      // 2. Recent task comments
      if ((!typeFilter || typeFilter === 'task_comment') && this.storage?.taskCommentRepo) {
        try {
          const recentComments = this.storage.taskCommentRepo.listRecent?.(limit) ?? [];
          for (const c of recentComments) {
            items.push({
              id: c.id,
              type: 'task_comment',
              title: `Comment on task ${c.taskId}`,
              body: typeof c.body === 'string' ? c.body.slice(0, 300) : String(c.body ?? ''),
              timestamp: c.createdAt,
              source: 'task_comment',
              metadata: {
                taskId: c.taskId,
                authorId: c.authorId,
                authorName: c.authorName,
                // Title as structure. `c.body` is the author's words — content,
                // carried verbatim.
                i18n: {
                  titleKey: 'notifications.titles.taskComment',
                  titleParams: { title: this.taskService.getTask(c.taskId)?.title ?? c.taskId },
                },
              },
            });
          }
        } catch { /* listRecent may not exist yet */ }
      }

      // Filter out items belonging to archived tasks
      const filtered = items.filter(item => {
        const taskId = (item.metadata as Record<string, unknown> | undefined)?.taskId as string | undefined;
        if (!taskId) return true;
        const task = this.taskService.getTask(taskId);
        return !task || task.status !== 'archived';
      });

      // Sort by timestamp descending, limit
      filtered.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      const page = filtered.slice(0, limit);

      this.json(res, 200, { items: page, totalCount: filtered.length });
      return;
    }

    // Billing: Usage — computed from persisted agent metrics for restart-safety
    if (path === '/api/usage' && req.method === 'GET') {
      const orgId = url.searchParams.get('orgId') ?? 'default';
      const plan = this.billingService?.getOrgPlan(orgId);

      const agentManager = this.orgService.getAgentManager();
      const allAgents = agentManager.listAgents();
      let llmTokens = 0;
      let toolCalls = 0;
      let messages = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      // Token-weighted aggregation inputs. The org hit rate is Σ(read)/Σ(denom)
      // over agents that actually reported — NEVER a mean of per-agent ratios.
      const cacheSamples: Array<{ cacheReadReported: number; cacheDenominatorTotal: number }> = [];
      let promptTokensReported = 0;
      let outputTokensReported = 0;

      for (const a of allAgents) {
        try {
          const agent = agentManager.getAgent(a.id);
          const stats = agent.getUsageStats();
          llmTokens += stats.totalTokens;
          toolCalls += stats.toolCallsToday;
          messages += stats.requestsToday;
          cacheReadTokens += stats.cacheReadTokens;
          cacheWriteTokens += stats.cacheWriteTokens;
          cacheSamples.push({
            cacheReadReported: stats.cacheReadReported ?? 0,
            cacheDenominatorTotal: stats.cacheDenominatorTotal ?? 0,
          });
          promptTokensReported += stats.cacheDenominatorTotal ?? 0;
          outputTokensReported += stats.completionTokens;
        } catch { /* agent not loaded */ }
      }

      const agg = aggregateCacheHitRate(cacheSamples);
      const replayRatio = computeReplayRatio(promptTokensReported, outputTokensReported);

      this.json(res, 200, {
        usage: {
          orgId,
          period: new Date().toISOString().slice(0, 7),
          llmTokens,
          toolCalls,
          messages,
          cacheReadTokens,
          cacheWriteTokens,
          // null ⇒ nothing measured. Callers must render "unknown", not 0%.
          cacheHitRate: agg.cacheHitRate === null ? 0 : Math.round(agg.cacheHitRate * 1000) / 1000,
          cacheHitRateUnknown: agg.cacheHitRate === null,
          cacheHitSamples: agg.cacheHitSamples,
          // Prompt tokens re-sent per output token produced. A 96% hit rate can
          // still be pathological; this number is the cost itself.
          replayRatio: replayRatio === null ? null : Math.round(replayRatio * 10) / 10,
          storageBytes: this.billingService?.getUsageSummary(orgId)?.storageBytes ?? 0,
        },
        plan,
      });
      return;
    }

    // Billing: Per-agent usage — computed from persisted agent metrics
    if (path === '/api/usage/agents' && req.method === 'GET') {
      const agentManager = this.orgService.getAgentManager();
      const agentList = agentManager.listAgents();

      const agentUsage = agentList.map(a => {
        try {
          const agent = agentManager.getAgent(a.id);
          const stats = agent.getUsageStats();
          const cfg = agent.config?.llmConfig;
          const provider = cfg?.modelMode === 'custom' ? (cfg.primary ?? 'unknown') : 'markus';
          return {
            agentId: a.id,
            agentName: a.name,
            role: a.role,
            status: a.status,
            tokensUsedToday: stats.tokensToday,
            totalTokens: stats.totalTokens,
            promptTokens: stats.promptTokens,
            completionTokens: stats.completionTokens,
            requestCount: stats.requestCount,
            toolCalls: stats.toolCalls,
            messages: stats.requestsToday,
            estimatedCost: stats.estimatedCost,
            costToday: stats.costToday,
            cuUsed: stats.cuUsed,
            cuUsedToday: stats.cuUsedToday,
            cacheReadTokens: stats.cacheReadTokens,
            cacheWriteTokens: stats.cacheWriteTokens,
            cacheHitRate: stats.cacheHitRate,
            provider,
          };
        } catch {
          return {
            agentId: a.id,
            agentName: a.name,
            role: a.role,
            status: a.status,
            tokensUsedToday: 0,
            totalTokens: 0,
            promptTokens: 0,
            completionTokens: 0,
            requestCount: 0,
            toolCalls: 0,
            messages: 0,
            estimatedCost: 0,
            costToday: 0,
            cuUsed: 0,
            cuUsedToday: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheHitRate: 0,
            provider: 'unknown',
          };
        }
      });

      this.json(res, 200, { agents: agentUsage });
      return;
    }

    // Billing: API Keys
    if (path === '/api/keys' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const orgId = url.searchParams.get('orgId') ?? 'default';
      this.json(res, 200, { keys: this.billingService?.listAPIKeys(orgId) ?? [] });
      return;
    }

    if (path === '/api/keys' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.billingService) {
        this.json(res, 503, { error: 'Billing service not available' });
        return;
      }
      const body = await this.readBody(req);
      const key = this.billingService.createAPIKey(
        (body['orgId'] as string) ?? 'default',
        (body['name'] as string) ?? 'Default Key',
        body['scopes'] as string[],
        body['expiresInDays'] as number | undefined
      );
      this.json(res, 201, { key });
      return;
    }

    if (path.startsWith('/api/keys/') && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const keyId = path.split('/')[3]!;
      const revoked = this.billingService?.revokeAPIKey(keyId);
      this.json(res, 200, { revoked: revoked ?? false });
      return;
    }

    // Billing: Plan
    if (path === '/api/plan' && req.method === 'GET') {
      const orgId = url.searchParams.get('orgId') ?? 'default';
      this.json(res, 200, { plan: this.billingService?.getOrgPlan(orgId) });
      return;
    }

    if (path === '/api/plan' && req.method === 'POST') {
      if (!this.billingService) {
        this.json(res, 503, { error: 'Billing service not available' });
        return;
      }
      const body = await this.readBody(req);
      const plan = this.billingService.setOrgPlan(
        (body['orgId'] as string) ?? 'default',
        (body['tier'] as 'free' | 'enterprise') ?? 'free'
      );
      this.json(res, 200, { plan });
      return;
    }

    // Team Templates
    if (path === '/api/templates/teams' && req.method === 'GET') {
      try {
        const { readdirSync, readFileSync, existsSync: _exists } = await import('node:fs');
        const { resolve, join: _join } = await import('node:path');
        const teamsDir = resolve(process.env['MARKUS_TEMPLATES_DIR'] ?? resolve(process.cwd(), 'templates'), 'teams');
        const entries = readdirSync(teamsDir, { withFileTypes: true });
        const teams: unknown[] = [];
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const teamFile = _join(teamsDir, entry.name, 'team.json');
            if (_exists(teamFile)) {
              try { teams.push(JSON.parse(readFileSync(teamFile, 'utf-8'))); } catch { /* skip */ }
            }
          } else if (entry.name.endsWith('.json')) {
            try { teams.push(JSON.parse(readFileSync(resolve(teamsDir, entry.name), 'utf-8'))); } catch { /* skip */ }
          }
        }
        this.json(res, 200, { templates: teams });
      } catch {
        this.json(res, 200, { templates: [] });
      }
      return;
    }

    // Audit log
    if (path === '/api/audit' && req.method === 'GET') {
      if (!this.auditService) {
        this.json(res, 200, { entries: [] });
        return;
      }
      const entries = this.auditService.query({
        orgId: url.searchParams.get('orgId') ?? 'default',
        agentId: url.searchParams.get('agentId') ?? undefined,
        type: (url.searchParams.get('type') as AuditEventType) ?? undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 50,
        since: url.searchParams.get('since') ?? undefined,
      });
      this.json(res, 200, { entries });
      return;
    }

    if (path === '/api/audit/summary' && req.method === 'GET') {
      if (!this.auditService) {
        this.json(res, 200, { summary: null });
        return;
      }
      const orgId = url.searchParams.get('orgId') ?? 'default';
      const summary = this.auditService.summary(orgId);
      this.json(res, 200, { summary });
      return;
    }

    // ── Facts audit (C9-E) ─────────────────────────────────────────────────
    //
    // 只读、只给 owner/admin。产品口径：**人不感知事实本身**，但证据链与审计痕迹
    // 必须可见 —— 所以这是一个“深链页面 + 后端硬门”的组合：前端不挂载页面，
    // 后端仍然 403（深链接、直接 curl 都过不去；不靠 UI 隐藏作为访问控制）。
    //
    // 无写入口：只有 GET。断言/取代/验证三个动作只存在于 agent 工具层，
    // 审计页不可能成为第二个写者。
    if (path === '/api/facts' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (authUser.role !== 'owner' && authUser.role !== 'admin') {
        this.json(res, 403, { error: 'Access denied: the facts audit trail is owner/admin only' });
        return;
      }
      const factService = this.storage?.factService;
      if (!factService) {
        // 「没有接线」与「没有数据」必须是两个不同的回答：空表会被读成“一条事实也没有”。
        this.json(res, 200, { facts: [], truncated: false, disabled: true });
        return;
      }
      const limitParam = url.searchParams.get('limit');
      const limit = limitParam ? Math.max(1, Math.min(Number(limitParam) || 200, 1000)) : 200;
      const rows = factService.queryActive({
        subjectKind: (url.searchParams.get('subjectKind') as FactSubjectKind | null) ?? undefined,
        subjectId: url.searchParams.get('subjectId') ?? undefined,
        predicate: url.searchParams.get('predicate') ?? undefined,
        predicatePrefix: url.searchParams.get('predicatePrefix') ?? undefined,
        activeOnly: url.searchParams.get('includeSuperseded') === '1' ? false : true,
        // 审计页是给人看「全部发生过什么」的地方：草稿（没被判断过的观察）、
        // 历史（superseded）、过期（ttl 到）都必须能看到 —— `queryActive` 的缺省
        // 只读 active，这里显式要全量。否则 82 行 draft 遗留谓词会静默从审计页消失。
        states: ['active', 'draft', 'superseded', 'expired'],
        includeExpired: true,
        createdAfter: url.searchParams.get('since') ?? undefined,
        createdBefore: url.searchParams.get('until') ?? undefined,
        limit,
      });
      const auditRows = rows as Array<{
        id: string; subjectKind: string; subjectId: string; predicate: string; value: unknown;
        workUnitRef: string; assertedBy: string; sourceRefs: string[];
        verification?: { result: 'pass' | 'fail'; verified_by: string; evidence_refs?: string[]; verified_at?: string; work_unit_ref?: string };
        confidence: number; createdAt: string; supersededBy?: string; supersededAt?: string;
      }>;
      // 页面是给人看的：能解析出名字就带名字，id 退到次级位置（title 提示保留 id）。
      // 同一请求内缓存解析结果 —— 一张表里 200 行不该打出 400 次 findById。
      const labelCache = new Map<string, string | null>();
      const labelOf = (kind: string, id: string | null | undefined): string | null => {
        if (!id) return null;
        const key = `${kind}:${id}`;
        if (labelCache.has(key)) return labelCache.get(key)!;
        let label: string | null = null;
        try {
          const s = this.storage;
          if (kind === 'task') label = (s?.taskRepo?.findById(id) as { title?: string } | undefined)?.title ?? null;
          else if (kind === 'agent') label = (s?.agentRepo?.findById(id) as { name?: string } | undefined)?.name ?? null;
          else if (kind === 'requirement') label = (s?.requirementRepo?.findById(id) as { title?: string } | undefined)?.title ?? null;
          else if (kind === 'deliverable') label = (s?.deliverableRepo?.findById(id) as { title?: string } | undefined)?.title ?? null;
          else if (kind === 'project') label = (s?.projectRepo?.findById(id) as { name?: string } | undefined)?.name ?? null;
        } catch {
          label = null; // 主体已被删除 / repo 不可用：没有名字不是错误，页面回落到 id。
        }
        labelCache.set(key, label);
        return label;
      };
      // D1 第 6 步：拉取计数按 fact_id 一次性取回（避免每行一次查询）。
      const pullCounts = factService.queryPullCounts?.({ factIds: auditRows.map(r => r.id) }) ?? [];
      const pullMap = new Map<string, Record<string, number>>();
      for (const p of pullCounts) {
        const cur = pullMap.get(p.factId) ?? {};
        cur[p.kind] = p.count;
        pullMap.set(p.factId, cur);
      }
      const pullsOf = (id: string): Record<string, number> => pullMap.get(id) ?? {};
      this.json(res, 200, {
        facts: auditRows.map(r => ({
          id: r.id,
          subjectKind: r.subjectKind,
          subjectId: r.subjectId,
          subjectLabel: labelOf(r.subjectKind, r.subjectId),
          predicate: r.predicate,
          value: r.value,
          workUnitRef: r.workUnitRef,
          assertedBy: r.assertedBy,
          assertedByName: labelOf('agent', r.assertedBy),
          sourceRefs: r.sourceRefs,
          verification: r.verification
            ? {
                result: r.verification.result,
                verifiedBy: r.verification.verified_by,
                verifiedByName: labelOf('agent', r.verification.verified_by),
                evidenceRefs: r.verification.evidence_refs ?? [],
                verifiedAt: r.verification.verified_at,
                workUnitRef: r.verification.work_unit_ref,
              }
            : null,
          confidence: r.confidence,
          createdAt: r.createdAt,
          supersededBy: r.supersededBy ?? null,
          supersededAt: r.supersededAt ?? null,
          // D1 第 6 步：拉取率 —— 本行被注入 prompt / 被 memory_search 命中的累计次数。
          // 「被隐藏 / 被遗忘」的结论靠它被发现；空对象 = 一次都没被拉取过。
          pulls: pullsOf(r.id),
        })),
        truncated: rows.length >= limit,
      });
      return;
    }

    if (path === '/api/audit/tokens' && req.method === 'GET') {
      if (!this.auditService) {
        this.json(res, 200, { usage: [] });
        return;
      }
      const usage = this.auditService.getTokenUsage(
        url.searchParams.get('orgId') ?? undefined,
        url.searchParams.get('agentId') ?? undefined
      );
      this.json(res, 200, { usage });
      return;
    }

    // ── License Management ────────────────────────────────────────────────────
    if (path === '/api/license' && req.method === 'GET') {
      const raw = this.licenseService
        ? this.licenseService.getInfo()
        : { plan: 'free', features: [], limits: {} };
      this.json(res, 200, await this.buildLicenseResponse(raw, req));
      return;
    }

    if (path === '/api/license/refresh' && req.method === 'POST') {
      if (!this.licenseService) {
        this.json(res, 503, { error: 'License service not available' });
        return;
      }
      const raw = await this.licenseService.revalidate();
      if (this.billingService) this.billingService.setOrgPlan('default', this.licenseService.getPlan());
      this.json(res, 200, await this.buildLicenseResponse(raw, req));
      return;
    }

    if (path === '/api/license/activate' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.licenseService) {
        this.json(res, 503, { error: 'License service not available' });
        return;
      }
      const body = await this.readBody(req);
      const licenseKey = body['licenseKey'] as string;
      if (!licenseKey) {
        this.json(res, 400, { error: 'licenseKey is required' });
        return;
      }
      const result = await this.licenseService.activateLicense(licenseKey);
      if (result.success && this.billingService) this.billingService.setOrgPlan('default', this.licenseService.getPlan());
      this.json(res, result.success ? 200 : 400, result);
      return;
    }

    if (path === '/api/license/trial' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.licenseService) {
        this.json(res, 503, { error: 'License service not available' });
        return;
      }
      const result = await this.licenseService.activateTrial();
      if (result.success && this.billingService) this.billingService.setOrgPlan('default', this.licenseService.getPlan());
      this.json(res, result.success ? 200 : 400, result);
      return;
    }

    if (path === '/api/license/import' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.licenseService) {
        this.json(res, 503, { error: 'License service not available' });
        return;
      }
      const body = await this.readBody(req);
      const fileContent = body['fileContent'] as string;
      if (!fileContent) {
        this.json(res, 400, { error: 'fileContent is required' });
        return;
      }
      const result = this.licenseService.importOfflineLicense(fileContent);
      if (result.success && this.billingService) this.billingService.setOrgPlan('default', this.licenseService.getPlan());
      this.json(res, result.success ? 200 : 400, result);
      return;
    }

    if (path === '/api/license/deactivate' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.licenseService) {
        this.json(res, 503, { error: 'License service not available' });
        return;
      }
      await this.licenseService.deactivate();
      if (this.billingService) this.billingService.setOrgPlan('default', this.licenseService.getPlan());
      this.json(res, 200, { ok: true });
      return;
    }

    // ── Telemetry Settings ──────────────────────────────────────────────────
    if (path === '/api/settings/telemetry' && req.method === 'POST') {
      const body = await this.readBody(req);
      const enabled = body['enabled'] as boolean;
      if (this.telemetryService && typeof enabled === 'boolean') {
        this.telemetryService.setEnabled(enabled);
      }
      this.json(res, 200, { ok: true });
      return;
    }

    if (path === '/api/settings/telemetry' && req.method === 'GET') {
      this.json(res, 200, { enabled: this.telemetryService?.isEnabled() ?? false });
      return;
    }

    // ── Hub Proxy ─────────────────────────────────────────────────────────────
    if (path === '/api/hub/publish' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      const hubUrl = (body['hubUrl'] as string) ?? this.hubUrl;
      const hubToken = body['hubToken'] as string | undefined;
      if (!hubToken) {
        this.json(res, 401, { error: 'Hub token required. Please login to Markus Hub first.' });
        return;
      }
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${hubToken}`,
        };
        let hubRes = await fetch(`${hubUrl}/api/items`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body['payload']),
          redirect: 'manual',
        });
        if (hubRes.status >= 300 && hubRes.status < 400) {
          const location = hubRes.headers.get('location');
          if (location) {
            hubRes = await fetch(location, { method: 'POST', headers, body: JSON.stringify(body['payload']), redirect: 'manual' });
          }
        }
        const hubData = await hubRes.json();
        this.json(res, hubRes.status, hubData);
      } catch (err) {
        this.json(res, 502, { error: `Hub request failed: ${String(err)}` });
      }
      return;
    }

    // Generic Hub API proxy (avoids CORS issues with cross-origin fetch to markus.global)
    if (path.startsWith('/api/hub/')) {
      const hubPath = path.slice('/api/hub'.length);
      const reqUrl = new URL(req.url!, `http://${req.headers.host}`);
      const hubTargetUrl = `${this.hubUrl}/api${hubPath}${reqUrl.search}`;

      const ct = String(req.headers['content-type'] ?? '').toLowerCase();
      const isMultipart = ct.includes('multipart/form-data');

      const proxyHeaders: Record<string, string> = {};
      if (!isMultipart) proxyHeaders['Content-Type'] = 'application/json';
      else proxyHeaders['Content-Type'] = req.headers['content-type']!;
      const authHeader = req.headers['authorization'];
      if (authHeader) {
        proxyHeaders['Authorization'] = authHeader;
      } else {
        const storedToken = this.readHubToken();
        if (storedToken) proxyHeaders['Authorization'] = `Bearer ${storedToken}`;
      }
      if (req.headers['accept-language']) {
        proxyHeaders['Accept-Language'] = req.headers['accept-language'];
      }

      try {
        let body: string | Buffer | undefined;
        if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
          if (isMultipart) {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
            body = Buffer.concat(chunks);
          } else {
            body = JSON.stringify(await this.readBody(req));
          }
        }
        let hubRes = await fetch(hubTargetUrl, {
          method: req.method,
          headers: proxyHeaders,
          body,
          redirect: 'manual',
        });
        if (hubRes.status >= 300 && hubRes.status < 400) {
          const location = hubRes.headers.get('location');
          if (location) {
            hubRes = await fetch(location, {
              method: req.method,
              headers: proxyHeaders,
              body,
              redirect: 'manual',
            });
          }
        }
        const data = await hubRes.json();
        this.json(res, hubRes.status, data);
      } catch (err) {
        this.json(res, 502, { error: `Hub request failed: ${String(err)}` });
      }
      return;
    }

    // Settings — Hub URL (for web-ui to discover hub address)
    // CU status for Home / soft-stop — local MarkusProvider stats + Hub ledger remaining.
    // Throttled cu/sync (30s) so stale OpenRouter limits heal without waiting for Cron.
    if (path === '/api/cu/status' && req.method === 'GET') {
      const local = this.llmRouter?.getMarkusQuotaInfo() ?? null;
      let hubRemaining: number | null = null;
      let hubLimit: number | null = null;
      let totalCuUsed: number | undefined = local?.totalCuUsed;
      try {
        const token = this.readHubToken();
        const hubBase = (loadConfig().hub?.url || this.hubUrl || '').replace(/\/+$/, '');
        if (token && hubBase) {
          const now = Date.now();
          if (now - this.lastCuStatusSyncAt >= 30_000) {
            this.lastCuStatusSyncAt = now;
            const syncRes = await this.hubFetch(`${hubBase}/api/user/cu/sync`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
            });
            if (syncRes.ok) {
              const sync = await syncRes.json() as {
                remainingCu?: number;
                entitlementCu?: number;
                usedCu?: number;
                creditsBudgetCu?: number;
              };
              const remaining = Math.max(0, Number(sync.remainingCu ?? 0));
              const used = Math.max(0, Number(sync.usedCu ?? 0));
              // Progress total = period budget (used+remaining), not wallet E alone.
              // entitlementCu is soft-stop remaining; using it as cuLimit showed 0/8977.
              const budget = Number(sync.creditsBudgetCu ?? 0) > 0
                ? Number(sync.creditsBudgetCu)
                : (used + remaining) > 0
                  ? used + remaining
                  : Number(sync.entitlementCu ?? 0);
              hubLimit = budget;
              hubRemaining = remaining;
              totalCuUsed = used || totalCuUsed || 0;
              this.llmRouter?.setMarkusHubRemainingHint(hubRemaining);
            }
          }
          if (hubRemaining === null) {
            const planRes = await this.hubFetch(`${hubBase}/api/user/plan`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            if (planRes.ok) {
              const plan = await planRes.json() as {
                monthlyQuotaCu?: number;
                bonusCu?: number;
                purchasedCu?: number;
                totalConsumedThisPeriod?: number;
                creditsBudgetCu?: number;
              };
              const face =
                Number(plan.monthlyQuotaCu ?? 0) + Number(plan.bonusCu ?? 0) + Number(plan.purchasedCu ?? 0);
              const consumed = Number(plan.totalConsumedThisPeriod ?? 0);
              // Prefer period budget (used+remaining); face shrinks after B/P burns.
              const entitlement = Number(plan.creditsBudgetCu ?? 0) > 0
                ? Number(plan.creditsBudgetCu)
                : face;
              hubLimit = entitlement;
              hubRemaining = Math.max(0, entitlement - consumed);
              totalCuUsed = consumed;
              this.llmRouter?.setMarkusHubRemainingHint(hubRemaining);
            }
          }
        }
      } catch {
        /* Hub plan optional — local headers still useful */
      }

      const cuRemaining = hubRemaining ?? local?.cuRemaining ?? -1;
      const cuLimit = hubLimit ?? local?.cuLimit ?? 0;
      this.json(res, 200, {
        available: Boolean(this.llmRouter?.getProvider('markus')),
        cuCost: local?.lastCuCost ?? local?.cuCost ?? 0,
        cuRemaining,
        cuLimit,
        cuUsedToday: local?.cuUsedToday,
        totalCuUsed,
      });
      return;
    }

    if (path === '/api/settings/hub' && req.method === 'GET') {
      this.json(res, 200, { hubUrl: this.hubUrl });
      return;
    }

    // Preferred local org name (markus.json org.name). Used by onboarding for
    // local accounts; applied to the Hub org when the user later connects Hub.
    if (path === '/api/settings/org' && req.method === 'GET') {
      try {
        // DB is canonical; markus.json org.name is a one-time seed (legacy read).
        const localOrg = this.orgService.getDefaultOrganization();
        const cfg = loadConfig(this.markusConfigPath);
        this.json(res, 200, {
          org: {
            id: localOrg?.id ?? cfg.org?.id ?? 'default',
            name: localOrg?.name ?? cfg.org?.name ?? 'My Organization',
          },
        });
      } catch {
        this.json(res, 200, { org: { id: 'default', name: 'My Organization' } });
      }
      return;
    }

    if (path === '/api/settings/org' && (req.method === 'PUT' || req.method === 'POST')) {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      try {
        const body = await this.readBody(req);
        const name = typeof body['name'] === 'string' ? body['name'].trim() : '';
        if (!name) {
          this.json(res, 400, { error: 'name is required' });
          return;
        }
        // DB is the single writer for the org name; markus.json is a legacy seed
        // only. Rename the default org in place (no file write, no duplication).
        const localOrg = this.orgService.getDefaultOrganization();
        if (localOrg && typeof this.orgService.renameOrganization === 'function') {
          this.orgService.renameOrganization(localOrg.id, name);
        }
        this.json(res, 200, { ok: true, org: { id: localOrg?.id ?? 'default', name } });
      } catch (err) {
        this.json(res, 500, { error: `Failed to save org name: ${err instanceof Error ? err.message : String(err)}` });
      }
      return;
    }

    // Settings — Hub Token GET (frontend pulls saved token on init).
    // SECURITY (需求 9 / T6): must be authenticated AND return only the
    // current user's OWN per-user hub token — never the instance-global file.
    if (path === '/api/settings/hub-token' && req.method === 'GET') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.storage) {
        this.json(res, 200, { token: null });
        return;
      }
      const token = this.storage.userRepo.getHubToken(authUser.userId) ?? null;
      this.json(res, 200, { token });
      return;
    }

    // Settings — Hub Token POST (frontend pushes token so MCP skill servers can read it).
    // SECURITY (需求 9 / T6): require auth; store per-user; only the owner may
    // mirror the token to the instance-global file (used by license/telemetry).
    if (path === '/api/settings/hub-token' && req.method === 'POST') {
      const body = await this.readBody(req);
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const token = body['token'] as string | null;
      const next = token?.trim() ?? null;
      try {
        // Always persist per-user so each account keeps its own Hub session.
        this.storage?.userRepo.setHubToken(authUser.userId, next);
        // Owner mirror to legacy global file (license/telemetry/MCP server reads).
        if (authUser.role === 'owner') {
          const tokenPath = join(homedir(), '.markus', 'hub-token');
          if (next) {
            mkdirSync(dirname(tokenPath), { recursive: true });
            writeFileSync(tokenPath, next, 'utf-8');
            process.env['MARKUS_HUB_TOKEN'] = next;
          } else if (existsSync(tokenPath)) {
            rmSync(tokenPath);
            delete process.env['MARKUS_HUB_TOKEN'];
            this.llmRouter?.setMarkusHubRemainingHint(null);
          }
        }
        log.info(`Hub token saved per-user for ${authUser.userId}${authUser.role === 'owner' ? ' (+ owner global file)' : ''}`);
      } catch (err) {
        log.error('Failed to write hub token', { error: String(err) });
      }
      this.auditService?.record({
        orgId: 'system',
        type: 'settings_changed',
        action: 'hub_token',
        detail: token ? 'Hub token saved' : 'Hub token cleared',
        userId: authUser.userId,
        success: true,
      });
      this.json(res, 200, { ok: true });
      return;
    }

    // Settings — OpenRouter member credentials (Hub connect flow)
    if (path === '/api/settings/subscription-key' && req.method === 'POST') {
      const body = await this.readBody(req);
      const authUser = await this.getAuthUser(req);
      const openrouter = body['openrouter'] as { key?: string; baseUrl?: string; modelsUrl?: string } | undefined;
      let savedOpenRouter = false;
      try {
        const { saveConfig } = await import('@markus/shared');
        const existing = (loadConfig().llm.providers?.['markus'] ?? {}) as {
          apiKey?: string;
          baseUrl?: string;
          modelsUrl?: string;
          model?: string;
        };
        const markusConfig: Record<string, unknown> = {};

        if (openrouter?.key && openrouter.baseUrl) {
          this.persistMarkusOrKey(openrouter.key); // secret → ~/.markus/.env
          markusConfig.apiKeyEnv = APIServer.MARKUS_OR_ENV;
          markusConfig.baseUrl = openrouter.baseUrl;
          if (openrouter.modelsUrl) markusConfig.modelsUrl = openrouter.modelsUrl;
          savedOpenRouter = true;
        } else if (existing.apiKey && !this.isLegacyMarkusSubscriptionKey(existing.apiKey)) {
          // No new key supplied — migrate a legacy plaintext key to the store.
          this.persistMarkusOrKey(existing.apiKey);
          markusConfig.apiKeyEnv = APIServer.MARKUS_OR_ENV;
        }
        markusConfig.apiKey = null; // never keep plaintext on disk
        if (!markusConfig.baseUrl && existing.baseUrl && !isLegacyMarkusProxyBaseUrl(existing.baseUrl)) {
          markusConfig.baseUrl = existing.baseUrl;
        }
        if (!markusConfig.modelsUrl && existing.modelsUrl) markusConfig.modelsUrl = existing.modelsUrl;
        if (existing.model) markusConfig.model = existing.model;

        if (Object.keys(markusConfig).length > 0) {
          // Drop legacy Worker fields from persisted config.
          saveConfig({ llm: { providers: { markus: markusConfig } } } as any);
          log.info('Markus OpenRouter credentials saved', {
            hasOr: savedOpenRouter,
            hasModelsUrl: !!markusConfig.modelsUrl,
          });
        }

        delete process.env['MARKUS_SUBSCRIPTION_KEY'];
        delete process.env['MARKUS_PROXY_URL'];
        delete process.env['MARKUS_SEARCH_URL'];
        // (Secret already written to the canonical store by persistMarkusOrKey,
        //  which also sets process.env.)
        if (markusConfig.baseUrl) {
          process.env['MARKUS_OPENROUTER_BASE'] = String(markusConfig.baseUrl);
        }
        if (markusConfig.modelsUrl) {
          process.env['MARKUS_MODELS_URL'] = String(markusConfig.modelsUrl);
        }

        try {
          if (this.llmRouter && savedOpenRouter) {
            this.llmRouter.registerProviderFromConfig('markus', {
              provider: 'markus',
              apiKey: String(process.env['MARKUS_OPENROUTER_KEY'] || ''),
              baseUrl: String(markusConfig.baseUrl || 'https://openrouter.ai/api/v1'),
              model: String(markusConfig.model || ''),
              ...(markusConfig.modelsUrl ? { modelsUrl: String(markusConfig.modelsUrl) } : {}),
            });
            this.ensureMarkusDirectConfig();
            await this.llmRouter.refreshMarkusCatalog();
            const modelsUrl = markusConfig.modelsUrl
              || (loadConfig().llm.providers?.markus as { modelsUrl?: string } | undefined)?.modelsUrl;
            await this.applyHubRecommendationsAfterConnect(
              modelsUrl ? String(modelsUrl) : undefined,
              { force: false },
            );
            this.invalidateRoutingCache();
          }
        } catch (err) {
          log.warn('Failed to hot-reload Markus provider after Hub connect', { error: String(err) });
        }
      } catch (err) {
        log.error('Failed to save openrouter key', { error: String(err) });
      }
      this.auditService?.record({
        orgId: 'system',
        type: 'settings_changed',
        action: 'subscription_key',
        detail: savedOpenRouter ? 'OpenRouter key saved' : 'No key provided',
        userId: authUser?.userId,
        success: true,
      });
      this.json(res, 200, { ok: true });
      return;
    }

    // Settings — Remote Access (T8: V2 payload + legacy aliases)
    // Remote access is the switch that publishes this API port to the internet.
    // Its control surface is owner-only, whatever the individual route does.
    if (path === '/api/settings/remote' || path.startsWith('/api/settings/remote/')) {
      const remoteUser = await this.requireAuth(req, res);
      if (!remoteUser) return;
      if (remoteUser.role !== 'owner') {
        this.json(res, 403, { error: 'Owner role required' });
        return;
      }
    }

    if (path === '/api/settings/remote' && req.method === 'GET') {
      this.json(res, 200, this.remoteStatusPayload());
      return;
    }

    if (path === '/api/settings/remote/enable' && req.method === 'POST') {
      const agent = await this.ensureRemoteAgent();
      if (!agent) {
        this.json(res, 400, { error: 'Remote access not configured. Please sign in to Markus Hub first.' });
        return;
      }
      // Persist the INTENT (single source of truth); never a second copy of state.
      const body = await this.readBody(req).catch(() => undefined);
      try { saveConfig({ remote: this.remoteIntentFrom(body) } as any, this.markusConfigPath); } catch { /* non-critical */ }
      agent.start().catch(() => {});
      this.json(res, 200, { ok: true, status: this.remoteStatusPayload() });
      return;
    }

    if (path === '/api/settings/remote/disable' && req.method === 'POST') {
      if (this.remoteAgent) {
        await this.remoteAgent.stop();
      }
      try { saveConfig({ remote: { enabled: false } } as any, this.markusConfigPath); } catch { /* non-critical */ }
      this.json(res, 200, { ok: true, status: this.remoteStatusPayload() });
      return;
    }

    // Binary detection for the wizard's ✓ badges (T9 `REMOTE_LOCAL_ROUTES.detect`).
    if (path === '/api/settings/remote/detect' && req.method === 'GET') {
      if (!this.remoteDetectHandler) {
        this.json(res, 501, { error: 'Tunnel detection is not wired on this build.' });
        return;
      }
      try {
        this.json(res, 200, await this.remoteDetectHandler());
      } catch {
        this.json(res, 200, { cloudflared: false, tailscale: false });
      }
      return;
    }

    // Tunnel lifecycle. The paths below are EXACTLY the ones the web-ui wizard
    // declares in `REMOTE_LOCAL_ROUTES` (T9); T10 aligned the server onto that
    // single declaration — before that, T8 had shipped `/restart` `/rotate`
    // without the `tunnel/` prefix, so the wizard's buttons 404'd.
    if (path === '/api/settings/remote/tunnel/restart' && req.method === 'POST') {
      const agent = await this.ensureRemoteAgent();
      if (!agent?.restart) {
        this.json(res, 400, { error: 'Remote access is not running.' });
        return;
      }
      try {
        await agent.restart();
        this.json(res, 200, { ok: true, status: this.remoteStatusPayload() });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path === '/api/settings/remote/tunnel/rotate' && req.method === 'POST') {
      const agent = await this.ensureRemoteAgent();
      if (!agent?.rotate) {
        this.json(res, 400, { error: 'Remote access is not running.' });
        return;
      }
      try {
        await agent.rotate();
        this.json(res, 200, { ok: true, status: this.remoteStatusPayload() });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path === '/api/settings/remote/tunnel/stop' && req.method === 'POST') {
      try {
        await (await this.ensureRemoteAgent())?.stop();
        this.json(res, 200, { ok: true, status: this.remoteStatusPayload() });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    // Adopt an address for a tunnel the user (path A re-entry) or an Agent
    // (path B) already started: register it with the Hub, spawning nothing.
    if (path === '/api/settings/remote/tunnel/register' && req.method === 'POST') {
      // Lazy-wire: the wizard's manual re-entry must work even when the user has
      // not run /enable yet this session (that was the 2026-10-14 failure: the
      // controller was never wired, so this route 400'd and "我已运行" did nothing).
      const agent = await this.ensureRemoteAgent();
      if (!agent?.adopt) {
        this.json(res, 400, {
          error: 'Remote access is not configured. Sign in to the Markus Hub, then try again.',
        });
        return;
      }
      const body = await this.readBody(req).catch(() => undefined);
      const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
      const publicUrl = rec.publicUrl;
      if (typeof publicUrl !== 'string' || !publicUrl.trim()) {
        this.json(res, 400, { error: 'publicUrl is required.' });
        return;
      }
      this.persistRemoteIntent(rec.kind);
      try {
        await agent.adopt(publicUrl.trim());
        this.json(res, 200, { ok: true, status: this.remoteStatusPayload() });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    // ── Path B (T10): hand the install/config to an Agent ────────────────────
    if (path === '/api/settings/remote/agent-setup/targets' && req.method === 'GET') {
      this.json(res, 200, this.remoteSetupTargets());
      return;
    }

    if (path === '/api/settings/remote/agent-setup' && req.method === 'POST') {
      await this.handleRemoteAgentSetup(req, res);
      return;
    }

    // ── Model Catalog API ──────────────────────────────────────────────────

    if (path === '/api/models/catalog' && req.method === 'GET') {
      if (!this.modelCatalog) {
        this.json(res, 503, { error: 'Model catalog not available' });
        return;
      }
      const provider = url.searchParams.get('provider');
      if (provider) {
        this.json(res, 200, { models: this.modelCatalog.getModelsByProvider(provider) });
      } else {
        const providers = this.modelCatalog.getAllProviders();
        const allModels: Record<string, unknown[]> = {};
        for (const p of providers) {
          allModels[p] = this.modelCatalog.getModelsByProvider(p);
        }
        this.json(res, 200, { providers: allModels });
      }
      return;
    }

    // Provider directory — derived from the canonical registry in @markus/shared.
    // The UI used to keep its own copy (labels + default model ids); that copy
    // drifted and was the last place in the frontend with hard-coded model ids.
    if (path === '/api/llm/provider-catalog' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      this.json(res, 200, {
        providers: PROVIDERS.map(p => ({
          id: p.id,
          label: p.label,
          envKey: p.envKey,
          baseUrl: p.baseUrl,
          defaultModel: p.defaultModel,
        })),
      });
      return;
    }

    if (path.startsWith('/api/models/catalog/') && req.method === 'GET') {
      if (!this.modelCatalog) {
        this.json(res, 503, { error: 'Model catalog not available' });
        return;
      }
      const provider = path.replace('/api/models/catalog/', '');
      if (provider === 'status') {
        this.json(res, 200, this.modelCatalog.getStatus());
        return;
      }
      const models = this.modelCatalog.getModelsByProvider(provider);
      this.json(res, 200, { provider, models: this.tagModelSources(provider, models) });
      return;
    }

    if (path === '/api/models/catalog/refresh' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.modelCatalog) {
        this.json(res, 503, { error: 'Model catalog not available' });
        return;
      }
      const success = await this.modelCatalog.refresh();
      this.json(res, 200, { success, status: this.modelCatalog.getStatus() });
      return;
    }

    if (path === '/api/models/validate-key' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const { provider, apiKey, baseUrl } = body as { provider?: string; apiKey?: string; baseUrl?: string };
      if (!provider || !apiKey) {
        this.json(res, 400, { error: 'provider and apiKey are required' });
        return;
      }

      try {
        // Attempt to validate key by calling provider's models endpoint or a minimal chat request
        const result = await this.validateProviderKey(provider, apiKey, baseUrl);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 200, { valid: false, error: err instanceof Error ? err.message : String(err), models: [] });
      }
      return;
    }

    // Fetch live models for a configured provider using its stored API key
    if (path.startsWith('/api/models/live/') && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const providerName = path.replace('/api/models/live/', '');
      if (!providerName) {
        this.json(res, 400, { error: 'provider is required' });
        return;
      }

      // Markus catalog comes from Hub (`modelsUrl`), not OpenRouter /v1/models with the member key.
      if (providerName === 'markus') {
        try {
          this.ensureMarkusDirectConfig();
          const count = await this.llmRouter?.refreshMarkusCatalog() ?? 0;
          this.persistHealedMarkusRouting();
          const settings = this.llmRouter?.getEnhancedSettings();
          const models = settings?.providers?.['markus']?.models ?? [];
          this.json(res, 200, {
            provider: 'markus',
            models,
            source: count > 0 ? 'hub' : 'empty',
            count,
          });
        } catch (err) {
          this.json(res, 200, {
            provider: 'markus',
            models: [],
            source: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // Ollama is a local endpoint — return the live model list from /api/tags
      // (no API key / static catalog dependency).
      if (providerName === 'ollama') {
        const ollamaUrl = process.env['OLLAMA_BASE_URL'] || 'http://localhost:11434';
        const providerInstance = this.llmRouter?.getProvider('ollama');
        const configuredBaseUrl = (providerInstance as any)?.baseUrl;
        const baseUrl = (configuredBaseUrl as string | undefined) ?? ollamaUrl;
        try {
          const ctrl = new AbortController();
          const tmr = setTimeout(() => ctrl.abort(), 5000);
          const ollamaRes = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/api/tags`, { signal: ctrl.signal });
          clearTimeout(tmr);
          if (!ollamaRes.ok) {
            this.json(res, 200, { provider: 'ollama', models: [], source: 'error', error: `Ollama returned HTTP ${ollamaRes.status}` });
            return;
          }
          const data = await ollamaRes.json() as { models?: Array<{ name: string; size?: number; modified_at?: string; details?: { parameter_size?: string; family?: string; quantization_level?: string } }> };
          const models = await Promise.all((data.models ?? []).map(async m => {
            const caps = await this.probeOllamaCapabilities(String(baseUrl).replace(/\/+$/, ''), m.name);
            return {
              id: m.name,
              provider: 'ollama',
              mode: 'chat',
              maxInputTokens: 0,
              maxOutputTokens: 0,
              inputCostPer1MTokens: 0,
              outputCostPer1MTokens: 0,
              capabilities: {
                vision: caps.includes('vision'),
                functionCalling: caps.includes('tools'),
                reasoning: caps.includes('thinking'),
                promptCaching: false,
                webSearch: false,
                audioInput: false,
                audioOutput: false,
              },
              size: m.size,
              modifiedAt: m.modified_at,
              parameterSize: m.details?.parameter_size,
              family: m.details?.family,
              quantization: m.details?.quantization_level,
            };
          }));
          this.json(res, 200, { provider: 'ollama', models, source: 'live', count: models.length });
        } catch (err) {
          this.json(res, 200, { provider: 'ollama', models: [], source: 'error', error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      try {
        // Get provider instance to access its API key
        const providerInstance = this.llmRouter?.getProvider(providerName);
        const apiKey = (providerInstance as any)?.apiKey ?? '';
        const baseUrl = (providerInstance as any)?.baseUrl;

        if (!apiKey) {
          // No key available, fallback to catalog (strip LiteLLM provider prefixes)
          const catalogModels = this.tagModelSources(providerName, (this.modelCatalog?.getModelsByProvider(providerName) ?? [])
            .map(cm => ({ ...cm, id: stripProviderPrefix(cm.id) })));
          this.json(res, 200, { provider: providerName, models: catalogModels, source: 'catalog', recommended: this.pickRecommendedModelId(providerName, catalogModels) });
          return;
        }

        const result = await this.validateProviderKey(providerName, apiKey, baseUrl);
        const liveModels = this.tagModelSources(providerName, result.models as Array<{ id: string; source?: string }>);
        this.json(res, 200, { provider: providerName, models: liveModels, source: result.valid ? 'live' : 'catalog', recommended: this.pickRecommendedModelId(providerName, liveModels) });
      } catch (err) {
        const catalogModels = (this.modelCatalog?.getModelsByProvider(providerName) ?? [])
          .map(cm => ({ ...cm, id: stripProviderPrefix(cm.id) }));
        this.json(res, 200, { provider: providerName, models: this.tagModelSources(providerName, catalogModels), source: 'catalog', error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // Settings — LLM configuration
    if (path === '/api/settings/llm' && req.method === 'GET') {
      if (!this.llmRouter) {
        this.json(res, 200, { defaultProvider: 'unknown', providers: {} });
        return;
      }
      // ── READ PATH ────────────────────────────────────────────────────────
      // Three surfaces enter here: the Settings page (as soon as a tab opens),
      // the composer's model menu (on mount AND on every open), and the boot
      // config check. It therefore must serve what is already in memory and
      // must NEVER await the Hub.
      //
      // It used to do exactly the opposite: a forced Hub credential sync + a
      // catalog refresh + an Ollama probe on every single call. The "legacy
      // key" probe read the raw on-disk `markus.apiKey`, which is `null` for
      // every correctly-migrated install (the key lives in ~/.markus/.env), so
      // `isLegacyMarkusSubscriptionKey(null)` was true forever and the sync
      // re-ran on each GET — measured 0.6 s warm / 3.9 s cold per request, on
      // every open of the Settings page and of the model menu.
      //
      // Division of labour now: this path normalizes config and heals routing
      // from what it has; warmLlmCatalogInBackground() owns all network work.
      try {
        this.ensureMarkusDirectConfig();
        const markus = this.llmRouter.getEnhancedSettings().providers?.['markus'];
        if (markus?.configured) {
          const ids = new Set((markus.models ?? []).map(m => m.id));
          if (ids.size === 0 && !this.markusCatalogColdLoadAttempted) {
            // Cold and genuinely empty: the pickers would render blank. Pay it
            // ONCE per process — every later call is served from memory.
            this.markusCatalogColdLoadAttempted = true;
            this.markusCatalogSyncedAt = Date.now();
            await this.llmRouter.refreshMarkusCatalog().catch(() => 0);
          } else if (ids.size > 0) {
            // CN geo (etc.) can drop sticky RDM from the list while chip still shows it.
            const preferred = (markus.model && ids.has(markus.model))
              ? markus.model
              : [...ids][0]!;
            this.llmRouter.healMarkusRoutingAgainstCatalog(ids, preferred);
            this.persistHealedMarkusRouting();
          }
        }
      } catch { /* non-fatal */ }
      // Stale-while-revalidate: hand the network work to the background stream
      // and answer with the catalog we have. Single-flight + per-source TTL.
      this.warmLlmCatalogInBackground();
      this.json(res, 200, this.llmRouter.getEnhancedSettings());
      return;
    }

    // Explicitly re-fetch / rotate OpenRouter member key from Hub
    if (path === '/api/settings/llm/sync-openrouter' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const result = await this.syncOpenRouterCredentialsFromHub({
        force: true,
        rotate: body['rotate'] === true,
      });
      if (!result.ok) {
        this.json(res, 400, { error: result.error ?? 'sync failed' });
        return;
      }
      this.json(res, 200, { ...result, settings: this.llmRouter?.getEnhancedSettings() });
      return;
    }

    if (path === '/api/settings/llm' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const body = await this.readBody(req);
      const { defaultProvider, autoFallback, capabilityRouting, routingDefaultModel, routingDefaultReasoningEffort } = body as {
        defaultProvider?: string; autoFallback?: boolean;
        capabilityRouting?: Record<string, unknown>;
        routingDefaultModel?: { provider: string; model: string } | null;
        routingDefaultReasoningEffort?: string | null;
      };
      if (!defaultProvider && autoFallback === undefined && !capabilityRouting && routingDefaultModel === undefined && routingDefaultReasoningEffort === undefined) {
        this.json(res, 400, { error: 'defaultProvider, autoFallback, capabilityRouting, routingDefaultModel, or routingDefaultReasoningEffort is required' });
        return;
      }
      try {
        const configUpdates: Record<string, unknown> = {};
        if (defaultProvider) {
          this.llmRouter.setDefaultProvider(defaultProvider);
          configUpdates.defaultProvider = defaultProvider;
          // setDefaultProvider also retargets the routing default model at the
          // new provider. Persist that synced value unless the caller sent an
          // explicit routingDefaultModel below (which then takes precedence).
          if (routingDefaultModel === undefined) {
            configUpdates.routingDefaultModel = this.llmRouter.routingDefaultModel;
          }
        }
        if (typeof autoFallback === 'boolean') {
          this.llmRouter.setAutoFallback(autoFallback);
          configUpdates.autoFallback = autoFallback;
        }
        if (capabilityRouting) {
          const prevAssignments = { ...this.llmRouter.capabilityRouting.assignments };
          this.llmRouter.setCapabilityRouting(capabilityRouting as any);
          const incomingAssignments = (capabilityRouting as any).assignments ?? {};
          const persistAssignments: Record<string, unknown> = { ...incomingAssignments };
          for (const key of Object.keys(prevAssignments)) {
            if (!(key in incomingAssignments)) {
              persistAssignments[key] = null;
            }
          }
          configUpdates.capabilityRouting = { assignments: persistAssignments };
        }
        if (routingDefaultModel !== undefined) {
          if (routingDefaultModel === null) {
            this.llmRouter.setRoutingDefaultModel(undefined);
            configUpdates.routingDefaultModel = undefined;
          } else if (routingDefaultModel.provider && routingDefaultModel.model) {
            this.llmRouter.setRoutingDefaultModel(routingDefaultModel);
            configUpdates.routingDefaultModel = routingDefaultModel;
          } else {
            this.json(res, 400, { error: 'routingDefaultModel must have provider and model fields' });
            return;
          }
        }
        if (routingDefaultReasoningEffort !== undefined) {
          if (routingDefaultReasoningEffort === null) {
            this.llmRouter.setRoutingDefaultReasoningEffort(undefined);
            configUpdates.routingDefaultReasoningEffort = null;
          } else if (
            typeof routingDefaultReasoningEffort === 'string'
            && (REASONING_EFFORT_LEVELS as readonly string[]).includes(routingDefaultReasoningEffort)
          ) {
            this.llmRouter.setRoutingDefaultReasoningEffort(routingDefaultReasoningEffort as never);
            configUpdates.routingDefaultReasoningEffort = routingDefaultReasoningEffort;
          } else {
            this.json(res, 400, { error: `routingDefaultReasoningEffort must be one of: ${REASONING_EFFORT_LEVELS.join(', ')}` });
            return;
          }
        }
        try {
          saveConfig({ llm: configUpdates } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist LLM settings to config file', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_settings',
          detail: `${defaultProvider ? `defaultProvider=${defaultProvider}` : ''}${autoFallback !== undefined ? ` autoFallback=${autoFallback}` : ''}${capabilityRouting ? ' capabilityRouting=updated' : ''}`.trim(),
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Models — Routing candidates (enriched model list for task routing UI)
    if (path === '/api/models/routing-candidates' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 200, { providers: [] });
        return;
      }

      // Serve from cache if still valid
      if (this.routingCandidatesCache && Date.now() < this.routingCandidatesCache.expireAt) {
        this.json(res, 200, this.routingCandidatesCache.data);
        return;
      }

      // Stale-while-revalidate: when an EXPIRED payload exists, answer with it
      // immediately and rebuild in the background. The rebuild pays the
      // live-validation budget (up to 4s); making the first visitor wait for it
      // was the "model names fill in seconds later" first-open symptom. A cold
      // (never-built) cache still answers synchronously — there is nothing to
      // serve stale — but concurrent cold GETs now join one rebuild instead of
      // each starting their own.
      const stale = this.routingCandidatesCache;
      if (stale) {
        this.json(res, 200, stale.data);
        void this.buildRoutingCandidatesSingleFlight().then((payload) => {
          this.routingCandidatesCache = { data: payload, expireAt: Date.now() + APIServer.ROUTING_CACHE_TTL_MS };
        }).catch((err) => {
          log.warn('Background routing-candidates rebuild failed; keeping stale cache', { error: String(err) });
        });
        return;
      }

      const payload = await this.buildRoutingCandidatesSingleFlight();
      this.routingCandidatesCache = { data: payload, expireAt: Date.now() + APIServer.ROUTING_CACHE_TTL_MS };
      this.json(res, 200, payload);
      return;
    }

    // Models — Suggested assignments (auto-prefill best model per task type)
    if (path === '/api/models/suggested-assignments' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;

      const ALL_CAPABILITY_TYPES: string[] = [
        'text',
        'image_recognition', 'image_generation',
        'audio_tts', 'audio_stt',
        'video_generation',
      ];

      const TEXT_CAPABILITIES = new Set(['text']);

      const CAP_MAP: Record<string, string[]> = {
        image_recognition: ['vision'],
        image_generation: ['imageGeneration'],
        audio_tts: ['audioOutput', 'tts'],
        audio_stt: ['audioInput', 'stt'],
        video_generation: ['videoGeneration'],
      };


      interface CandidateModel {
        provider: string;
        modelId: string;
        tier?: string;
        capabilities?: string[];
      }

      const allCandidates: CandidateModel[] = [];
      const settings = this.llmRouter!.getEnhancedSettings();

      for (const [providerName, providerSettings] of Object.entries(settings.providers)) {
        if (!providerSettings.enabled || !providerSettings.configured) continue;
        const seenIds = new Set<string>();

        for (const m of providerSettings.models ?? []) {
          seenIds.add(m.id);
          const enriched = enrichModelFromCatalog(m.id, m.tier, this.modelCatalog);
          let caps = mergeModelCapabilities((m as any).capabilities, enriched.capabilities);
          if (!caps?.length && (m as any).inputTypes?.includes('image')) {
            caps = ['vision'];
          }
          allCandidates.push({
            provider: providerName,
            modelId: m.id,
            tier: enriched.tier,
            capabilities: caps,
          });
        }

        if (this.modelCatalog) {
          for (const cm of this.modelCatalog.getModelsByProvider(providerName)) {
            if (seenIds.has(cm.id)) continue;
            seenIds.add(cm.id);
            const enriched = enrichModelFromCatalog(cm.id, undefined, this.modelCatalog);
            allCandidates.push({
              provider: providerName,
              modelId: cm.id,
              tier: enriched.tier,
              capabilities: enriched.capabilities,
            });
          }
        }
      }

      // For each capability type, find the best model
      const suggestions: Record<string, { provider: string; model: string; tier?: string } | null> = {};

      for (const capabilityType of ALL_CAPABILITY_TYPES) {
        let candidates: CandidateModel[];

        if (TEXT_CAPABILITIES.has(capabilityType)) {
          // A model carrying the explicit 'chat' tag stays a chat candidate even
          // when it also advertises media capabilities (an image endpoint that
          // does serve /chat/completions), so the suggestion is not limited to
          // models with no declared capabilities at all.
          candidates = allCandidates.filter(m => isChatCapableModel(m));
        } else {
          const requiredCaps = CAP_MAP[capabilityType] ?? [];
          candidates = allCandidates.filter(m =>
            m.capabilities && m.capabilities.length > 0 &&
            requiredCaps.some(cap => m.capabilities!.includes(cap))
          );
        }

        if (candidates.length === 0) {
          suggestions[capabilityType] = null;
          continue;
        }

        const tierRank: Record<string, number> = { max: 3, pro: 2, base: 1 };
        candidates.sort((a, b) => {
          const ta = tierRank[a.tier ?? ''] ?? 0;
          const tb = tierRank[b.tier ?? ''] ?? 0;
          return tb - ta;
        });

        const best = candidates[0];
        suggestions[capabilityType] = { provider: best.provider, model: best.modelId, tier: best.tier };
      }

      // Prefer Hub Admin recommendations when Markus is connected (same source as restore).
      try {
        const { loadConfig: loadCfg } = await import('@markus/shared');
        const modelsUrl = (loadCfg().llm.providers?.markus as { modelsUrl?: string } | undefined)?.modelsUrl;
        if (modelsUrl) {
          const hubRecs = await fetchHubRecommendations(modelsUrl);
          if (hubRecs?.recommendations) {
            for (const [cap, modelId] of Object.entries(hubRecs.recommendations)) {
              if (!modelId) continue;
              suggestions[cap] = { provider: 'markus', model: modelId };
            }
          }
        }
      } catch { /* keep local scoring suggestions */ }

      this.json(res, 200, { suggestions });
      return;
    }

    // Settings — Restore Markus Admin recommendations (force overwrite)
    if (path === '/api/settings/llm/restore-recommended' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 400, { error: 'LLM router not ready' });
        return;
      }
      let modelsUrl: string | undefined;
      try {
        const { loadConfig: loadCfg } = await import('@markus/shared');
        modelsUrl = (loadCfg().llm.providers?.markus as { modelsUrl?: string } | undefined)?.modelsUrl;
      } catch { /* ignore */ }
      const result = await this.applyHubRecommendationsAfterConnect(modelsUrl, { force: true });
      if (!result.ok) {
        this.json(res, 400, { error: result.error ?? 'Failed to restore recommendations' });
        return;
      }
      this.json(res, 200, {
        ok: true,
        capabilityRouting: result.capabilityRouting,
        routingDefaultModel: result.routingDefaultModel,
        defaultProvider: result.defaultProvider,
      });
      return;
    }

    // Settings — Model routing config (GET/POST)
    if (path === '/api/settings/llm/routing' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 200, { capabilityRouting: {}, routingDefaultModel: null });
        return;
      }
      this.json(res, 200, {
        capabilityRouting: this.llmRouter.capabilityRouting,
        routingDefaultModel: this.llmRouter.routingDefaultModel ?? null,
      });
      return;
    }

    // Settings — Agent configuration (maxToolIterations, cognitive etc.)
    if (path === '/api/settings/agent' && req.method === 'GET') {
      const am = this.orgService.getAgentManager();
      this.json(res, 200, {
        // 契约：0 = 不限。Infinity 不能被 JSON 表达（会变成 null，前端 typeof 'number' 判不过 → 显示回默认 200）。
        maxToolIterations: Number.isFinite(am.maxToolIterations) ? am.maxToolIterations : 0,
        // 回显**生效值**：并发默认值只在 defaultMaxWorkers() 一处，前端不再猜一个魔数兜底。
        concurrent: {
          enabled: am.concurrentConfig?.enabled ?? true,
          maxWorkers: am.concurrentConfig?.maxWorkers ?? defaultMaxWorkers(),
          conflictPolicy: am.concurrentConfig?.conflictPolicy,
        },
        // 任务上限：优先回显配置值；未配置时回显治理策略默认值，与
        // TaskService.checkTaskLimits 的实际生效口径保持一致。
        maxPendingTasksPerAgent:
          am.maxPendingTasksPerAgent ?? this.taskService.getGovernancePolicy().maxPendingTasksPerAgent,
        // 待审需求提案上限：未配置时回显 RequirementService 的默认值。
        maxPendingRequirementProposals:
          am.maxPendingRequirementProposals ?? RequirementService.DEFAULT_MAX_PENDING_PROPOSALS_PER_AGENT,
      });
      return;
    }

    if (path === '/api/settings/agent' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const am = this.orgService.getAgentManager();
      let changed = false;
      if (typeof body['maxToolIterations'] === 'number') {
        am.maxToolIterations = body['maxToolIterations'];
        changed = true;
      }
      if (body['concurrent'] && typeof body['concurrent'] === 'object') {
        const cc = body['concurrent'] as Record<string, unknown>;
        const policy = cc['conflictPolicy'];
        am.concurrentConfig = {
          enabled: cc['enabled'] === true,
          maxWorkers: typeof cc['maxWorkers'] === 'number' ? cc['maxWorkers'] : undefined,
          conflictPolicy: policy === 'report' ? 'report' : 'auto',
        };
        changed = true;
      }
      // 每个 agent 的任务上限（智能体设置 → 任务上限）。与 maxToolIterations /
      // concurrent 同一条配置链路：写入 AgentManager 单一事实源并落库 markus.json。
      if (typeof body['maxPendingTasksPerAgent'] === 'number') {
        am.maxPendingTasksPerAgent = body['maxPendingTasksPerAgent'] as number;
        changed = true;
      }
      // 每个 agent 的待审需求提案上限：同一条配置链路，写入 AgentManager 单一事实源
      // 并落库 markus.json。不传则保持原值（与其它字段的独立应用语义一致）。
      if (typeof body['maxPendingRequirementProposals'] === 'number') {
        am.maxPendingRequirementProposals = body['maxPendingRequirementProposals'] as number;
        changed = true;
      }
      if (changed) {
        try {
          saveConfig({
            agent: {
              maxToolIterations: Number.isFinite(am.maxToolIterations) ? am.maxToolIterations : 0,
              concurrent: am.concurrentConfig,
              maxPendingTasksPerAgent: am.maxPendingTasksPerAgent,
              maxPendingRequirementProposals: am.maxPendingRequirementProposals,
            },
          } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist agent settings to config file', { error: String(e) });
        }
        for (const info of am.listAgents()) {
          const agent = am.getAgent(info.id);
          if (agent) agent.maxToolIterations = am.maxToolIterations;
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'agent_max_tool_iterations',
          detail: `maxToolIterations=${am.maxToolIterations}`,
          userId: auth.userId,
          success: true,
        });
      }
      this.json(res, 200, {
        // 契约：0 = 不限（Infinity 不是合法 JSON）。
        maxToolIterations: Number.isFinite(am.maxToolIterations) ? am.maxToolIterations : 0,
        concurrent: {
          enabled: am.concurrentConfig?.enabled ?? true,
          maxWorkers: am.concurrentConfig?.maxWorkers ?? defaultMaxWorkers(),
          conflictPolicy: am.concurrentConfig?.conflictPolicy,
        },
        maxPendingTasksPerAgent:
          am.maxPendingTasksPerAgent ?? this.taskService.getGovernancePolicy().maxPendingTasksPerAgent,
        maxPendingRequirementProposals:
          am.maxPendingRequirementProposals ?? RequirementService.DEFAULT_MAX_PENDING_PROPOSALS_PER_AGENT,
      });
      return;
    }

    // Settings — Network / Proxy
    if (path === '/api/settings/network' && req.method === 'GET') {
      const { loadConfig: loadCfg, egressStatus, EGRESS_PROBE_URL: probeUrl } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      const egress = egressStatus();
      this.json(res, 200, {
        network: currentConfig.network ?? {},
        effective: { proxy: egress.policy.url ?? null, source: egress.policy.source },
        egress: {
          enabled: egress.policy.enabled,
          source: egress.policy.source,
          displayUrl: egress.displayUrl ?? null,
          noProxy: egress.policy.noProxy,
          installed: egress.installed,
          error: egress.error ?? null,
          probeUrl,
          coverage: {
            // Stated plainly so the UI does not have to lie by omission.
            covered: ['fetch / undici in this process', 'child processes (git, gh, npm, tunnel)'],
            notCovered: ['browser automation (Chrome uses its own proxy settings)'],
          },
        },
        server: {
          host: currentConfig.server?.host ?? DEFAULT_BIND_HOST,
          hostDecided: currentConfig.server?.hostDecided ?? false,
          effectiveHost: this.bindHost,
          // Live listener vs configured value: the page uses this to decide whether
          // an "Approve now" action is pending, including after a reload.
          pendingRestart: this.currentHost !== undefined
            && this.currentHost !== (currentConfig.server?.host ?? DEFAULT_BIND_HOST),
          source: process.env['MARKUS_HOST']?.trim() ? 'env' : 'config',
        },
      });
      return;
    }

    if (path === '/api/settings/network' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const updates: Record<string, unknown> = {};
      if (typeof body['proxy'] === 'string') updates.proxy = body['proxy'] || undefined;
      if (typeof body['proxyEnabled'] === 'boolean') updates.proxyEnabled = body['proxyEnabled'];
      // NO_PROXY list: array or comma-separated string.
      if (body['noProxy'] !== undefined) {
        const raw = Array.isArray(body['noProxy']) ? body['noProxy'] : String(body['noProxy']).split(',');
        const entries = raw.map((entry: unknown) => String(entry).trim()).filter(Boolean);
        if (entries.some((entry: string) => /\s/.test(entry))) {
          this.json(res, 400, { error: 'noProxy entries must not contain whitespace' });
          return;
        }
        updates.noProxy = entries;
      }
      const requestedHost = typeof body['host'] === 'string' ? body['host'].trim() : undefined;
      if (requestedHost !== undefined && requestedHost !== '') {
        const allowed = ['127.0.0.1', '0.0.0.0', 'localhost', '::1'];
        const looksLikeAddress = /^[0-9a-fA-F.:]+$/.test(requestedHost);
        if (!allowed.includes(requestedHost) && !looksLikeAddress) {
          this.json(res, 400, { error: 'host must be an IP address or localhost' });
          return;
        }
      }
      // Capture the live listener BEFORE writing config — `bindHost` reads config,
      // so comparing after the save makes the two sides always equal.
      const liveHost = this.currentHost;
      try {
        if (requestedHost !== undefined && requestedHost !== '') {
          saveConfig({ server: { host: requestedHost, hostDecided: true } } as any, this.markusConfigPath);
        }
        saveConfig({ network: updates } as any, this.markusConfigPath);
        // Proxy changes take effect now: re-install the dispatcher so a corrected
        // URL does not require restarting the process.
        if (updates.proxy !== undefined || updates.proxyEnabled !== undefined || updates.noProxy !== undefined) {
          const { installEgress } = await import('@markus/shared');
          await installEgress({ force: true });
        }
        this.json(res, 200, {
          ok: true,
          network: updates,
          // A bind address cannot move under a live listener.
          restartRequired: !!requestedHost && liveHost !== undefined && requestedHost !== liveHost,
        });
      } catch (e) {
        this.json(res, 500, { error: `Failed to save network settings: ${e}` });
      }
      return;
    }

    // Probe the egress route: the response echoes the exit IP, which is the only
    // way a user can tell "my proxy is configured" from "my proxy is being used".
    if (path === '/api/settings/network/test' && req.method === 'POST') {
      const testUser = await this.requireAuth(req, res);
      if (!testUser) return;
      if (testUser.role !== 'owner') {
        this.json(res, 403, { error: 'Owner role required' });
        return;
      }
      const { installEgress, EGRESS_PROBE_URL } = await import('@markus/shared');
      const { classifyFetchFailure } = await import('@markus/comms');
      const status = await installEgress({ force: true });
      const startedAt = Date.now();
      try {
        const probe = await fetch(EGRESS_PROBE_URL, { signal: AbortSignal.timeout(8000) });
        const data = await probe.json().catch(() => ({} as { ip?: string }));
        this.json(res, 200, {
          ok: probe.ok,
          exitIp: (data as { ip?: string }).ip ?? null,
          latencyMs: Date.now() - startedAt,
          proxied: status.installed,
          source: status.policy.source,
          probeUrl: EGRESS_PROBE_URL,
          // The chain DID reach the probe, so a non-2xx here is not a routing
          // failure — say that plainly instead of implying the proxy is broken.
          failure: probe.ok ? null : { code: 'probe_http_error', detail: `HTTP ${probe.status}` },
        });
      } catch (err) {
        // undici folds every transport failure into `TypeError: fetch failed` and
        // hides the real errno on `cause`. Serialising String(err) to the UI made the
        // settings page print that internal exception verbatim, which tells the user
        // nothing and does not distinguish "proxy not running" from "bad host" from
        // "timeout" — three different remedies. classifyFetchFailure recovers the
        // errno here, once, so the UI can switch on a code instead of parsing prose.
        const classified = classifyFetchFailure(err);
        this.json(res, 200, {
          ok: false,
          exitIp: null,
          latencyMs: Date.now() - startedAt,
          proxied: status.installed,
          source: status.policy.source,
          probeUrl: EGRESS_PROBE_URL,
          failure: classified
            ? { code: classified.code, detail: classified.detail }
            : { code: 'probe_failed', detail: err instanceof Error ? err.message : String(err) },
        });
      }
      return;
    }

    // Apply the configured interface to the live listener (no process restart).
    // CRITICAL: We must respond to the client BEFORE calling applyBindHost(),
    // because applyBindHost() closes the current server — killing this connection.
    // Return 202 Accepted so the frontend knows not to wait for a body.
    if (path === '/api/settings/network/apply' && req.method === 'POST') {
      const applyUser = await this.requireAuth(req, res);
      if (!applyUser) return;
      if (applyUser.role !== 'owner') {
        this.json(res, 403, { error: 'Owner role required' });
        return;
      }
      try {
        const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
        const requested = typeof body?.['host'] === 'string' ? String(body['host']).trim() : '';
        if (requested) {
          saveConfig({ server: { host: requested, hostDecided: true } } as any, this.markusConfigPath);
        }
        // Respond FIRST with 202 — client must not wait for this connection.
        // Rebind only AFTER the response is actually flushed: applyBindHost()
        // calls closeAllConnections(), which would otherwise destroy this socket
        // mid-write and the client would never see the 202.
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rebinding: true }), () => {
          void this.applyBindHost().catch(err =>
            log.error(`applyBindHost failed after 202 response: ${err}`),
          );
        });
      } catch (err) {
        this.json(res, 500, { error: `Failed to rebind listener: ${String(err)}` });
      }
      return;
    }

    // Settings — Browser automation
    if (path === '/api/settings/browser' && req.method === 'GET') {
      const { loadConfig: loadCfg } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      const browser = currentConfig.browser ?? {};
      const am = this.orgService.getAgentManager();
      this.json(res, 200, {
        mode: browser.mode ?? 'embedded',
        elementSelection: browser.elementSelection ?? 'direct',
        bringToFront: browser.bringToFront ?? false,
        remoteDebuggingPort: browser.remoteDebuggingPort ?? 0,
        autoCloseTabs: browser.autoCloseTabs ?? true,
        autoClickAllowDialog: browser.autoClickAllowDialog ?? false,
        extensionBridgePort: browser.extensionBridgePort ?? 9333,
        extensionConnected: am.browserExtensionConnected,
      });
      return;
    }

    if (path === '/api/settings/browser' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const updates: Record<string, unknown> = {};
      if (body['mode'] === 'embedded' || body['mode'] === 'system-chrome') updates.mode = body['mode'];
      if (body['elementSelection'] === 'direct' || body['elementSelection'] === 'jev') updates.elementSelection = body['elementSelection'];
      if (typeof body['bringToFront'] === 'boolean') updates.bringToFront = body['bringToFront'];
      if (typeof body['remoteDebuggingPort'] === 'number') updates.remoteDebuggingPort = body['remoteDebuggingPort'];
      if (typeof body['autoCloseTabs'] === 'boolean') updates.autoCloseTabs = body['autoCloseTabs'];
      if (typeof body['autoClickAllowDialog'] === 'boolean') updates.autoClickAllowDialog = body['autoClickAllowDialog'];
      try {
        saveConfig({ browser: updates } as any, this.markusConfigPath);
        const am = this.orgService.getAgentManager();
        if (updates.mode === 'embedded' || updates.mode === 'system-chrome') {
          am.setBrowserMode(updates.mode);
        }
        if (updates.elementSelection === 'direct' || updates.elementSelection === 'jev') {
          am.setBrowserElementSelection(updates.elementSelection);
        }
        if (typeof updates.bringToFront === 'boolean') {
          am.setBrowserBringToFront(updates.bringToFront);
        }
        if (typeof updates.autoCloseTabs === 'boolean') {
          am.setBrowserAutoCloseTabs(updates.autoCloseTabs);
        }
        if (typeof updates.remoteDebuggingPort === 'number') {
          am.setBrowserRemoteDebuggingPort(updates.remoteDebuggingPort);
        }
        if (typeof updates.autoClickAllowDialog === 'boolean') {
          am.setBrowserAutoClickAllowDialog(updates.autoClickAllowDialog);
        }
      } catch (e) {
        log.warn('Failed to persist browser settings', { error: String(e) });
      }
      if (Object.keys(updates).length > 0) {
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'browser',
          detail: 'Browser automation settings updated',
          userId: auth.userId,
          success: true,
          metadata: { updates },
        });
      }
      const { loadConfig: loadCfg } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      const browser = currentConfig.browser ?? {};
      const am2 = this.orgService.getAgentManager();
      this.json(res, 200, {
        mode: browser.mode ?? 'embedded',
        elementSelection: browser.elementSelection ?? 'direct',
        bringToFront: browser.bringToFront ?? false,
        remoteDebuggingPort: browser.remoteDebuggingPort ?? 0,
        autoCloseTabs: browser.autoCloseTabs ?? true,
        autoClickAllowDialog: browser.autoClickAllowDialog ?? false,
        extensionBridgePort: browser.extensionBridgePort ?? 9333,
        extensionConnected: am2.browserExtensionConnected,
      });
      return;
    }

    // Settings — Chrome Extension: download zip
    if (path === '/api/settings/browser/extension.zip' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;

      try {
        const { fileURLToPath } = await import('node:url');
        const { dirname: dn, resolve: rslv, join: jn } = await import('node:path');
        const { execSync } = await import('node:child_process');
        const { existsSync: ex, readFileSync, statSync } = await import('node:fs');

        const thisDir = dn(fileURLToPath(import.meta.url));
        // Search order: npm/CLI dist → Electron unpacked → binary stage → monorepo → cwd
        // (bundled markus.mjs / main.js: import.meta.url dirname is the dist/ folder)
        const zipCandidates = [
          jn(thisDir, 'markus-browser-extension.zip'),
          jn(rslv(thisDir, '..'), 'markus-browser-extension.zip'),
          // Electron: MARKUS_TEMPLATES_DIR = …/app.asar.unpacked/dist/templates
          ...(process.env.MARKUS_TEMPLATES_DIR
            ? [jn(rslv(process.env.MARKUS_TEMPLATES_DIR, '..'), 'markus-browser-extension.zip')]
            : []),
          // Linux binary / deb: STAGE/chrome-extension/… (thisDir = STAGE/bin)
          jn(rslv(thisDir, '..', 'chrome-extension'), 'markus-browser-extension.zip'),
          jn(rslv(thisDir, '..', 'chrome-extension', 'dist'), 'markus-browser-extension.zip'),
          jn(rslv(thisDir, '..', '..', 'chrome-extension'), 'dist', 'markus-browser-extension.zip'),
          jn(rslv(thisDir, '..', '..', '..', 'chrome-extension'), 'dist', 'markus-browser-extension.zip'),
          jn(rslv(process.cwd(), 'packages', 'chrome-extension'), 'dist', 'markus-browser-extension.zip'),
          jn(rslv(process.cwd(), 'chrome-extension'), 'markus-browser-extension.zip'),
          jn(rslv(process.cwd(), 'dist'), 'markus-browser-extension.zip'),
        ];
        let zipPath = zipCandidates.find(p => ex(p));

        // Dev fallback: build from source when running inside the monorepo
        if (!zipPath) {
          const extDir = [
            rslv(thisDir, '..', '..', 'chrome-extension'),
            rslv(process.cwd(), 'packages', 'chrome-extension'),
          ].find(d => ex(jn(d, 'package.json')));
          if (extDir) {
            try { execSync('pnpm run pack', { cwd: extDir, timeout: 30000, stdio: 'pipe' }); } catch { /* ignore */ }
            const built = jn(extDir, 'dist', 'markus-browser-extension.zip');
            if (ex(built)) zipPath = built;
          }
        }
        if (!zipPath) {
          this.json(res, 404, {
            error: 'Extension zip not found in this installation. Reinstall Markus or download the extension from the release assets.',
            code: 'EXTENSION_ZIP_MISSING',
          });
          return;
        }

        const data = readFileSync(zipPath);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="markus-browser-extension.zip"',
          'Content-Length': data.length,
        });
        res.end(data);
      } catch (e) {
        this.json(res, 500, { error: String(e) });
      }
      return;
    }

    // Settings — Chrome Extension: open chrome://extensions page
    if (path === '/api/settings/browser/open-extensions-page' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;

      try {
        const { exec: execCb } = await import('node:child_process');
        const platform = process.platform;
        if (platform === 'darwin') {
          execCb('open -a "Google Chrome" "chrome://extensions"', () => {});
        } else if (platform === 'win32') {
          execCb('start "" "chrome://extensions"', () => {});
        } else {
          execCb('xdg-open "chrome://extensions" 2>/dev/null || google-chrome "chrome://extensions"', () => {});
        }
        this.json(res, 200, { ok: true });
      } catch (e) {
        this.json(res, 500, { error: String(e) });
      }
      return;
    }

    // Settings — Browser auto-click test
    if (path === '/api/settings/browser/test-auto-click' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const { testAutoClick } = await import('@markus/core');
      const result = await testAutoClick();
      this.json(res, 200, result);
      return;
    }

    // Settings — Browser concurrent integration test
    if (path === '/api/settings/browser/test-concurrent' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const am = this.orgService.getAgentManager();
      const params = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const mode = (params.mode as string) ?? 'quick';

      if (mode === 'chaos') {
        const durationMs = Math.min(((params.durationSec as number) ?? 120) * 1000, 600_000);
        const agentCount = Math.min((params.agents as number) ?? 3, 5);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const ac = new AbortController();
        const chaosAbortKey = '__chaos_abort__';
        (this as unknown as Record<string, AbortController>)[chaosAbortKey] = ac;

        req.on('close', () => ac.abort());

        try {
          const gen = am.runChaosBrowserTest({ durationMs, agentCount, signal: ac.signal });
          for await (const ev of gen) {
            if (ac.signal.aborted) break;
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res.write(`event: error\ndata: ${JSON.stringify({ error: msg })}\n\n`);
        }
        res.end();
        delete (this as unknown as Record<string, AbortController>)[chaosAbortKey];
        return;
      }

      // Quick mode (default)
      const result = await am.runQuickBrowserTest();
      this.json(res, 200, result);
      return;
    }

    // Settings — Stop chaos test
    if (path === '/api/settings/browser/test-concurrent' && req.method === 'DELETE') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const chaosAbortKey = '__chaos_abort__';
      const ac = (this as unknown as Record<string, AbortController>)[chaosAbortKey];
      if (ac) {
        ac.abort();
        delete (this as unknown as Record<string, AbortController>)[chaosAbortKey];
      }
      this.json(res, 200, { ok: true });
      return;
    }

    // Settings — Search API connectivity test (runs a real probe query)
    if (path === '/api/settings/search/test' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const provider = String(body['provider'] ?? '').toLowerCase();
      if (!provider) { this.json(res, 400, { ok: false, error: 'provider is required' }); return; }

      let overrides: Record<string, string | undefined> | undefined;
      // Markus-hosted search: inject OpenRouter member key from config.
      if (provider === 'markus') {
        const { loadConfig: loadCfg } = await import('@markus/shared');
        const cfg = loadCfg(this.markusConfigPath);
        const m = cfg.llm?.providers?.['markus'] as {
          apiKey?: string;
          baseUrl?: string;
        } | undefined;
        const orKey =
          (m?.apiKey?.startsWith('sk-or-') ? m.apiKey : '')
          || process.env['MARKUS_OPENROUTER_KEY']
          || process.env['OPENROUTER_API_KEY']
          || '';
        const orBase =
          (m?.baseUrl && !isLegacyMarkusProxyBaseUrl(m.baseUrl) ? m.baseUrl : '')
          || process.env['MARKUS_OPENROUTER_BASE']
          || 'https://openrouter.ai/api/v1';
        overrides = {
          MARKUS_OPENROUTER_KEY: orKey,
          MARKUS_OPENROUTER_BASE: orBase,
          MARKUS_SEARCH_ENABLED: '1',
        };
      }
      // Allow testing an unsaved key typed in the UI before it auto-saves.
      if (typeof body['apiKey'] === 'string' && body['apiKey']) {
        const envMap: Record<string, string> = {
          serper: 'SERPER_API_KEY', tavily: 'TAVILY_API_KEY', bing: 'BING_SEARCH_API_KEY',
          google: 'GOOGLE_SEARCH_API_KEY', serpapi: 'SERPAPI_API_KEY', brave: 'BRAVE_SEARCH_API_KEY',
          exa: 'EXA_API_KEY', bocha: 'BOCHA_API_KEY',
        };
        const envKey = envMap[provider];
        if (envKey) {
          overrides = { ...(overrides ?? {}), [envKey]: body['apiKey'] as string };
          if (provider === 'google' && typeof body['cx'] === 'string' && body['cx']) {
            overrides['GOOGLE_SEARCH_CX'] = body['cx'] as string;
          }
        }
      }

      try {
        const result = await testSearchProvider(provider, overrides);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // Settings — Search API keys
    if (path === '/api/settings/search' && req.method === 'GET') {
      const { loadConfig: loadCfg } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      this.json(res, 200, this.buildSearchSettingsStatus(currentConfig));
      return;
    }

    if (path === '/api/settings/search' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const updates: Record<string, string | undefined> = {};
      // Search API keys are secrets → canonical store (`~/.markus/.env`), never
      // markus.json. GET status reads them back from env (see
      // buildSearchSettingsStatus). Legacy plaintext config fields are cleared so
      // a cleared key can never be resurrected by the boot-time compat read.
      const searchSecret = (field: string, envVar: string) => {
        if (typeof body[field] !== 'string') return false;
        if (body[field]) setEnvValue(envVar, body[field] as string);
        else unsetEnvValue(envVar);
        return true;
      };
      searchSecret('serperApiKey', 'SERPER_API_KEY');
      searchSecret('tavilyApiKey', 'TAVILY_API_KEY');
      searchSecret('bingApiKey', 'BING_SEARCH_API_KEY');
      searchSecret('googleSearchApiKey', 'GOOGLE_SEARCH_API_KEY');
      searchSecret('googleSearchCx', 'GOOGLE_SEARCH_CX');
      searchSecret('serpApiKey', 'SERPAPI_API_KEY');
      searchSecret('braveApiKey', 'BRAVE_SEARCH_API_KEY');
      searchSecret('exaApiKey', 'EXA_API_KEY');
      searchSecret('bochaApiKey', 'BOCHA_API_KEY');
      // Markus-hosted search (OpenRouter): opt-out toggle only.
      const searchUpdates: Record<string, unknown> = { ...updates };
      // Secrets now live in `~/.markus/.env`; strip any legacy plaintext copies
      // from markus.json so the two stores can never disagree.
      for (const secretField of ['serperApiKey', 'tavilyApiKey', 'bingApiKey', 'googleSearchApiKey', 'googleSearchCx', 'serpApiKey', 'braveApiKey', 'exaApiKey', 'bochaApiKey']) {
        searchUpdates[secretField] = null;
      }
      if (typeof body['useMarkusHosted'] === 'boolean') {
        searchUpdates.useMarkusHosted = body['useMarkusHosted'];
        if (body['useMarkusHosted'] === false) process.env['MARKUS_SEARCH_ENABLED'] = '0';
        else delete process.env['MARKUS_SEARCH_ENABLED'];
      }
      if (typeof body['markusSearchModel'] === 'string') {
        const model = (body['markusSearchModel'] as string).trim();
        searchUpdates.markusSearchModel = model || undefined;
        if (model) process.env['MARKUS_SEARCH_OR_MODEL'] = model;
        else delete process.env['MARKUS_SEARCH_OR_MODEL'];
      }
      // Persist legacy UI fields if sent, but do not drive runtime search routing.
      if (typeof body['markusProvider'] === 'string') {
        searchUpdates.markusProvider = body['markusProvider'];
      }
      if (typeof body['language'] === 'string') {
        searchUpdates.language = body['language'];
      }
      // Per-provider enable switches (default enabled). Skipped by web_search when false.
      const enableFields = ['serperEnabled', 'tavilyEnabled', 'bingEnabled', 'googleEnabled', 'serpapiEnabled', 'braveEnabled', 'exaEnabled', 'bochaEnabled'] as const;
      for (const field of enableFields) {
        if (typeof body[field] === 'boolean') searchUpdates[field] = body[field];
      }
      try {
        saveConfig({ integrations: { search: searchUpdates } } as any, this.markusConfigPath);
      } catch (e) {
        log.warn('Failed to persist search settings', { error: String(e) });
      }
      // Rebuild the disabled-provider set so web_search picks it up live.
      try {
        const { loadConfig: reload } = await import('@markus/shared');
        const s = (reload(this.markusConfigPath).integrations?.search ?? {}) as Record<string, unknown>;
        const disabledNow = enableFields.filter(f => s[f] === false).map(f => f.replace(/Enabled$/, ''));
        if (disabledNow.length) process.env['SEARCH_DISABLED_PROVIDERS'] = disabledNow.join(',');
        else delete process.env['SEARCH_DISABLED_PROVIDERS'];
      } catch { /* non-critical */ }
      this.auditService?.record({
        orgId: 'system',
        type: 'settings_changed',
        action: 'search',
        detail: 'Search API key settings updated',
        userId: auth.userId,
        success: true,
        metadata: { keys: Object.keys(updates) },
      });
      const { loadConfig: loadCfg } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      this.json(res, 200, this.buildSearchSettingsStatus(currentConfig));
      return;
    }

    // Settings — Coding Tools
    // Settings — Coding Tools: shared detection logic
    const _detectOneTool = async (toolName: string) => {
      const { resolveWhich: _resolveWhich, execSafeSync: _execSafe, loadConfig: _loadCfg } = await import('@markus/shared');
      const toolDefs: Record<string, { displayName: string; binaryName: string; installHint: string; authEnvKeys: string[]; authArgs: string[] | null; authFailPattern: RegExp | null; authHint: string }> = {
        'claude-code': { displayName: 'Claude Code', binaryName: 'claude', installHint: 'npm install -g @anthropic-ai/claude-code', authEnvKeys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'], authArgs: ['api-key-status'], authFailPattern: /not authenticated|invalid api key/i, authHint: 'Run `claude` to complete interactive login, or set ANTHROPIC_API_KEY' },
        'codex': { displayName: 'Codex', binaryName: 'codex', installHint: 'npm install -g @openai/codex', authEnvKeys: ['CODEX_API_KEY', 'OPENAI_API_KEY'], authArgs: null, authFailPattern: null, authHint: 'Run `codex login` or set CODEX_API_KEY environment variable' },
        'cursor-agent': { displayName: 'Cursor Agent', binaryName: 'cursor', installHint: 'Install Cursor from https://cursor.com/downloads then run: cursor agent install-shell-integration', authEnvKeys: ['CURSOR_API_KEY'], authArgs: ['agent', 'status'], authFailPattern: /not logged in/i, authHint: 'Run `cursor agent login` or set CURSOR_API_KEY environment variable' },
      };
      const def = toolDefs[toolName];
      if (!def) return null;

      const cfg = _loadCfg(this.markusConfigPath);
      const toolCfg = cfg.codingTools?.tools?.[toolName];
      const binPath = toolCfg?.binaryPath || _resolveWhich(def.binaryName);
      if (!binPath) {
        return { name: toolName, displayName: def.displayName, binaryName: def.binaryName, available: false, installHint: def.installHint };
      }

      let version: string | undefined;
      const verResult = _execSafe(binPath, ['--version'], { timeout: 5000 });
      if (verResult.exitCode === 0 && verResult.stdout) version = verResult.stdout;

      const detectEnv = { ...process.env, ...(toolCfg?.env ?? {}) };

      // Check auth: env vars first (fast, reliable), then CLI command (slower, may not detect third-party keys)
      let authenticated = false;
      let authUser: string | undefined;
      if (def.authEnvKeys.some(k => !!detectEnv[k])) {
        authenticated = true;
      } else if (def.authArgs && def.authFailPattern) {
        const statusResult = _execSafe(binPath, def.authArgs, { timeout: 10_000, env: detectEnv });
        const statusOut = statusResult.stdout;
        if (statusOut) {
          authenticated = !def.authFailPattern.test(statusOut);
          if (authenticated && statusOut.length < 200) authUser = statusOut;
        }
      }

      return {
        name: toolName, displayName: def.displayName, binaryName: def.binaryName,
        available: true, path: binPath, version,
        authenticated, authHint: authenticated ? undefined : def.authHint, authUser,
      };
    };

    if (path === '/api/settings/coding-tools/detect' && req.method === 'GET') {
      const tools = [];
      for (const name of ['claude-code', 'codex', 'cursor-agent']) {
        const result = await _detectOneTool(name);
        if (result) tools.push(result);
      }
      this.json(res, 200, { tools });
      return;
    }

    const perToolDetectMatch = path.match(/^\/api\/settings\/coding-tools\/detect\/([a-z-]+)$/);
    if (perToolDetectMatch && req.method === 'GET') {
      const toolName = perToolDetectMatch[1] as string;
      const result = await _detectOneTool(toolName);
      if (!result) {
        this.json(res, 404, { error: `Unknown tool: ${toolName}` });
        return;
      }
      this.json(res, 200, result);
      return;
    }

    // Settings — Coding Tools: quick test
    const testMatch = path.match(/^\/api\/settings\/coding-tools\/([a-z-]+)\/test$/);
    if (testMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;

      const toolName = testMatch[1] as string;
      const { resolveWhich: _resolveWhich, loadConfig: _loadCfg } = await import('@markus/shared');

      const binaryMap: Record<string, string> = {
        'claude-code': 'claude',
        codex: 'codex',
        'cursor-agent': 'cursor',
      };
      const binaryName = binaryMap[toolName];
      if (!binaryName) {
        this.json(res, 404, { error: `Unknown tool: ${toolName}` });
        return;
      }

      const cfg = _loadCfg(this.markusConfigPath);
      const toolCfg = cfg.codingTools?.tools?.[toolName];
      const binPath = toolCfg?.binaryPath || _resolveWhich(binaryName);
      if (!binPath) {
        this.json(res, 200, { success: false, error: `${binaryName} not found in PATH` });
        return;
      }

      const env = { ...process.env, ...(toolCfg?.env ?? {}) };

      const spawnAsync = async (bin: string, args: string[], spawnEnv: Record<string, string | undefined>, timeoutMs: number) => {
        const { spawn: _spawn } = await import('node:child_process');
        return new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
          const proc = _spawn(bin, args, { env: spawnEnv as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
          proc.stdin.end();
          let stdout = '', stderr = '';
          proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
          proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
          const timer = setTimeout(() => { try { proc.kill(); } catch { /* */ } }, timeoutMs);
          proc.on('close', (code: number | null) => { clearTimeout(timer); resolve({ stdout, stderr, code: code ?? 1 }); });
          proc.on('error', (e: Error) => { clearTimeout(timer); resolve({ stdout, stderr: e.message, code: 1 }); });
        });
      };

      try {
        if (toolName === 'cursor-agent') {
          const r = await spawnAsync(binPath, ['agent', 'about', '--format', 'json'], env, 15_000);
          try {
            const info = JSON.parse(r.stdout);
            const hasEmail = !!(info.userEmail);
            this.json(res, 200, {
              success: hasEmail,
              apiKeySource: hasEmail ? (info.userEmail as string) : null,
              model: (info.model as string) ?? null,
              detail: hasEmail ? `${info.subscriptionTier ?? ''} · ${info.userEmail ?? ''}`.trim() : 'Not authenticated',
            });
          } catch {
            const errOutput = (r.stderr || r.stdout || '').trim().slice(0, 300);
            this.json(res, 200, { success: false, error: errOutput || 'Not authenticated or unable to connect' });
          }
        } else if (toolName === 'claude-code') {
          const r = await spawnAsync(binPath, [
            '--print', '--output-format', 'text', '--max-turns', '1',
            '--permission-mode', 'plan',
            'respond with exactly: MARKUS_TEST_OK',
          ], env, 30_000);
          const output = (r.stdout || '').trim();
          const success = r.code === 0 && output.length > 0;
          if (success) {
            this.json(res, 200, { success: true, detail: output.slice(0, 200) });
          } else {
            const errOutput = (r.stderr || r.stdout || '').trim().slice(0, 500);
            this.json(res, 200, { success: false, error: errOutput || `Exit code ${r.code}` });
          }
        } else if (toolName === 'codex') {
          const r = await spawnAsync(binPath, [
            'exec', '--full-auto', '--skip-git-repo-check',
            'respond with exactly: MARKUS_TEST_OK',
          ], env, 30_000);
          const output = (r.stdout || '').trim();
          const success = r.code === 0 && output.length > 0;
          if (success) {
            this.json(res, 200, { success: true, detail: output.slice(0, 200) });
          } else {
            const errOutput = (r.stderr || r.stdout || '').trim().slice(0, 500);
            this.json(res, 200, { success: false, error: errOutput || `Exit code ${r.code}` });
          }
        } else {
          this.json(res, 200, { success: false, error: `No test strategy for ${toolName}` });
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.json(res, 200, { success: false, error: errMsg.slice(0, 500) });
      }
      return;
    }

    if (path === '/api/settings/coding-tools' && req.method === 'GET') {
      const { loadConfig: loadCfg } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      const ct = currentConfig.codingTools ?? {};
      const toolNames = ['claude-code', 'codex', 'cursor-agent'] as const;
      const tools: Record<string, unknown> = {};
      for (const name of toolNames) {
        const cfg = ct.tools?.[name] ?? {};
        tools[name] = {
          tool: name,
          enabled: cfg.enabled ?? true,
          binaryPath: cfg.binaryPath,
          defaultArgs: cfg.defaultArgs ?? [],
          timeoutMs: cfg.timeoutMs ?? 600_000,
          defaultModel: cfg.defaultModel,
          maxBudgetPerSessionUsd: cfg.maxBudgetPerSessionUsd,
          approvalRequired: cfg.approvalRequired,
          env: cfg.env,
        };
      }
      this.json(res, 200, { enabled: ct.enabled ?? false, tools });
      return;
    }

    if (path === '/api/settings/coding-tools' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const { loadConfig: loadCfg } = await import('@markus/shared');
      const currentConfig = loadCfg(this.markusConfigPath);
      const existing = currentConfig.codingTools ?? {};
      const updates: Record<string, unknown> = {
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : (existing.enabled ?? false),
        tools: { ...(existing.tools ?? {}) },
      };
      const toolsBody = body['tools'];
      if (toolsBody && typeof toolsBody === 'object') {
        for (const [name, cfg] of Object.entries(toolsBody as Record<string, Record<string, unknown>>)) {
          if (!['claude-code', 'codex', 'cursor-agent'].includes(name)) continue;
          const prev = (updates.tools as Record<string, unknown>)[name] as Record<string, unknown> ?? {};
          const merged: Record<string, unknown> = { ...prev };
          if (typeof cfg.enabled === 'boolean') merged.enabled = cfg.enabled;
          if (typeof cfg.binaryPath === 'string') merged.binaryPath = cfg.binaryPath || undefined;
          if (Array.isArray(cfg.defaultArgs)) merged.defaultArgs = cfg.defaultArgs.filter(a => typeof a === 'string');
          if (typeof cfg.timeoutMs === 'number' && cfg.timeoutMs > 0) merged.timeoutMs = cfg.timeoutMs;
          if (typeof cfg.defaultModel === 'string') merged.defaultModel = cfg.defaultModel || undefined;
          if (typeof cfg.maxBudgetPerSessionUsd === 'number' && cfg.maxBudgetPerSessionUsd > 0) merged.maxBudgetPerSessionUsd = cfg.maxBudgetPerSessionUsd;
          else if (cfg.maxBudgetPerSessionUsd === undefined || cfg.maxBudgetPerSessionUsd === null) merged.maxBudgetPerSessionUsd = undefined;
          if (typeof cfg.approvalRequired === 'boolean') merged.approvalRequired = cfg.approvalRequired || undefined;
          if (cfg.env !== undefined) {
            if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
              const sanitized: Record<string, string> = {};
              for (const [k, v] of Object.entries(cfg.env as Record<string, unknown>)) {
                if (typeof k === 'string' && typeof v === 'string') sanitized[k] = v;
              }
              merged.env = Object.keys(sanitized).length > 0 ? sanitized : undefined;
            } else {
              merged.env = undefined;
            }
          }
          (updates.tools as Record<string, unknown>)[name] = merged;
        }
      }
      try {
        saveConfig({ codingTools: updates } as any, this.markusConfigPath);
        const am = this.orgService.getAgentManager();
        am.setCodingToolsConfig(updates as Parameters<typeof am.setCodingToolsConfig>[0]);
      } catch (e) {
        log.warn('Failed to persist coding tools settings', { error: String(e) });
        this.json(res, 500, { error: `Failed to save coding tools settings: ${e}` });
        return;
      }
      this.auditService?.record({
        orgId: 'system',
        type: 'settings_changed',
        action: 'coding_tools',
        detail: 'Coding tools settings updated',
        userId: auth.userId,
        success: true,
      });
      const ct = updates;
      const toolNames = ['claude-code', 'codex', 'cursor-agent'] as const;
      const tools: Record<string, unknown> = {};
      for (const name of toolNames) {
        const cfg = (ct.tools as Record<string, Record<string, unknown>>)?.[name] ?? {};
        tools[name] = {
          tool: name,
          enabled: cfg.enabled ?? true,
          binaryPath: cfg.binaryPath,
          defaultArgs: cfg.defaultArgs ?? [],
          timeoutMs: cfg.timeoutMs ?? 600_000,
        };
      }
      this.json(res, 200, { enabled: ct.enabled ?? false, tools });
      return;
    }

    // Coding tool models: list available models for a tool
    const modelsMatch = path.match(/^\/api\/settings\/coding-tools\/([^/]+)\/models$/);
    if (modelsMatch && req.method === 'GET') {
      const toolName = modelsMatch[1] as string;
      if (!['claude-code', 'codex', 'cursor-agent'].includes(toolName)) {
        this.json(res, 400, { error: `Unknown tool: ${toolName}` });
        return;
      }
      try {
        const { loadConfig: loadCfg3 } = await import('@markus/shared');
        const cfg3 = loadCfg3(this.markusConfigPath);
        const toolEnv = (cfg3.codingTools?.tools as Record<string, Record<string, unknown>> | undefined)?.[toolName]?.env as Record<string, string> | undefined;
        const savedEnv: Record<string, string | undefined> = {};
        if (toolEnv) {
          for (const [k, v] of Object.entries(toolEnv)) {
            if (v) { savedEnv[k] = process.env[k]; process.env[k] = v; }
          }
        }

        let result;
        try {
          const { getAdapter: _getAdapter } = await import('@markus/core');
          const adapter = _getAdapter(toolName as 'claude-code' | 'codex' | 'cursor-agent');
          result = await adapter.listModels();
        } finally {
          for (const [k, orig] of Object.entries(savedEnv)) {
            if (orig === undefined) delete process.env[k]; else process.env[k] = orig;
          }
        }
        this.json(res, 200, { tool: toolName, models: result.models, source: result.source, hint: result.hint });
      } catch (err) {
        log.error(`Failed to list models for ${toolName}`, { error: err instanceof Error ? err.message : String(err) });
        this.json(res, 200, { tool: toolName, models: [], source: 'cli', error: err instanceof Error ? err.message : 'Unknown error' });
      }
      return;
    }

    // Coding tool auth: CLI login or API key
    const authMatch = path.match(/^\/api\/settings\/coding-tools\/([^/]+)\/auth$/);
    if (authMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const toolName = authMatch[1];
      if (!['claude-code', 'codex', 'cursor-agent'].includes(toolName)) {
        this.json(res, 400, { error: `Unknown tool: ${toolName}` });
        return;
      }
      const body = await this.readBody(req);
      const method = body['method'] as string; // 'cli_login' or 'api_key'

      if (method === 'api_key') {
        const apiKey = body['apiKey'] as string;
        if (!apiKey || typeof apiKey !== 'string') {
          this.json(res, 400, { error: 'apiKey is required' });
          return;
        }
        const envVarMap: Record<string, string> = {
          'cursor-agent': 'CURSOR_API_KEY',
          'claude-code': 'ANTHROPIC_API_KEY',
          codex: 'CODEX_API_KEY',
        };
        const envVar = envVarMap[toolName];
        if (envVar) {
          // Secret → canonical secret store (`~/.markus/.env`), never markus.json.
          // Loaded into process.env at boot, so the tool subprocess inherits it.
          setEnvValue(envVar, apiKey);
        }
        this.json(res, 200, { success: true, method: 'api_key', envVar });
        return;
      }

      if (method === 'cli_login') {
        const { resolveWhich: _rw, execSafeSync: _es } = await import('@markus/shared');
        const loginCmds: Record<string, { bin: string; args: string[] }> = {
          'cursor-agent': { bin: 'cursor', args: ['agent', 'login'] },
          'claude-code': { bin: 'claude', args: ['login'] },
        };
        const loginDef = loginCmds[toolName];
        if (!loginDef) {
          this.json(res, 400, { error: `CLI login not supported for ${toolName}. Use API key instead.` });
          return;
        }
        const loginBin = _rw(loginDef.bin) ?? loginDef.bin;
        try {
          const { exec } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const execAsync = promisify(exec);
          const loginCmd = [loginBin, ...loginDef.args].join(' ');
          const { stdout, stderr } = await execAsync(loginCmd, { timeout: 60_000 });
          // Re-detect auth status after login
          let authenticated = false;
          if (toolName === 'cursor-agent') {
            const { stdout: status } = _es(loginBin, ['agent', 'status'], { timeout: 5000 });
            authenticated = !!status && !status.toLowerCase().includes('not logged in');
          } else if (toolName === 'claude-code') {
            const { stdout: status } = _es(loginBin, ['api-key-status'], { timeout: 10_000 });
            authenticated = !!status && !status.toLowerCase().includes('not authenticated');
          }
          this.json(res, 200, { success: true, method: 'cli_login', authenticated, output: (stdout + stderr).slice(0, 500) });
        } catch (e: any) {
          this.json(res, 200, { success: false, method: 'cli_login', error: e.message?.slice(0, 300) ?? String(e) });
        }
        return;
      }

      this.json(res, 400, { error: 'method must be "cli_login" or "api_key"' });
      return;
    }

    if (path === '/api/settings/llm/models' && req.method === 'GET') {
      if (!this.llmRouter) {
        this.json(res, 200, { models: [] });
        return;
      }
      this.json(res, 200, { models: this.llmRouter.getModelCatalog() });
      return;
    }

    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+$/) && req.method === 'PATCH') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      const body = await this.readBody(req);
      try {
        this.llmRouter.updateProviderModelConfig(
          providerName,
          body as {
            contextWindow?: number;
            maxOutputTokens?: number;
            cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
          }
        );
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_provider_model_config',
          detail: `PATCH provider ${providerName}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName, body },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Add new provider
    if (path === '/api/settings/llm/providers' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const body = await this.readBody(req);
      const { name, apiKey, baseUrl, model, enabled, contextWindow, maxOutputTokens, cost } = body as {
        name?: string; apiKey?: string; baseUrl?: string; model?: string; enabled?: boolean;
        contextWindow?: number; maxOutputTokens?: number; cost?: { input: number; output: number };
      };
      if (!name || typeof name !== 'string') {
        this.json(res, 400, { error: 'name (string) is required' });
        return;
      }
      if (!model || typeof model !== 'string') {
        this.json(res, 400, { error: 'model (string) is required' });
        return;
      }
      if (name !== 'ollama' && (!apiKey || typeof apiKey !== 'string')) {
        this.json(res, 400, { error: 'apiKey (string) is required' });
        return;
      }
      try {
        this.llmRouter.registerProviderFromConfig(name, {
          provider: name as any,
          model,
          apiKey,
          baseUrl,
        });
        // Populate the newly-added provider's real model list so the chat
        // picker and Settings dropdown can select from it right away.
        if (name === 'ollama') {
          await this.llmRouter.refreshOllamaLocalModels?.(baseUrl);
        } else {
          await this.llmRouter.refreshProviderLiveModels?.(name, baseUrl, apiKey);
        }
        if (enabled === false) {
          this.llmRouter.setProviderEnabled(name, false);
        }
        if (contextWindow || maxOutputTokens || cost) {
          this.llmRouter.updateProviderModelConfig(name, {
            ...(contextWindow ? { contextWindow } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            ...(cost ? { cost } : {}),
          });
        }
        this.invalidateRoutingCache();
        // Auto-set routing default model if none configured yet
        if (!this.llmRouter.routingDefaultModel && enabled !== false) {
          this.llmRouter.setRoutingDefaultModel({ provider: name, model });
          log.info('Auto-set routing default model for first provider', { provider: name, model });
        }
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const providers = { ...currentConfig.llm.providers };
          const prev = providers[name];
          const next: Record<string, unknown> = {
            ...prev,
            model,
            ...(baseUrl ? { baseUrl } : {}),
            enabled: enabled !== false,
          };
          if (name !== 'ollama' && apiKey) {
            next.apiKeyEnv = this.persistProviderSecret(name, apiKey); // secret → ~/.markus/.env
          }
          // `null` (not `delete`) so saveConfig's deepMerge actually removes any
          // legacy plaintext key still on disk; an absent key is a no-op merge.
          next.apiKey = null; // never persist plaintext to markus.json
          providers[name] = next as typeof prev;
          const configUpdates: Record<string, unknown> = { providers };
          if (!currentConfig.llm.routingDefaultModel && enabled !== false) {
            configUpdates.routingDefaultModel = { provider: name, model };
          }
          saveConfig({ llm: configUpdates } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist new provider', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_provider_add',
          detail: `Added LLM provider ${name}`,
          userId: auth.userId,
          success: true,
          metadata: { name, model, enabled: enabled !== false },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Update existing provider
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+$/) && req.method === 'PUT') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      const body = await this.readBody(req);
      const { apiKey, baseUrl, model, enabled, contextWindow, maxOutputTokens, cost } = body as {
        apiKey?: string; baseUrl?: string; model?: string; enabled?: boolean;
        contextWindow?: number; maxOutputTokens?: number; cost?: { input: number; output: number };
      };
      try {
        const provider = this.llmRouter.getProvider(providerName);
        if (provider) {
          const configUpdate: any = { provider: providerName };
          if (model) configUpdate.model = model;
          if (apiKey) configUpdate.apiKey = apiKey;
          if (baseUrl !== undefined) configUpdate.baseUrl = baseUrl;
          provider.configure(configUpdate);
        } else if (model) {
          this.llmRouter.registerProviderFromConfig(providerName, {
            provider: providerName as any,
            model,
            apiKey,
            baseUrl,
          });
        }
        if (typeof enabled === 'boolean') {
          this.llmRouter.setProviderEnabled(providerName, enabled);
        }
        // Re-sync live/local model list on update (e.g. baseUrl change for Ollama).
        if (providerName === 'ollama') {
          await this.llmRouter.refreshOllamaLocalModels?.(baseUrl ?? undefined);
        } else {
          await this.llmRouter.refreshProviderLiveModels?.(providerName, baseUrl ?? undefined, apiKey);
        }
        if (contextWindow || maxOutputTokens || cost) {
          this.llmRouter.updateProviderModelConfig(providerName, {
            ...(contextWindow ? { contextWindow } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            ...(cost ? { cost } : {}),
          });
        }
        this.invalidateRoutingCache();
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const providers = { ...currentConfig.llm.providers };
          const existing = providers[providerName] ?? {};
          const next: Record<string, unknown> = {
            ...existing,
            ...(model ? { model } : {}),
            ...(baseUrl !== undefined ? { baseUrl: baseUrl || undefined } : {}),
            ...(typeof enabled === 'boolean' ? { enabled } : {}),
          };
          const legacyKey = (existing as { apiKey?: string }).apiKey;
          if (apiKey) {
            next.apiKeyEnv = this.persistProviderSecret(providerName, apiKey);
          } else if (legacyKey && !(existing as { apiKeyEnv?: string }).apiKeyEnv) {
            // Self-heal: migrate a legacy plaintext key to the secret store on any edit.
            next.apiKeyEnv = this.persistProviderSecret(providerName, legacyKey);
          }
          // `null` so deepMerge deletes a legacy plaintext key from the file.
          next.apiKey = null; // never persist plaintext to markus.json
          providers[providerName] = next as typeof existing;
          saveConfig({ llm: { providers } } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist provider update', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_provider_update',
          detail: `Updated LLM provider ${providerName}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName, hasApiKey: !!apiKey, model, enabled },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Delete provider
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+$/) && req.method === 'DELETE') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      try {
        this.llmRouter.unregisterProvider(providerName);
        this.invalidateRoutingCache();
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const configUpdates: any = { llm: { providers: { [providerName]: null } } };
          if (currentConfig.llm.defaultProvider === providerName) {
            const providers = { ...currentConfig.llm.providers };
            delete providers[providerName];
            const remaining = Object.keys(providers).filter(k => providers[k]?.enabled !== false);
            configUpdates.llm.defaultProvider = remaining[0] ?? 'anthropic';
          }
          saveConfig(configUpdates, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist provider deletion', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_provider_delete',
          detail: `Removed LLM provider ${providerName}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Add custom model to provider catalog
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+\/models$/) && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      const body = await this.readBody(req);
      const { id, name, contextWindow, maxOutputTokens, cost, reasoning, inputTypes } = body as {
        id?: string; name?: string; contextWindow?: number; maxOutputTokens?: number;
        cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
        reasoning?: boolean; inputTypes?: Array<'text' | 'image'>;
      };
      if (!id || !name || !contextWindow || !maxOutputTokens || !cost) {
        this.json(res, 400, { error: 'id, name, contextWindow, maxOutputTokens, and cost are required' });
        return;
      }
      try {
        const modelDef = {
          id, name, provider: providerName, contextWindow, maxOutputTokens, cost,
          ...(reasoning !== null && reasoning !== undefined ? { reasoning } : {}),
          ...(inputTypes ? { inputTypes } : {}),
        };
        this.llmRouter.addCustomModel(providerName, modelDef);
        this.invalidateRoutingCache();
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const customModels = { ...(currentConfig.llm.customModels ?? {}) };
          const existing = customModels[providerName] ?? [];
          customModels[providerName] = [...existing.filter(m => m.id !== id), modelDef];
          saveConfig({ llm: { customModels } } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist custom model', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_custom_model_add',
          detail: `Custom model ${id} on provider ${providerName}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName, modelId: id },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Fetch the provider's own model list ("获取可用模型").
    // Explicit and user-triggered: nothing is hardcoded as an available model —
    // this is the one path that asks the provider what it actually serves.
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+\/models\/refresh$/) && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      try {
        if (providerName === 'markus') {
          await this.llmRouter.refreshMarkusCatalog();
          this.persistHealedMarkusRouting();
        } else if (providerName === 'ollama') {
          await this.llmRouter.refreshOllamaLocalModels?.();
        } else {
          const provider = this.llmRouter.getProvider(providerName);
          await this.llmRouter.refreshProviderLiveModels(
            providerName,
            (provider as any)?.baseUrl,
            (provider as any)?.apiKey,
            { force: true },
          );
        }
        this.invalidateRoutingCache();
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Delete custom model from provider catalog
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+\/models\/[^/]+$/) && req.method === 'DELETE') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const parts = path.split('/');
      const providerName = parts[5]!;
      const modelId = decodeURIComponent(parts[7]!);
      try {
        this.llmRouter.removeCustomModel(providerName, modelId);
        this.invalidateRoutingCache();
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const models = (currentConfig.llm.customModels?.[providerName] ?? []).filter(m => m.id !== modelId);
          const customModelsUpdate: Record<string, unknown> = {
            [providerName]: models.length > 0 ? models : null,
          };
          saveConfig({ llm: { customModels: customModelsUpdate } } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist custom model removal', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_custom_model_delete',
          detail: `Removed custom model ${modelId} from ${providerName}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName, modelId },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Switch provider model
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+\/model$/) && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      const body = await this.readBody(req);
      const { model } = body as { model?: string };
      if (!model || typeof model !== 'string') {
        this.json(res, 400, { error: 'model (string) is required' });
        return;
      }
      try {
        this.llmRouter.setProviderModel(providerName, model);
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const providers = { ...currentConfig.llm.providers };
          providers[providerName] = { ...providers[providerName], model };
          saveConfig({ llm: { providers } } as any, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist provider model change', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_provider_model_switch',
          detail: `Provider ${providerName} model → ${model}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName, model },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Toggle provider enabled/disabled
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+\/toggle$/) && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      const body = await this.readBody(req);
      const { enabled } = body as { enabled: boolean };
      if (typeof enabled !== 'boolean') {
        this.json(res, 400, { error: 'enabled (boolean) is required' });
        return;
      }
      try {
        const prevDefault = this.llmRouter.getSettings().defaultProvider;
        this.llmRouter.setProviderEnabled(providerName, enabled);
        this.invalidateRoutingCache();
        const newDefault = this.llmRouter.getSettings().defaultProvider;
        try {
          const { loadConfig: loadCfg } = await import('@markus/shared');
          const currentConfig = loadCfg(this.markusConfigPath);
          const providers = { ...currentConfig.llm.providers };
          if (providers[providerName]) {
            providers[providerName] = { ...providers[providerName], enabled };
          } else {
            providers[providerName] = { enabled };
          }
          const configUpdates: any = { llm: { providers } };
          if (prevDefault !== newDefault) {
            configUpdates.llm.defaultProvider = newDefault;
          }
          saveConfig(configUpdates, this.markusConfigPath);
        } catch (e) {
          log.warn('Failed to persist provider enabled state', { error: String(e) });
        }
        this.auditService?.record({
          orgId: 'system',
          type: 'settings_changed',
          action: 'llm_provider_toggle',
          detail: `Provider ${providerName} enabled=${enabled}`,
          userId: auth.userId,
          success: true,
          metadata: { providerName, enabled },
        });
        this.json(res, 200, this.llmRouter.getEnhancedSettings());
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Settings — Test provider connectivity (direct, no fallback)
    if (path.match(/^\/api\/settings\/llm\/providers\/[^/]+\/test$/) && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter) {
        this.json(res, 503, { error: 'LLM router not available' });
        return;
      }
      const providerName = path.split('/')[5]!;
      const provider = this.llmRouter.getProvider(providerName);
      if (!provider) {
        this.json(res, 404, { ok: false, error: `Provider "${providerName}" not found or not configured`, code: 'PROVIDER_NOT_FOUND' });
        return;
      }
      if (this.llmRouter.isProviderDisabled?.(providerName)) {
        this.json(res, 200, {
          ok: false,
          error: `Provider "${providerName}" is disabled`,
          code: 'PROVIDER_DISABLED',
          provider: providerName,
        });
        return;
      }
      const body = await this.readBody(req);
      const requestedModel = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const requestBody = {
        messages: [{ role: 'user' as const, content: 'Reply with exactly one word: hello' }],
        // No maxTokens cap: a reasoning model spends the whole budget on hidden
        // reasoning under a tight cap, returning empty content and producing a
        // false "empty response / misconfigured" result. Let the router fill in
        // the model's real limit; the model stops after the one-word reply.
        temperature: 0,
        ...(requestedModel ? { model: requestedModel } : {}),
      };
      const baseUrl = (provider as any).baseUrl ?? (provider as any).config?.baseUrl ?? '';
      try {
        const startMs = Date.now();
        const response = await this.llmRouter.chatDirect(requestBody, providerName, requestedModel);
        const durationMs = Date.now() - startMs;
        const reply = (response.content ?? '').trim();
        const requestUrl = response._providerBaseUrl ?? baseUrl;
        const resultModel = response._model ?? requestedModel ?? provider.model;
        if (!reply) {
          this.json(res, 200, {
            ok: false,
            error: 'Model returned empty response — API key or model may be misconfigured',
            model: resultModel,
            durationMs,
            requestUrl,
            requestBody,
          });
        } else {
          this.json(res, 200, {
            ok: true,
            durationMs,
            model: resultModel,
            reply: reply.slice(0, 100),
            usage: response.usage,
            requestUrl,
            requestBody,
          });
        }
      } catch (err) {
        const raw = String(err);
        const statusMatch = raw.match(/(?:API error|status)\s+(\d{3})/i);
        const errorCode = statusMatch ? Number(statusMatch[1]) : undefined;
        let errorMsg = raw.replace(/^Error:\s*/, '');
        const jsonStart = errorMsg.indexOf('{');
        if (jsonStart >= 0) {
          try {
            const jsonStr = errorMsg.slice(jsonStart);
            const parsed = JSON.parse(jsonStr) as { error?: { message?: string; type?: string; code?: string } };
            if (parsed.error?.message) {
              errorMsg = `[${parsed.error.type ?? parsed.error.code ?? errorCode ?? 'error'}] ${parsed.error.message}`;
            }
          } catch { /* keep original */ }
        }
        this.json(res, 200, {
          ok: false,
          error: errorMsg.slice(0, 500),
          errorCode,
          model: requestedModel ?? provider.model,
          requestUrl: baseUrl,
          requestBody,
        });
      }
      return;
    }

    // Settings — Detect model configs from environment variables
    if (path === '/api/settings/env-models' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;

      // Derived from the canonical registry in @markus/shared. Do NOT re-declare
      // base URLs or model ids here — this table previously disagreed with the
      // registry (e.g. OpenRouter's model suffix) and with the router.
      // The id list below is only *policy*: which providers we auto-detect from
      // the environment. It is not a model list.
      const ENV_DETECT_PROVIDER_IDS = [
        'anthropic', 'openai', 'google', 'siliconflow', 'siliconflow-intl',
        'minimax', 'minimax-cn', 'openrouter', 'zai', 'deepseek',
      ];
      const ENV_MODEL_MAP: Array<{
        provider: string;
        displayName: string;
        keyEnv: string;
        modelEnv?: string;
        baseUrlEnv?: string;
        defaultModel: string;
        defaultBaseUrl?: string;
      }> = ENV_DETECT_PROVIDER_IDS
        .map(id => PROVIDERS.find(p => p.id === id))
        .filter((p): p is NonNullable<typeof p> => !!p)
        .map(p => ({
          provider: p.id,
          displayName: p.label,
          keyEnv: p.envKey,
          modelEnv: p.modelEnv,
          baseUrlEnv: p.baseUrlEnv,
          defaultModel: p.defaultModel,
          defaultBaseUrl: p.baseUrl,
        }));

      const detected: Array<{
        provider: string;
        displayName: string;
        apiKeySet: boolean;
        apiKeyPreview: string;
        model: string;
        baseUrl?: string;
        envVars: Record<string, string>;
        ollamaModels?: Array<{ name: string; size?: number; parameterSize?: string; family?: string }>;
      }> = [];

      for (const def of ENV_MODEL_MAP) {
        const apiKey = process.env[def.keyEnv];
        if (!apiKey) continue;

        const model = def.modelEnv ? (process.env[def.modelEnv] ?? def.defaultModel) : def.defaultModel;
        const baseUrl = def.baseUrlEnv ? (process.env[def.baseUrlEnv] ?? def.defaultBaseUrl) : def.defaultBaseUrl;
        const envVars: Record<string, string> = { [def.keyEnv]: '***' + apiKey.slice(-4) };
        if (def.modelEnv && process.env[def.modelEnv]) envVars[def.modelEnv] = process.env[def.modelEnv]!;
        if (def.baseUrlEnv && process.env[def.baseUrlEnv]) envVars[def.baseUrlEnv] = process.env[def.baseUrlEnv]!;

        detected.push({
          provider: def.provider,
          displayName: def.displayName,
          apiKeySet: true,
          apiKeyPreview: '***' + apiKey.slice(-4),
          model,
          baseUrl,
          envVars,
        });
      }

      // Also probe local Ollama service (no API key needed)
      try {
        const ollamaUrl = process.env['OLLAMA_BASE_URL'] || 'http://localhost:11434';
        const ctrl = new AbortController();
        const tmr = setTimeout(() => ctrl.abort(), 3000);
        const ollamaRes = await fetch(`${ollamaUrl.replace(/\/+$/, '')}/api/tags`, { signal: ctrl.signal });
        clearTimeout(tmr);
        if (ollamaRes.ok) {
          const ollamaData = await ollamaRes.json() as { models?: Array<{ name: string; size?: number; details?: { parameter_size?: string; family?: string } }> };
          const models = ollamaData.models ?? [];
          if (models.length > 0) {
            detected.push({
              provider: 'ollama',
              displayName: 'Ollama (Local)',
              apiKeySet: false,
              apiKeyPreview: 'local',
              model: models[0]!.name.replace(/:latest$/, ''),
              baseUrl: ollamaUrl,
              envVars: { OLLAMA_BASE_URL: ollamaUrl },
              ollamaModels: models.map(m => ({
                name: m.name.replace(/:latest$/, ''),
                size: m.size,
                parameterSize: m.details?.parameter_size,
                family: m.details?.family,
              })),
            });
          }
        }
      } catch { /* Ollama not running — skip silently */ }

      const timeoutMs = process.env['LLM_TIMEOUT_MS'];
      this.json(res, 200, {
        detected,
        timeoutMs: timeoutMs ? Number(timeoutMs) : undefined,
      });
      return;
    }

    // Settings — Detect local Ollama service and list available models
    if (path === '/api/settings/detect-ollama' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;

      const ollamaUrl = process.env['OLLAMA_BASE_URL'] || 'http://localhost:11434';
      try {
        const ctrl = new AbortController();
        const tmr = setTimeout(() => ctrl.abort(), 5000);
        const ollamaRes = await fetch(`${ollamaUrl.replace(/\/+$/, '')}/api/tags`, { signal: ctrl.signal });
        clearTimeout(tmr);
        if (!ollamaRes.ok) {
          this.json(res, 200, { found: false, error: `Ollama returned HTTP ${ollamaRes.status}` });
          return;
        }
        const data = await ollamaRes.json() as { models?: Array<{ name: string; size?: number; modified_at?: string; details?: { parameter_size?: string; family?: string; quantization_level?: string } }> };
        const models = (data.models ?? []).map(m => ({
          name: m.name.replace(/:latest$/, ''),
          fullName: m.name,
          size: m.size,
          modifiedAt: m.modified_at,
          parameterSize: m.details?.parameter_size,
          family: m.details?.family,
          quantization: m.details?.quantization_level,
        }));
        this.json(res, 200, { found: true, baseUrl: ollamaUrl, models });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.json(res, 200, { found: false, error: msg.includes('abort') ? 'Connection timed out' : msg });
      }
      return;
    }

    // Settings — Apply env model configs to markus.json
    if (path === '/api/settings/env-models' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const { providers: providerUpdates } = body as {
        providers: Array<{
          provider: string;
          model: string;
          baseUrl?: string;
          enabled?: boolean;
        }>;
      };
      if (!Array.isArray(providerUpdates) || providerUpdates.length === 0) {
        this.json(res, 400, { error: 'providers array is required' });
        return;
      }
      try {
        const { loadConfig: loadCfg } = await import('@markus/shared');
        const currentConfig = loadCfg(this.markusConfigPath);
        const updatedProviders = { ...currentConfig.llm.providers };
        const applied: string[] = [];
        for (const pu of providerUpdates) {
          const envKeyMap: Record<string, string> = {
            anthropic: 'ANTHROPIC_API_KEY',
            openai: 'OPENAI_API_KEY',
            google: 'GOOGLE_API_KEY',
            siliconflow: 'SILICONFLOW_API_KEY',
            'siliconflow-intl': 'SILICONFLOW_INTL_API_KEY',
            minimax: 'MINIMAX_API_KEY',
            'minimax-cn': 'MINIMAX_CN_API_KEY',
            openrouter: 'OPENROUTER_API_KEY',
            zai: 'ZAI_API_KEY',
            deepseek: 'DEEPSEEK_API_KEY',
          };
          const apiKey = process.env[envKeyMap[pu.provider] ?? ''];
          if (!apiKey && pu.provider !== 'ollama') continue;
          const prev = updatedProviders[pu.provider];
          const next: Record<string, unknown> = {
            ...prev,
            model: pu.model,
            ...(pu.baseUrl ? { baseUrl: pu.baseUrl } : {}),
            enabled: pu.enabled !== false,
          };
          if (apiKey) {
            // Persist the detected key to the canonical store (survives restart)
            // and reference it by name — never plaintext in markus.json.
            next.apiKeyEnv = this.persistProviderSecret(pu.provider, apiKey);
          }
          next.apiKey = null; // deepMerge drops a legacy plaintext key from the file
          updatedProviders[pu.provider] = next as typeof prev;
          applied.push(pu.provider);
        }
        saveConfig({ llm: { providers: updatedProviders } } as any, this.markusConfigPath);
        // Hot-register newly applied providers in the running router
        if (this.llmRouter) {
          for (const provName of applied) {
            if (!this.llmRouter.getProvider(provName)) {
              const cfg = updatedProviders[provName] as { apiKey?: string; apiKeyEnv?: string; model?: string; baseUrl?: string } | undefined;
              const resolvedKey = cfg?.apiKey ?? (cfg?.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined);
              if (resolvedKey || provName === 'ollama') {
                try {
                  this.llmRouter.registerProviderFromConfig(provName, {
                    provider: provName as any,
                    model: cfg?.model ?? '',
                    apiKey: resolvedKey,
                    baseUrl: cfg?.baseUrl,
                  });
                } catch (e) {
                  log.warn(`Failed to hot-register provider ${provName}`, { error: String(e) });
                }
              }
            }
          }
          this.invalidateRoutingCache();
          // Auto-set routing default model if none configured yet
          if (!this.llmRouter.routingDefaultModel && applied.length > 0) {
            const first = providerUpdates.find(pu => applied.includes(pu.provider));
            if (first) {
              this.llmRouter.setRoutingDefaultModel({ provider: first.provider, model: first.model });
              saveConfig({ llm: { routingDefaultModel: { provider: first.provider, model: first.model } } } as any, this.markusConfigPath);
              log.info('Auto-set routing default model from env detection', { provider: first.provider, model: first.model });
            }
          }
        }
        this.json(res, 200, {
          applied,
          message: `Updated ${applied.length} provider(s) in markus.json`,
          ...(this.llmRouter ? { settings: this.llmRouter.getEnhancedSettings() } : {}),
        });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // ─── OAuth Authentication ───

    // List available OAuth providers
    if (path === '/api/settings/oauth/providers' && req.method === 'GET') {
      if (!this.llmRouter?.oauthManager) {
        this.json(res, 200, { providers: [] });
        return;
      }
      const supportedProviders = this.llmRouter.oauthManager.getSupportedProviders().map(name => ({
        name,
        displayName: name === 'openai-codex' ? 'OpenAI Codex (ChatGPT OAuth)' : name,
        config: this.llmRouter!.oauthManager!.getProviderConfig(name),
      }));
      this.json(res, 200, { providers: supportedProviders });
      return;
    }

    // List auth profiles (with optional token validation)
    if (path === '/api/settings/oauth/profiles' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.profileStore) {
        this.json(res, 200, { profiles: [] });
        return;
      }
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const provider = url.searchParams.get('provider') ?? undefined;
      const validate = url.searchParams.get('validate') === '1';

      // Proactively validate OAuth tokens if requested
      if (validate && this.llmRouter.oauthManager) {
        const profiles = this.llmRouter.profileStore.listProfiles(provider);
        const oauthProfiles = profiles.filter(p => p.oauth);
        await Promise.allSettled(
          oauthProfiles.map(p => this.llmRouter!.oauthManager!.validateProfile(p.id))
        );
      }

      this.json(res, 200, { profiles: this.llmRouter.profileStore.listProfilesSafe(provider) });
      return;
    }

    // Start OAuth login flow
    if (path === '/api/settings/oauth/login' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.oauthManager) {
        this.json(res, 503, { error: 'OAuth not initialized' });
        return;
      }
      const body = await this.readBody(req);
      const { provider } = body as { provider?: string };
      if (!provider) {
        this.json(res, 400, { error: 'provider is required' });
        return;
      }
      try {
        const { authorizeUrl, promise } = await this.llmRouter.oauthManager.startLogin(provider);
        // Don't await the promise — it resolves when the user completes the browser flow.
        // Instead, respond with the authorizeUrl and let the frontend poll for status.
        promise.then(profile => {
          log.info(`OAuth login completed for ${provider}`, { profileId: profile.id });
          // Auto-register the new OAuth provider in the router
          if (this.llmRouter && !this.llmRouter.getProvider(provider)) {
            try {
              this.llmRouter.registerOAuthProvider(provider, profile, {
                model: provider === 'openai-codex' ? 'gpt-5.5' : undefined,
              });
            } catch (err) {
              log.warn(`Failed to auto-register OAuth provider after login`, { error: String(err) });
            }
          }
        }).catch(err => {
          log.warn(`OAuth login failed for ${provider}`, { error: String(err) });
        });
        this.json(res, 200, { authorizeUrl, provider });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Start Device Code OAuth login flow (headless/remote)
    if (path === '/api/settings/oauth/device-code' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.oauthManager) {
        this.json(res, 503, { error: 'OAuth not initialized' });
        return;
      }
      const body = await this.readBody(req);
      const { provider } = body as { provider?: string };
      if (!provider) {
        this.json(res, 400, { error: 'provider is required' });
        return;
      }
      try {
        const { userCode, verificationUri, promise } = await this.llmRouter.oauthManager.startDeviceCodeLogin(provider);
        promise.then(profile => {
          log.info(`Device code OAuth login completed for ${provider}`, { profileId: profile.id });
          if (this.llmRouter && !this.llmRouter.getProvider(provider)) {
            try {
              this.llmRouter.registerOAuthProvider(provider, profile, {
                model: provider === 'openai-codex' ? 'gpt-5.5' : undefined,
              });
            } catch (err) {
              log.warn(`Failed to auto-register OAuth provider after device code login`, { error: String(err) });
            }
          }
        }).catch(err => {
          log.warn(`Device code OAuth login failed for ${provider}`, { error: String(err) });
        });
        this.json(res, 200, { userCode, verificationUri, provider });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Handle manual OAuth callback (paste redirect URL for headless scenarios)
    if (path === '/api/settings/oauth/callback' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.oauthManager) {
        this.json(res, 503, { error: 'OAuth not initialized' });
        return;
      }
      const body = await this.readBody(req);
      const { callbackUrl } = body as { callbackUrl?: string };
      if (!callbackUrl) {
        this.json(res, 400, { error: 'callbackUrl is required' });
        return;
      }
      try {
        const profile = await this.llmRouter.oauthManager.handleManualCallback(callbackUrl);
        if (this.llmRouter && !this.llmRouter.getProvider(profile.provider)) {
          this.llmRouter.registerOAuthProvider(profile.provider, profile, {
            model: profile.provider === 'openai-codex' ? 'gpt-5.5' : undefined,
          });
        }
        this.json(res, 200, {
          profile: {
            id: profile.id,
            provider: profile.provider,
            authType: profile.authType,
            label: profile.label,
            oauthAccountId: profile.oauth?.accountId,
          },
        });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // Check OAuth login status (polling endpoint)
    if (path === '/api/settings/oauth/status' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.oauthManager) {
        this.json(res, 200, { pending: false, profiles: [] });
        return;
      }
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const provider = url.searchParams.get('provider') ?? undefined;
      const pending = this.llmRouter.oauthManager.hasPendingLogin(provider);
      const profiles = this.llmRouter.profileStore?.listProfilesSafe(provider) ?? [];
      this.json(res, 200, { pending, profiles });
      return;
    }

    // Delete auth profile
    if (path.match(/^\/api\/settings\/oauth\/profiles\/[^/]+$/) && req.method === 'DELETE') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.profileStore) {
        this.json(res, 404, { error: 'Profile store not available' });
        return;
      }
      const profileId = decodeURIComponent(path.split('/')[5]!);
      const deleted = this.llmRouter.profileStore.deleteProfile(profileId);
      if (deleted) {
        this.json(res, 200, { deleted: true, profileId });
      } else {
        this.json(res, 404, { error: 'Profile not found' });
      }
      return;
    }

    // Store setup token (e.g. Anthropic)
    if (path === '/api/settings/oauth/setup-token' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.llmRouter?.oauthManager) {
        this.json(res, 503, { error: 'OAuth not initialized' });
        return;
      }
      const body = await this.readBody(req);
      const { provider, token } = body as { provider?: string; token?: string };
      if (!provider || !token) {
        this.json(res, 400, { error: 'provider and token are required' });
        return;
      }
      const profile = this.llmRouter.oauthManager.storeSetupToken(provider, token);
      this.json(res, 200, {
        profile: {
          id: profile.id,
          provider: profile.provider,
          authType: profile.authType,
          label: profile.label,
        },
      });
      return;
    }

    // ── Settings — Integration Config (Feishu) ──────────────────────────

    /** Find feishu integration config for a given org */
    const findFeishuConfig = (orgId: string): Record<string, unknown> | undefined => {
      const repo = this.storage?.integrationRepo;
      if (!repo) return undefined;
      const rows = repo.listByPlatform(orgId, 'feishu') as Array<Record<string, unknown>>;
      return rows[0];
    };

    // ── Settings — Integrations (platform-manifest driven) ───────────────
    //
    // One set of handlers serves every platform in PLATFORM_MANIFESTS: the
    // per-platform detail (fields, required, secret, testConnection) lives in
    // the manifest, so a new platform needs no new branch here. Feishu's
    // platform-specific capabilities (register / chats / notifications / …)
    // keep their own handlers below.
    // See docs/architecture/messaging-gateway.md §9.2.

    /**
     * The org's **default** answering agent — the Secretary — resolved through
     * `@markus/shared`'s canonical predicate (`pickOrgSecretary`, the same one
     * `OrgService` and the gateway migration use), never through a hard-coded id:
     * the id is assigned per org at bootstrap.
     *
     * An agent row's `roleName` is the role template name the shared predicate
     * matches on, so team assistants (e.g. 「协调秘书」) are not mistaken for the
     * org Secretary.
     */
    const defaultAgentIdFor = (orgId: string): string | null => {
      const rows = (this.storage?.agentRepo?.listAll?.() ?? []) as Array<{
        id: string;
        orgId?: string;
        name?: string;
        roleName?: string;
        agentRole?: string;
        teamId?: string | null;
      }>;
      return (
        pickOrgSecretary(
          rows
            .filter((a) => a.orgId === orgId)
            .map((a) => ({
              id: a.id,
              name: a.name,
              role: a.roleName,
              agentRole: a.agentRole,
              teamId: a.teamId ?? undefined,
            })),
        )?.id ?? null
      );
    };

    /** Store dependencies for one org — DB first, markus.json as bootstrap. */
    const platformStore = (orgId: string): PlatformStoreDeps => ({
      orgId,
      repo: this.storage?.integrationRepo as PlatformStoreDeps['repo'],
      bootstrap: (platform) => this.platformBootstrap(platform),
      defaultAgentId: () => defaultAgentIdFor(orgId),
      connected: (platform) => this.platformConnected(platform),
    });

    /** Push a saved config into the live gateway — reconnects that platform's bots. */
    const syncPlatformRuntime = (platform: string, config: Record<string, unknown>): void => {
      void this.platformRuntimeSync?.(platform, config);
    };

    /** 404 body for a `:platform` with no manifest — actionable, not silent. */
    const unknownPlatform = (platform: string): Record<string, unknown> => ({
      error: `Unknown platform: "${platform}"`,
      hint:
        `Known platforms: ${knownPlatformIds().join(', ')}. ` +
        'Register a platform by adding a manifest to PLATFORM_MANIFESTS (packages/comms/src/platforms/registry.ts).',
    });

    // ── Settings — Integrations: bot instances ─────────────────────────────
    //
    // A platform is a manifest; a bot is one **instance** of it. These handlers
    // are the per-instance projection of the same manifest (the logic lives in
    // `instance-integrations.ts`), which is what lets one platform host several
    // bots — each with its own credentials, its own answering agent and its own
    // channel routes.
    //
    // Routing note: the `:platform` handlers below match exactly ONE path
    // segment, so `/instances` would be read as a platform id and 404 as
    // "unknown platform". This block therefore sits *above* `integrationMatch`
    // and owns the whole `/instances…` prefix before that match is even built.

    /** Store deps for one org — DB repos first, markus.json as read-only bootstrap. */
    const instanceStore = (orgId: string): InstanceStoreDeps => ({
      orgId,
      instances: this.storage?.platformInstanceRepo as InstanceStoreDeps['instances'],
      bindings: this.storage?.channelBindingRepo as InstanceStoreDeps['bindings'],
      bootstrap: (platform) => this.platformBootstrap(platform),
      defaultAgentId: () => defaultAgentIdFor(orgId),
      // Keyed by instance id, but the only liveness probe that exists is the
      // in-process Feishu notifier, which answers per *platform* — so the
      // instance's platform is resolved first. Two bots of one platform then
      // share the answer, which is honest: without a per-instance connection
      // registry we cannot tell them apart, and inventing one here would race
      // the gateway that actually owns connections.
      connected: (instanceId) => {
        const row = this.storage?.platformInstanceRepo?.findById?.(instanceId);
        return row?.platform ? this.platformConnected(row.platform as string) : false;
      },
    });

    /** Both G1 repos are prerequisites; without them the whole block is 501. */
    const instancesAvailable = (): boolean =>
      !!this.storage?.platformInstanceRepo && !!this.storage?.channelBindingRepo;

    /**
     * A label that no other Feishu bot already uses — `飞书`, then `飞书 2`, …
     *
     * The QR flow cannot ask for a name (the user has not met the card yet), so
     * the bot lands with a sensible default and the user renames it in the name
     * field on the card it opens. Uniqueness is enforced against the real rows
     * rather than the DB index, so the collision is resolved before
     * `createInstance` would throw an opaque constraint error.
     */
    const uniqueFeishuLabel = (store: InstanceStoreDeps, requested: string, locale: 'zh' | 'en'): string => {
      const base = requested.trim() || (locale === 'en' ? 'Lark' : '飞书');
      const taken = new Set(
        ((store.instances?.listByPlatform?.(store.orgId, 'feishu') ?? []) as Array<{ label: string }>).map(
          (row) => row.label,
        ),
      );
      if (!taken.has(base)) return base;
      for (let n = 2; ; n += 1) {
        const candidate = `${base} ${n}`;
        if (!taken.has(candidate)) return candidate;
      }
    };

    const instancesMatch = /^\/api\/settings\/integrations\/instances$/.exec(path);
    const instanceMatch = /^\/api\/settings\/integrations\/instances\/([^/]+)$/.exec(path);
    const instanceTestMatch =
      /^\/api\/settings\/integrations\/instances\/([^/]+)\/test$/.exec(path);
    const instanceChannelsMatch =
      /^\/api\/settings\/integrations\/instances\/([^/]+)\/channels$/.exec(path);
    const instanceConnectionTestMatch =
      /^\/api\/settings\/integrations\/instances\/([^/]+)\/connection-test$/.exec(path);

    // GET /api/settings/integrations/instances — every bot of this org
    if (instancesMatch && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      try {
        this.json(res, 200, { instances: listInstanceStatuses(instanceStore(auth.orgId)) });
      } catch (e) {
        log.error('Failed to list bot instances', { error: String(e) });
        this.json(res, 500, { error: 'Failed to list bot instances' });
      }
      return;
    }

    // POST /api/settings/integrations/instances — create one bot
    if (instancesMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const platform = typeof body['platform'] === 'string' ? body['platform'].trim() : '';
      const label = typeof body['label'] === 'string' ? body['label'].trim() : '';
      if (!platform || !label) {
        this.json(res, 400, { error: 'platform and label are required' });
        return;
      }
      const manifest = getManifest(platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(platform));
        return;
      }
      try {
        const instance = await createInstance(instanceStore(auth.orgId), { platform, label });
        // Make the new bot live now, not at the next restart. Fire-and-forget so
        // the response is not held hostage by a handshake; the status the UI polls
        // reflects it a moment later.
        void this.reconcileInstanceRuntime(instance.id);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: `instance_create_${platform}`,
          detail: `${manifest.label} bot instance "${label}" created`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 201, { instance });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // Duplicate `(org, platform, label)` arrives as a thrown Error: the
        // unique key is a race-prone check, so the message is the contract.
        if (/already exists/.test(message)) {
          this.json(res, 409, { error: message });
          return;
        }
        log.error('Failed to create bot instance', { platform, error: message });
        this.json(res, 500, { error: 'Failed to create bot instance' });
      }
      return;
    }

    // GET /api/settings/integrations/instances/:id — one bot
    if (instanceMatch && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const id = decodeURIComponent(instanceMatch[1]);
      const instance = getInstanceStatus(instanceStore(auth.orgId), id);
      if (!instance) {
        this.json(res, 404, { error: `Bot instance not found: "${id}"` });
        return;
      }
      this.json(res, 200, instance);
      return;
    }

    // POST /api/settings/integrations/instances/:id — save config + toggle
    if (instanceMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const id = decodeURIComponent(instanceMatch[1]);
      const deps = instanceStore(auth.orgId);
      const existing = getInstanceStatus(deps, id);
      if (!existing) {
        this.json(res, 404, { error: `Bot instance not found: "${id}"` });
        return;
      }
      const manifest = getManifest(existing.platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(existing.platform));
        return;
      }
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      try {
        const instance = await saveInstance(
          deps,
          id,
          body,
          typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
        );
        // A saved bot goes live immediately (and a disabled one is dropped) — this
        // is the fix for "I configured it and had to restart Markus".
        void this.reconcileInstanceRuntime(instance.id);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: `instance_save_${instance.platform}`,
          detail: `${manifest.label} bot instance "${instance.label}" saved`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, { instance });
      } catch (e) {
        // Required-field failures carry the names so the client can mark the
        // inputs — identical body shape to the platform endpoint.
        if (e instanceof InstanceValidationError) {
          this.json(res, 400, { error: e.message, missing: e.missing });
          return;
        }
        log.error('Failed to save bot instance', { id, error: String(e) });
        this.json(res, 500, { error: 'Failed to save bot instance' });
      }
      return;
    }

    // DELETE /api/settings/integrations/instances/:id — remove one bot
    if (instanceMatch && req.method === 'DELETE') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const id = decodeURIComponent(instanceMatch[1]);
      try {
        const removed = await deleteInstance(instanceStore(auth.orgId), id);
        if (!removed) {
          this.json(res, 404, { error: `Bot instance not found: "${id}"` });
          return;
        }
        // The row is gone, so the adapter must be too — a deleted bot keeping a
        // live socket is the same drift as one that never connects.
        void this.reconcileInstanceRuntime(id);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: 'instance_delete',
          detail: `Bot instance "${id}" deleted`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, { success: true });
      } catch (e) {
        log.error('Failed to delete bot instance', { id, error: String(e) });
        this.json(res, 500, { error: 'Failed to delete bot instance' });
      }
      return;
    }

    // POST /api/settings/integrations/instances/:id/test — probe via the manifest
    //
    // The instance counterpart of the platform probe below. It has to be its own
    // route rather than a call into the platform one: two bots of one platform
    // hold *different* credentials, so the probe must read **this instance's**
    // resolved config, not the platform's.
    if (instanceTestMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const id = decodeURIComponent(instanceTestMatch[1]);
      const deps = instanceStore(auth.orgId);
      const existing = getInstanceStatus(deps, id);
      if (!existing) {
        this.json(res, 404, { error: `Bot instance not found: "${id}"` });
        return;
      }
      const manifest = getManifest(existing.platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(existing.platform));
        return;
      }
      if (!manifest.testConnection) {
        this.json(res, 200, { ok: false, success: false, error: 'test not supported', message: 'test not supported' });
        return;
      }
      const submitted = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      // Submitted credentials win over stored ones so the UI can test before saving.
      const probe = { ...(readInstanceConfig(deps, id) ?? {}), ...submitted };
      try {
        const result = await manifest.testConnection(probe);
        this.json(res, 200, {
          ...result,
          success: result.ok,
          message: result.ok ? 'Credentials verified successfully' : (result.error ?? 'Authentication failed'),
        });
      } catch (e) {
        log.error('Bot instance credential test failed', { id, platform: existing.platform, error: String(e) });
        this.json(res, 200, { ok: false, success: false, message: `Connection failed: ${String(e)}` });
      }
      return;
    }

    // POST /api/settings/integrations/instances/:id/connection-test — start a
    // two-leg verification: an outbound prompt is posted into the target
    // conversation, the user replies in IM, and the gateway consumes that reply.
    //
    // Deliberately a different endpoint from `/:id/test` above. That one answers
    // "are these credentials valid?" (a probe of the client); this one answers
    // "can this bot actually post, and can I talk back?" A token with a valid
    // identity but no message-send scope passes the probe and fails the handshake
    // — which is precisely the failure users hit, so the two must not be merged.
    if (instanceConnectionTestMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      if (!this.connectionTestHooks) {
        this.json(res, 501, {
          error: 'Connection testing is not available: the messaging gateway is not running',
        });
        return;
      }
      const id = decodeURIComponent(instanceConnectionTestMatch[1]);
      const deps = instanceStore(auth.orgId);
      const instance = getInstanceStatus(deps, id);
      if (!instance) {
        this.json(res, 404, { error: `Bot instance not found: "${id}"` });
        return;
      }
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const requested = typeof body['channelId'] === 'string' ? body['channelId'].trim() : '';
      // An explicit channel wins; otherwise the instance's own routes are used so
      // the common case needs no picker. `null` is a valid target meaning "no
      // target known yet" — the gateway then starts in the inbound-first shape
      // rather than failing.
      const target = requested
        ? {
            channelId: requested,
            name: typeof body['channelName'] === 'string' ? body['channelName'] : null,
          }
        : defaultTestTarget(instance);
      // The handshake needs a live adapter; re-derive it first so "Save & test"
      // works on a freshly configured bot without a restart (and is a harmless
      // no-op when the save already connected it).
      await this.reconcileInstanceRuntime(instance.id);
      try {
        const test = await this.connectionTestHooks.begin(instance.id, instance.platform, target);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: `instance_connection_test_${instance.platform}`,
          detail: `connection test started for bot instance "${id}"`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, { test });
      } catch (e) {
        log.error('Failed to start bot instance connection test', { id, error: String(e) });
        this.json(res, 500, { error: 'Failed to start connection test' });
      }
      return;
    }

    // GET /api/settings/integrations/instances/:id/connection-test — the active
    // run, for the Settings UI to poll. The reply arrives out-of-band from the
    // IM client, so there is nothing for a single request to await; polling is
    // the honest shape, and `null` (no run) is a normal answer, not an error.
    if (instanceConnectionTestMatch && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!this.connectionTestHooks) {
        this.json(res, 200, { test: null });
        return;
      }
      const id = decodeURIComponent(instanceConnectionTestMatch[1]);
      this.json(res, 200, { test: this.connectionTestHooks.get(id) ?? null });
      return;
    }

    // GET /api/settings/integrations/instances/:id/channels — pickable chats
    //
    // Three distinct outcomes, deliberately NOT collapsed into one: the manifest
    // cannot enumerate (`supported: false`), it enumerated nothing (`channels:
    // []`), or the call failed (`error`). A failure must never 500 the settings
    // page — the form is still useful without the picker.
    if (instanceChannelsMatch && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const id = decodeURIComponent(instanceChannelsMatch[1]);
      const deps = instanceStore(auth.orgId);
      const instance = getInstanceStatus(deps, id);
      if (!instance) {
        this.json(res, 404, { error: `Bot instance not found: "${id}"` });
        return;
      }
      const manifest = getManifest(instance.platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(instance.platform));
        return;
      }
      if (!manifest.listChannels) {
        this.json(res, 200, {
          supported: false,
          channels: [],
          // Not silent: a platform that genuinely cannot enumerate carries the
          // guidance (an i18n key) the picker shows instead of a bare
          // "unsupported". Same manifest field as the instance DTO's
          // `channelsGuidance`, so the two surfaces cannot disagree.
          guidance: manifest.channelEnumerationGuidance ?? null,
        });
        return;
      }
      try {
        // Resolved (unmasked) config: the probe needs real credentials, and the
        // status DTO deliberately never carries them.
        const config = readInstanceConfig(deps, id) ?? {};
        const channels = await manifest.listChannels(config);
        this.json(res, 200, { supported: true, channels });
      } catch (e) {
        log.warn('Failed to list platform channels', {
          instanceId: id,
          platform: instance.platform,
          error: String(e),
        });
        this.json(res, 200, { supported: true, channels: [], error: String(e) });
      }
      return;
    }

    // PUT /api/settings/integrations/instances/:id/channels — replace the routes
    if (instanceChannelsMatch && req.method === 'PUT') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      if (!instancesAvailable()) {
        this.json(res, 501, { error: 'Bot instances are not available: storage is not configured' });
        return;
      }
      const id = decodeURIComponent(instanceChannelsMatch[1]);
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const raw = body['channels'];
      if (!Array.isArray(raw)) {
        this.json(res, 400, { error: 'channels must be an array' });
        return;
      }
      // Validate the whole body before writing anything: a malformed entry must
      // not leave the instance with half of its previous routes deleted.
      const channels: InstanceChannelBinding[] = [];
      for (const entry of raw) {
        const row = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
        const nativeId = typeof row['nativeId'] === 'string' ? row['nativeId'].trim() : '';
        const agentId = typeof row['agentId'] === 'string' ? row['agentId'].trim() : '';
        const kind = typeof row['kind'] === 'string' && row['kind'].trim() ? row['kind'].trim() : null;
        if (!nativeId || !agentId) {
          this.json(res, 400, { error: 'Each channel needs a non-empty nativeId and agentId' });
          return;
        }
        channels.push({ nativeId, kind, agentId });
      }
      const deps = instanceStore(auth.orgId);
      if (!getInstanceStatus(deps, id)) {
        this.json(res, 404, { error: `Bot instance not found: "${id}"` });
        return;
      }
      try {
        const instance = await setInstanceChannels(deps, id, channels);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: `instance_channels_${instance.platform}`,
          detail: `${channels.length} channel binding(s) saved for bot instance "${id}"`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, { instance });
      } catch (e) {
        log.error('Failed to save bot instance channels', { id, error: String(e) });
        this.json(res, 500, { error: 'Failed to save bot instance channels' });
      }
      return;
    }

    const integrationMatch = /^\/api\/settings\/integrations\/([^/]+)$/.exec(path);
    const integrationTestMatch = /^\/api\/settings\/integrations\/([^/]+)\/test$/.exec(path);

    // GET /api/settings/integrations — every platform + status (no secrets)
    if (path === '/api/settings/integrations' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      try {
        this.json(res, 200, { platforms: listPlatformStatuses(platformStore(auth.orgId)) });
      } catch (e) {
        log.error('Failed to list integrations', { error: String(e) });
        this.json(res, 500, { error: 'Failed to list integrations' });
      }
      return;
    }

    // POST /api/settings/integrations/:platform/test — probe via the manifest
    if (integrationTestMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const platform = decodeURIComponent(integrationTestMatch[1]);
      const manifest = getManifest(platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(platform));
        return;
      }
      if (!manifest.testConnection) {
        this.json(res, 200, { ok: false, error: 'test not supported' });
        return;
      }
      const submitted = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const deps = platformStore(auth.orgId);
      // Submitted credentials win over stored ones so the UI can test before saving.
      const probe = { ...readPlatformValues(deps, manifest), ...submitted };
      try {
        const result = await manifest.testConnection(probe);
        this.json(res, 200, {
          ...result,
          success: result.ok,
          message: result.ok ? 'Credentials verified successfully' : (result.error ?? 'Authentication failed'),
        });
      } catch (e) {
        log.error('Integration credential test failed', { platform, error: String(e) });
        this.json(res, 200, { ok: false, success: false, message: `Connection failed: ${String(e)}` });
      }
      return;
    }

    // GET /api/settings/integrations/:platform — masked config + status
    if (integrationMatch && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const platform = decodeURIComponent(integrationMatch[1]);
      const status = getPlatformStatus(platformStore(auth.orgId), platform);
      if (!status) {
        this.json(res, 404, unknownPlatform(platform));
        return;
      }
      this.json(res, 200, flattenStatus(status));
      return;
    }

    // POST /api/settings/integrations/:platform — save credentials + preferences
    if (integrationMatch && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const platform = decodeURIComponent(integrationMatch[1]);
      const manifest = getManifest(platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(platform));
        return;
      }
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      const deps = platformStore(auth.orgId);
      const missing = missingRequiredFields(manifest, body, readPlatformValuesForSave(deps, manifest));
      if (missing.length > 0) {
        this.json(res, 400, { error: `Missing required field(s): ${missing.join(', ')}`, missing });
        return;
      }
      try {
        const { status, config } = await savePlatform(
          deps,
          manifest,
          body,
          typeof body['enabled'] === 'boolean' ? body['enabled'] : undefined,
        );
        syncPlatformRuntime(platform, config);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: `integration_${platform}`,
          detail: `${manifest.label} integration config saved`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, { success: true, ...flattenStatus(status) });
      } catch (e) {
        log.error('Failed to save integration config', { platform, error: String(e) });
        this.json(res, 500, { error: 'Failed to save integration config' });
      }
      return;
    }

    // DELETE /api/settings/integrations/:platform — disconnect + clear
    if (integrationMatch && req.method === 'DELETE') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const platform = decodeURIComponent(integrationMatch[1]);
      const manifest = getManifest(platform);
      if (!manifest) {
        this.json(res, 404, unknownPlatform(platform));
        return;
      }
      try {
        await deletePlatform(platformStore(auth.orgId), platform);
        this.auditService?.record({
          orgId: auth.orgId,
          type: 'settings_changed',
          action: `integration_${platform}_delete`,
          detail: `${manifest.label} integration config deleted`,
          userId: auth.userId,
          success: true,
        });
        this.json(res, 200, { success: true });
      } catch (e) {
        log.error('Failed to delete integration config', { platform, error: String(e) });
        this.json(res, 500, { error: 'Failed to delete integration config' });
      }
      return;
    }


    if (path === '/api/settings/integrations/feishu/chats' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      try {
        // Resolved through the platform store (DB first, markus.json bootstrap)
        const resolved = this.resolvePlatformConfig(auth.orgId, 'feishu');
        const appId = resolved['appId'] as string | undefined;
        const appSecret = resolved['appSecret'] as string | undefined;
        if (!appId || !appSecret) {
          this.json(res, 400, { error: 'Feishu integration not configured' });
          return;
        }
        const { FeishuApiClient } = await import('./feishu-api-client.js');
        const client = new FeishuApiClient({ appId, appSecret });
        const chats = await client.listBotChats();
        this.json(res, 200, { chats });
      } catch (e) {
        log.error('Failed to list Feishu bot chats', { error: String(e) });
        this.json(res, 200, { chats: [], error: String(e) });
      }
      return;
    }

    if (path === '/api/settings/integrations/feishu/test-message' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const chatId = (body['chatId'] as string) ?? '';
      const instanceId = typeof body['instanceId'] === 'string' ? body['instanceId'] : '';
      if (!chatId) {
        this.json(res, 400, { error: 'chatId is required' });
        return;
      }
      try {
        // The bot the user is looking at sends the test — its *own* credentials,
        // never the legacy platform row's (which, after a QR scan, belongs to a
        // different app). Falls back to the platform store for pre-instance
        // installs that only ever had a platform-level config.
        let appId: string | undefined;
        let appSecret: string | undefined;
        if (instanceId) {
          const row = this.storage?.platformInstanceRepo?.findById?.(instanceId) as
            | { platform?: string; config?: Record<string, unknown> }
            | undefined;
          if (row && row.platform === 'feishu') {
            appId = row.config?.['appId'] as string | undefined;
            appSecret = row.config?.['appSecret'] as string | undefined;
          }
        }
        if (!appId || !appSecret) {
          const resolved = this.resolvePlatformConfig(auth.orgId, 'feishu');
          appId = appId ?? (resolved['appId'] as string | undefined);
          appSecret = appSecret ?? (resolved['appSecret'] as string | undefined);
        }
        if (!appId || !appSecret) {
          this.json(res, 400, { error: 'Feishu integration not configured' });
          return;
        }
        const { FeishuApiClient } = await import('./feishu-api-client.js');
        const client = new FeishuApiClient({ appId, appSecret });
        const card = {
          config: { wide_screen_mode: true },
          header: { title: { tag: 'plain_text', content: '🎉 Markus 测试消息' }, template: 'blue' },
          elements: [
            { tag: 'markdown', content: '这是一条来自 **Markus** 的测试消息。\n如果你看到了这条消息，说明飞书集成配置正确！' },
            { tag: 'hr' },
            { tag: 'note', elements: [{ tag: 'plain_text', content: `发送时间: ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}` }] },
          ],
        };
        await client.sendCard(chatId, card);
        this.json(res, 200, { success: true, message: 'Test message sent' });
      } catch (e) {
        log.error('Feishu test message failed', { error: String(e) });
        this.json(res, 200, { success: false, message: `Send failed: ${String(e)}` });
      }
      return;
    }

    if (path === '/api/settings/integrations/feishu/register' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
      try {
        const Lark = await import('@larksuiteoapi/node-sdk');
        const controller = new AbortController();

        // Timeout after 10 minutes
        const timeout = setTimeout(() => controller.abort(), 600_000);

        // The app is created *as* the agent the user picked, so the Feishu app
        // name (and the bot's label below) carry that agent's identity instead of
        // a fixed "Markus 秘书" — which mislabels every bot on a multi-bot
        // install and is exactly the "wired to the wrong agent" the guided flow
        // is meant to prevent.
        const requestedAgentId = typeof body['agentId'] === 'string' ? body['agentId'].trim() : '';
        const requestedAgent = requestedAgentId
          ? ((this.storage?.agentRepo?.findById?.(requestedAgentId) as { name?: string } | null) ?? null)
          : null;
        const requestedAgentName = requestedAgent?.name ?? null;

        const result = await Lark.registerApp({
          source: 'markus',
          signal: controller.signal,
          appPreset: {
            name: requestedAgentName ?? 'Markus 秘书',
            desc: requestedAgentName
              ? `Markus · ${requestedAgentName} — 消息互动、通知转发、审批处理`
              : 'Markus 智能秘书 — 消息互动、通知转发、审批处理',
          },
          onQRCodeReady: (info) => {
            // Store QR info for polling — use a simple in-memory store keyed by orgId
            this.feishuRegisterSessions.set(auth.orgId, {
              url: info.url,
              expireIn: info.expireIn,
              status: 'pending',
              createdAt: Date.now(),
            });
          },
          onStatusChange: (info) => {
            const session = this.feishuRegisterSessions.get(auth.orgId);
            if (session) session.status = info.status;
          },
        });

        clearTimeout(timeout);
        this.feishuRegisterSessions.delete(auth.orgId);

        // Auto-save the credentials onto a **bot instance** — the store the
        // Settings page reads. This handler used to write only the legacy
        // platform row (`integrations.feishu_default`), which the instance-based
        // page never renders: a successful scan then showed only a toast, and
        // the bot was invisible. The bot is created here through the *same*
        // write path the manual form uses (`createInstance` + `saveInstance`),
        // so there is exactly one writer per fact — and the page picks it up on
        // the reload it does the moment this call returns.
        const appId = result.client_id;
        const appSecret = result.client_secret;
        const locale = result.user_info?.tenant_brand === 'lark' ? 'en' : 'zh';

        const store = instanceStore(auth.orgId);
        const label = uniqueFeishuLabel(
          store,
          (typeof body['label'] === 'string' && body['label']) || requestedAgentName || '',
          locale as 'zh' | 'en',
        );
        const instance = await createInstance(store, { platform: 'feishu', label });
        // The agent that answers for this bot is chosen by the user *before* the
        // scan (the QR panel requires it). Persisting it here is what keeps the
        // bot from silently inheriting the org Secretary via the routing
        // fallback chain (channel → instance → platform → global → Secretary).
        const boundAgentId = requestedAgentId;
        await saveInstance(store, instance.id, {
          appId,
          appSecret,
          locale,
          ...(boundAgentId ? { agentId: boundAgentId } : {}),
          wsMode: true,
          notifyOnApproval: true,
          notifyOnNotification: true,
          notifyPriority: ['normal', 'high', 'urgent'],
        });
        // Bring the new bot live now (register + connect its adapter) so the
        // Settings card reports "connected" without a restart.
        await this.reconcileInstanceRuntime(instance.id);

        log.info('Feishu app registered via QR scan', {
          orgId: auth.orgId,
          appId,
          instanceId: instance.id,
        });

        // Send welcome message and pending status to the user who scanned
        const openId = result.user_info?.open_id;
        // Name the bot that was just created and the agent that answers for it.
        // The card used to say "Markus 秘书" whoever you created and whatever you
        // bound — wrong the moment one platform hosts several bots.
        const boundAgentName = requestedAgentName ?? (boundAgentId || null);
        if (openId) {
          try {
            const { FeishuApiClient } = await import('./feishu-api-client.js');
            const welcomeClient = new FeishuApiClient({ appId, appSecret });

            // Gather pending status
            let statusLines = '';
            const pendingApprovals = this.hitlService?.listApprovals('pending') ?? [];
            const notifCounts = this.hitlService?.countNotifications(auth.userId, true) ?? { total: 0, unread: 0 };

            if (locale === 'en') {
              if (pendingApprovals.length > 0 || notifCounts.unread > 0) {
                statusLines += '\n\n---\n📊 **Pending items:**\n';
                if (pendingApprovals.length > 0) {
                  statusLines += `\n🔔 **${pendingApprovals.length} pending approval(s)**\n`;
                  for (const a of pendingApprovals.slice(0, 5)) {
                    statusLines += `• ${a.title} (from ${a.agentName})\n`;
                  }
                  if (pendingApprovals.length > 5) {
                    statusLines += `• ...and ${pendingApprovals.length - 5} more\n`;
                  }
                }
                if (notifCounts.unread > 0) {
                  statusLines += `\n📬 **${notifCounts.unread} unread notification(s)**\n`;
                }
                statusLines += '\nReply to handle them, e.g. type "approvals" to view details.';
              }
              const card = {
                config: { wide_screen_mode: true },
                header: { title: { tag: 'plain_text', content: `🎉 ${label} is online` }, template: 'green' },
                elements: [
                  { tag: 'markdown', content: `**${label}** is now connected to your Lark!${boundAgentName ? `\n\n🤖 Answered by **${boundAgentName}** — re-point it any time in Settings → Integrations.` : ''}\n\nYou can now:\n- 💬 Send me messages and I'll handle them for you\n- 📋 Receive system notifications and approval requests\n- ✅ Approve or reject directly in the conversation\n- 🤖 Interact with the AI team in real time${statusLines}` },
                  { tag: 'hr' },
                  { tag: 'note', elements: [{ tag: 'plain_text', content: 'Powered by Markus — Your AI Team OS' }] },
                ],
              };
              await welcomeClient.sendCardToUser(openId, card);
            } else {
              if (pendingApprovals.length > 0 || notifCounts.unread > 0) {
                statusLines += '\n\n---\n📊 **当前待处理事项：**\n';
                if (pendingApprovals.length > 0) {
                  statusLines += `\n🔔 **${pendingApprovals.length} 个待审批请求**\n`;
                  for (const a of pendingApprovals.slice(0, 5)) {
                    statusLines += `• ${a.title}（来自 ${a.agentName}）\n`;
                  }
                  if (pendingApprovals.length > 5) {
                    statusLines += `• ...还有 ${pendingApprovals.length - 5} 项\n`;
                  }
                }
                if (notifCounts.unread > 0) {
                  statusLines += `\n📬 **${notifCounts.unread} 条未读通知**\n`;
                }
                statusLines += '\n直接回复消息即可处理，例如输入「审批」查看详情。';
              }
              const card = {
                config: { wide_screen_mode: true },
                header: { title: { tag: 'plain_text', content: `🎉 ${label} 已接入飞书` }, template: 'green' },
                elements: [
                  { tag: 'markdown', content: `**${label}** 已成功接入你的飞书！${boundAgentName ? `\n\n🤖 由「${boundAgentName}」负责应答——随时可在「设置 → 集成」里更换。` : ''}\n\n你现在可以：\n- 💬 直接发消息给我，我来帮你处理\n- 📋 接收系统通知和审批请求\n- ✅ 直接在对话中审批或驳回\n- 🤖 与 AI 团队实时互动${statusLines}` },
                  { tag: 'hr' },
                  { tag: 'note', elements: [{ tag: 'plain_text', content: 'Powered by Markus — Your AI Team OS' }] },
                ],
              };
              await welcomeClient.sendCardToUser(openId, card);
            }
            log.info('Welcome message sent to user', { openId, locale });
          } catch (welcomeErr) {
            log.warn('Failed to send welcome message', { error: String(welcomeErr) });
          }
        }

        this.json(res, 200, {
          success: true,
          appId,
          // The id of the bot just created — the UI uses it to close the draft
          // and open the real card, whose only remaining step is the agent.
          instanceId: instance.id,
          connected: this.platformConnected('feishu'),
          userInfo: result.user_info,
        });
      } catch (e: unknown) {
        this.feishuRegisterSessions.delete(auth.orgId);
        const err = e as { code?: string; description?: string; message?: string };
        if (err.code === 'access_denied') {
          this.json(res, 200, { success: false, error: 'user_denied', message: '用户拒绝了授权' });
        } else if (err.code === 'expired_token' || err.code === 'abort') {
          this.json(res, 200, { success: false, error: 'expired', message: '二维码已过期或超时' });
        } else {
          log.error('Feishu register app failed', { error: String(e) });
          this.json(res, 200, { success: false, error: 'unknown', message: String(err.message || err.description || e) });
        }
      }
      return;
    }

    if (path === '/api/settings/integrations/feishu/register/status' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const session = this.feishuRegisterSessions.get(auth.orgId);
      if (!session) {
        this.json(res, 200, { active: false });
      } else {
        this.json(res, 200, {
          active: true,
          url: session.url,
          expireIn: session.expireIn,
          status: session.status,
          elapsed: Math.floor((Date.now() - session.createdAt) / 1000),
        });
      }
      return;
    }

    if (path === '/api/settings/integrations/feishu/notifications' && req.method === 'GET') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      try {
        const row = findFeishuConfig(auth.orgId);
        const rules = row?.['forwardRules'] as Array<Record<string, unknown>> | undefined;
        this.json(res, 200, { rules: rules ?? [] });
      } catch (e) {
        log.error('Failed to read notification rules', { error: String(e) });
        this.json(res, 500, { error: 'Failed to read notification rules' });
      }
      return;
    }

    if (path === '/api/settings/integrations/feishu/notifications' && req.method === 'PUT') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const rules = body['rules'] as Array<Record<string, unknown>>;
      if (!Array.isArray(rules)) {
        this.json(res, 400, { error: 'rules must be an array' });
        return;
      }
      try {
        const repo = this.storage?.integrationRepo;
        if (!repo) {
          this.json(res, 503, { error: 'Storage not available' });
          return;
        }
        const row = findFeishuConfig(auth.orgId);
        if (row) {
          await repo.update(row['id'] as string, {
            forwardRules: rules,
            lastVerifiedAt: row['lastVerifiedAt'] ?? null,
            lastError: row['lastError'] ?? null,
          });
          log.info('Feishu notification rules updated', { orgId: auth.orgId, ruleCount: rules.length });
          this.auditService?.record({
            orgId: auth.orgId,
            type: 'settings_changed',
            action: 'integration_feishu_notifications',
            detail: `Feishu notification rules updated (${rules.length} rules)`,
            userId: auth.userId,
            success: true,
          });
          this.json(res, 200, { rules });
        } else {
          this.json(res, 404, { error: 'Feishu integration not configured' });
        }
      } catch (e) {
        log.error('Failed to update notification rules', { error: String(e) });
        this.json(res, 500, { error: 'Failed to update notification rules' });
      }
      return;
    }

    // Settings — Config Export
    if (path === '/api/settings/export' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const sections = (body.sections as string[]) ?? ['llm', 'teams', 'agents', 'templates'];
      const exportData: Record<string, unknown> = {
        version: '1.0',
        exportedAt: new Date().toISOString(),
        sections: {},
      };
      const sectionData = exportData.sections as Record<string, unknown>;
      if (sections.includes('llm') && this.llmRouter) {
        sectionData.llm = this.llmRouter.getEnhancedSettings();
      }
      if (sections.includes('teams')) {
        const teams = this.orgService.listTeams(auth.orgId);
        sectionData.teams = teams;
      }
      if (sections.includes('agents')) {
        const agents = this.orgService.getAgentManager().listAgents();
        sectionData.agents = agents.map(a => ({
          id: a.id,
          name: a.name,
          role: a.role,
          status: a.status,
        }));
      }
      this.json(res, 200, exportData);
      return;
    }

    // Settings — Config Import (preview and apply)
    if (path === '/api/settings/import' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const { data, preview } = body as { data: Record<string, unknown>; preview?: boolean };
      if (!data || !data.sections) {
        this.json(res, 400, { error: 'Invalid import data: missing sections' });
        return;
      }
      const sections = data.sections as Record<string, unknown>;
      const available = Object.keys(sections);
      if (preview) {
        const summary: Record<string, { count: number; items: string[] }> = {};
        if (sections.llm) {
          const llm = sections.llm as Record<string, unknown>;
          const provCount = llm.providers ? Object.keys(llm.providers as object).length : 0;
          summary.llm = {
            count: provCount,
            items: llm.providers ? Object.keys(llm.providers as object) : [],
          };
        }
        if (sections.teams) {
          const teams = sections.teams as Array<{ name: string }>;
          summary.teams = { count: teams.length, items: teams.map(t => t.name) };
        }
        if (sections.agents) {
          const agents = sections.agents as Array<{ name: string }>;
          summary.agents = { count: agents.length, items: agents.map(a => a.name) };
        }
        this.json(res, 200, { available, summary });
        return;
      }
      // Apply import
      const applied: string[] = [];
      if (sections.llm && this.llmRouter) {
        const llm = sections.llm as {
          defaultProvider?: string;
          providers?: Record<
            string,
            {
              cost?: { input: number; output: number };
              contextWindow?: number;
              maxOutputTokens?: number;
            }
          >;
        };
        if (llm.providers) {
          for (const [name, cfg] of Object.entries(llm.providers)) {
            if (cfg.cost || cfg.contextWindow || cfg.maxOutputTokens) {
              this.llmRouter.updateProviderModelConfig(name, {
                cost: cfg.cost,
                contextWindow: cfg.contextWindow,
                maxOutputTokens: cfg.maxOutputTokens,
              });
            }
          }
        }
        if (llm.defaultProvider && this.llmRouter.listProviders().includes(llm.defaultProvider)) {
          this.llmRouter.setDefaultProvider(llm.defaultProvider);
        }
        applied.push('llm');
      }
      this.json(res, 200, { applied, message: `Imported ${applied.length} sections` });
      return;
    }

    // Settings — Import from OpenClaw config
    if (path === '/api/settings/import/openclaw' && req.method === 'POST') {
      const auth = await this.requireAuth(req, res);
      if (!auth) return;
      const body = await this.readBody(req);
      const { configPath, preview } = body as { configPath?: string; preview?: boolean };

      const { existsSync: fsExists, readFileSync: fsRead } = await import('node:fs');
      const { join: pathJoin } = await import('node:path');
      const { homedir } = await import('node:os');

      const possiblePaths = [
        configPath,
        pathJoin(homedir(), '.openclaw', 'openclaw.json'),
        pathJoin(homedir(), '.openclaw', 'openclaw.json5'),
      ].filter(Boolean) as string[];

      let found = '';
      let rawContent = '';
      for (const p of possiblePaths) {
        if (fsExists(p)) {
          found = p;
          rawContent = fsRead(p, 'utf-8');
          break;
        }
      }

      if (!found) {
        this.json(res, 404, { error: 'No OpenClaw config found', searchedPaths: possiblePaths });
        return;
      }

      try {
        const cleaned = rawContent
          .replace(/\/\/.*$/gm, '')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/,\s*([\]}])/g, '$1');
        const parsed = JSON.parse(cleaned) as Record<string, unknown>;

        const modelsSection = parsed.models as
          | {
              providers?: Record<
                string,
                {
                  baseUrl?: string;
                  models?: Array<{
                    id: string;
                    name: string;
                    cost?: { input: number; output: number };
                    contextWindow?: number;
                    maxTokens?: number;
                  }>;
                }
              >;
            }
          | undefined;
        const channelsSection = parsed.channels as Record<string, unknown> | undefined;

        if (preview) {
          const summary: Record<string, unknown> = { configPath: found };
          if (modelsSection?.providers) {
            const provs = Object.entries(modelsSection.providers).map(([name, cfg]) => ({
              name,
              modelCount: cfg.models?.length ?? 0,
              baseUrl: cfg.baseUrl,
            }));
            summary.models = { providerCount: provs.length, providers: provs };
          }
          if (channelsSection) {
            summary.channels = Object.keys(channelsSection).filter(
              k => k !== 'defaults' && k !== 'modelByChannel'
            );
          }
          this.json(res, 200, { found: true, summary });
          return;
        }

        // Apply model configs
        let appliedModels = 0;
        if (modelsSection?.providers && this.llmRouter) {
          for (const [name, cfg] of Object.entries(modelsSection.providers)) {
            if (cfg.models) {
              for (const m of cfg.models) {
                if (m.cost || m.contextWindow || m.maxTokens) {
                  this.llmRouter.updateProviderModelConfig(name, {
                    cost: m.cost,
                    contextWindow: m.contextWindow,
                    maxOutputTokens: m.maxTokens,
                  });
                  appliedModels++;
                }
              }
            }
          }
        }
        this.json(res, 200, { applied: true, appliedModels, configPath: found });
      } catch (err) {
        this.json(res, 400, { error: `Failed to parse OpenClaw config: ${String(err)}` });
      }
      return;
    }

    // ── GET /api/workflow-templates — aggregate read for the Workflows tab ──
    // Collapses the per-team list + per-workflow runs fan-out (13 + 3 requests
    // against the dev dataset) into one call. Scope is the session's org: with
    // no `teamIds`, every team of that org; with `teamIds=a,b`, only the ids
    // that belong to it (foreign or unknown ids are dropped, never leaked).
    // `runsLimit` defaults to 5 (the tab's preview depth), clamped to 0..50.
    // Item shape = the per-team endpoint's WorkflowInfo verbatim, plus `teamId`
    // and its `runs` (the runner's WorkflowRun verbatim) — same producers, no
    // second shape.
    //
    // Deliberately NOT `/api/workflows`: that path is locked to 404 by the
    // "legacy /api/workflows engine routes were removed" regression tests
    // (api-server.test.ts / api-server-final.test.ts) — reviving it would
    // blur which routes are gone.
    if (path === '/api/workflow-templates' && req.method === 'GET') {
      const authUser = await this.getAuthUser(req, res);
      if (!authUser) return;
      if (!this.workflowService) { this.json(res, 200, { workflows: [] }); return; }

      const orgTeams = this.orgService.listTeams(authUser.orgId);
      const orgTeamIds = new Set(orgTeams.map(t => t.id));
      const requested = (url.searchParams.get('teamIds') ?? url.searchParams.get('teamId') ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      const teamIds = requested.length > 0
        ? [...new Set(requested)].filter(id => orgTeamIds.has(id))
        : orgTeams.map(t => t.id);

      const parsedLimit = Number.parseInt(url.searchParams.get('runsLimit') ?? '5', 10);
      const runsLimit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 0), 50) : 5;

      try {
        const workflows = await this.workflowService.listWorkflowsForTeams(
          teamIds,
          runsLimit,
          async (tid, name, limit) => {
            if (!this.workflowRunner) return [];
            return this.workflowRunner.listRuns(tid, name, limit);
          },
        );
        this.json(res, 200, { workflows });
      } catch (err) {
        log.warn('Failed to aggregate workflows', { error: String(err) });
        this.json(res, 500, { error: `Failed to list workflows: ${String(err)}` });
      }
      return;
    }

    // ── Workflow Templates (team-scoped) ─────────────────────────────────
    const wfTeamMatch = path.match(/^\/api\/teams\/([^/]+)\/workflows(?:\/([^/]+))?(?:\/(runs|roles))?$/);
    if (wfTeamMatch) {
      const teamId = wfTeamMatch[1]!;
      const wfName = wfTeamMatch[2] ? decodeURIComponent(wfTeamMatch[2]) : undefined;
      const wfSub = wfTeamMatch[3] as 'runs' | 'roles' | undefined;

      // GET /api/teams/:teamId/workflows — list all workflow templates
      if (!wfName && req.method === 'GET') {
        if (!this.workflowService) { this.json(res, 200, { workflows: [] }); return; }
        const workflows = this.workflowService.listWorkflows(teamId);
        this.json(res, 200, { workflows });
        return;
      }

      // POST /api/teams/:teamId/workflows — add a new workflow template
      if (!wfName && req.method === 'POST') {
        if (!this.workflowService) { this.json(res, 500, { error: 'Workflow service not available' }); return; }
        const body = await this.readBody(req);
        const name = body['name'] as string;
        const yaml = body['yaml'] as string;
        if (!name || !yaml) { this.json(res, 400, { error: 'name and yaml are required' }); return; }
        try {
          const template = this.workflowService.addWorkflow(teamId, name, yaml);
          this.json(res, 201, { template: { name: template.name, displayName: template.displayName, description: template.description, version: template.version, stepCount: template.steps.length } });
        } catch (err) {
          this.json(res, 400, { error: String(err) });
        }
        return;
      }

      // GET /api/teams/:teamId/workflows/:name — get a single workflow template
      if (wfName && !wfSub && req.method === 'GET') {
        if (!this.workflowService) { this.json(res, 404, { error: 'Workflow service not available' }); return; }
        const template = this.workflowService.getWorkflow(teamId, wfName);
        if (!template) { this.json(res, 404, { error: `Workflow "${wfName}" not found` }); return; }
        // `yaml` (raw source) rides along so the UI editor round-trips the file
        // instead of re-serialising the parsed template. Additive field.
        this.json(res, 200, { template, yaml: this.workflowService.getWorkflowYaml(teamId, wfName) ?? undefined });
        return;
      }

      // PUT /api/teams/:teamId/workflows/:name — update a workflow template
      if (wfName && !wfSub && req.method === 'PUT') {
        if (!this.workflowService) { this.json(res, 500, { error: 'Workflow service not available' }); return; }
        const body = await this.readBody(req);
        const yaml = body['yaml'] as string;
        if (!yaml) { this.json(res, 400, { error: 'yaml is required' }); return; }
        try {
          const template = this.workflowService.updateWorkflow(teamId, wfName, yaml);
          this.json(res, 200, { template: { name: template.name, displayName: template.displayName, description: template.description, version: template.version } });
        } catch (err) {
          this.json(res, 400, { error: String(err) });
        }
        return;
      }

      // DELETE /api/teams/:teamId/workflows/:name — remove a workflow template
      if (wfName && !wfSub && req.method === 'DELETE') {
        if (!this.workflowService) { this.json(res, 500, { error: 'Workflow service not available' }); return; }
        try {
          this.workflowService.removeWorkflow(teamId, wfName);
          this.json(res, 200, { ok: true });
        } catch (err) {
          this.json(res, 400, { error: String(err) });
        }
        return;
      }

      // GET /api/teams/:teamId/workflows/:name/roles — resolve role candidates
      if (wfName && wfSub === 'roles' && req.method === 'GET') {
        if (!this.workflowService) { this.json(res, 500, { error: 'Workflow service not available' }); return; }
        const template = this.workflowService.getWorkflow(teamId, wfName);
        if (!template) { this.json(res, 404, { error: `Workflow "${wfName}" not found` }); return; }
        const roles = this.workflowService.resolveRoles(teamId, template);
        this.json(res, 200, { roles });
        return;
      }

      // GET /api/teams/:teamId/workflows/:name/runs — list runs for a workflow
      if (wfName && wfSub === 'runs' && req.method === 'GET') {
        if (!this.workflowRunner) { this.json(res, 200, { runs: [] }); return; }
        const limit = parseInt(url.searchParams.get('limit') ?? '20', 10);
        const runs = await this.workflowRunner.listRuns(teamId, wfName, limit);
        this.json(res, 200, { runs });
        return;
      }

      // POST /api/teams/:teamId/workflows/:name/runs — start a new workflow run
      if (wfName && wfSub === 'runs' && req.method === 'POST') {
        if (!this.workflowService || !this.workflowRunner) {
          this.json(res, 500, { error: 'Workflow service not available' });
          return;
        }
        const template = this.workflowService.getWorkflow(teamId, wfName);
        if (!template) { this.json(res, 404, { error: `Workflow "${wfName}" not found` }); return; }

        const authUser = await this.getAuthUser(req);
        const body = await this.readBody(req);
        const params = (body['params'] as Record<string, string>) ?? {};
        let roleMapping = body['roleMapping'] as Record<string, string> | undefined;
        const projectId = body['projectId'] as string;

        if (!projectId) { this.json(res, 400, { error: 'projectId is required' }); return; }

        if (!roleMapping) {
          roleMapping = this.workflowService.buildDefaultRoleMapping(teamId, template);
        }

        try {
          const run = await this.workflowRunner.createRun(
            teamId, template, params, roleMapping, projectId, 'manual', authUser?.userId,
          );
          this.json(res, 201, { run });
        } catch (err) {
          this.json(res, 400, { error: String(err) });
        }
        return;
      }
    }

    // Workflow run by ID
    const wfRunMatch = path.match(/^\/api\/workflow-runs\/([^/]+)$/);
    if (wfRunMatch) {
      const runId = wfRunMatch[1]!;

      if (req.method === 'GET') {
        if (!this.workflowRunner) { this.json(res, 404, { error: 'Run not found' }); return; }
        const run = await this.workflowRunner.getRunAsync(runId);
        if (!run) { this.json(res, 404, { error: 'Run not found' }); return; }
        this.json(res, 200, { run });
        return;
      }

      if (req.method === 'DELETE') {
        if (!this.workflowRunner) { this.json(res, 404, { error: 'Run not found' }); return; }
        try {
          const run = await this.workflowRunner.cancelRun(runId);
          this.json(res, 200, { run });
        } catch (err) {
          this.json(res, 400, { error: String(err) });
        }
        return;
      }
    }

    // Workflow run pause/resume
    const wfRunActionMatch = path.match(/^\/api\/workflow-runs\/([^/]+)\/(pause|resume)$/);
    if (wfRunActionMatch && req.method === 'POST') {
      const runId = wfRunActionMatch[1]!;
      const action = wfRunActionMatch[2] as 'pause' | 'resume';
      if (!this.workflowRunner) { this.json(res, 404, { error: 'Run not found' }); return; }
      try {
        const run = action === 'pause'
          ? await this.workflowRunner.pauseRun(runId)
          : await this.workflowRunner.resumeRun(runId);
        this.json(res, 200, { run });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // NOTE: the legacy /api/workflows engine routes were removed — they executed
    // request-supplied expressions inside the server process. Team-scoped
    // templates live under /api/teams/:teamId/workflows.

    // ── Team Templates ───────────────────────────────────────────────────
    if (path === '/api/team-templates' && req.method === 'GET') {
      const query = url.searchParams.get('q');
      const templates = query
        ? this.teamTemplateRegistry.search(query)
        : this.teamTemplateRegistry.list();
      this.json(res, 200, { templates });
      return;
    }

    if (path === '/api/team-templates' && req.method === 'POST') {
      const body = await this.readBody(req);
      const tpl = body as unknown as {
        id: string;
        name: string;
        description: string;
        version: string;
        author: string;
        members: Array<{
          templateId: string;
          name?: string;
          count?: number;
          role?: 'manager' | 'worker';
        }>;
        tags?: string[];
        category?: string;
      };
      if (!tpl.name || !tpl.members?.length) {
        this.json(res, 400, { error: 'name and members are required' });
        return;
      }
      tpl.id = tpl.id || generateId('team');
      tpl.version = tpl.version || '1.0.0';
      tpl.author = tpl.author || 'user';
      this.teamTemplateRegistry.register(tpl);
      this.json(res, 201, { template: tpl });
      return;
    }

    if (path.match(/^\/api\/team-templates\/[^/]+\/files$/) && req.method === 'GET') {
      const id = path.split('/')[3]!;
      const tpl = this.teamTemplateRegistry.get(id);
      if (!tpl) {
        this.json(res, 404, { error: 'Team template not found' });
        return;
      }
      const { existsSync: ex, readFileSync: rf, readdirSync: rd } = await import('node:fs');
      const envTemplates = process.env['MARKUS_TEMPLATES_DIR'];
      const rolesDir = envTemplates ? resolve(envTemplates, 'roles') : resolve(process.cwd(), 'templates', 'roles');
      const rolesCandidates = [rolesDir];
      if (!envTemplates) {
        try {
          const thisFile = (await import('node:url')).fileURLToPath(import.meta.url);
          const thisDir = (await import('node:path')).dirname(thisFile);
          rolesCandidates.unshift(resolve(thisDir, '..', 'templates', 'roles'));
          rolesCandidates.push(resolve(thisDir, '..', '..', '..', '..', 'templates', 'roles'));
        } catch { /* skip */ }
      }
      const rolesRoot = rolesCandidates.find(d => ex(d)) ?? rolesDir;
      const files: Record<string, string> = {};
      for (const [idx, member] of tpl.members.entries()) {
        const roleName = member.roleName;
        if (!roleName) continue;
        const memberSlug = kebab(member.name ?? roleName, 'member-' + idx);
        const roleDir = resolve(rolesRoot, roleName);
        if (!ex(roleDir)) continue;
        try {
          for (const entry of rd(roleDir, { withFileTypes: true })) {
            if (entry.isFile() && !entry.name.endsWith('.json')) {
              try { files[`members/${memberSlug}/${entry.name}`] = rf(resolve(roleDir, entry.name), 'utf-8'); } catch { /* skip */ }
            }
          }
        } catch { /* skip */ }
      }
      this.json(res, 200, { files });
      return;
    }

    if (path.startsWith('/api/team-templates/') && req.method === 'GET') {
      const id = path.split('/')[3]!;
      const tpl = this.teamTemplateRegistry.get(id);
      if (!tpl) {
        this.json(res, 404, { error: 'Team template not found' });
        return;
      }
      this.json(res, 200, { template: tpl });
      return;
    }

    if (path.startsWith('/api/team-templates/') && req.method === 'DELETE') {
      const id = path.split('/')[3]!;
      this.teamTemplateRegistry.unregister(id);
      this.json(res, 200, { deleted: true });
      return;
    }

    // System: open a directory in the native file manager
    if (path === '/api/system/open-path' && req.method === 'POST') {
      try {
        const body = await this.readBody(req);
        const dirPath = body['path'] as string;
        if (!dirPath || !existsSync(dirPath)) {
          this.json(res, 400, { error: 'Invalid or non-existent path' });
          return;
        }
        const { spawn: spawnChild } = await import('node:child_process');
        const plat = process.platform;
        if (plat === 'darwin') {
          spawnChild('open', [dirPath], { detached: true, stdio: 'ignore' }).unref();
        } else if (plat === 'win32') {
          spawnChild('explorer', [dirPath], { detached: true, stdio: 'ignore', shell: true }).unref();
        } else {
          spawnChild('xdg-open', [dirPath], { detached: true, stdio: 'ignore' }).unref();
        }
        this.json(res, 200, { ok: true });
      } catch {
        this.json(res, 500, { error: 'Failed to open path' });
      }
      return;
    }

    // 系统文件夹选择器：web/浏览器端没有原生对话框，唤起操作系统能力
    // （macOS osascript「选择文件夹」/ Windows PowerShell FolderBrowserDialog），
    // 返回选中目录绝对路径。桌面端 Electron 走 preload 的 selectDirectory，不经此路由。
    if (path === '/api/system/pick-directory' && req.method === 'POST') {
      const { spawn: spawnChild } = await import('node:child_process');
      const run = (cmd: string, args: string[]): Promise<{ code: number; out: string }> =>
        new Promise(resolve => {
          const child = spawnChild(cmd, args);
          let out = '';
          let settled = false;
          const done = (code: number) => {
            if (settled) return;
            settled = true;
            resolve({ code, out: out.trim() });
          };
          child.stdout?.on('data', d => { out += String(d); });
          child.stderr?.on('data', d => { out += String(d); });
          child.on('error', () => done(-1));
          child.on('close', code => done(code ?? -1));
          // 用户取消/窗口关闭时对话框可能不退出 → 120s 兜底 kill，避免请求悬挂。
          setTimeout(() => { if (!settled) { try { child.kill(); } catch { /* ignore */ } done(-2); } }, 120_000).unref?.();
        });
      try {
        const body = await this.readBody(req);
        const title = typeof body['title'] === 'string' ? body['title'] : '';
        const plat = process.platform;
        if (plat === 'darwin') {
          const script = title
            ? `choose folder with prompt ${JSON.stringify(title)}`
            : 'choose folder';
          const r = await run('osascript', ['-e', script]);
          const m = r.out.match(/alias "([^"]+)"/);
          if (m) { this.json(res, 200, { ok: true, path: m[1] }); return; }
          this.json(res, 200, { ok: false, cancelled: r.code === 0 });
          return;
        }
        if (plat === 'win32') {
          const ps = [
            'Add-Type -AssemblyName System.Windows.Forms',
            '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
            title ? `$d.Description = '${title.replace(/'/g, "''")}'` : '',
            '$d.ShowNewFolderButton = $false',
            'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
          ].filter(Boolean).join('; ');
          const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps]);
          if (r.code === 0 && r.out) { this.json(res, 200, { ok: true, path: r.out.split(/\r?\n/)[0].trim() }); return; }
          this.json(res, 200, { ok: false, cancelled: r.code === 0 });
          return;
        }
        this.json(res, 200, { ok: false, unsupported: true });
      } catch {
        this.json(res, 500, { error: 'Failed to pick directory' });
      }
      return;
    }

    // Health
    if (path === '/api/health') {
      const health: Record<string, unknown> = {
        status: 'ok',
        version: APP_VERSION,
        agents: this.orgService.getAgentManager().listAgents().length,
        // Where the listener actually is + whether other machines can reach it.
        // The web UI shows a first-run notice off these two.
        bindHost: this.getBoundHost(),
        lanExposed: this.isLANExposed(),
      };
      // Non-blocking update check — cached, so normally instant after first call
      try {
        const update = await checkForUpdate();
        if (update.updateAvailable) {
          health.latestVersion = update.latestVersion;
          health.updateAvailable = true;
        }
      } catch { /* never fail health check for this */ }
      this.json(res, 200, health);
      return;
    }

    // 成本 / 回合口径（T2）：唯一口径 + 自带定义说明。
    // 为什么不是散在各面板自己算：见 metrics-service.ts 头部与 docs/architecture/mailbox-system.md §「一个回合」。
    if (path === '/api/metrics/cost' && req.method === 'GET') {
      try {
        const url = new URL(req.url ?? '', 'http://localhost');
        const rawDays = url.searchParams.get('days');
        const days = rawDays === null ? 7 : Number(rawDays);
        if (!Number.isFinite(days) || days <= 0) {
          this.json(res, 400, { error: 'days must be a positive number' });
          return;
        }
        const report = new MetricsService(this.storage ?? {}).costReport({ days });
        this.json(res, 200, report);
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    // Evolution metrics (LEARNING-LOOP §6 / C-metrics-api)
    if (path === '/api/evolution/metrics' && req.method === 'GET') {
      try {
        const raw = this.taskService?.listTasks?.({ limit: 500 } as never) ?? [];
        const list: Array<{
          status?: string;
          executionRound?: number;
          activatedSkills?: string[];
          distilled?: boolean;
        }> = Array.isArray(raw) ? raw : ((raw as { tasks?: typeof list }).tasks ?? []);
        const completed = list.filter((t) => t.status === 'completed');
        const reviewed = list.filter((t) => t.status === 'completed' || t.status === 'review');
        const firstPass = completed.filter((t) => (t.executionRound ?? 1) <= 1);
        const withSkill = completed.filter((t) =>
          Array.isArray(t.activatedSkills) && t.activatedSkills.length > 0);
        const distilled = completed.filter((t) => t.distilled);
        const c = completed.length;
        const r = reviewed.length;
        this.json(res, 200, {
          metrics: {
            skillReuseRate: c > 0 ? withSkill.length / c : 0,
            firstPassRate: r > 0 ? firstPass.length / r : 0,
            distillRate: c > 0 ? distilled.length / c : 0,
            tasksCompleted: c,
            tasksWithSkill: withSkill.length,
            tasksReviewed: r,
            tasksFirstPass: firstPass.length,
            tasksDistilled: distilled.length,
          },
        });
      } catch (err) {
        this.json(res, 200, {
          metrics: {
            skillReuseRate: 0,
            firstPassRate: 0,
            distillRate: 0,
            note: `metrics unavailable: ${String(err).slice(0, 120)}`,
          },
        });
      }
      return;
    }

    // ── Governance: System Controls ──────────────────────────────────────────

    if (path === '/api/system/emergency-stop' && req.method === 'POST') {
      const authUser = await this.getAuthUser(req);
      const am = this.orgService.getAgentManager();
      await am.emergencyStop();
      this.auditService?.record({
        orgId: 'system',
        type: 'system_emergency_stop',
        action: 'emergency_stop',
        userId: authUser?.userId,
        success: true,
      });
      this.json(res, 200, { status: 'stopped', message: 'EMERGENCY STOP — all agents terminated' });
      return;
    }

    if (path === '/api/system/status' && req.method === 'GET') {
      const am = this.orgService.getAgentManager();
      this.json(res, 200, {
        emergencyMode: am.isEmergencyMode(),
      });
      return;
    }

    if (path === '/api/browser/tab-ownership' && req.method === 'GET') {
      const am = this.orgService.getAgentManager();
      this.json(res, 200, { ownership: am.getBrowserTabOwnership() });
      return;
    }
    if (path === '/api/terminal/session-ownership' && req.method === 'GET') {
      const am = this.orgService.getAgentManager() as {
        getTerminalSessionOwnership?: () => Array<{ terminalId: string; agentId: string; agentName: string }>;
      };
      this.json(res, 200, { ownership: am.getTerminalSessionOwnership?.() ?? [] });
      return;
    }

    if (path === '/api/system/info' && req.method === 'GET') {
      // 只回部署常量（数据目录路径），**不**触发 org 级目录扫描。
      // 只想要这个路径的调用方用它——不为了拿一个常量付一次全目录遍历的代价。
      this.json(res, 200, { dataDir: markusHome() });
      return;
    }

    if (path === '/api/system/storage' && req.method === 'GET') {
      try {
        const dataDir = join(homedir(), '.markus');
        const result = await this.collectStorageInfo(dataDir);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 500, { error: `Storage scan failed: ${String(err)}` });
      }
      return;
    }

    if (path === '/api/system/storage/orphans' && req.method === 'GET') {
      try {
        const result = await this.detectOrphans();
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 500, { error: `Orphan detection failed: ${String(err)}` });
      }
      return;
    }

    if (path === '/api/system/storage/orphans' && req.method === 'DELETE') {
      try {
        const body = await this.readBody(req);
        const ids = Array.isArray(body?.ids) ? body.ids as string[] : undefined;
        const result = await this.purgeOrphans(ids);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 500, { error: `Orphan cleanup failed: ${String(err)}` });
      }
      return;
    }

    // ── Governance: Announcements ─────────────────────────────────────────

    if (path === '/api/system/announcements' && req.method === 'POST') {
      const body = await this.readBody(req);
      const authUser = await this.getAuthUser(req);
      const am = this.orgService.getAgentManager();
      const announcement = {
        id: generateId('ann'),
        type: (body['type'] as string) ?? 'info',
        title: body['title'] as string,
        content: body['content'] as string,
        priority: (body['priority'] as string) ?? 'normal',
        createdBy: (body['createdBy'] as string) ?? 'human',
        createdAt: new Date().toISOString(),
        expiresAt: body['expiresAt'] as string | undefined,
        targetScope: (body['targetScope'] as string) ?? 'all',
        targetIds: body['targetIds'] as string[] | undefined,
        acknowledged: [],
      };
      am.broadcastAnnouncement(announcement as any);
      this.auditService?.record({
        orgId: 'system',
        type: 'announcement_broadcast',
        action: 'broadcast',
        detail: announcement.title,
        userId: authUser?.userId,
        success: true,
      });
      this.json(res, 201, { announcement });
      return;
    }

    if (path === '/api/system/announcements' && req.method === 'GET') {
      const am = this.orgService.getAgentManager();
      this.json(res, 200, { announcements: am.getActiveAnnouncements() });
      return;
    }

    // ── File existence batch check ──────────────────────────────────────────

    if (path === '/api/files/check' && req.method === 'POST') {
      const body = await this.readBody(req);
      const paths = body?.paths as string[] | undefined;
      if (!Array.isArray(paths) || paths.length === 0) {
        this.json(res, 400, { error: 'Missing "paths" array in request body' });
        return;
      }

      try {
        const { resolve, extname } = await import('node:path');
        const { existsSync, statSync } = await import('node:fs');
        const { homedir } = await import('node:os');
        const home = homedir();

        const results: Record<string, { exists: boolean; isFile: boolean; type: string }> = {};
        const mdExts = ['.md', '.markdown'];
        const htmlExts = ['.html', '.htm'];
        const jsonExts = ['.json'];
        const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'];
        const audioExts = ['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.wma', '.opus'];
        const videoExts = ['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v'];
        const binaryExts = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip', '.tar', '.gz', '.rar', '.7z'];

        for (const p of paths.slice(0, 50)) {
          try {
            const expanded = p.startsWith('~/') ? resolve(home, p.slice(2)) : p === '~' ? home : p;
            const resolved = resolve(expanded);
            if (!existsSync(resolved)) {
              results[p] = { exists: false, isFile: false, type: 'unknown' };
              continue;
            }
            const stat = statSync(resolved);
            const isFile = stat.isFile();
            const ext = extname(resolved).toLowerCase();
            let type = 'text';
            if (mdExts.includes(ext)) type = 'markdown';
            else if (htmlExts.includes(ext)) type = 'html';
            else if (jsonExts.includes(ext)) type = 'json';
            else if (imageExts.includes(ext)) type = 'image';
            else if (audioExts.includes(ext)) type = 'audio';
            else if (videoExts.includes(ext)) type = 'video';
            else if (binaryExts.includes(ext)) type = 'binary';
            else if (!isFile) type = 'directory';
            results[p] = { exists: true, isFile, type };
          } catch {
            results[p] = { exists: false, isFile: false, type: 'unknown' };
          }
        }

        this.json(res, 200, { results });
      } catch (err) {
        this.json(res, 500, { error: `Failed to check files: ${String(err)}` });
      }
      return;
    }

    // ── File preview ──────────────────────────────────────────────────────

    // GET /api/files/stat?path=... — cheap metadata probe for the right-panel
    // auto-refresh loop (mtime/size only; never reads the file body).
    if (path === '/api/files/stat' && req.method === 'GET') {
      const filePath = url.searchParams.get('path');
      if (!filePath) {
        this.json(res, 400, { error: 'Missing "path" query parameter' });
        return;
      }

      try {
        const { resolve } = await import('node:path');
        const { existsSync, statSync } = await import('node:fs');
        const { homedir } = await import('node:os');
        const home = homedir();
        const expanded = filePath.startsWith('~/') ? resolve(home, filePath.slice(2)) : filePath === '~' ? home : filePath;
        const resolved = resolve(expanded);

        if (!existsSync(resolved)) {
          this.json(res, 200, { exists: false, path: resolved });
          return;
        }
        const stat = statSync(resolved);
        this.json(res, 200, {
          exists: true,
          path: resolved,
          isFile: stat.isFile(),
          isDirectory: stat.isDirectory(),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch (err) {
        this.json(res, 500, { error: `Failed to stat file: ${String(err)}` });
      }
      return;
    }

    if (path === '/api/files/preview' && req.method === 'GET') {
      const filePath = url.searchParams.get('path');
      if (!filePath) {
        this.json(res, 400, { error: 'Missing "path" query parameter' });
        return;
      }

      try {
        const { resolve, extname } = await import('node:path');
        const { readFileSync, existsSync, statSync } = await import('node:fs');
        const { homedir } = await import('node:os');
        const home = homedir();
        const expanded = filePath.startsWith('~/') ? resolve(home, filePath.slice(2)) : filePath === '~' ? home : filePath;
        const resolved = resolve(expanded);

        if (!existsSync(resolved)) {
          this.json(res, 404, { error: 'File not found' });
          return;
        }

        const stat = statSync(resolved);
        if (stat.isDirectory()) {
          const { readdirSync } = await import('node:fs');
          const { join, extname: extDir } = await import('node:path');
          const entries = readdirSync(resolved, { withFileTypes: true })
            .filter(e => !e.name.startsWith('.'))
            .map(e => {
              const full = join(resolved, e.name);
              const isDir = e.isDirectory();
              let size: number | undefined;
              try { if (!isDir) size = statSync(full).size; } catch { /* skip */ }
              return { name: e.name, path: full, isDirectory: isDir, size, ext: isDir ? '' : extDir(e.name).toLowerCase() };
            })
            .sort((a, b) => {
              if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
              return a.name.localeCompare(b.name);
            });
          this.json(res, 200, { type: 'directory', name: resolved.split('/').pop(), path: resolved, entries });
          return;
        }
        if (!stat.isFile()) {
          this.json(res, 400, { error: 'Path is not a file' });
          return;
        }

        const ext = extname(resolved).toLowerCase();
        const name = resolved.split('/').pop() || 'file';
        // Browser-previewable still images — served via stream (not base64) so large
        // generated assets (webp/png) are not rejected by the inline size cap.
        const imageExts = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']);
        const audioExts = new Set(['.mp3', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.wma', '.opus']);
        const videoExts = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v']);
        const binaryExts = new Set([
          '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
          '.zip', '.tar', '.gz', '.rar', '.7z', '.bz2',
          '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm',
          '.woff', '.woff2', '.ttf', '.otf', '.eot',
        ]);
        const imageMime: Record<string, string> = {
          '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
          '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
          '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
        };
        const audioMime: Record<string, string> = {
          '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
          '.flac': 'audio/flac', '.aac': 'audio/aac', '.m4a': 'audio/mp4',
          '.wma': 'audio/x-ms-wma', '.opus': 'audio/opus',
        };
        const videoMime: Record<string, string> = {
          '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
          '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.m4v': 'video/mp4',
        };

        if (imageExts.has(ext)) {
          this.json(res, 200, {
            type: 'image', name, path: resolved, size: stat.size,
            mimeType: imageMime[ext] ?? 'application/octet-stream',
            streamUrl: `/api/files/stream?path=${encodeURIComponent(resolved)}`,
          });
          return;
        }
        if (audioExts.has(ext)) {
          this.json(res, 200, {
            type: 'audio', name, path: resolved, size: stat.size,
            mimeType: audioMime[ext] ?? 'audio/mpeg',
            streamUrl: `/api/files/stream?path=${encodeURIComponent(resolved)}`,
          });
          return;
        }
        if (videoExts.has(ext)) {
          this.json(res, 200, {
            type: 'video', name, path: resolved, size: stat.size,
            mimeType: videoMime[ext] ?? 'video/mp4',
            streamUrl: `/api/files/stream?path=${encodeURIComponent(resolved)}`,
          });
          return;
        }
        // Office preview (docx/xlsx/pdf/pptx) — return type:'office' so the
        // frontend can render inline (docx-preview / SheetJS / pdf.js). Old
        // formats (.doc/.xls/.ppt) also map here; frontend falls back to
        // download / system-open when no inline renderer is available.
        const officeExts = new Set(['.pdf', '.docx', '.doc', '.xls', '.xlsx', '.ppt', '.pptx']);
        if (officeExts.has(ext)) {
          this.json(res, 200, {
            type: 'office', name, path: resolved, size: stat.size,
            extension: ext, format: ext.replace('.', ''),
            streamUrl: `/api/files/stream?path=${encodeURIComponent(resolved)}`,
          });
          return;
        }
        if (binaryExts.has(ext)) {
          this.json(res, 200, {
            type: 'binary', name, path: resolved, size: stat.size,
            mimeType: 'application/octet-stream', extension: ext,
          });
          return;
        }

        const maxSize = 2 * 1024 * 1024; // 2MB limit for inlined text previews
        if (stat.size > maxSize) {
          this.json(res, 413, { error: 'File too large for preview', size: stat.size, maxSize });
          return;
        }

        // Sniff binary content (null bytes) so arbitrary agent-produced extensions
        // don't get decoded as UTF-8 garbage in the UI.
        const head = readFileSync(resolved).subarray(0, Math.min(8192, stat.size));
        if (head.includes(0)) {
          this.json(res, 200, {
            type: 'binary', name, path: resolved, size: stat.size,
            mimeType: 'application/octet-stream', extension: ext || '',
          });
          return;
        }

        const content = head.length === stat.size
          ? head.toString('utf-8')
          : readFileSync(resolved, 'utf-8');
        const mdExts = ['.md', '.markdown'];
        const htmlExts = ['.html', '.htm'];
        const jsonExts = ['.json'];
        const csvExts = ['.csv', '.tsv'];
        let fileType = 'text';
        if (mdExts.includes(ext)) fileType = 'markdown';
        else if (htmlExts.includes(ext)) fileType = 'html';
        else if (jsonExts.includes(ext)) fileType = 'json';
        else if (csvExts.includes(ext)) fileType = 'csv';
        this.json(res, 200, {
          type: fileType,
          name,
          content,
        });
      } catch (err) {
        this.json(res, 500, { error: `Failed to read file: ${String(err)}` });
      }
      return;
    }

    // GET /api/files/stream?path=... — stream audio/video with HTTP Range support
    if (path === '/api/files/stream' && req.method === 'GET') {
      const filePath = url.searchParams.get('path');
      if (!filePath) {
        this.json(res, 400, { error: 'Missing "path" query parameter' });
        return;
      }
      try {
        const { resolve, extname } = await import('node:path');
        const { existsSync, statSync, createReadStream } = await import('node:fs');
        const { homedir } = await import('node:os');
        const home = homedir();
        const expanded = filePath.startsWith('~/') ? resolve(home, filePath.slice(2)) : filePath === '~' ? home : filePath;
        const resolved = resolve(expanded);
        if (!existsSync(resolved) || !statSync(resolved).isFile()) {
          this.json(res, 404, { error: 'File not found' });
          return;
        }
        const ext = extname(resolved).toLowerCase();
        const mimeMap: Record<string, string> = {
          '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
          '.flac': 'audio/flac', '.aac': 'audio/aac', '.m4a': 'audio/mp4',
          '.wma': 'audio/x-ms-wma', '.opus': 'audio/opus',
          '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
          '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.m4v': 'video/mp4',
          '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
          '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
          '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
        };
        const mime = mimeMap[ext] ?? 'application/octet-stream';
        const size = statSync(resolved).size;
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          if (!m) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            res.end();
            return;
          }
          const start = m[1] ? parseInt(m[1], 10) : 0;
          const end = m[2] ? parseInt(m[2], 10) : size - 1;
          if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            res.end();
            return;
          }
          const clampedEnd = Math.min(end, size - 1);
          const chunkSize = clampedEnd - start + 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${clampedEnd}/${size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': mime,
            'Cache-Control': 'private, max-age=300',
          });
          createReadStream(resolved, { start, end: clampedEnd }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, max-age=300',
        });
        createReadStream(resolved).pipe(res);
      } catch (err) {
        this.json(res, 500, { error: `Failed to stream file: ${String(err)}` });
      }
      return;
    }

    // GET /api/files/image?path=... — serve local image as raw binary (for markdown rendering)
    if (path === '/api/files/image' && req.method === 'GET') {
      const filePath = url.searchParams.get('path');
      if (!filePath) {
        this.json(res, 400, { error: 'Missing "path" query parameter' });
        return;
      }
      try {
        const { resolve, extname } = await import('node:path');
        const { readFileSync, existsSync, statSync } = await import('node:fs');
        const { homedir } = await import('node:os');
        const home = homedir();
        const expanded = filePath.startsWith('~/') ? resolve(home, filePath.slice(2)) : filePath === '~' ? home : filePath;
        const resolved = resolve(expanded);

        if (!existsSync(resolved) || !statSync(resolved).isFile()) {
          this.json(res, 404, { error: 'Image not found' });
          return;
        }
        const maxSize = 10 * 1024 * 1024;
        if (statSync(resolved).size > maxSize) {
          this.json(res, 413, { error: 'Image too large' });
          return;
        }
        const ext = extname(resolved).toLowerCase();
        const mimeMap: Record<string, string> = {
          '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
          '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
          '.bmp': 'image/bmp', '.ico': 'image/x-icon',
        };
        const mime = mimeMap[ext];
        if (!mime) {
          this.json(res, 400, { error: 'Not an image file' });
          return;
        }
        const data = readFileSync(resolved);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': data.length,
          'Cache-Control': 'private, max-age=300',
        });
        res.end(data);
      } catch (err) {
        this.json(res, 500, { error: `Failed to read image: ${String(err)}` });
      }
      return;
    }

    if (path === '/api/files/reveal' && req.method === 'POST') {
      const body = await this.readBody(req);
      const filePath = body?.path as string | undefined;
      if (!filePath) {
        this.json(res, 400, { error: 'Missing "path" in request body' });
        return;
      }

      try {
        const { resolve, dirname } = await import('node:path');
        const { existsSync, statSync } = await import('node:fs');
        const { exec } = await import('node:child_process');
        const { homedir } = await import('node:os');
        const home = homedir();
        const expanded = filePath.startsWith('~/') ? resolve(home, filePath.slice(2)) : filePath === '~' ? home : filePath;
        const resolved = resolve(expanded);

        if (!existsSync(resolved)) {
          this.json(res, 404, { error: 'Path not found' });
          return;
        }

        const isDir = statSync(resolved).isDirectory();
        const platform = process.platform;

        let cmd: string;
        if (platform === 'darwin') {
          cmd = isDir ? `open "${resolved}"` : `open -R "${resolved}"`;
        } else if (platform === 'win32') {
          cmd = isDir ? `explorer "${resolved}"` : `explorer /select,"${resolved}"`;
        } else {
          cmd = `xdg-open "${isDir ? resolved : dirname(resolved)}"`;
        }

        exec(cmd, (err) => {
          if (err) {
            log.warn('Failed to reveal file in system browser', { path: resolved, error: String(err) });
          }
        });

        this.json(res, 200, { ok: true, path: resolved });
      } catch (err) {
        this.json(res, 500, { error: `Failed to reveal file: ${String(err)}` });
      }
      return;
    }

    // POST /api/files/write — write content to a local file (for in-place editing)
    if (path === '/api/files/write' && req.method === 'POST') {
      const writeUser = await this.requireAuth(req, res);
      if (!writeUser) return;
      if (writeUser.role !== 'owner' && writeUser.role !== 'admin') {
        this.json(res, 403, { error: 'Owner or admin role required' });
        return;
      }
      const body = await this.readBody(req);
      const filePath = body?.path as string | undefined;
      const content = body?.content as string | undefined;
      if (!filePath || content === undefined) {
        this.json(res, 400, { error: 'Missing "path" or "content" in request body' });
        return;
      }

      try {
        const { resolve } = await import('node:path');
        const { existsSync } = await import('node:fs');
        const { homedir } = await import('node:os');
        const home = homedir();
        const expanded = filePath.startsWith('~/') ? resolve(home, filePath.slice(2)) : filePath === '~' ? home : filePath;
        const resolved = resolve(expanded);

        if (!existsSync(resolved)) {
          this.json(res, 404, { error: 'File not found' });
          return;
        }

        writeFileSync(resolved, content, 'utf-8');
        this.json(res, 200, { ok: true, path: resolved });
      } catch (err) {
        this.json(res, 500, { error: `Failed to write file: ${String(err)}` });
      }
      return;
    }

    // ── Requirements ─────────────────────────────────────────────────────

    if (path === '/api/requirements' && req.method === 'GET') {
      const orgId = url.searchParams.get('orgId') ?? 'default';
      const status = url.searchParams.get('status') ?? undefined;
      const source = url.searchParams.get('source') ?? undefined;
      const projectId = url.searchParams.get('projectId') ?? undefined;
      const milestoneId = url.searchParams.get('milestoneId') ?? undefined;
      // titles/counts don't ship the whole corpus. `limit`/`offset` bound the page.
      const lean = url.searchParams.get('lean') === '1';
      const limitParam = url.searchParams.get('limit');
      const offsetParam = url.searchParams.get('offset');
      const limit = limitParam ? Math.max(parseInt(limitParam, 10) || 0, 0) : 0;
      const offset = offsetParam ? Math.max(parseInt(offsetParam, 10) || 0, 0) : 0;
      if (!this.requirementService) {
        this.json(res, 200, { requirements: [] });
        return;
      }
      let requirements = this.requirementService.listRequirements({
        orgId,
        status: status as any,
        source: source as any,
        projectId,
        milestoneId,
      });
      const total = requirements.length;
      if (offset > 0) requirements = requirements.slice(offset);
      if (limit > 0) requirements = requirements.slice(0, limit);
      if (lean) {
        requirements = requirements.map(r => {
          const { description: _description, ...rest } = r;
          return rest as typeof r;
        });
      }
      this.json(res, 200, { requirements, total });
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+$/) && req.method === 'GET') {
      const reqId = path.split('/')[3]!;
      const requirement = this.requirementService?.getRequirement(reqId);
      if (!requirement) {
        this.json(res, 404, { error: 'Requirement not found' });
        return;
      }
      this.json(res, 200, { requirement });
      return;
    }

    if (path === '/api/requirements' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const body = await this.readBody(req);
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      const title = (body['title'] as string | undefined)?.trim();
      const description = (body['description'] as string | undefined)?.trim();
      const projectId = body['projectId'] as string | undefined;
      if (!title) { this.json(res, 400, { error: 'Title is required' }); return; }
      if (!description) { this.json(res, 400, { error: 'Description is required' }); return; }
      if (!projectId) { this.json(res, 400, { error: 'Project is required' }); return; }
      if (!authUser?.userId) { this.json(res, 400, { error: 'Creator identity is required' }); return; }
      const tagsCheck = checkTagsInput(body['tags']);
      if (!tagsCheck.ok) { this.json(res, 400, { error: tagsCheck.error }); return; }
      try {
        const requirement = this.requirementService.createRequirement({
          orgId: (body['orgId'] as string) ?? 'default',
          title,
          description,
          priority: body['priority'] as TaskPriority | undefined,
          projectId,
          milestoneId: body['milestoneId'] as string | undefined,
          source: 'user',
          createdBy: authUser.userId,
          tags: tagsCheck.tags,
          // D2：判据必填；受理人可选（缺省解析为组织 manager，且不得等于创建者）。
          completionCriteria: body['completionCriteria'] as string | undefined,
          acceptor: body['acceptor'] as string | undefined,
        });
        this.json(res, 201, { requirement });
      } catch (e) {
        this.json(res, 400, { error: String(e).replace('Error: ', '') });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+$/) && req.method === 'PUT') {
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      const body = await this.readBody(req);
      const tagsCheck = checkTagsInput(body['tags']);
      if (!tagsCheck.ok) { this.json(res, 400, { error: tagsCheck.error }); return; }
      // A missing requirement is 404; a REJECTED write (e.g. a milestone of another project) is a
      // client error and must read as 400. Reporting both as 404 is what made an invariant
      // rejection look like "that requirement does not exist" during live testing (2026-11-28).
      if (!this.requirementService.getRequirement(reqId)) {
        this.json(res, 404, { error: `Requirement ${reqId} not found` });
        return;
      }
      try {
        const requirement = this.requirementService.updateRequirement(reqId, {
          title: body['title'] as string | undefined,
          description: body['description'] as string | undefined,
          priority: body['priority'] as TaskPriority | undefined,
          tags: tagsCheck.tags,
          projectId: body['projectId'] as string | null | undefined,
          milestoneId: body['milestoneId'] as string | null | undefined,
        });
        this.json(res, 200, { requirement });
      } catch (e) {
        // `String(new Error('x'))` is 'Error: x' — the prefix is a JS artifact, not part of the
        // message the caller should display.
        this.json(res, 400, { error: String(e).replace(/^Error: /, '') });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+\/status$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      const body = await this.readBody(req);
      try {
        // D2：`proposed_completion` 不是需求状态（RequirementStatus 里没有这个值），
        // 它是「提议完成」这个**动作**的名字（与 agent 工具 requirement_update_status 同名）。
        // 在这里映射到 proposeCompletion：它做的事比 `status:'review'` 多一步 —— 给
        // acceptor 投一条带判据与接受/驳回指令的 action_required 信箱，并记录 reason。
        // 若直接 POST status:'review'，需求会静默进 review、受理人毫不知情。
        const requestedStatus = body['status'] as string;
        const bodyReason = typeof body['reason'] === 'string' ? (body['reason'] as string) : undefined;
        const requirement =
          requestedStatus === 'proposed_completion'
            ? this.requirementService.proposeCompletion(
                reqId,
                authUser.userId,
                bodyReason,
              )
            // 所有状态走同一个入口：updateRequirementStatus 先用 FSM 矩阵 + no-op 守卫
            // 校验，再把 `→ cancelled` 委派给唯一写者 cancelRequirement（actor + reason +
            // audit_logs 在那里记一次）。直接跳去 cancelRequirement 会把矩阵守卫拿掉
            // （评审 round 1 打回 #1）。看板拖到 closed 列就是 status='cancelled' 这条路。
            : this.requirementService.updateRequirementStatus(
                reqId,
                requestedStatus as RequirementStatus,
                authUser.userId,
                'human',
                null,
                bodyReason,
              );
        this.json(res, 200, { requirement });
      } catch (e) {
        this.json(res, 400, { error: String(e).replace(/^Error: /, '') });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+\/approve$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      try {
        const requirement = this.requirementService.approveRequirement(
          reqId,
          authUser.userId
        );
        this.auditService?.record({
          orgId: requirement.orgId,
          type: 'requirement_approved',
          action: 'approve_requirement',
          detail: `Requirement "${requirement.title}" approved`,
          userId: authUser?.userId,
          success: true,
          metadata: { requirementId: reqId, projectId: requirement.projectId },
        });
        this.json(res, 200, { requirement });
      } catch (e) {
        this.json(res, 400, { error: String(e) });
      }
      return;
    }

    // POST /api/requirements/:id/tasks/approve-bulk — 批量批准需求下的待批任务。
    // 逐条走 approveTask（唯一写者）；dryRun 供弹窗做真实预检，零副作用。
    if (path.match(/^\/api\/requirements\/[^/]+\/tasks\/approve-bulk$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.taskService) {
        this.json(res, 503, { error: 'Task service not available' });
        return;
      }
      const body = await this.readBody(req);
      const dryRun = body['dryRun'] === true;
      try {
        // 请求体无 runNow：批量批准沿用单条批准 approveTask 的默认计时
        // （标准任务立即开始 / 定时任务等 nextRunAt），不替用户挑「立即运行」。
        const result = this.taskService.approveRequirementTasks(reqId, {
          dryRun,
          actorId: authUser.userId,
        });
        this.json(res, 200, { ...result, dryRun });
      } catch (e) {
        this.json(res, 400, { error: String(e) });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+\/reject$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      const body = await this.readBody(req);
      try {
        const requirement = this.requirementService.rejectRequirement(
          reqId,
          authUser.userId,
          (body['reason'] as string) ?? ''
        );
        this.auditService?.record({
          orgId: requirement.orgId,
          type: 'requirement_rejected',
          action: 'reject_requirement',
          detail: `Requirement "${requirement.title}" rejected`,
          userId: authUser?.userId,
          success: true,
          metadata: { requirementId: reqId, reason: (body['reason'] as string) ?? '' },
        });
        this.json(res, 200, { requirement });
      } catch (e) {
        this.json(res, 400, { error: String(e) });
      }
      return;
    }

    // 需求闸「重新发起审批」入口 — the requirement-side counterpart of the task entry
    // below: a 打回 keeps the requirement `pending` with no live approval, so this
    // is how a proposal gets back into review after revisions.
    if (path.match(/^\/api\/requirements\/[^/]+\/request-approval$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      try {
        const result = this.requirementService.requestRequirementApproval(reqId, authUser.userId);
        this.json(res, 200, result);
      } catch (e) {
        this.json(res, 400, { error: String(e) });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+\/cancel$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      try {
        // 归因不可省：这条端点永远把已认证用户作为 actor 交给唯一写者
        // cancelRequirement —— 之前漏传 actor 被默认成 system（事故 req_971408ba…）。
        // body.reason 可选且向后兼容（现有 web-ui 不带 body）；有就落 reason。
        const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
        const reason = typeof body['reason'] === 'string' ? (body['reason'] as string) : undefined;
        const requirement = this.requirementService.cancelRequirement(
          reqId,
          authUser.userId,
          'human',
          reason,
        );
        this.json(res, 200, { requirement });
      } catch (e) {
        this.json(res, 404, { error: String(e) });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      if (!this.requirementService) {
        this.json(res, 503, { error: 'Requirement service not available' });
        return;
      }
      try {
        const body = await this.readBody(req).catch(() => ({} as Record<string, unknown>));
        const reason = typeof body['reason'] === 'string' ? (body['reason'] as string) : undefined;
        const requirement = this.requirementService.cancelRequirement(
          reqId,
          authUser.userId,
          'human',
          reason,
        );
        this.json(res, 200, { requirement });
      } catch (e) {
        this.json(res, 404, { error: String(e) });
      }
      return;
    }

    // ── Requirement Comments ──────────────────────────────────────────────

    if (path.match(/^\/api\/requirements\/[^/]+\/comments$/) && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const reqId = path.split('/')[3]!;
      try {
        const body = await this.readBody(req);
        const mentions = (body['mentions'] as string[] | undefined) ?? [];
        let resolvedAuthorName = (body['authorName'] as string | undefined);
        if (!resolvedAuthorName && authUser?.userId && this.storage?.userRepo) {
          const userRow = await this.storage.userRepo.findById(authUser.userId);
          resolvedAuthorName = userRow?.name;
        }
        const authorId = (body['authorId'] as string) ?? authUser?.userId ?? 'human';
        const authorName = resolvedAuthorName ?? 'User';
        // Single entry point: DB write + WS broadcast + agent notifications
        const result = await this.taskService.postRequirementComment(
          reqId, authorId, authorName,
          body['content'] as string,
          mentions, undefined,
          { authorType: (body['authorType'] as string) ?? 'human', attachments: body['attachments'] as unknown[] | undefined, replyToId: body['replyTo'] as string | undefined },
        );
        this.json(res, 201, { comment: result.comment, notifiedAgentIds: result.notifiedAgentIds });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/requirements\/[^/]+\/comments$/) && req.method === 'GET') {
      const reqId = path.split('/')[3]!;
      if (!this.storage?.requirementCommentRepo) {
        this.json(res, 200, { comments: [] });
        return;
      }
      try {
        const comments = await this.storage.requirementCommentRepo.getByRequirement(reqId);
        this.json(res, 200, { comments });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    // Requirement status history — list all status transitions for a requirement
    if (path.match(/^\/api\/requirements\/[^/]+\/history$/) && req.method === 'GET') {
      const reqId = path.split('/')[3]!;
      try {
        const history = this.requirementService?.getRequirementStatusHistory(reqId) ?? [];
        this.json(res, 200, { history });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    // ── Governance: Projects ──────────────────────────────────────────────

    if (path === '/api/projects' && req.method === 'GET') {
      const orgId = url.searchParams.get('orgId') ?? undefined;
      this.json(res, 200, { projects: this.projectService?.listProjects(orgId) ?? [] });
      return;
    }

    if (path === '/api/projects' && req.method === 'POST') {
      if (!this.projectService) {
        this.json(res, 503, { error: 'Project service not available' });
        return;
      }
      const body = await this.readBody(req);
      const authUser = await this.getAuthUser(req);
      const project = this.projectService.createProject({
        orgId: (body['orgId'] as string) ?? 'default',
        name: body['name'] as string,
        description: (body['description'] as string) ?? '',
        repositories: body['repositories'] as any,
        teamIds: body['teamIds'] as any,
        governancePolicy: body['governancePolicy'] as any,
        knowledgeBasePaths: body['knowledgeBasePaths'] as string[] | undefined,
        createdBy: authUser?.userId,
      });
      this.auditService?.record({
        orgId: project.orgId,
        type: 'project_created',
        action: 'create_project',
        detail: `Project "${project.name}" created`,
        userId: authUser?.userId,
        success: true,
        metadata: { projectId: project.id },
      });
      this.json(res, 201, { project });
      return;
    }

    if (path.match(/^\/api\/projects\/[^/]+$/) && req.method === 'GET') {
      const projectId = path.split('/')[3]!;
      const project = this.projectService?.getProject(projectId);
      if (!project) {
        this.json(res, 404, { error: 'Project not found' });
        return;
      }
      this.json(res, 200, { project });
      return;
    }

    if (path.match(/^\/api\/projects\/[^/]+$/) && req.method === 'PUT') {
      if (!this.projectService) {
        this.json(res, 503, { error: 'Project service not available' });
        return;
      }
      const projectId = path.split('/')[3]!;
      const body = await this.readBody(req);
      try {
        const project = this.projectService.updateProject(projectId, body as any);
        this.json(res, 200, { project });
      } catch (err) {
        this.json(res, 404, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/projects\/[^/]+$/) && req.method === 'DELETE') {
      if (!this.projectService) {
        this.json(res, 503, { error: 'Project service not available' });
        return;
      }
      const projectId = path.split('/')[3]!;
      this.projectService.deleteProject(projectId);
      this.json(res, 200, { deleted: true });
      return;
    }

    // ── Milestones (里程碑) ──────────────────────────────────────────────
    // A milestone is a project-owned checkpoint grouping requirements. There is no status /
    // counter column anywhere: `progress` in every response is DERIVED by
    // MilestoneService.progressOf (the single definition) — see docs/architecture/work-hierarchy.md.

    if (path === '/api/milestones' && req.method === 'GET') {
      const orgId = url.searchParams.get('orgId') ?? undefined;
      const projectId = url.searchParams.get('projectId') ?? undefined;
      const milestoneId = url.searchParams.get('milestoneId') ?? undefined;
      if (!this.milestoneService) {
        this.json(res, 200, { milestones: [] });
        return;
      }
      const milestones = this.milestoneService.listWithProgress({ orgId, projectId, milestoneId });
      this.json(res, 200, { milestones });
      return;
    }

    if (path === '/api/milestones' && req.method === 'POST') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.milestoneService) {
        this.json(res, 503, { error: 'Milestone service not available' });
        return;
      }
      const body = await this.readBody(req);
      const projectId = body['projectId'] as string | undefined;
      const name = (body['name'] as string | undefined)?.trim();
      if (!projectId) { this.json(res, 400, { error: 'Project is required' }); return; }
      if (!name) { this.json(res, 400, { error: 'Milestone name is required' }); return; }
      try {
        const milestone = this.milestoneService.createMilestone({
          orgId: (body['orgId'] as string) ?? 'default',
          projectId,
          name,
          description: body['description'] as string | undefined,
          dueDate: body['dueDate'] as string | null | undefined,
          createdBy: authUser.userId,
        });
        this.json(res, 201, { milestone });
      } catch (e) {
        this.json(res, 400, { error: String(e).replace('Error: ', '') });
      }
      return;
    }

    if (path.match(/^\/api\/milestones\/[^/]+$/) && req.method === 'GET') {
      const milestoneId = path.split('/')[3]!;
      const milestone = this.milestoneService?.getMilestone(milestoneId);
      if (!milestone) {
        this.json(res, 404, { error: 'Milestone not found' });
        return;
      }
      this.json(res, 200, { milestone: { ...milestone, progress: this.milestoneService!.progressOf(milestoneId) } });
      return;
    }

    if (path.match(/^\/api\/milestones\/[^/]+$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.milestoneService) {
        this.json(res, 503, { error: 'Milestone service not available' });
        return;
      }
      const milestoneId = path.split('/')[3]!;
      const body = await this.readBody(req);
      try {
        const milestone = this.milestoneService.updateMilestone(milestoneId, {
          name: body['name'] as string | undefined,
          description: body['description'] as string | undefined,
          // `dueDate: null` clears the deadline (explicit null is meaningful here).
          dueDate: body['dueDate'] as string | null | undefined,
        }, authUser.userId);
        this.json(res, 200, { milestone });
      } catch (e) {
        this.json(res, 400, { error: String(e).replace('Error: ', '') });
      }
      return;
    }

    if (path.match(/^\/api\/milestones\/[^/]+$/) && req.method === 'DELETE') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      if (!this.milestoneService) {
        this.json(res, 503, { error: 'Milestone service not available' });
        return;
      }
      const milestoneId = path.split('/')[3]!;
      try {
        // Requirements are UNLINKED, never deleted — `detachedRequirements` reports how many.
        const result = this.milestoneService.deleteMilestone(milestoneId, authUser.userId);
        this.json(res, 200, result);
      } catch (e) {
        this.json(res, 404, { error: String(e).replace('Error: ', '') });
      }
      return;
    }

    // POST /api/projects/:id/knowledge/sync — scan knowledge base dirs and
    // upsert source='knowledge' deliverables for the project.
    if (path.match(/^\/api\/projects\/[^/]+\/knowledge\/sync$/) && req.method === 'POST') {
      if (!this.projectService || !this.knowledgeSyncService) {
        this.json(res, 503, { error: 'Knowledge sync service not available' });
        return;
      }
      const projectId = path.split('/')[3]!;
      const project = this.projectService.getProject(projectId);
      if (!project) {
        this.json(res, 404, { error: 'Project not found' });
        return;
      }
      const body = await this.readBody(req);
      const roots = (body['knowledgeRoots'] as string[] | undefined) ?? project.knowledgeBasePaths;
      // 显式传 [] 表示清空该项目的所有知识库文件
      if (roots === undefined || roots === null) {
        if (!project.knowledgeBasePaths || project.knowledgeBasePaths.length === 0) {
          this.json(res, 400, { error: 'No knowledge base paths bound to this project' });
          return;
        }
        // 未传 knowledgeRoots → 使用项目已绑定路径
        const result = await this.knowledgeSyncService.sync(projectId, project.knowledgeBasePaths, {
          ownerId: body['ownerId'] as string | undefined,
        });
        this.json(res, 200, result);
        return;
      }
      // roots === [] 也视为合法——清空文件
      try {
        const result = await this.knowledgeSyncService.sync(projectId, roots, {
          ownerId: body['ownerId'] as string | undefined,
        });
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 500, { error: `Knowledge sync failed: ${String(err)}` });
      }
      return;
    }

    // ── Governance: Task Review ───────────────────────────────────────────

    if (path.match(/^\/api\/tasks\/[^/]+\/accept$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      try {
        const authUser = await this.getAuthUser(req);
        const body = await this.readBody(req);
        const reviewerId = (body['reviewerId'] as string | undefined) ?? authUser?.userId ?? 'human';
        const task = this.taskService.acceptTask(taskId, reviewerId);
        this.json(res, 200, { task });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/tasks\/[^/]+\/revision$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      const authUser = await this.getAuthUser(req);
      const body = await this.readBody(req);
      try {
        const task = await this.taskService.requestRevision(
          taskId,
          (body['reason'] as string) ?? 'Revisions needed',
          authUser?.userId
        );
        this.json(res, 200, { task });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/tasks\/[^/]+\/archive$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      try {
        const task = this.taskService.archiveTask(taskId);
        this.json(res, 200, { task });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // 建卡闸「重新发起审批」入口 — the third segment of the 打回 loop. A 打回 keeps
    // the task `pending` with zero state transition and no live approval; the
    // assignee revises the title / description and calls this to re-open the gate.
    if (path.match(/^\/api\/tasks\/[^/]+\/request-approval$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      const authUser = await this.getAuthUser(req);
      try {
        const result = this.taskService.requestTaskApproval(taskId, authUser?.userId);
        this.json(res, 200, result);
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // ── Governance: Schedule Control ──────────────────────────────────────

    if (path.match(/^\/api\/tasks\/[^/]+\/schedule\/pause$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      try {
        const task = this.taskService.getTask(taskId);
        if (!task) { this.json(res, 404, { error: 'Task not found' }); return; }
        if (task.taskType !== 'scheduled' || !task.scheduleConfig) {
          this.json(res, 400, { error: 'Task is not a scheduled task' }); return;
        }
        await this.taskService.updateScheduleConfig(taskId, { ...task.scheduleConfig, paused: true });
        this.json(res, 200, { task: { ...task, scheduleConfig: { ...task.scheduleConfig, paused: true } } });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/tasks\/[^/]+\/schedule\/resume$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      try {
        const task = this.taskService.getTask(taskId);
        if (!task) { this.json(res, 404, { error: 'Task not found' }); return; }
        if (task.taskType !== 'scheduled' || !task.scheduleConfig) {
          this.json(res, 400, { error: 'Task is not a scheduled task' }); return;
        }
        if (['archived', 'rejected'].includes(task.status)) {
          this.json(res, 400, { error: `Cannot resume schedule for ${task.status} task` }); return;
        }
        const updated = { ...task.scheduleConfig, paused: false };
        await this.taskService.updateScheduleConfig(taskId, updated);
        this.json(res, 200, { task: { ...task, scheduleConfig: updated } });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/tasks\/[^/]+\/schedule\/run-now$/) && req.method === 'POST') {
      const taskId = path.split('/')[3]!;
      try {
        const task = this.taskService.getTask(taskId);
        if (!task) { this.json(res, 404, { error: 'Task not found' }); return; }
        if (task.taskType !== 'scheduled' || !task.scheduleConfig) {
          this.json(res, 400, { error: 'Task is not a scheduled task' }); return;
        }
        if (task.status === 'in_progress') {
          this.json(res, 400, { error: 'Task is already running' }); return;
        }
        if (task.status === 'review') {
          this.json(res, 400, { error: 'Task is awaiting review. Accept or reject before running again.' }); return;
        }
        if (task.status === 'blocked') {
          this.json(res, 400, { error: 'Task is blocked by dependencies' }); return;
        }
        if (task.status === 'pending') {
          this.json(res, 400, { error: 'Task is awaiting approval' }); return;
        }
        if (['rejected', 'archived'].includes(task.status)) {
          this.json(res, 400, { error: `Cannot run task in ${task.status} status` }); return;
        }
        await this.taskService.advanceScheduleConfig(taskId);
        const resettable = ['completed', 'cancelled', 'failed'];
        if (resettable.includes(task.status)) {
          await this.taskService.resetTaskForRerun(taskId);
        } else {
          await this.taskService.runTask(taskId);
        }
        this.json(res, 202, { status: 'running', taskId });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/tasks\/[^/]+\/schedule$/) && req.method === 'PUT') {
      const authUser = await this.requireAuth(req, res);
      if (!authUser) return;
      const taskId = path.split('/')[3]!;
      try {
        const body = await this.readBody(req);
        const task = await this.taskService.updateScheduleFields(taskId, {
          every: body['every'] as string | undefined,
          cron: body['cron'] as string | undefined,
          maxRuns: body['maxRuns'] !== null && body['maxRuns'] !== undefined ? Number(body['maxRuns']) : undefined,
          timezone: body['timezone'] as string | undefined,
        });
        this.json(res, 200, { task });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    // ── Governance: Governance Policy ─────────────────────────────────────

    if (path === '/api/governance/policy' && req.method === 'GET') {
      this.json(res, 200, { policy: this.taskService.getGovernancePolicy() });
      return;
    }

    if (path === '/api/governance/policy' && req.method === 'PUT') {
      const body = await this.readBody(req);
      this.taskService.setGovernancePolicy(body as any);
      this.json(res, 200, { policy: this.taskService.getGovernancePolicy() });
      return;
    }

    // ── Governance: Reports ───────────────────────────────────────────────

    if (path === '/api/reports' && req.method === 'GET') {
      this.json(res, 200, {
        reports:
          this.reportService?.listReports({
            scope: url.searchParams.get('scope') ?? undefined,
            scopeId: url.searchParams.get('scopeId') ?? undefined,
            type: url.searchParams.get('type') ?? undefined,
          }) ?? [],
      });
      return;
    }

    if (path === '/api/reports/generate' && req.method === 'POST') {
      if (!this.reportService) {
        this.json(res, 503, { error: 'Report service not available' });
        return;
      }
      const body = await this.readBody(req);
      const period = (body['period'] as string) ?? (body['type'] as string) ?? 'weekly';
      const scope = (body['scope'] as string) ?? 'org';
      const scopeId = (body['orgId'] as string) ?? (body['scopeId'] as string) ?? 'default';

      const now = new Date();
      let periodStart: Date;
      if (body['periodStart']) {
        periodStart = new Date(body['periodStart'] as string);
      } else {
        switch (period) {
          case 'daily': {
            periodStart = new Date(now);
            periodStart.setHours(0, 0, 0, 0);
            break;
          }
          case 'monthly': {
            periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
            break;
          }
          default: {
            periodStart = new Date(now.getTime() - 7 * 86400000);
            break;
          }
        }
      }
      const periodEnd = body['periodEnd'] ? new Date(body['periodEnd'] as string) : now;

      const report = await this.reportService.generateReport({
        type: period as any,
        scope: scope as any,
        scopeId,
        periodStart,
        periodEnd,
        includePlan: body['includePlan'] as boolean,
      });
      this.json(res, 200, { report });
      return;
    }

    if (path.match(/^\/api\/reports\/[^/]+$/) && req.method === 'GET') {
      const reportId = path.split('/')[3]!;
      const report = this.reportService?.getReport(reportId);
      if (!report) {
        this.json(res, 404, { error: 'Report not found' });
        return;
      }
      this.json(res, 200, { report });
      return;
    }

    if (path.match(/^\/api\/reports\/[^/]+\/plan\/approve$/) && req.method === 'POST') {
      if (!this.reportService) {
        this.json(res, 503, { error: 'Report service not available' });
        return;
      }
      const reportId = path.split('/')[3]!;
      const body = await this.readBody(req);
      try {
        const report = this.reportService.approvePlan(
          reportId,
          (body['userId'] as string) ?? 'human'
        );
        this.json(res, 200, { report });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/reports\/[^/]+\/plan\/reject$/) && req.method === 'POST') {
      if (!this.reportService) {
        this.json(res, 503, { error: 'Report service not available' });
        return;
      }
      const reportId = path.split('/')[3]!;
      const body = await this.readBody(req);
      try {
        const report = this.reportService.rejectPlan(
          reportId,
          (body['userId'] as string) ?? 'human',
          (body['reason'] as string) ?? ''
        );
        this.json(res, 200, { report });
      } catch (err) {
        this.json(res, 400, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/reports\/[^/]+\/feedback$/) && req.method === 'POST') {
      if (!this.reportService) {
        this.json(res, 503, { error: 'Report service not available' });
        return;
      }
      const reportId = path.split('/')[3]!;
      const body = await this.readBody(req);
      const feedback = this.reportService.addFeedback({
        reportId,
        authorId: (body['authorId'] as string) ?? 'human',
        authorName: (body['authorName'] as string) ?? 'Human Manager',
        type: (body['type'] as any) ?? 'comment',
        content: body['content'] as string,
        priority: body['priority'] as any,
        anchor: body['anchor'] as any,
        disclosure: (body['disclosure'] as any) ?? { scope: 'broadcast' },
        saveToKnowledge: body['saveToKnowledge'] as boolean,
        projectId: body['projectId'] as string,
      });
      this.json(res, 201, { feedback });
      return;
    }

    if (path.match(/^\/api\/reports\/[^/]+\/feedback$/) && req.method === 'GET') {
      const reportId = path.split('/')[3]!;
      this.json(res, 200, { feedback: this.reportService?.getFeedback(reportId) ?? [] });
      return;
    }

    // ── Governance: Knowledge (legacy, redirected to /api/deliverables) ────

    if (path === '/api/knowledge/search' && req.method === 'GET') {
      if (!this.deliverableService) { this.json(res, 200, { results: [] }); return; }
      const query = url.searchParams.get('query') ?? undefined;
      const { results } = this.deliverableService.search({ query });
      this.json(res, 200, { results });
      return;
    }

    if (path === '/api/knowledge' && req.method === 'POST') {
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const body = await this.readBody(req);
      try {
        const d = await this.deliverableService.create({
          type: 'file',
          title: body['title'] as string,
          summary: body['content'] as string,
          tags: body['tags'] as string[],
          agentId: body['source'] as string,
        });
        this.json(res, 201, { entry: d });
      } catch (err) {
        this.json(res, 500, { error: String(err) });
      }
      return;
    }

    if (path.match(/^\/api\/knowledge\/[^/]+\/flag-outdated$/) && req.method === 'POST') {
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const knowledgeId = path.split('/')[3]!;
      await this.deliverableService.flagOutdated(knowledgeId);
      this.json(res, 200, { status: 'flagged' });
      return;
    }

    if (path.match(/^\/api\/knowledge\/[^/]+\/verify$/) && req.method === 'POST') {
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const knowledgeId = path.split('/')[3]!;
      await this.deliverableService.update(knowledgeId, { status: 'verified' });
      this.json(res, 200, { status: 'verified' });
      return;
    }

    if (path.match(/^\/api\/knowledge\/[^/]+$/) && req.method === 'DELETE') {
      if (!this.deliverableService) { this.json(res, 503, { error: 'Deliverable service not available' }); return; }
      const knowledgeId = path.split('/')[3]!;
      await this.deliverableService.remove(knowledgeId);
      this.json(res, 200, { status: 'deleted' });
      return;
    }

    // Serve pre-built Web UI static files as SPA fallback
    if (this.webUiDir) {
      const safePath = path.replace(/\.\./g, '').replace(/\/\//g, '/');
      const filePath = join(this.webUiDir, safePath === '/' ? 'index.html' : safePath);
      if (existsSync(filePath) && statSync(filePath).isFile()) {
        this.serveStaticFile(res, filePath, req);
        return;
      }
      // SPA fallback: serve index.html for non-API routes
      const indexPath = join(this.webUiDir, 'index.html');
      if (existsSync(indexPath) && !path.startsWith('/api/')) {
        this.serveStaticFile(res, indexPath, req);
        return;
      }
    }

    // ── 405 Method Not Allowed check ──────────────────────────────────────
    // If the path matches a known API route pattern but with wrong method
    if (path.startsWith('/api/') && req.method) {
      const routeMatch = this.checkMethodAllowed(path, req.method);
      if (routeMatch) {
        res.setHeader('Allow', routeMatch.join(', '));
        this.json(res, 405, { error: 'Method Not Allowed' });
        return;
      }
    }

    this.json(res, 404, { error: 'Not found' });
  }

  /** Build path → allowed methods table (compiled once) */
  static buildRouteTable(): Array<{ test: (path: string) => boolean; methods: string[] }> {
    // Helper: exact path match
    const exact = (p: string, ...methods: string[]) => ({
      test: (path: string) => path === p,
      methods,
    });
    // Helper: regex path match (from raw regex string)
    const regex = (pattern: RegExp, ...methods: string[]) => ({
      test: (path: string) => pattern.test(path),
      methods,
    });
    // Helper: startsWith path match
    const startsWith = (prefix: string, ...methods: string[]) => ({
      test: (path: string) => path.startsWith(prefix),
      methods,
    });

    return [/** Login, returns JWT Cookie */

      // ── Auth ─────────────────────────────────────────────────────────────
      exact('/api/auth/login', 'POST'),
      exact('/api/auth/hub-login', 'POST'),/** Logout */

      exact('/api/auth/logout', 'POST'),/** Get current user info */

      exact('/api/auth/me', 'GET'),/** Change password */

      exact('/api/auth/change-password', 'POST'),/** Complete registration `{ token, password }` */

      exact('/api/auth/setup', 'POST'),/** Validate invite token — returns user info (name, email) */

      exact('/api/auth/invite-info', 'GET'),
      exact('/api/auth/profile', 'PUT'),

      // ── Avatars ──────────────────────────────────────────────────────────
      exact('/api/avatars/upload', 'POST'),
      startsWith('/api/avatars/', 'GET'),

      // ── Uploads ───────────────────────────────────────────────────────────
      exact('/api/uploads', 'POST'),
      startsWith('/api/uploads/', 'GET'),
      // 附件字节（内容寻址）。前端 <img src> 直接命中，需要登录态之外的可访问性。
      startsWith('/api/attachments/', 'GET'),/** List all agents */


      // ── Agents ───────────────────────────────────────────────────────────
      exact('/api/agents', 'GET', 'POST'),
      exact('/api/agents/role-updates', 'GET'),/** List an agent's conversation sessions */

      regex(/^\/api\/agents\/[^/]+\/sessions$/, 'GET', 'POST'),
      regex(/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/stream$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/stream\/status$/, 'GET'),
      regex(/^\/api\/sessions\/[^/]+\/model-override$/, 'PUT'),
      regex(/^\/api\/sessions\/[^/]+\/title$/, 'PATCH'),/** Start agent */

      regex(/^\/api\/agents\/[^/]+\/(start|stop|cancel-processing|daily-report|message|evolve-from-message)$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/evolve-from-message$/, 'POST'),/** Get agent details */

      regex(/^\/api\/agents\/[^/]+$/, 'GET', 'DELETE'),/** Get agent mind state (attention, focus, mailbox, notebook) */

      regex(/^\/api\/agents\/[^/]+\/mind$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/mailbox$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/mailbox\/[^/]+\/drop$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/mailbox\/recover-stale$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/decisions$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/metrics$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/config$/, 'PATCH'),
      regex(/^\/api\/agents\/[^/]+\/memory$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/memory\/sessions\/[^/]+$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/memory\/daily$/, 'PUT'),
      regex(/^\/api\/agents\/[^/]+\/memory\/longterm$/, 'PUT'),
      regex(/^\/api\/agents\/[^/]+\/memory\/notebook$/, 'PUT'),
      regex(/^\/api\/agents\/[^/]+\/files$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/files\/[^/]+$/, 'PUT'),
      regex(/^\/api\/agents\/[^/]+\/system-prompt$/, 'PUT'),
      regex(/^\/api\/agents\/[^/]+\/role-status$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/role-diff$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/role-sync$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/role-smart-sync$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/skills$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/skills\/[^/]+$/, 'DELETE'),
      regex(/^\/api\/agents\/[^/]+\/tools\/[^/]+\/toggle$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/activities$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/recent-activities$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/activity-logs$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/heartbeat$/, 'GET'),
      regex(/^\/api\/agents\/[^/]+\/heartbeat\/trigger$/, 'POST'),
      regex(/^\/api\/agents\/[^/]+\/wakeups\/[^/]+$/, 'DELETE'),/** Dispatch slash command to agent */

      regex(/^\/api\/agents\/[^/]+\/command$/, 'POST'),/** Get session message history */


      // ── Sessions / Channels ──────────────────────────────────────────────
      regex(/^\/api\/sessions\/[^/]+\/messages$/, 'GET'),
      regex(/^\/api\/sessions\/[^/]+\/messages\/[^/]+$/, 'GET'),
      regex(/^\/api\/sessions\/[^/]+$/, 'DELETE'),/** Get channel history */

      regex(/^\/api\/channels\/[^/]+\/messages$/, 'GET', 'POST'),/** List group chats for current user */


      // ── Group Chats ──────────────────────────────────────────────────────
      exact('/api/group-chats', 'GET', 'POST'),/** Get group chat details (includes members) */

      regex(/^\/api\/group-chats\/[^/]+$/, 'GET', 'PATCH', 'DELETE'),/** Add member `{ userId, userType, userName }` */

      regex(/^\/api\/group-chats\/[^/]+\/members$/, 'POST'),/** Remove member */

      regex(/^\/api\/group-chats\/[^/]+\/members\/[^/]+$/, 'DELETE'),/** List teams */


      // ── Teams ────────────────────────────────────────────────────────────
      exact('/api/teams', 'GET', 'POST'),/** Update team */

      regex(/^\/api\/teams\/[^/]+$/, 'PATCH', 'DELETE'),
      regex(/^\/api\/teams\/[^/]+\/members$/, 'POST'),
      regex(/^\/api\/teams\/[^/]+\/members\/[^/]+$/, 'DELETE'),
      regex(/^\/api\/teams\/[^/]+\/(start|stop|pause|resume)$/, 'POST'),
      regex(/^\/api\/teams\/[^/]+\/status$/, 'GET'),
      regex(/^\/api\/teams\/[^/]+\/files$/, 'GET'),
      regex(/^\/api\/teams\/[^/]+\/files\/[^/]+$/, 'GET', 'PUT'),
      regex(/^\/api\/teams\/[^/]+\/export$/, 'GET'),/** List available role templates */


      // ── Roles ────────────────────────────────────────────────────────────
      exact('/api/roles', 'GET'),/** List available role templates */

      startsWith('/api/roles/', 'GET'),/** List tasks (supports `?status=`, `?assignedAgentId=` filters) */


      // ── Tasks ───────────────────────────────────────────────────────────
      exact('/api/tasks', 'GET', 'POST'),
      exact('/api/tasks/scheduled', 'GET'),
      exact('/api/tasks/deliverables', 'GET'),
      exact('/api/tasks/dashboard', 'GET'),/** Get Kanban board data */

      exact('/api/taskboard', 'GET'),
      exact('/api/taskboard/summary', 'GET'),
      exact('/api/ops/dashboard', 'GET'),/** Update task (status, assignedAgentId, or task fields) */

      regex(/^\/api\/tasks\/[^/]+$/, 'GET'),/** Update task (status, assignedAgentId, or task fields) */

      regex(/^\/api\/tasks\/[^/]+$/, 'PUT', 'DELETE'),/** Approve a pending task */

      regex(/^\/api\/tasks\/[^/]+\/approve$/, 'POST'),/** Reject a pending task */

      regex(/^\/api\/tasks\/[^/]+\/reject$/, 'POST'),/** Cancel a task (body: `{ cascade?: boolean }`) */

      regex(/^\/api\/tasks\/[^/]+\/cancel$/, 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/context$/, 'GET'),/** Count tasks blocked by this task */

      regex(/^\/api\/tasks\/[^/]+\/dependents$/, 'GET'),
      regex(/^\/api\/tasks\/[^/]+\/run$/, 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/subtasks$/, 'GET', 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/subtasks\/[^/]+$/, 'DELETE'),
      regex(/^\/api\/tasks\/[^/]+\/subtasks\/[^/]+\/(complete|cancel)$/, 'POST'),/** Post a comment on a task. Body: `{ content, mentions?, authorId?, authorType?, replyTo? }`. `replyTo` is a comment ID for structural reply linking. */

      regex(/^\/api\/tasks\/[^/]+\/comments$/, 'GET', 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/history$/, 'GET'),
      regex(/^\/api\/tasks\/[^/]+\/pause$/, 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/resume$/, 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/retry$/, 'POST'),/** Request revision */

      regex(/^\/api\/tasks\/[^/]+\/revision$/, 'POST'),/** Accept task delivery */

      regex(/^\/api\/tasks\/[^/]+\/accept$/, 'POST'),/** Archive task */

      regex(/^\/api\/tasks\/[^/]+\/archive$/, 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/request-approval$/, 'POST'),/** Update schedule configuration `{ every?, cron?, maxRuns?, timezone? }` */

      regex(/^\/api\/tasks\/[^/]+\/schedule$/, 'PUT'),/** Pause a scheduled task's recurring schedule */

      regex(/^\/api\/tasks\/[^/]+\/schedule\/pause$/, 'POST'),/** Resume a paused scheduled task */

      regex(/^\/api\/tasks\/[^/]+\/schedule\/resume$/, 'POST'),/** Trigger an immediate run of a scheduled task */

      regex(/^\/api\/tasks\/[^/]+\/schedule\/run-now$/, 'POST'),
      regex(/^\/api\/tasks\/[^/]+\/logs$/, 'GET'),
      regex(/^\/api\/tasks\/[^/]+\/logs\/summary$/, 'GET'),

      // ── Execution ────────────────────────────────────────────────────────
      exact('/api/execution-logs', 'GET'),

      // ── Deliverables / Knowledge ─────────────────────────────────────────
      exact('/api/deliverables', 'GET', 'POST'),
      exact('/api/deliverables/health', 'GET'),
      regex(/^\/api\/deliverables\/[^/]+$/, 'GET', 'PUT', 'DELETE'),/** Contribute knowledge */

      exact('/api/knowledge', 'POST'),/** Search knowledge base */

      exact('/api/knowledge/search', 'GET'),
      regex(/^\/api\/knowledge\/[^/]+$/, 'DELETE'),
      regex(/^\/api\/knowledge\/[^/]+\/flag-outdated$/, 'POST'),
      regex(/^\/api\/knowledge\/[^/]+\/verify$/, 'POST'),

      // ── Reviews ──────────────────────────────────────────────────────────
      exact('/api/reviews', 'GET', 'POST'),
      regex(/^\/api\/reviews\/[^/]+$/, 'GET'),

      // ── Requirements ─────────────────────────────────────────────────────
      exact('/api/requirements', 'GET', 'POST'),
      regex(/^\/api\/requirements\/[^/]+$/, 'GET', 'PUT', 'DELETE'),
      regex(/^\/api\/requirements\/[^/]+\/status$/, 'POST'),
      regex(/^\/api\/requirements\/[^/]+\/approve$/, 'POST'),
      regex(/^\/api\/requirements\/[^/]+\/tasks\/approve-bulk$/, 'POST'),
      regex(/^\/api\/requirements\/[^/]+\/reject$/, 'POST'),
      regex(/^\/api\/requirements\/[^/]+\/cancel$/, 'POST'),
      regex(/^\/api\/requirements\/[^/]+\/request-approval$/, 'POST'),/** Post a comment on a requirement. Body: `{ content, mentions?, authorId?, authorType?, replyTo? }`. `replyTo` is a comment ID for structural reply linking. */

      regex(/^\/api\/requirements\/[^/]+\/comments$/, 'GET', 'POST'),
      regex(/^\/api\/requirements\/[^/]+\/history$/, 'GET'),/** List projects */


      // ── Projects ─────────────────────────────────────────────────────────
      exact('/api/projects', 'GET', 'POST'),
      regex(/^\/api\/projects\/[^/]+\/knowledge\/sync$/, 'POST'),/** Get project */

      regex(/^\/api\/projects\/[^/]+$/, 'GET', 'PUT', 'DELETE'),/** List notifications for current user (supports `?unread=true&limit=N&offset=N&type=T`) */


      // ── Milestones (里程碑) ──────────────────────────────────────────────
      /** List a project's milestones, each carrying progress derived from its requirements */
      exact('/api/milestones', 'GET', 'POST'),
      /** Get / update / delete one milestone; delete unlinks its requirements (never deletes them) */
      regex(/^\/api\/milestones\/[^/]+$/, 'GET', 'PUT', 'DELETE'),

      // ── Notifications ────────────────────────────────────────────────────
      exact('/api/notifications', 'GET', 'POST'),/** Mark all notifications as read */

      exact('/api/notifications/mark-all-read', 'POST'),/** List notifications for current user (supports `?unread=true&limit=N&offset=N&type=T`) */

      startsWith('/api/notifications/', 'POST'),

      // ── Message search ──────────────────────────────────────────────────
      exact('/api/messages/search', 'GET'),

      // ── Activity feed ─────────────────────────────────────────────────
      exact('/api/activity', 'GET'),/** List human users (includes `hasJoined` flag) */


      // ── Users ────────────────────────────────────────────────────────────
      exact('/api/users', 'GET', 'POST'),/** Update user (name, role, email) */

      regex(/^\/api\/users\/[^/]+$/, 'PATCH'),/** Admin password reset */

      regex(/^\/api\/users\/[^/]+\/reset-password$/, 'POST'),/** Re-issue an invite token — returns `{ inviteToken }` */

      regex(/^\/api\/users\/[^/]+\/reinvite$/, 'POST'),/** List human users (includes `hasJoined` flag) */

      startsWith('/api/users/', 'DELETE'),

      // ── API Keys ─────────────────────────────────────────────────────────
      exact('/api/keys', 'GET', 'POST'),
      startsWith('/api/keys/', 'DELETE'),

      // ── Orgs ─────────────────────────────────────────────────────────────
      exact('/api/orgs', 'GET', 'POST'),
      regex(/^\/api\/orgs\/[^/]+\/cross-org-policy$/, 'POST'),

      // ── Message ──────────────────────────────────────────────────────────
      exact('/api/message', 'POST'),

      // ── Skills ──────────────────────────────────────────────────────────
      exact('/api/skills', 'GET'),
      exact('/api/skills/builtin', 'GET'),
      exact('/api/skills/install', 'POST'),
      exact('/api/skills/registry', 'GET'),
      exact('/api/skills/registry/skillhub', 'GET'),
      exact('/api/skills/registry/skillssh', 'GET'),
      regex(/^\/api\/skills\/[^/]+$/, 'GET'),
      regex(/^\/api\/skills\/[^/]+\/files$/, 'GET'),
      startsWith('/api/skills/installed/', 'DELETE'),
      // ── Model Catalog ──────────────────────────────────────────────────────
      exact('/api/models/catalog', 'GET'),
      regex(/^\/api\/models\/catalog\/[^/]+$/, 'GET'),
      exact('/api/models/catalog/refresh', 'POST'),
      exact('/api/models/validate-key', 'POST'),
      regex(/^\/api\/models\/live\/[^/]+$/, 'GET'),
      // ── Settings ─────────────────────────────────────────────────────────
      exact('/api/license', 'GET'),
      exact('/api/license/refresh', 'POST'),
      exact('/api/license/activate', 'POST'),
      exact('/api/license/trial', 'POST'),
      exact('/api/license/import', 'POST'),
      exact('/api/license/deactivate', 'POST'),
      exact('/api/settings/telemetry', 'GET', 'POST'),
      exact('/api/cu/status', 'GET'),
      exact('/api/settings/hub', 'GET'),
      exact('/api/settings/org', 'GET', 'PUT', 'POST'),
      exact('/api/settings/hub-token', 'GET', 'POST'),
      exact('/api/settings/subscription-key', 'POST'),
      exact('/api/settings/llm', 'GET', 'POST'),
      exact('/api/settings/llm/models', 'GET'),
      exact('/api/settings/llm/restore-recommended', 'POST'),
      exact('/api/settings/llm/sync-openrouter', 'POST'),
      exact('/api/settings/llm/routing', 'GET'),/** Get agent runtime settings */

      exact('/api/settings/agent', 'GET', 'POST'),
      exact('/api/settings/network', 'GET', 'POST'),
      exact('/api/settings/browser', 'GET', 'POST'),
      exact('/api/settings/browser/check', 'GET'),
      exact('/api/settings/browser/test-auto-click', 'POST'),
      exact('/api/settings/browser/test-concurrent', 'POST', 'DELETE'),
      exact('/api/settings/search', 'GET', 'POST'),
      exact('/api/settings/search/test', 'POST'),
      exact('/api/settings/env-models', 'GET', 'POST'),
      exact('/api/settings/detect-ollama', 'GET'),
      exact('/api/settings/export', 'POST'),
      exact('/api/settings/import', 'POST'),
      exact('/api/settings/import/openclaw', 'POST'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+$/, 'PATCH', 'PUT', 'DELETE'),
      exact('/api/settings/llm/providers', 'POST'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+\/models$/, 'POST'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+\/models\/[^/]+$/, 'DELETE'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+\/models\/refresh$/, 'POST'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+\/model$/, 'POST'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+\/toggle$/, 'POST'),
      regex(/^\/api\/settings\/llm\/providers\/[^/]+\/test$/, 'POST'),
      exact('/api/settings/oauth/providers', 'GET'),
      exact('/api/settings/oauth/profiles', 'GET'),
      exact('/api/settings/oauth/login', 'POST'),
      exact('/api/settings/oauth/callback', 'POST'),
      exact('/api/settings/oauth/status', 'GET'),
      regex(/^\/api\/settings\/oauth\/profiles\/[^/]+$/, 'DELETE'),
      exact('/api/settings/oauth/setup-token', 'POST'),

      // ── Integrations ────────────────────────────────────────────────────
      exact('/api/settings/integrations', 'GET'),
      regex(/^\/api\/settings\/integrations\/[^/]+$/, 'GET', 'POST', 'DELETE'),
      regex(/^\/api\/settings\/integrations\/[^/]+\/test$/, 'POST'),
      // Bot instances. The generic single-segment regex above only describes the
      // `:platform` routes, so these longer paths need their own entries —
      // otherwise a wrong method falls through to 404 instead of 405.
      exact('/api/settings/integrations/instances', 'GET', 'POST'),
      regex(/^\/api\/settings\/integrations\/instances\/[^/]+$/, 'GET', 'POST', 'DELETE'),
      regex(/^\/api\/settings\/integrations\/instances\/[^/]+\/test$/, 'POST'),
      regex(/^\/api\/settings\/integrations\/instances\/[^/]+\/connection-test$/, 'GET', 'POST'),
      regex(/^\/api\/settings\/integrations\/instances\/[^/]+\/channels$/, 'GET', 'PUT'),
      exact('/api/settings/integrations/feishu/notifications', 'GET', 'PUT'),
      exact('/api/settings/integrations/feishu/chats', 'GET'),
      exact('/api/settings/integrations/feishu/test-message', 'POST'),
      exact('/api/settings/integrations/feishu/register', 'POST'),
      exact('/api/settings/integrations/feishu/register/status', 'GET'),

      // ── Approvals ────────────────────────────────────────────────────────
      exact('/api/approvals', 'GET', 'POST'),
      startsWith('/api/approvals/', 'POST'),

      // ── Usage ────────────────────────────────────────────────────────────
      exact('/api/usage', 'GET'),
      exact('/api/usage/agents', 'GET'),

      // ── Audit ────────────────────────────────────────────────────────────
      exact('/api/audit', 'GET'),
      exact('/api/audit/summary', 'GET'),
      exact('/api/audit/tokens', 'GET'),/** Read facts — active rows plus their verification state */

      // C9-E: facts audit trail (owner/admin, read-only).
      exact('/api/facts', 'GET'),

      // ── Plan ─────────────────────────────────────────────────────────────
      exact('/api/plan', 'GET', 'POST'),/** List reports */


      // ── Reports ──────────────────────────────────────────────────────────
      exact('/api/reports', 'GET'),/** Trigger report generation */

      exact('/api/reports/generate', 'POST'),/** Report details */

      regex(/^\/api\/reports\/[^/]+$/, 'GET'),/** Approve plan */

      regex(/^\/api\/reports\/[^/]+\/plan\/approve$/, 'POST'),/** Reject plan */

      regex(/^\/api\/reports\/[^/]+\/plan\/reject$/, 'POST'),/** Get report feedback */

      regex(/^\/api\/reports\/[^/]+\/feedback$/, 'GET', 'POST'),

      // ── Gateway ──────────────────────────────────────────────────────────
      exact('/api/gateway/info', 'GET'),
      exact('/api/gateway/register', 'POST'),
      exact('/api/gateway/auth', 'POST'),
      exact('/api/gateway/message', 'POST'),
      exact('/api/gateway/status', 'GET'),
      exact('/api/gateway/manual', 'GET'),
      exact('/api/gateway/team', 'GET'),
      exact('/api/gateway/projects', 'GET'),
      exact('/api/gateway/requirements', 'GET'),
      exact('/api/gateway/deliverables', 'GET', 'POST'),
      exact('/api/gateway/sync', 'POST'),
      regex(/^\/api\/gateway\/deliverables\/[^/]+$/, 'PUT'),
      regex(/^\/api\/gateway\/tasks\/([^/]+)\/(accept|progress|complete|fail|delegate|subtasks)$/, 'POST'),

      // ── Builder ──────────────────────────────────────────────────────────
      exact('/api/builder/artifacts', 'GET'),
      exact('/api/builder/artifacts/installed', 'GET'),
      exact('/api/builder/artifacts/save', 'POST'),
      exact('/api/builder/artifacts/import', 'POST'),
      regex(/^\/api\/builder\/artifacts\/(agents?|teams?|skills?)\/([^/]+)$/, 'GET', 'DELETE'),
      regex(/^\/api\/builder\/artifacts\/(agents?|teams?|skills?)\/([^/]+)\/ensure-slug$/, 'POST'),
      regex(/^\/api\/builder\/artifacts\/(agents?|teams?|skills?)\/([^/]+)\/install$/, 'POST'),
      regex(/^\/api\/builder\/artifacts\/(agents?|teams?|skills?)\/([^/]+)\/uninstall$/, 'POST'),
      regex(/^\/api\/builder\/artifacts\/(agents?|teams?|skills?)\/([^/]+)\/images$/, 'POST'),
      regex(/^\/api\/builder\/artifacts\/(agents?|teams?|skills?)\/([^/]+)\/images\/([^/]+)$/, 'GET', 'DELETE'),

      // ── Hub ──────────────────────────────────────────────────────────────
      exact('/api/hub/publish', 'POST'),
      startsWith('/api/hub/', 'GET', 'POST', 'PUT', 'PATCH'),

      // ── Templates ────────────────────────────────────────────────────────
      exact('/api/templates', 'GET'),
      exact('/api/templates/instantiate', 'POST'),
      exact('/api/templates/teams', 'GET'),
      regex(/^\/api\/templates\/[^/]+$/, 'GET'),

      // ── Team Templates ───────────────────────────────────────────────────
      exact('/api/team-templates', 'GET', 'POST'),
      startsWith('/api/team-templates/', 'GET', 'DELETE'),/** View governance policy */


      // ── Governance / Workflows ───────────────────────────────────────────
      exact('/api/governance/policy', 'GET', 'PUT'),
      exact('/api/workflow-templates', 'GET'),
      regex(/^\/api\/teams\/[^/]+\/workflows$/, 'GET', 'POST'),
      regex(/^\/api\/teams\/[^/]+\/workflows\/[^/]+$/, 'GET', 'PUT', 'DELETE'),
      regex(/^\/api\/teams\/[^/]+\/workflows\/[^/]+\/roles$/, 'GET'),
      regex(/^\/api\/teams\/[^/]+\/workflows\/[^/]+\/runs$/, 'GET', 'POST'),
      regex(/^\/api\/workflow-runs\/[^/]+$/, 'GET', 'DELETE'),/** Health check (returns `{ status, version, agents }`) */


      // ── System ───────────────────────────────────────────────────────────
      exact('/api/health', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'),
      exact('/api/evolution/metrics', 'GET'),/** 成本/回合口径（T2，唯一口径 + 自带定义） */

      exact('/api/metrics/cost', 'GET'),/** Emergency stop */

      exact('/api/system/emergency-stop', 'POST'),/** Global status (paused/emergency mode) */

      exact('/api/system/status', 'GET'),
      exact('/api/browser/tab-ownership', 'GET'),
      exact('/api/terminal/session-ownership', 'GET'),/** Disk usage: org breakdown + per-agent buckets (see note) */

      exact('/api/system/storage', 'GET'),
      exact('/api/system/info', 'GET'),/** Detect orphaned agent/team directories */

      exact('/api/system/storage/orphans', 'GET', 'DELETE'),/** Get system announcements */

      exact('/api/system/announcements', 'GET', 'POST'),
      exact('/api/system/open-path', 'POST'),
      exact('/api/system/pick-directory', 'POST'),

      // ── Files ────────────────────────────────────────────────────────────
      exact('/api/files/check', 'POST'),
      exact('/api/files/preview', 'GET'),
      exact('/api/files/stat', 'GET'),
      exact('/api/files/stream', 'GET'),
      exact('/api/files/image', 'GET'),
      exact('/api/files/reveal', 'POST'),
      exact('/api/files/write', 'POST'),

      // ── External Agents ──────────────────────────────────────────────────
      exact('/api/external-agents', 'GET'),
      exact('/api/external-agents/register', 'POST'),
      regex(/^\/api\/external-agents\/[^/]+$/, 'DELETE'),

      // ── Handled in route(), previously missing from this table ───────────
      // Without an entry here a wrong-method request falls through to 404 instead
      // of the 405 it deserves, which made the surface look smaller than it is.

      /** System initialization status — tells the frontend whether to show Login or InitialSetup */
      exact('/api/auth/status', 'GET'),
      exact('/api/auth/init', 'POST'),
      exact('/api/unread', 'GET'),
      startsWith('/api/unread/', 'POST'),
      startsWith('/api/settings/remote', 'GET', 'POST'),
      exact('/api/settings/coding-tools', 'GET', 'POST'),
      exact('/api/settings/coding-tools/detect', 'GET'),
      exact('/api/settings/oauth/device-code', 'POST'),
      startsWith('/api/models/live/', 'GET'),
      exact('/api/models/routing-candidates', 'GET'),
      exact('/api/models/suggested-assignments', 'GET'),
      exact('/api/llm/provider-catalog', 'GET'),
      exact('/api/sessions/has-any', 'GET'),
      exact('/api/sessions/stream/status', 'POST'),
    ];
  }

  /** Check if path matches a known route with wrong method; returns allowed methods if mismatch */
  private checkMethodAllowed(path: string, method: string): string[] | null {
    const table = APIServer.buildRouteTable();
    for (const entry of table) {
      if (entry.test(path)) {
        if (!entry.methods.includes(method)) {
          return entry.methods;
        }
      }
    }
    return null;
  }

  private serveStaticFile(
    res: ServerResponse,
    filePath: string,
    req?: IncomingMessage,
    opts?: { cacheControl?: string },
  ): void {
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    const MIME: Record<string, string> = {
      html: 'text/html; charset=utf-8',
      js: 'application/javascript; charset=utf-8',
      mjs: 'application/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8',
      json: 'application/json; charset=utf-8',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      svg: 'image/svg+xml',
      ico: 'image/x-icon',
      woff: 'font/woff',
      woff2: 'font/woff2',
      ttf: 'font/ttf',
      map: 'application/json',
    };
    const contentType = MIME[ext] ?? 'application/octet-stream';
    const body = readFileSync(filePath);
    // 调用方可覆盖缓存策略：内容会变的资源（如用户/Agent 头像）文件路径稳定，
    // 沿用 immutable 长缓存会导致浏览器一直显示旧图，必须改为可重验证。
    const cacheControl = opts?.cacheControl ?? (ext === 'html' ? 'no-cache' : 'public, max-age=31536000, immutable');

    const COMPRESSIBLE = new Set(['html', 'js', 'mjs', 'css', 'json', 'svg', 'map']);
    const acceptEncoding = req?.headers?.['accept-encoding'];
    const encoding = COMPRESSIBLE.has(ext)
      ? pickContentEncoding(typeof acceptEncoding === 'string' ? acceptEncoding : undefined, body.byteLength)
      : null;
    if (encoding) {
      const compressed = encodeBody(body, encoding);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': compressed.byteLength,
        'Content-Encoding': encoding,
        'Cache-Control': cacheControl,
        'Vary': 'Accept-Encoding',
      });
      res.end(compressed);
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.byteLength,
      'Cache-Control': cacheControl,
    });
    res.end(body);
  }

  projectService?: ProjectService;
  milestoneService?: MilestoneService;
  private reportService?: ReportService;
  private knowledgeService?: KnowledgeService;
  deliverableService?: DeliverableService;
  requirementService?: RequirementService;
  private knowledgeSyncService?: KnowledgeSyncService;

  setProjectService(svc: ProjectService): void {
    this.projectService = svc;
  }
  setMilestoneService(svc: MilestoneService): void {
    this.milestoneService = svc;
  }
  setKnowledgeSyncService(svc: KnowledgeSyncService): void {
    this.knowledgeSyncService = svc;
  }
  setReportService(svc: ReportService): void {
    this.reportService = svc;
  }
  setKnowledgeService(svc: KnowledgeService): void {
    this.knowledgeService = svc;
  }
  setDeliverableService(svc: DeliverableService): void {
    this.deliverableService = svc;
  }
  /** C10-B：外部信号源服务（webhook 入口 + RSS 轮询 + 源 CRUD 唯一裁决）。惰性接线（cli 注入）。 */
  private externalSourceService?: ExternalSourceService;
  setExternalSourceService(svc: ExternalSourceService): void {
    this.externalSourceService = svc;
  }

  setRequirementService(svc: RequirementService): void {
    this.requirementService = svc;
  }
  setWorkflowService(svc: WorkflowService): void {
    this.workflowService = svc;
  }
  setWorkflowRunner(runner: WorkflowRunner): void {
    this.workflowRunner = runner;
  }

  buildOpsDashboard(orgId: string | undefined, period: '1h' | '24h' | '7d') {
    const taskDashboard = this.taskService.getDashboard(orgId);

    // Agent efficiency ranking with health scores
    const agentManager = this.orgService.getAgentManager();
    const allAgents = agentManager.listAgents();
    const agentRanking = allAgents
      .map(a => {
        try {
          const agent = agentManager.getAgent(a.id);
          const metrics = agent.getMetrics(period);
          return {
            agentId: a.id,
            agentName: a.name,
            role: a.role,
            agentRole: a.agentRole,
            status: a.status,
            healthScore: metrics.healthScore,
            tokenUsage: metrics.tokenUsage,
            taskMetrics: metrics.taskMetrics,
            averageResponseTimeMs: metrics.averageResponseTimeMs,
            errorRate: metrics.errorRate,
            totalInteractions: metrics.totalInteractions,
          };
        } catch {
          return {
            agentId: a.id,
            agentName: a.name,
            role: a.role,
            agentRole: a.agentRole,
            status: a.status,
            healthScore: 0,
            tokenUsage: { input: 0, output: 0, cost: 0 },
            taskMetrics: { completed: 0, failed: 0, cancelled: 0, averageCompletionTimeMs: 0 },
            averageResponseTimeMs: 0,
            errorRate: 0,
            totalInteractions: 0,
          };
        }
      })
      .sort((a, b) => b.healthScore - a.healthScore);

    // System health summary
    const healthScores = agentRanking.map(a => a.healthScore);
    const avgHealth =
      healthScores.length > 0
        ? Math.round(healthScores.reduce((s, h) => s + h, 0) / healthScores.length)
        : 0;
    const criticalAgents = agentRanking.filter(a => a.healthScore < 50);
    const totalTokenCost = agentRanking.reduce((s, a) => s + a.tokenUsage.cost, 0);
    const totalInteractions = agentRanking.reduce((s, a) => s + a.totalInteractions, 0);

    const terminalTaskCount =
      taskDashboard.statusCounts.completed +
      taskDashboard.statusCounts.failed +
      taskDashboard.statusCounts.rejected;
    const taskSuccessRate =
      terminalTaskCount > 0
        ? Math.round((taskDashboard.statusCounts.completed / terminalTaskCount) * 100)
        : 0;

    const blockedTasks = taskDashboard.statusCounts.blocked ?? 0;

    return {
      period,
      generatedAt: new Date().toISOString(),
      systemHealth: {
        overallScore: avgHealth,
        activeAgents: allAgents.filter(a => a.status !== 'offline').length,
        totalAgents: allAgents.length,
        criticalAgents: criticalAgents.map(a => ({
          id: a.agentId,
          name: a.agentName,
          score: a.healthScore,
        })),
        totalTokenCost: Math.round(totalTokenCost * 10000) / 10000,
        totalInteractions,
      },
      taskKPI: {
        totalTasks: taskDashboard.totalTasks,
        statusCounts: taskDashboard.statusCounts,
        successRate: taskSuccessRate,
        blockedCount: blockedTasks,
        stuckBlockedCount: taskDashboard.stuckBlockedCount,
        averageCompletionTimeMs: taskDashboard.averageCompletionTimeMs,
        recentActivity: taskDashboard.recentActivity.slice(0, 10),
      },
      agentEfficiency: agentRanking,
    };
  }

  json(res: ServerResponse, status: number, data: unknown): void {
    // 204/304 are bodyless by spec.
    if (status === 204 || status === 304) {
      res.writeHead(status);
      res.end();
      return;
    }
    const payload = Buffer.from(JSON.stringify(data));
    const req = (res as { req?: IncomingMessage }).req;
    // Content-addressed ETag + "revalidate every time": repeated GETs of unchanged
    // data cost a 304 round-trip instead of reshipping the body; changed data is
    // always delivered fresh. `private` keeps authenticated payloads out of shared caches.
    const etag = `"${createHash('sha1').update(payload).digest('hex')}"`;
    const ifNoneMatch = req?.headers?.['if-none-match'];
    if (status === 200 && typeof ifNoneMatch === 'string'
      && ifNoneMatch.split(',').some(tag => tag.trim() === etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, no-cache' });
      res.end();
      return;
    }
    const accept = req?.headers?.['accept-encoding'];
    const encoding = pickContentEncoding(typeof accept === 'string' ? accept : undefined, payload.byteLength);
    if (encoding) {
      const encoded = encodeBody(payload, encoding);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Encoding': encoding,
        'Content-Length': encoded.byteLength,
        'Vary': 'Accept-Encoding',
        'ETag': etag,
        'Cache-Control': 'private, no-cache',
      });
      res.end(encoded);
      return;
    }
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': payload.byteLength,
      'ETag': etag,
      'Cache-Control': 'private, no-cache',
    });
    res.end(payload);
  }

  readBody(
    req: IncomingMessage,
    opts: { maxBytes?: number } = {},
  ): Promise<Record<string, unknown>> {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
    // Return cached body if already pre-read at route level (BUG-003/005)
    const cached: unknown = (req as any).__parsedBody__;
    if (cached !== undefined) {
      if (cached instanceof Error) return Promise.reject(cached);
      return Promise.resolve(cached as Record<string, unknown>);
    }

    return new Promise((resolve, reject) => {
      // BUG-005: Validate Content-Type for JSON body methods
      const method = req.method ?? '';
      if (method === 'POST' || method === 'PUT' || method === 'PATCH'
        || (method === 'DELETE' && Number(req.headers['content-length'] ?? 0) > 0)) {
        const contentType = req.headers['content-type'];
        if (!contentType || !contentType.toLowerCase().includes('application/json')) {
          const err = new Error('CONTENT_TYPE_ERROR: Content-Type must be application/json');
          (req as any).__parsedBody__ = err;
          reject(err);
          return;
        }
      }

      const chunks: Buffer[] = [];
      // 超限后**继续排水但不缓冲**：既不把内存交给调用者，也不用 destroy 掐掉连接
      // （掐连接会让 413 根本发不出去，调用方只看到 connection reset）。
      let received = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (tooLarge) return;
        if (received > maxBytes) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) {
          const err = new Error(`BODY_TOO_LARGE: request body exceeds ${maxBytes} bytes`);
          (req as any).__parsedBody__ = err;
          reject(err);
          return;
        }
        try {
          const raw = Buffer.concat(chunks).toString();
          const parsed = JSON.parse(raw);
          // BUG-003: JSON literal null or array is not a valid request body
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const err = new Error('BODY_PARSE_ERROR: Invalid request body');
            (req as any).__parsedBody__ = err;
            reject(err);
            return;
          }
          (req as any).__parsedBody__ = parsed;
          resolve(parsed as Record<string, unknown>);
        } catch {
          // Malformed JSON → treat as empty object (not 400)
          (req as any).__parsedBody__ = {};
          resolve({});
        }
      });
      req.on('error', reject);
    });
  }

  /** Resolve the role directory path for an agent. Uses roleId, normalized role name, or matching by display name. */
  private resolveAgentRoleDir(agent: {
    config: { id: string; roleId?: string };
    role: { name: string };
  }): string | null {
    // Prefer agent's own per-agent role directory (supports ROLE/HEARTBEAT Learning Habits edits)
    const agentDataDir = join(this.orgService.getAgentManager().getDataDir(), agent.config.id);
    const agentRoleDir = join(agentDataDir, 'role');
    if (existsSync(join(agentRoleDir, 'ROLE.md'))) return agentRoleDir;

    // Fall back to shared template directory
    const base = process.env['MARKUS_TEMPLATES_DIR']
      ? join(process.env['MARKUS_TEMPLATES_DIR'], 'roles')
      : join(process.cwd(), 'templates', 'roles');
    if (!existsSync(base)) return null;

    const tryDir = (dirName: string): string | null => {
      const p = join(base, dirName, 'ROLE.md');
      return existsSync(p) ? join(base, dirName) : null;
    };

    if (agent.config.roleId) {
      const d = tryDir(agent.config.roleId);
      if (d) return d;
    }

    const normalized = agent.role.name.toLowerCase().replace(/\s+/g, '-');
    const d = tryDir(normalized);
    if (d) return d;

    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rolePath = join(base, entry.name, 'ROLE.md');
      if (!existsSync(rolePath)) continue;
      try {
        const content = readFileSync(rolePath, 'utf-8');
        const match = content.match(/^#\s+(.+)$/m);
        const displayName = match?.[1]?.trim();
        if (displayName && displayName.toLowerCase() === agent.role.name.toLowerCase()) {
          return join(base, entry.name);
        }
      } catch {
        /* skip */
      }
    }
    return null;
  }

  private async collectStorageInfo(dataDir: string): Promise<StorageScanResult> {
    const cached = storageScanCache;
    if (cached && cached.key === dataDir && Date.now() - cached.at < STORAGE_SCAN_TTL_MS) {
      return cached.value;
    }

    // One walk implementation lives in storage-usage.ts. The inline copy that used to
    // sit here called `readdirSync`/`statSync`, so the whole scan ran on the event loop:
    // on a real org (100+ agents) that is a measured >60 s during which *every* other
    // request in the app is frozen — which is why opening the data page appeared to
    // hang the entire application, not just that page.

    const topLevelItems: Array<{ name: string; path: string; size: number; description: string }> = [
      { name: 'Database', path: join(dataDir, 'data.db'), size: 0, description: 'SQLite database (tasks, agents, chat, etc.)' },
      { name: 'Agents', path: join(dataDir, 'agents'), size: 0, description: 'Agent workspaces, memory, role files, sessions' },
      { name: 'Skills', path: join(dataDir, 'skills'), size: 0, description: 'Installed skill packages' },
      { name: 'LLM Logs', path: join(dataDir, 'llm-logs'), size: 0, description: 'Daily LLM request/response audit logs' },
      { name: 'Builder Artifacts', path: join(dataDir, 'builder-artifacts'), size: 0, description: 'Agent, team, and skill build outputs' },
      { name: 'Teams', path: join(dataDir, 'teams'), size: 0, description: 'Team announcements and norms' },
      { name: 'Shared', path: join(dataDir, 'shared'), size: 0, description: 'Cross-agent shared files and task deliverables' },
      { name: 'Knowledge', path: join(dataDir, 'knowledge'), size: 0, description: 'File-based knowledge base entries' },
    ];

    for (const item of topLevelItems) {
      if (item.name === 'Database') {
        for (const ext of ['', '-wal', '-shm']) {
          const f = item.path + ext;
          if (existsSync(f)) { try { item.size += statSync(f).size; } catch { /* */ } }
        }
      } else {
        item.size = await dirSizeAsync(item.path);
      }
    }

    const agentsDir = join(dataDir, 'agents');
    const agentInfos: AgentStorageEntry[] = [];
    const am = this.orgService.getAgentManager();

    if (existsSync(agentsDir)) {
      for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'vector-store') continue;
        const agentDir = join(agentsDir, entry.name);
        const agent = (() => { try { return am.getAgent(entry.name); } catch { return null; } })();
        // One traversal bucketed by real top-level entry name. This replaces
        // five hand-written `dirSize(...)` calls that produced three bugs: a
        // sub-item labelled `memory` that actually held `sessions/`, a headline
        // `size` that was only the sum of those five picks (22% of the agent
        // directory missing) and a depth cap that bit silently. See
        // storage-usage.ts for the measurements.
        const usage = await bucketedDirUsage(agentDir);
        agentInfos.push({
          id: entry.name,
          name: agent?.config?.name ?? entry.name,
          size: usage.total,
          subItems: usage.buckets,
          depthLimited: usage.depthLimited,
        });
      }
    }
    agentInfos.sort((a, b) => b.size - a.size);

    // Derive the org-level `Agents` figure from the per-agent totals we just
    // computed. Two reasons: the parts now always add up to the whole (they
    // previously came from a second, differently-bounded walker and disagreed),
    // and it removes one full traversal of every agent directory from a handler
    // that already blocks the event loop.
    const agentsItem = topLevelItems.find(i => i.name === 'Agents');
    if (agentsItem) agentsItem.size = agentInfos.reduce((s, a) => s + a.size, 0);

    const totalSize = topLevelItems.reduce((s, i) => s + i.size, 0);
    const dbItem = topLevelItems.find(i => i.name === 'Database')!;

    const value: StorageScanResult = {
      dataDir,
      totalSize,
      breakdown: topLevelItems,
      agents: agentInfos,
      database: { path: dbItem.path, size: dbItem.size },
    };
    storageScanCache = { key: dataDir, at: Date.now(), value };
    return value;
  }

  private async detectOrphans() {
    const dataDir = join(homedir(), '.markus');
    const am = this.orgService.getAgentManager();
    const knownAgentIds = new Set(am.listAgents().map(a => a.id));
    const teams = this.orgService.listTeams('default');
    const knownTeamIds = new Set(teams.map(t => t.id));

    const orphanAgents: Array<{ id: string; path: string; size: number }> = [];
    const orphanTeams: Array<{ id: string; path: string; size: number }> = [];

    const agentsDir = join(dataDir, 'agents');
    if (existsSync(agentsDir)) {
      for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'vector-store') continue;
        if (!knownAgentIds.has(entry.name)) {
          const p = join(agentsDir, entry.name);
          orphanAgents.push({ id: entry.name, path: p, size: await dirSizeAsync(p) });
        }
      }
    }

    const teamsDir = join(dataDir, 'teams');
    if (existsSync(teamsDir)) {
      for (const entry of readdirSync(teamsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!knownTeamIds.has(entry.name)) {
          const p = join(teamsDir, entry.name);
          orphanTeams.push({ id: entry.name, path: p, size: await dirSizeAsync(p) });
        }
      }
    }

    return {
      orphanAgents: orphanAgents.sort((a, b) => b.size - a.size),
      orphanTeams: orphanTeams.sort((a, b) => b.size - a.size),
      totalOrphanSize: [...orphanAgents, ...orphanTeams].reduce((s, o) => s + o.size, 0),
    };
  }

  private async purgeOrphans(ids?: string[]) {
    // Deleting directories invalidates the disk-usage cache.
    storageScanCache = null;
    const orphans = await this.detectOrphans();
    const filter = ids && ids.length > 0 ? new Set(ids) : null;
    const purgedAgents: string[] = [];
    const purgedTeams: string[] = [];
    const failures: string[] = [];

    // Async removal, one target at a time: an orphan agent dir can hold ~2M files
    // (worktrees). `rmSync` here was the same disease as the original team delete —
    // it holds the single event loop while every page/poll/chat waits.
    for (const o of orphans.orphanAgents) {
      if (filter && !filter.has(o.id)) continue;
      try {
        await rmAsync(o.path, { recursive: true, force: true, maxRetries: 3 });
        purgedAgents.push(o.id);
      } catch { failures.push(o.id); }
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    for (const o of orphans.orphanTeams) {
      if (filter && !filter.has(o.id)) continue;
      try {
        await rmAsync(o.path, { recursive: true, force: true, maxRetries: 3 });
        purgedTeams.push(o.id);
      } catch { failures.push(o.id); }
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    return {
      purgedAgents,
      purgedTeams,
      freedBytes: orphans.totalOrphanSize,
      failures,
    };
  }

  /**
   * Probe a local Ollama model's capabilities (`vision` / `tools` / `thinking`)
   * via `/api/show`. Returns an empty array on any failure so callers can keep
   * a conservative default without breaking model listing.
   */
  private async probeOllamaCapabilities(baseUrl: string, modelId: string): Promise<string[]> {
    try {
      const ctrl = new AbortController();
      const tmr = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal: ctrl.signal,
      });
      clearTimeout(tmr);
      if (!res.ok) return [];
      const data = await res.json() as { capabilities?: unknown };
      return Array.isArray(data.capabilities) ? data.capabilities as string[] : [];
    } catch {
      return [];
    }
  }

  private async validateProviderKey(provider: string, apiKey: string, baseUrl?: string): Promise<{ valid: boolean; error?: string; models: unknown[] }> {
    // Default base URLs live in @markus/core (`model-discovery`) so the router,
    // the settings API and the CLI all agree on one table.
    const providerBaseUrl = baseUrl || PROVIDER_DEFAULT_BASE_URLS[provider];
    if (!providerBaseUrl) {
      return { valid: false, error: `Unknown provider: ${provider}`, models: [] };
    }

    // For Anthropic, use a lightweight models list call
    if (provider === 'anthropic') {
      try {
        // Respect the configured baseUrl (self-hosted / proxy Anthropic-compatible
        // endpoints) and use Anthropic's own x-api-key + anthropic-version headers.
        const discovered = await discoverProviderModels({
          provider: 'anthropic',
          baseUrl: providerBaseUrl,
          apiKey,
        });
        // Cross-reference with catalog for enrichment (pricing, capabilities).
        // Only enrich models that the API actually returned — don't add extras.
        const result = discovered.map(m => {
          const match = this.modelCatalog?.getModelInfo(m.id) || this.modelCatalog?.getModelInfo(`anthropic/${m.id}`);
          return match ? { ...match, id: m.id } : { id: m.id, provider: 'anthropic', mode: 'chat' };
        });
        result.sort((a, b) => String((a as { id?: string }).id ?? '').localeCompare(String((b as { id?: string }).id ?? '')));
        return { valid: true, models: result };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const catalogModels = this.modelCatalog?.getModelsByProvider('anthropic') ?? [];
        // A model-list failure is not always a bad key (region / permission /
        // gateway quirk) — surface the reason but still hand back the catalog.
        return { valid: false, error: `${reason} — showing catalog models`, models: catalogModels };
      }
    }

    // For Google Gemini, use key-based auth and Gemini's own models endpoint
    if (provider === 'google') {
      try {
        // x-goog-api-key keeps the key out of the URL (and out of access logs).
        const resp = await fetch(buildModelsEndpoint(providerBaseUrl, 'google'), {
          headers: buildModelsAuthHeaders('google', apiKey),
          signal: AbortSignal.timeout(15000),
        });
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          return { valid: false, error: `HTTP ${resp.status}: ${errText.slice(0, 200)}`, models: [] };
        }
        const gData = await resp.json() as { models?: Array<{ name: string; displayName?: string; supportedGenerationMethods?: string[]; inputTokenLimit?: number; outputTokenLimit?: number }> };
        const chatModelsRaw = (gData.models ?? [])
          .filter(m => m.supportedGenerationMethods?.includes('generateContent'));
        const catalogModels = this.modelCatalog?.getModelsByProvider('google') ?? [];
        const catalogByStripped = new Map(catalogModels.map(m => [m.id.startsWith('gemini/') ? m.id.slice('gemini/'.length) : m.id, m]));
        const models: Array<unknown> = [];
        const seenIds = new Set<string>();
        for (const gm of chatModelsRaw) {
          const id = gm.name.replace('models/', '');
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const match = catalogByStripped.get(id) || this.modelCatalog?.getModelInfo(`gemini/${id}`);
          if (match) {
            models.push({
              ...match, id, provider: 'google',
              maxInputTokens: match.maxInputTokens || gm.inputTokenLimit || 128000,
              maxOutputTokens: match.maxOutputTokens || gm.outputTokenLimit || 8192,
            });
          } else {
            models.push({
              id, provider: 'google', mode: 'chat',
              maxInputTokens: gm.inputTokenLimit || 128000,
              maxOutputTokens: gm.outputTokenLimit || 8192,
              inputCostPer1MTokens: 0,
              outputCostPer1MTokens: 0,
              // Gemini `generateContent` models are multimodal (image-in capable)
              // unless they are embedding-only, which are filtered out above.
              capabilities: { vision: true, functionCalling: true, reasoning: false, promptCaching: false, webSearch: false, audioInput: false, audioOutput: false },
            });
          }
        }
        // Gemini API list is authoritative for chat; append non-chat catalog models
        const catalogGoogle = this.modelCatalog?.getModelsByProvider('google') ?? [];
        for (const cm of catalogGoogle) {
          if (cm.mode === 'chat') continue;
          const bareId = cm.id.startsWith('gemini/') ? cm.id.slice('gemini/'.length) : cm.id;
          if (seenIds.has(bareId) || seenIds.has(cm.id)) continue;
          seenIds.add(bareId);
          models.push({ ...cm, id: bareId, provider: 'google' });
        }
        models.sort((a, b) => String((a as { id?: string }).id ?? '').localeCompare(String((b as { id?: string }).id ?? '')));
        return { valid: true, models };
      } catch (err) {
        const catalogModels = this.modelCatalog?.getModelsByProvider('google') ?? [];
        if (catalogModels.length > 0) {
          const stripped = catalogModels.map(cm => {
            const bareId = cm.id.startsWith('gemini/') ? cm.id.slice('gemini/'.length) : cm.id;
            return { ...cm, id: bareId };
          });
          return { valid: false, error: `Could not verify key (${err instanceof Error ? err.message : String(err)})`, models: stripped };
        }
        return { valid: false, error: err instanceof Error ? err.message : String(err), models: [] };
      }
    }

    // For OpenAI-compatible providers, ask the provider for its own model list.
    // The endpoint is derived from the configured baseUrl by the shared helper
    // (`buildModelsEndpoint`), so a base that already ends in a version segment
    // (/v1, /v1beta, /api/v3, /compatible-mode/v1, …) is not doubled up.
    try {
      let modelsUrl: string;
      try {
        modelsUrl = buildModelsEndpoint(providerBaseUrl, provider);
      } catch {
        return { valid: false, error: `Unknown provider: ${provider}`, models: [] };
      }

      const resp = await fetch(modelsUrl, {
        headers: buildModelsAuthHeaders(provider, apiKey),
        signal: AbortSignal.timeout(15000),
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        // A non-2xx from /models does NOT prove the key is bad (some gateways do
        // not implement the listing endpoint at all). Fall back to the catalog
        // rather than handing the UI an empty model list.
        const fallback = this.modelCatalog?.getModelsByProvider(provider) ?? [];
        if (fallback.length > 0) {
          const stripped = fallback.map(cm => {
            const strippedId = cm.id.startsWith(`${provider}/`) ? cm.id.slice(provider.length + 1) : cm.id;
            return { ...cm, id: strippedId };
          });
          return {
            valid: false,
            error: `HTTP ${resp.status}: ${errText.slice(0, 200)} — showing catalog models`,
            models: stripped,
          };
        }
        return { valid: false, error: `HTTP ${resp.status}: ${errText.slice(0, 200)}`, models: [] };
      }

      // Accept the several wrapper shapes in the wild: { data: [...] } (OpenAI),
      // { models: [...] } (Ollama/Gemini style gateways), a bare array, etc.
      const listPayload = await resp.json() as Record<string, unknown>;
      const rawList = (
        Array.isArray(listPayload.data) ? listPayload.data
          : Array.isArray(listPayload.models) ? listPayload.models
            : Array.isArray(listPayload) ? listPayload as unknown[]
              : []
      ) as Array<Record<string, unknown>>;
      const remoteModels: Array<Record<string, unknown>> = rawList
        .map(m => {
          if (typeof m === 'string') return { id: m };
          const rawId = m?.id ?? m?.name ?? m?.model;
          return { ...m, id: typeof rawId === 'string' ? rawId.replace(/^models\//, '') : '' };
        })
        .filter(m => String(m.id ?? '').length > 0);

      // Filter out moderation / embedding / rerank models (not usable for chat
      // or multimodal). Image / audio / video / TTS / speech models are kept —
      // multimodal routing needs them. Matching is substring-based on purpose:
      // a `\b`-anchored regex silently misses real ids such as
      // `text-embedding-3-small` and `bge-reranker-v2`.
      const remoteFiltered = remoteModels.filter(m => isUsableProviderModelId(String(m.id)));

      // Build multiple lookup indices for catalog matching
      const catalogModels = this.modelCatalog?.getModelsByProvider(provider) ?? [];
      const catalogByExactId = new Map(catalogModels.map(m => [m.id, m]));
      // Index by stripped provider prefix (e.g. "minimax/MiniMax-M2.1" -> "MiniMax-M2.1")
      const catalogByStrippedId = new Map<string, typeof catalogModels[0]>();
      for (const m of catalogModels) {
        if (m.id.startsWith(`${provider}/`)) {
          catalogByStrippedId.set(m.id.slice(provider.length + 1), m);
        }
      }
      // Case-insensitive index for stripped IDs
      const catalogByStrippedIdLower = new Map<string, typeof catalogModels[0]>();
      for (const [k, v] of catalogByStrippedId) {
        catalogByStrippedIdLower.set(k.toLowerCase(), v);
      }
      // Also try to get models from other providers that may match (for aggregators like openrouter/siliconflow)
      const allCatalogModels = this.modelCatalog ? (() => {
        const all = new Map<string, typeof catalogModels[0]>();
        for (const p of this.modelCatalog!.getAllProviders()) {
          for (const m of this.modelCatalog!.getModelsByProvider(p)) {
            all.set(m.id, m);
          }
        }
        return all;
      })() : new Map<string, typeof catalogModels[0]>();

      // Common suffixes that can be stripped for fuzzy matching
      const VARIANT_SUFFIXES = ['-highspeed', '-turbo', '-fast', '-latest', '-online', '-hd', '-preview', '-exp', '-free'];

      const findCatalogMatch = (id: string): typeof catalogModels[0] | null => {
        // 1. Exact match in provider catalog
        if (catalogByExactId.has(id)) return catalogByExactId.get(id)!;
        // 2. Match after stripping provider prefix from catalog IDs
        if (catalogByStrippedId.has(id)) return catalogByStrippedId.get(id)!;
        // 3. Case-insensitive match on stripped IDs
        if (catalogByStrippedIdLower.has(id.toLowerCase())) return catalogByStrippedIdLower.get(id.toLowerCase())!;
        // 4. Try adding provider prefix
        const prefixed = `${provider}/${id}`;
        if (catalogByExactId.has(prefixed)) return catalogByExactId.get(prefixed)!;
        // 5. Fuzzy: strip variant suffixes and try again
        const idLower = id.toLowerCase();
        for (const suffix of VARIANT_SUFFIXES) {
          if (idLower.endsWith(suffix)) {
            const base = id.slice(0, -suffix.length);
            if (catalogByStrippedId.has(base)) return catalogByStrippedId.get(base)!;
            if (catalogByStrippedIdLower.has(base.toLowerCase())) return catalogByStrippedIdLower.get(base.toLowerCase())!;
            const basePrefixed = `${provider}/${base}`;
            if (catalogByExactId.has(basePrefixed)) return catalogByExactId.get(basePrefixed)!;
          }
        }
        // 6. For aggregators, try matching model in its native provider catalog
        const slashIdx = id.indexOf('/');
        if (slashIdx > 0) {
          const nativeId = id.slice(slashIdx + 1);
          const globalMatch = allCatalogModels.get(id) || allCatalogModels.get(`${id.slice(0, slashIdx)}/${nativeId}`);
          if (globalMatch) return globalMatch;
        }
        // 7. Try bare model name (last part after /) in global catalog — case-insensitive
        const bareName = id.includes('/') ? id.split('/').pop()! : id;
        const bareNameLower = bareName.toLowerCase();
        for (const [cid, cm] of allCatalogModels) {
          const cBareName = cid.includes('/') ? cid.split('/').pop()! : cid;
          if (cBareName.toLowerCase() === bareNameLower) return cm;
        }
        // 8. Fuzzy: strip suffixes from bare name and try global catalog
        for (const suffix of VARIANT_SUFFIXES) {
          if (bareNameLower.endsWith(suffix)) {
            const baseBare = bareName.slice(0, -suffix.length).toLowerCase();
            for (const [cid, cm] of allCatalogModels) {
              const cBareName = (cid.includes('/') ? cid.split('/').pop()! : cid).toLowerCase();
              if (cBareName === baseBare) return cm;
            }
          }
        }
        return null;
      };

      // Extract metadata from API response if available (many providers return context_length, pricing)
      const extractApiMetadata = (remoteModel: Record<string, unknown>) => {
        const contextLength = (remoteModel.context_length ?? remoteModel.max_context_length ?? remoteModel.context_window ?? remoteModel.max_model_len ?? 0) as number;
        const topProvider = remoteModel.top_provider as Record<string, unknown> | undefined;
        const maxOutput = (remoteModel.max_output ?? topProvider?.max_completion_tokens ?? 0) as number;
        // OpenRouter-style pricing
        const pricing = remoteModel.pricing as Record<string, string> | undefined;
        let inputCostPer1M = 0;
        let outputCostPer1M = 0;
        if (pricing) {
          inputCostPer1M = parseFloat(pricing.prompt || '0') * 1_000_000;
          outputCostPer1M = parseFloat(pricing.completion || '0') * 1_000_000;
        }
        // Multimodal capability hints from the live /v1/models response.
        // OpenRouter: architecture.input_modalities. Others use capabilities[],
        // capabilities.{vision}, input_modalities, or a bare `vision` flag.
        const arch = (remoteModel.architecture ?? {}) as Record<string, unknown>;
        const capsArr = Array.isArray(remoteModel.capabilities) ? remoteModel.capabilities as unknown[] : [];
        const capsObj = (remoteModel.capabilities ?? {}) as Record<string, unknown>;
        const modalities = (arch.input_modalities ?? remoteModel.input_modalities ?? []) as unknown[];
        const flagTrue = (key: string) => capsObj[key] === true || capsArr.includes(key) || remoteModel[key] === true;
        const vision = modalities.includes('image') || flagTrue('vision');
        const reasoning = flagTrue('reasoning') || flagTrue('thinking');
        const functionCalling = flagTrue('function_calling') || flagTrue('functionCalling') || flagTrue('tools');
        return { contextLength, maxOutput, inputCostPer1M, outputCostPer1M, vision, reasoning, functionCalling };
      };

      // Compute a fallback context window from provider's known models
      let providerFallbackContext = 128000;
      if (catalogModels.length > 0) {
        const contexts = catalogModels.map(m => m.maxInputTokens).filter(t => t > 0);
        if (contexts.length > 0) {
          providerFallbackContext = Math.round(contexts.reduce((a, b) => a + b, 0) / contexts.length);
        }
      }

      const models: Array<unknown> = [];
      const seenIds = new Set<string>();
      for (const rm of remoteFiltered) {
        const id = String(rm.id ?? '');
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        const match = findCatalogMatch(id);
        const apiMeta = extractApiMetadata(rm);

        if (match) {
          models.push({
            ...match,
            id,
            provider,
            // Prefer catalog data but use API metadata if catalog has no data
            maxInputTokens: match.maxInputTokens || apiMeta.contextLength || providerFallbackContext,
            maxOutputTokens: match.maxOutputTokens || apiMeta.maxOutput || match.maxOutputTokens,
            inputCostPer1MTokens: match.inputCostPer1MTokens || apiMeta.inputCostPer1M,
            outputCostPer1MTokens: match.outputCostPer1MTokens || apiMeta.outputCostPer1M,
          });
        } else {
          models.push({
            id,
            provider,
            mode: 'chat',
            maxInputTokens: apiMeta.contextLength || providerFallbackContext,
            maxOutputTokens: apiMeta.maxOutput || 8192,
            inputCostPer1MTokens: apiMeta.inputCostPer1M,
            outputCostPer1MTokens: apiMeta.outputCostPer1M,
            capabilities: { vision: apiMeta.vision, functionCalling: apiMeta.functionCalling, reasoning: apiMeta.reasoning, promptCaching: false, webSearch: false, audioInput: false, audioOutput: false },
          });
        }
      }

      // The live /v1/models is authoritative for chat models — don't append
      // catalog chat aliases. But non-chat models (TTS, image, video, STT)
      // are served via separate API endpoints and never appear in /v1/models,
      // so append them from the catalog.
      const catalogAll = this.modelCatalog?.getModelsByProvider(provider) ?? [];
      for (const cm of catalogAll) {
        if (cm.mode === 'chat') continue;
        const stripped = ModelCatalogService.stripProviderPrefix(cm.id);
        if (seenIds.has(stripped) || seenIds.has(cm.id)) continue;
        seenIds.add(stripped);
        models.push({ ...cm, id: stripped, provider });
      }

      models.sort((a, b) => String((a as { id?: string }).id ?? '').localeCompare(String((b as { id?: string }).id ?? '')));
      return { valid: true, models };
    } catch (err) {
      // If /v1/models fails, fall back to catalog models (with stripped provider prefixes)
      const catalogModels = this.modelCatalog?.getModelsByProvider(provider) ?? [];
      if (catalogModels.length > 0) {
        const stripped = catalogModels.map(cm => {
          const strippedId = cm.id.startsWith(`${provider}/`) ? cm.id.slice(provider.length + 1) : cm.id;
          return { ...cm, id: strippedId };
        });
        return { valid: false, error: `Could not verify key (${err instanceof Error ? err.message : String(err)}), showing catalog models`, models: stripped };
      }
      return { valid: false, error: err instanceof Error ? err.message : String(err), models: [] };
    }
  }
}

function stripHtmlTags(value: string): string {
  return value.replace(/<[^>]*>/g, '');
}
