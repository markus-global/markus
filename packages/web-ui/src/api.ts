const BASE = '/api';

import { createStreamWatchdog } from './lib/streamResilience.ts';
import { swrInvalidate } from './lib/detailCache.ts';
import type { FactsResponse } from './lib/factsAudit.js';
import { normalizeRequirement, normalizeDeliverable, normalizeTask } from './lib/entityShapes.ts';
import type { TaskBoardRev } from './lib/boardDelta.ts';
import type {
  PlatformListResponse,
  PlatformStatus,
  TestConnectionResponse,
} from './lib/platformIntegrations.ts';
import type {
  ConnectionTestResponse,
  ConnectionTestSnapshot,
  InstanceChannelBinding,
  InstanceChannelsResponse,
  InstanceListResponse,
  InstanceStatus,
} from './lib/instanceIntegrations.ts';
import {
  adaptRemoteStatus,
  REMOTE_LOCAL_ROUTES,
  type AgentTunnelTaskContract,
  type Platform,
  type RemoteEndpointKind,
  type RemoteSetupTargets,
  type RemoteStatusV2,
} from './lib/remoteAccess.ts';
import type { ExternalIngressPolicy, ExternalSourcesResponse } from './lib/externalSources.ts';
import type { DeletionJobsListResponse, DeletionJobResponse } from './lib/deletionJobs.ts';
import i18n from './i18n/index.ts';
import { hubTokenNeedsRefresh } from './lib/hubTokenExpiry.ts';

export type { RemoteStatusV2 } from './lib/remoteAccess.ts';

export interface SubagentProgressEvent {
  eventType: 'started' | 'tool_start' | 'tool_end' | 'thinking' | 'iteration' | 'completed' | 'error';
  content: string;
  metadata?: Record<string, unknown>;
}

export interface AgentToolEvent {
  tool: string;
  phase: 'start' | 'end' | 'output' | 'subagent_progress' | 'heartbeat';
  success?: boolean;
  arguments?: unknown;
  result?: string;
  error?: string;
  durationMs?: number;
  output?: string;
  subagentEvent?: SubagentProgressEvent;
}

export interface StreamCommitEvent {
  type: 'thinking_commit' | 'text_commit' | 'session_start';
  /** Server-persisted user message id (session_start) — used to replace optimistic UI ids. */
  userMessageId?: string;
  content: string;
  createdAt: string;
  sessionId?: string;
}

export interface AuthUser {
  id: string;
  name: string;
  email?: string;
  role: string;
  orgId: string;
  avatarUrl?: string;
  preferences?: { locale?: string; timezone?: string; guideHidden?: boolean; [key: string]: unknown };
}

export interface ChatSessionInfo {
  id: string;
  agentId: string;
  userId: string | null;
  title: string | null;
  isMain?: boolean;
  metadata?: {
    /**
     * @deprecated Session-scoped model overrides are retired — a model belongs
     * to the AGENT or to global routing. The backend no longer honours this
     * field; it only survives on sessions written by older builds.
     */
    modelOverride?: { provider: string; model: string };
    kind?: string;
    parentSessionId?: string;
    sourceMessageId?: string;
    sourceAgentId?: string;
    sourceExcerpt?: string;
    createdFrom?: string;
    /** Branch provenance (metadata.kind === 'branch'). */
    memorySessionId?: string;
    inheritedMessageCount?: number;
    memoryMessageCount?: number;
  } | null;
  createdAt: string;
  lastMessageAt: string;
}

export type StoredSegment =
  | { type: 'text'; content: string; thinking?: string; createdAt?: string }
  | { type: 'tool'; tool: string; status: 'running' | 'done' | 'error' | 'stopped'; arguments?: unknown; result?: string; error?: string; durationMs?: number; createdAt?: string; subagentLogs?: SubagentProgressEvent[] };

/**
 * Where a context chip's content sits inside a sent user message.
 *
 * Wire shape shared by the client and the server: the client sends it on
 * `POST /agents/:id/message` (`chips`), the server persists it under
 * `chat_messages.metadata.chips`, and the bubble renderer uses `offset`/`length`
 * to re-highlight the chip — it never searches the text.
 */
export interface MessageChipPlacement {
  kind: string;
  label: string;
  offset: number;
  length: number;
}

export interface ChatMessageInfo {
  id: string;
  sessionId: string;
  agentId: string;
  role: string;
  content: string;
  metadata?: { segments?: StoredSegment[]; segmentsTruncated?: boolean; images?: string[]; isError?: boolean; isStopped?: boolean; isStreaming?: boolean; emptyReply?: boolean; streamId?: string; activityLog?: boolean; activityType?: string; outcome?: string; mailboxItemId?: string; taskId?: string; requirementId?: string; notifyUser?: boolean; replyToId?: string; replyToSender?: string; replyToText?: string; chips?: MessageChipPlacement[] } | null;
  tokensUsed: number;
  createdAt: string;
}

export interface ChannelMsgMetadata {
  thinking?: string[];
  images?: string[];
  toolCalls?: Array<{
    tool: string;
    status: 'done' | 'error';
    arguments?: unknown;
    result?: string;
    durationMs?: number;
  }>;
}

export interface ChannelMessageInfo {
  id: string;
  channel: string;
  senderId: string;
  senderType: string;
  senderName: string;
  text: string;
  mentions: string[];
  metadata?: ChannelMsgMetadata | null;
  replyToId?: string;
  replyToSender?: string;
  replyToText?: string;
  createdAt: string;
}

export interface SearchResult {
  source: 'channel' | 'direct';
  id: string;
  text: string;
  senderName?: string;
  channel?: string;
  sessionId?: string;
  agentId?: string;
  /** 该命中所属会话的标题（direct 结果）；结果行据此告诉用户「在哪个会话里」。 */
  sessionTitle?: string | null;
  createdAt: string;
}


export interface GroupChatInfo {
  id: string;
  name: string;
  type: 'team' | 'custom';
  channelKey: string;
  teamId?: string;
  creatorId?: string;
  creatorName?: string;
  memberCount?: number;
  /**
   * 「谁该回这个频道」——T7 后端 `resolveChannelOwner()` 的答案，随列表/详情下发：
   *   · 自建群 `group:custom:<id>` → 群成员里 `role='owner'` 那一个 agent；
   *   · 团队群 `group:<teamId>`    → 团队 manager（派生，**不落**群成员表）；
   *   · 无 owner                   → `null`（**绝不兜底成全员**，D4）。
   * 缺失与 `null` 是同一语义（都表示「没有人欠这一回合」），不是第二事实源。
   * 创建群时由 `POST /group-chats` 的 `ownerId` 写入（必填）；创建后修改走
   * `PATCH /group-chats/:id { ownerId }`。前端只读它、不本地推断。
   */
  ownerId?: string | null;
  members?: Array<{ id: string; name: string; type: 'human' | 'agent'; role?: 'owner' | 'member' }>;
}

// ─── Governance types ────────────────────────────────────────────────

export interface AnnouncementInfo {
  id: string;
  type: string;
  title: string;
  message?: string;
  priority: string;
  createdBy: string;
  createdAt: string;
  targetScope: string;
  acknowledged: string[];
}

export interface StorageBreakdownItem { name: string; path: string; size: number; description: string }
export interface StorageAgentItem {
  id: string;
  name: string;
  /** Total of the agent directory (breadth-complete; depth-bounded). */
  size: number;
  /** Top-level entries by their real directory name, largest first. */
  subItems: Array<{ name: string; size: number }>;
  /** True when the directory walk hit its depth cap, i.e. `size` is a lower bound. */
  depthLimited?: boolean;
}
export interface StorageInfo {
  dataDir: string;
  totalSize: number;
  breakdown: StorageBreakdownItem[];
  agents: StorageAgentItem[];
  database: { path: string; size: number };
}

export interface OrphanInfo {
  orphanAgents: Array<{ id: string; path: string; size: number }>;
  orphanTeams: Array<{ id: string; path: string; size: number }>;
  totalOrphanSize: number;
}

export interface PurgeResult {
  purgedAgents: string[];
  purgedTeams: string[];
  freedBytes: number;
  failures: string[];
}

export interface GovernancePolicyInfo {
  defaultApprovalTier: string;
  maxTasksPerAgent?: number;
  requireRequirement?: boolean;
  rules?: Array<{ condition: string; approvalTier: string }>;
}

export interface ApprovalInfo {
  id: string;
  agentId: string;
  agentName: string;
  type: string;
  title: string;
  description: string;
  details: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  requestedAt: string;
  respondedAt?: string;
  respondedBy?: string;
  responseComment?: string;
  /** 过期时刻（ISO）—— 后端 `ApprovalRequest.expiresAt`，只在 set 时出现。 */
  expiresAt?: string;
  options?: Array<{ id: string; label: string; description?: string; direction?: 'approve' | 'request_changes' | 'reject'; requiresComment?: boolean }>;
  allowFreeform?: boolean;
  selectedOption?: string;
  questions?: UserInputQuestion[];
  answers?: UserInputAnswer[];
  /** 审批人白名单 —— 只在 set 时出现（`hitl-service.ApprovalRequest`）。 */
  approverUserIds?: string[];
  /** 定向接收人类用户 —— 只在 set 时出现；`'all'` 表示全员。 */
  targetUserId?: string;
}

export interface UserInputOption {
  id: string;
  label: string;
  description?: string;
  /** 选中它还不是答案 —— 必须同时填写文字。 */
  requiresFreeform?: boolean;
}

export interface UserInputQuestion {
  id: string;
  prompt: string;
  inputType: 'choice' | 'text';
  options?: UserInputOption[];
  allowMultiple?: boolean;
  allowFreeform?: boolean;
}

export interface UserInputAnswer {
  questionId: string;
  selectedOptionIds?: string[];
  text?: string;
}

export interface CodeReviewCheckInfo {
  name: string;
  status: 'pass' | 'fail' | 'warn' | 'skip';
  message: string;
  details?: string;
  durationMs?: number;
}

export interface CodeReviewInfo {
  id: string;
  taskId?: string;
  agentId?: string;
  createdAt: string;
  checks: CodeReviewCheckInfo[];
  overallStatus: 'pass' | 'fail' | 'warn';
  summary: string;
}

export interface NotificationInfo {
  id: string;
  targetUserId: string;
  type: string;
  title: string;
  body: string;
  priority: string;
  read: boolean;
  actionType?: string;
  actionTarget?: string;
  actionUrl?: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface MilestoneProgressInfo {
  total: number;
  done: number;
  active: number;
  blocked: number;
  percent: number;
}

/**
 * A project-owned checkpoint grouping requirements.
 *
 * There is no stored status/counter: `progress` is DERIVED by the server (single definition)
 * and is absent only on write responses (create/update), where nothing is attached yet.
 */
export interface MilestoneInfo {
  id: string;
  orgId: string;
  projectId: string;
  name: string;
  description: string;
  /** ISO date (YYYY-MM-DD) or null = no deadline. */
  dueDate: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  progress?: MilestoneProgressInfo;
}

export interface ProjectInfo {  id: string;
  orgId: string;
  name: string;
  description?: string;
  status: string;
  repositories?: Array<{ url?: string; localPath?: string; defaultBranch?: string; role?: 'primary' | 'secondary' }>;
  teamIds: string[];
  /** Human user id who created the project, when known */
  createdBy?: string;
  governancePolicy?: GovernancePolicyInfo;
  /** 知识库绑定根目录（JSON 数组），见项目级知识库需求 */
  knowledgeBasePaths?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowInfo {
  name: string;
  displayName: string;
  description: string;
  version: string;
  roles: string[];
  hasSchedule: boolean;
  schedule?: { interval?: string; cron?: string };
  stepCount: number;
  params?: Array<{ name: string; label?: string; type?: string; default?: string; required?: boolean; options?: string[] }>;
}

export interface WorkflowTemplateInfo {
  /** Raw template source (YAML) — present when fetched, absent in list responses. */
  yaml?: string;
  name: string;
  displayName?: string;
  description: string;
  version: string;
  schedule?: { interval?: string; cron?: string };
  params?: Array<{ name: string; label?: string; type?: string; default?: string; required?: boolean; options?: string[] }>;
  steps: Array<{ id: string; name: string; role: string; depends_on?: string[]; prompt: string }>;
}

export interface WorkflowRoleCandidate {
  role: string;
  candidates: Array<{ agentId: string; agentName: string; roleName: string; agentRole: string; score: number }>;
  recommended?: string;
}

export interface WorkflowRunInfo {
  id: string;
  teamId: string;
  workflowName: string;
  runNumber: number;
  requirementId: string;
  taskIds: string[];
  params: Record<string, string>;
  roleMapping: Record<string, string>;
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  triggeredBy: string;
  projectId?: string;
  startedAt: string;
  completedAt?: string;
  /** Template as of run start; null for runs created before 2026-10-27. */
  templateVersion?: string;
  templateHash?: string;
  templateSnapshot?: WorkflowTemplateInfo;
}

export interface KnowledgeEntryInfo {
  id: string;
  scope: string;
  scopeId: string;
  category: string;
  title: string;
  content: string;
  tags: string[];
  source: string;
  importance: number;
  status: string;
  accessCount: number;
  createdAt: string;
  updatedAt: string;
  filePath?: string;
  verifiedBy?: string;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size?: number;
  ext?: string;
}

export interface DeliverableInfo {
  id: string;
  type: 'file' | 'directory';
  title: string;
  summary: string;
  reference: string;
  format?: string;
  tags: string[];
  status: 'active' | 'verified' | 'outdated';
  /** 'agent'（Agent 产出物，默认）| 'knowledge'（知识库文档） */
  source?: 'agent' | 'knowledge';
  /** 归属知识库根路径（source='knowledge' 时有效） */
  knowledgeRoot?: string | null;
  /** 扫描抽取的文本内容，供全文搜索 */
  content?: string | null;
  taskId?: string;
  agentId?: string;
  projectId?: string;
  requirementId?: string;
  artifactType?: 'agent' | 'team' | 'skill';
  artifactData?: Record<string, unknown>;
  diffStats?: { filesChanged: number; additions: number; deletions: number };
  testResults?: { passed: number; failed: number; skipped: number };
  accessCount: number;
  createdAt: string;
  updatedAt: string;
  // 分享到 Hub 的字段（可空，向后兼容；见 DeliverableShare 设计文档）
  hubShareId?: string | null;
  shareStatus?: string | null;
  shareUrl?: string | null;
  shareVisibility?: string | null;
  /** 拒绝原因（Hub 拒绝时回填；客户端「已拒绝」徽标展示） */
  shareReason?: string | null;
}

export interface ReportMetricsInfo {
  tasksCompleted: number;
  tasksFailed: number;
  tasksCreated: number;
  tasksInProgress: number;
  tasksBlocked: number;
  avgCompletionTimeMs: number;
  totalTokensUsed: number;
  estimatedCost: number;
  knowledgeContributions: number;
}

export interface ReportInfo {
  id: string;
  type: string;
  scope: string;
  scopeId?: string;
  periodStart: string;
  periodEnd: string;
  status: string;
  metrics?: ReportMetricsInfo;
  taskSummary?: {
    completed: Array<{ id: string; title: string; agent: string; durationMs: number }>;
    inProgress: Array<{ id: string; title: string; agent: string; startedAt: string }>;
    blocked: Array<{ id: string; title: string; agent: string; reason?: string }>;
  };
  costSummary?: {
    totalTokens: number;
    totalCu?: number;
    totalEstimatedCost: number;
    byAgent: Array<{ agentId: string; tokens: number; cost: number }>;
    trend: string;
  };
  highlights?: string[];
  blockers?: string[];
  plan?: { status: string; items?: Array<{ title: string; priority: string; assignee?: string }> } | null;
  generatedAt: string;
  generatedBy: string;
}

export interface ReportFeedbackInfo {
  id: string;
  reportId: string;
  authorId: string;
  authorName: string;
  type: string;
  content: string;
  priority: string;
  disclosure?: { scope: string };
  actions?: Array<{ type: string; [key: string]: unknown }>;
  createdAt: string;
}

export class ApiError extends Error {
  code?: string;
  /** HTTP status when the error came from a response (undefined for transport failures). */
  status?: number;
  constructor(message: string, code?: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * "Your local Markus session ended" — emitted once per transition, so the app
 * can drop to the login screen instead of leaving a signed-in-looking shell
 * that fails every write. Distinct from a model-provider 401 on purpose: the
 * two used to share one misleading "模型 API 认证失败" message.
 */
export const AUTH_EXPIRED_EVENT = 'markus:auth-expired';

/** True when this error means the LOCAL session is gone (re-login fixes it). */
export function isAuthExpiredError(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'AUTH_REQUIRED' || (err.status === 401 && err.code !== undefined));
}

let _authExpiredNotified = false;
function notifyAuthExpired(): void {
  if (_authExpiredNotified) return;
  _authExpiredNotified = true;
  window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
}

/** Clearing the flag belongs to whoever handles the event (App on re-login). */
export function resetAuthExpiredNotice(): void {
  _authExpiredNotified = false;
}

/**
 * The tri-state decision vocabulary understood by the platform gates. Mirrors
 * the server's `ApprovalIntent` (minus the boolean-fallback case).
 */
export type ApprovalOptionDirection = 'approve' | 'request_changes' | 'reject';

const APPROVAL_APPROVE_TOKENS = new Set(['approve', 'approved']);
const APPROVAL_REJECT_TOKENS = new Set(['reject', 'rejected']);
const APPROVAL_REQUEST_CHANGES_TOKENS = new Set([
  'request_changes', 'requestchanges', 'changes_requested', 'revision', 'needs_adjustment', 'needsadjustment',
]);

/** Normalise a raw option token the way the server's `resolveApprovalIntent` does. */
function normalizeApprovalToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * Client mirror of the server's global intent closure: maps a `selectedOption`
 * token to the direction it resolves to, or `null` when the token is outside the
 * closure (the server then falls back to the legacy `approved` boolean). The UI
 * uses this to label options correctly and to keep `approved` aligned with the
 * token — in particular so `request_changes` is never treated as an approval.
 */
export function resolveApprovalDirection(raw?: string): ApprovalOptionDirection | null {
  if (!raw) return null;
  const token = normalizeApprovalToken(raw);
  if (APPROVAL_APPROVE_TOKENS.has(token)) return 'approve';
  if (APPROVAL_REQUEST_CHANGES_TOKENS.has(token)) return 'request_changes';
  if (APPROVAL_REJECT_TOKENS.has(token)) return 'reject';
  return null;
}

const _dedupCache = new Map<string, { promise: Promise<unknown>; ts: number }>();
const DEDUP_TTL_MS = 3000;

/**
 * 统一失效入口：dedup 缓存与详情 SWR 缓存（lib/detailCache）由**同一函数**驱动。
 * WS `task:update` / `markus:data-changed` / 各 mutation 已经全部走这里，
 * 所以详情缓存的失效不需要第二个事件通道（同一事实一个写者）。
 */
export function invalidateApiCache(pathPrefix?: string) {
  if (!pathPrefix) { _dedupCache.clear(); swrInvalidate(); return; }
  for (const key of _dedupCache.keys()) {
    if (key.startsWith(pathPrefix)) _dedupCache.delete(key);
  }
  swrInvalidate(pathPrefix);
}

// ── Model Routing Types ──────────────────────────────────────────────────

export type ModelTier = 'base' | 'pro' | 'max';
export type ModelCapabilityTypeDTO =
  | 'text'
  | 'image_recognition' | 'image_generation' | 'audio_tts' | 'audio_stt'
  | 'video_generation';

export interface CapabilityModelAssignmentDTO {
  provider: string;
  model: string;
  fallback?: { provider: string; model: string };
}

export interface CapabilityRoutingConfigDTO {
  assignments: Partial<Record<ModelCapabilityTypeDTO, CapabilityModelAssignmentDTO>>;
}

// ── Model Catalog Types ───────────────────────────────────────────────────

export interface CatalogModelCapabilities {
  vision: boolean;
  functionCalling: boolean;
  reasoning: boolean;
  promptCaching: boolean;
  webSearch: boolean;
  audioInput: boolean;
  audioOutput: boolean;
}

export interface CatalogModel {
  id: string;
  provider: string;
  mode: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  inputCostPer1MTokens: number;
  outputCostPer1MTokens: number;
  cacheReadCostPer1MTokens?: number;
  cacheWriteCostPer1MTokens?: number;
  capabilities: CatalogModelCapabilities;
  deprecationDate?: string;
  tier?: ModelTier;
  /**
   * Where the entry came from, as decided by the server:
   * `custom` = added by the user, `live` = the provider's own model listing,
   * `builtin` = Markus' static metadata table. The UI uses this instead of
   * keeping its own hard-coded list of "known" model ids.
   */
  source?: 'custom' | 'live' | 'builtin';
}

export interface CatalogStatus {
  totalModels: number;
  chatModels: number;
  providers: string[];
  lastUpdated: string | null;
  source: 'cache' | 'remote' | 'baseline' | 'supplements';
}

export interface ValidateKeyResponse {
  valid: boolean;
  error?: string;
  models: CatalogModel[];
}

async function request<T>(path: string, opts?: RequestInit): Promise<T> {  const method = opts?.method?.toUpperCase() ?? 'GET';
  const isGet = method === 'GET' && !opts?.body;
  if (isGet) {
    const cached = _dedupCache.get(path);
    if (cached && Date.now() - cached.ts < DEDUP_TTL_MS) return cached.promise as Promise<T>;
  } else {
    const basePath = path.replace(/\/[^/]+$/, '');
    for (const key of _dedupCache.keys()) {
      if (key === path || key.startsWith(basePath)) _dedupCache.delete(key);
    }
  }

  const promise = (async () => {
    const res = await fetch(`${BASE}${path}`, {
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      ...opts,
      body: opts?.body ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : undefined,
    });
    if (!res.ok) {
      let detail = '';
      let code: string | undefined;
      try {
        const body = await res.json() as { error?: string; message?: string; code?: string };
        detail = body.error ?? body.message ?? '';
        code = body.code;
      } catch { /* ignore parse failures */ }
      // Session expiry is a STATE CHANGE, not a failed call: surface it once so
      // the app leaves the signed-in shell. `/auth/*` 401s are ordinary login
      // failures (bad password) and must never trigger this.
      if (res.status === 401 && !path.startsWith('/auth')) notifyAuthExpired();
      throw new ApiError(detail || `API error: ${res.status}`, code, res.status);
    }
    // 204/304 are bodyless by spec (org-manager sends both). `res.json()` on an
    // empty body throws "Unexpected end of JSON input" — that made DELETE /api/
    // sessions/:id (#597) look like a FAILURE in the UI while the server had
    // already deleted the row. Contract: bodyless => resolve undefined.
    if (res.status === 204 || res.status === 304) return undefined as T;
    return res.json() as Promise<T>;
  })();

  if (isGet) {
    _dedupCache.set(path, { promise, ts: Date.now() });
    promise.catch(() => _dedupCache.delete(path));
  }
  return promise;
}

export interface RemotePeerInfo {
  peerId: string;
  transport: 'p2p' | 'relay' | 'connecting';
  connectedAt: number;
  lastActiveAt: number;
}

interface SearchKeyStatusEntry { configured: boolean; preview: string; enabled: boolean }

export interface SearchSettingsStatus {
  serper: SearchKeyStatusEntry;
  tavily: SearchKeyStatusEntry;
  bing: SearchKeyStatusEntry;
  google: SearchKeyStatusEntry;
  serpapi: SearchKeyStatusEntry;
  brave: SearchKeyStatusEntry;
  exa: SearchKeyStatusEntry;
  bocha: SearchKeyStatusEntry;
  markus: {
    available: boolean;
    enabled: boolean;
    /** Hosted search backend label (OpenRouter). */
    searchProvider?: string;
    markusProvider?: string;
    /** OpenRouter model id used for hosted retrieval (e.g. perplexity/sonar). */
    markusSearchModel?: string;
    language?: string;
  };
}

export interface RemoteStatus {
  enabled: boolean;
  connected: boolean;
  state: 'idle' | 'registering' | 'connecting' | 'connected' | 'disconnected';
  instanceId: string | null;
  remoteUrl: string | null;
  signalUrl: string | null;
  peerCount: number;
  peers: RemotePeerInfo[];
}

export type CodingToolName = 'claude-code' | 'codex' | 'cursor-agent';

export interface CodingToolConfigDTO {
  tool: CodingToolName;
  enabled?: boolean;
  binaryPath?: string;
  defaultArgs?: string[];
  timeoutMs?: number;
  defaultModel?: string;
  maxBudgetPerSessionUsd?: number;
  approvalRequired?: boolean;
  env?: Record<string, string>;
}

export interface CodingToolModelDTO {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface CodingToolModelsResponse {
  tool: string;
  models: CodingToolModelDTO[];
  source?: 'api' | 'cli' | 'static';
  hint?: string;
  error?: string;
}

export interface CodingToolsSettingsResponse {
  enabled: boolean;
  tools: Record<CodingToolName, CodingToolConfigDTO>;
}

export interface CodingToolDetection {
  name: CodingToolName;
  displayName: string;
  binaryName: string;
  available: boolean;
  version?: string;
  path?: string;
  installHint?: string;
  authenticated?: boolean;
  authHint?: string;
  authUser?: string;
}

export type AgentActivityType = 'task' | 'heartbeat' | 'chat' | 'a2a' | 'internal' | 'respond_in_session';

export interface AgentActivityInfo {
  id: string;
  type: AgentActivityType;
  label: string;
  taskId?: string;
  heartbeatName?: string;
  startedAt: string;
}

/** OB-1：后端 /api/agents 在每个 agent 上派生的可读运行阶段（不改变 status 原始语义）。 */
export type AgentRuntimePhase =
  | 'idle'
  | 'thinking'
  | 'running'
  | 'waiting-dependency'
  | 'degraded'
  | 'blocked'
  | 'error'
  | 'offline';

export interface AgentRuntimeInfo {
  agentId: string;
  phase: AgentRuntimePhase;
  status: string;
  activityType?: string;
  activityLabel?: string;
  currentTaskId?: string;
  activeTaskIds: string[];
  blockingTaskIds: string[];
  /** 阻塞依赖明细：taskId + 标题 + 状态 —— 用于「卡在依赖 XX」一眼定位 */
  blockedBy: Array<{ taskId: string; title: string; status: string }>;
  startedAt?: string;
  runningMinutes?: number;
  lastHeartbeat?: string;
  lastActivityAt?: string;
  tokensUsedToday: number;
  lastError?: string;
  lastErrorAt?: string;
  /** R9-3：后端从唯一等待记录派生的「在等什么 / 最迟何时回来」；null = 没有在等。 */
  wait?: AgentWaitSummary | null;
  /** OB-2：疑似卡死定位（stall-heartbeat / dead-dependency） */
  stall?: AgentRuntimeStall;
  /** OB-3：无真实任务却标记 processing 的遗留脏态判定（纯派生，供概览提示）。 */
  dirty?: { dirty: true; agentId: string; reason: string; criterion: 'no-live-task' | 'stale-activity' | 'no-heartbeat'; recovery: 'reconcile-idle' | 'trigger-heartbeat' | 'human-review'; suggestions: string[] } | { dirty: false; reason: string };
}

/**
 * R9-3 — 等待的界面视图。唯一来源是后端的等待记录：`expiresAt` 是记录自己的绝对时间，
 * 前端只做格式化，**不另算到期**；`unbounded` 为 true 时界面必须标红「无限期等待」。
 * 注意：摘要没有订阅 id —— 默认界面在类型上就拿不到它。
 */
export interface AgentWaitSummary {
  /** 等待原因（agent 自己写的话，原样展示，不解析） */
  note?: string;
  /** 结构化等待条件（由后端从 wakeOn 派生，绝不从 note 推断） */
  condition: AgentWaitCondition;
  /** 后端记录的绝对截止时间（ISO）；null = 无截止时间 */
  expiresAt: string | null;
  /** 无截止时间的等待 —— 必须显式标红，不得显示为普通「空闲/休息中」 */
  unbounded: boolean;
  /** 何时开始等待（ISO） */
  since: string;
  /** 被这条取代的旧等待数（>0 只可能出现在 R9-1 之前的运行时） */
  supersededCount: number;
}

/**
 * 结构化等待条件：只有一种形状（一个 `sourceType`）。`null` = 无条件（deadline-only）。
 * 「任意新消息都会叫醒我」这种恒真条件已从两端类型里删除 —— 它把「在等什么」的信息量降为 0。
 */
export type AgentWaitCondition = { sourceType: string } | null;

/** R9-3 原始层：完整订阅记录（仅供显式的原始层展示 / 排障；界面默认不渲染 id）。 */
export interface AgentWaitRecord {
  id: string;
  note?: string;
  condition: AgentWaitCondition;
  since: string;
  expiresAt: string | null;
  unbounded: boolean;
  once: boolean;
  firedAt?: string;
}

export interface AgentRuntimeStall {
  /** 是否长时间无活动 / 依赖失败阻塞 */
  stalled: boolean;
  /** 未卡死时的原因说明 */
  reason?: string;
  /** 命中判据：心跳停滞 / 依赖已死仍等待 */
  stallKind?: 'stale-heartbeat' | 'dead-dependency';
  /** 卡住的任务/依赖 id */
  stuckOnTaskId?: string;
  /** 卡住的定位标题 */
  stuckOnTitle?: string;
  /** 当前（被卡）任务 id */
  currentTaskId?: string;
  /** 最后活动时间（ISO） */
  lastActivityAt?: string;
  /** 最后活动距今分钟数 */
  lastActivityAgoMin?: number;
  /** 最近一次错误概要 */
  lastError?: string;
  /** 给前端/人工的可读定位 + 建议动作 */
  stuckReason?: string;
  suggestions?: string[];
}

export interface AgentActivityLogEntry {
  seq: number;
  type: 'status' | 'text' | 'tool_start' | 'tool_end' | 'error' | 'llm_request' | 'subagent_start' | 'subagent_progress' | 'subagent_end';
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface ActivitySummary {
  id: string;
  type: AgentActivityType;
  label: string;
  taskId?: string;
  heartbeatName?: string;
  startedAt: string;
  logCount: number;
}

export interface ActivityRecord {
  id: string;
  agentId: string;
  type: AgentActivityType;
  label: string;
  taskId?: string | null;
  startedAt: string;
  endedAt?: string | null;
  /** C9-B：所属 WorkUnit（可空）。只用于判断「在跑」，不能反过来当状态。 */
  workUnitRef?: string | null;
  totalTokens: number;
  totalTools: number;
  /** 该回合 Σ provider 回报的 output tokens（页脚「输出」同源；totalTokens 是 prompt 侧重放账）。 */
  llmOutputTokens?: number;
  /** 该回合生成速度（generation 优先，回退 request 墙钟）；null = 没测量。 */
  llmTokensPerSec?: number | null;
  llmTokensPerSecBasis?: 'generation' | 'request' | null;
  success: boolean;
  createdAt: string;
}

export interface AgentMindState {
  attentionState: string;
  currentFocus?: {
    mailboxItemId: string;
    type: string;
    label: string;
    startedAt: string;
    taskId?: string;
  };
  mailboxDepth: number;
  queuedItems: Array<{ id: string; sourceType: string; priority: number; summary: string; queuedAt: string }>;
  deferredItems: Array<{ id: string; sourceType: string; summary: string; deferredUntil?: string }>;
  recentDecisions: Array<{
    id: string;
    agentId: string;
    decisionType: string;
    mailboxItemId: string;
    context: Record<string, unknown>;
    reasoning: string;
    createdAt: string;
  }>;
  notebook?: Array<{
    key: string;
    text: string;
    updatedAt: number;
    managed: string;
  }>;
}

export interface MailboxHistoryDecision {
  id: string;
  decisionType: string;
  reasoning: string;
  createdAt: string;
}

export interface MailboxHistoryActivity {
  id: string;
  type: string;
  label: string;
  startedAt: string;
  endedAt?: string | null;
  /** C9-B：所属 WorkUnit（可空）；「在跑」只由 work_units 回答。 */
  workUnitRef?: string | null;
  totalTokens: number;
  totalTools: number;
  success: boolean;
}

export interface EnrichedMailboxItem {
  id: string;
  agentId: string;
  sourceType: string;
  priority: number;
  status: string;
  payload: { summary?: string; content?: string; taskId?: string; [key: string]: unknown };
  metadata: Record<string, unknown>;
  queuedAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  deferredUntil?: string | null;
  mergedInto?: string | null;
  decisions?: MailboxHistoryDecision[];
  activity?: MailboxHistoryActivity | null;
}

/** C8-E：「在跑」的权威行（来自 work_units，不从 activity/内存注册表派生）。 */
export interface AgentWorkUnitRow {
  ref: string;
  status: string;
  parentId: string | null;
  claimedBy: string | null;
  leaseUntil: string | null;
  budget: number | null;
  used: number;
  contextRef?: string | null;
  /** 服务端由 `taskIdOfWorkUnitRef(ref)` 解析（客户端不自己拆 ref）。 */
  taskId?: string | null;
  /** 内部 session（requirement_* / channel_dm:* / session:*）—— 用户可见的“运行与注意力”必须能显示它。 */
  internal: boolean;
}

export interface AgentWorkUnitsResponse {
  source: 'work_units';
  running: number;
  units: AgentWorkUnitRow[];
}

export interface AgentMailboxResponse {
  queued: Array<{ id: string; sourceType: string; priority: number; status: string; summary: string; queuedAt: string }>;
  queueDepth: number;
  statusCounts?: Record<string, number>;
  sourceTypeCounts?: Record<string, number>;
  /** 左栏实体类别计数（`mode=groups` 返回）。 */
  kindCounts?: Record<string, number>;
  /**
   * **陈旧** `processing` 行数（Agent 已空闲却仍挂在处理中）。
   * 服务端用与「清理」按钮**同一判据**算出，是 agent 级的权威读数 ——
   * 不要用「可见那页记录里有多少条 processing」代替它。
   */
  staleProcessingCount?: number;
  history: EnrichedMailboxItem[];
}

export interface AgentDecisionsResponse {
  recent: Array<{ id: string; decisionType: string; mailboxItemId: string; reasoning: string; createdAt: string; context: Record<string, unknown> }>;
  persisted: Array<Record<string, unknown>>;
}

export interface AgentInfo {
  id: string;
  name: string;
  role: string;
  status: string;
  skills: string[];
  activeTaskCount?: number;
  agentRole?: 'manager' | 'worker';
  teamId?: string;
  /**
   * H9: assigned skills the registry has no entry for. The list endpoint only carries
   * this when `missing` is non-empty (the `available` catalog is detail-only).
   */
  skillWarnings?: { missing: string[] };
  /** True for the org-level Secretary (cannot be deleted / moved). */
  isOrgSecretary?: boolean;
  protected?: boolean;
  lastError?: string;
  lastErrorAt?: string;
  currentTaskId?: string;
  currentActivity?: AgentActivityInfo;
  /** OB-1：后端派生的可读运行阶段（phase/activityLabel/blockedBy/lastHeartbeat/…） */
  runtime?: AgentRuntimeInfo;
  mailboxDepth?: number;
  attentionState?: string;
  modelSupportsVision?: boolean;
  avatarUrl?: string;
}

export interface HumanUserInfo {
  id: string;
  name: string;
  role: 'owner' | 'admin' | 'member' | 'guest';
  orgId: string;
  email?: string;
  teamId?: string;
  avatarUrl?: string;
  hasJoined?: boolean;
}

export interface RoleInfo {
  id: string;
  name: string;
  description: string;
  category: string;
}

export interface TeamMemberInfo {
  id: string;
  name: string;
  type: 'human' | 'agent';
  role: string;
  agentRole?: 'manager' | 'worker';
  status?: string;
  teamId?: string;
  currentTaskId?: string;
  avatarUrl?: string;
}

export interface ExternalAgentInfo {
  externalAgentId: string;
  agentName: string;
  orgId: string;
  capabilities: string[];
  connected: boolean;
  markusAgentId?: string;
  lastHeartbeat?: string;
  registeredAt: string;
}

export interface TeamInfo {
  id: string;
  orgId: string;
  name: string;
  description?: string;
  avatarUrl?: string | null;  // teams icon from builder-artifacts or Hub
  managerId?: string;
  managerType?: 'human' | 'agent';
  managerName?: string;
  members: TeamMemberInfo[];
}

export interface TaskInfo {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  assignedAgentId: string;
  reviewerId: string;
  reviewerType?: 'agent' | 'human';
  executionRound?: number;
  subtasks?: Array<{ id: string; title: string; status: string; createdAt?: string; completedAt?: string }>;
  blockedBy?: string[];
  /**
   * 为什么被 blocked（`deps` = 等上游依赖，引擎会自恢复；`hold` = 有人主动挂起，等人决定）。
   * `null` / 缺省 = 本字段引入前写入的旧行，消费方用 `lib/blockedReason.ts` 回退推断。
   */
  blockedReason?: 'deps' | 'hold' | 'workflow' | null;
  notes?: string[];
  deliverables?: Array<{
    type: string;
    reference: string;
    summary: string;
    format?: string;
  }>;
  projectId?: string;
  requirementId?: string;
  /** Workflow identity — structural (run + step), never inferred from text. */
  workflowRunId?: string;
  workflowStepId?: string;
  createdBy?: string;
  updatedBy?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  updatedAt?: string;
  /**
   * 进入**当前状态**的时刻（服务端在状态转移时写入，`packages/shared/src/types/task.ts`）。
   * 与 `updatedAt` 的区别：任何编辑都会刷新 `updatedAt`，而「等了多久」必须锚在状态上。
   * 缺省 = 本列引入前的旧行（迁移时已用 `updated_at` 回填），消费方按「约」展示。
   */
  statusChangedAt?: string;
  result?: string;
  taskType?: string;
  scheduleConfig?: {
    cron?: string;
    every?: string;
    timezone?: string;
    runAt?: string;
    maxRuns?: number;
    currentRuns?: number;
    lastRunAt?: string;
    nextRunAt?: string;
    paused?: boolean;
  };
  /**
   * C9-C：这条流此刻在等谁（服务端 `deriveStage()` 的闭集输出）。
   *
   * 前端**只读不算**：值不认识就按「不显示」处理（`asThreadStage()`），绝不自己
   * 再从 approvals / blockedBy / 消息拼一次 —— 那正是同一个问题出现多个答案的来源。
   */
  threadStage?: string;
  /** 「凭什么说做完了」的证据指针（当前事实的投影，不含原始 JSON）。 */
  evidence?: ThreadEvidenceInfo[];
}

/** 与 `org-manager/src/thread-stage.ts` 的 `ThreadEvidenceView` 逐字对应。 */
export interface ThreadEvidenceInfo {
  factId: string;
  predicate: string;
  value: unknown;
  assertedBy: string;
  sourceRefs: string[];
  verification: { result: 'pass' | 'fail'; verifiedBy: string } | null;
  createdAt: string;
}

export interface DeliverableItem {
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  projectId?: string;
  requirementId?: string;
  assignedAgentId?: string;
  updatedAt?: string;
  deliverables: Array<{ type: string; reference: string; summary: string }>;
}

export interface GoalConfig {
  loopEnabled: boolean;
  completionCriteria: string;
  maxIterations: number;
  currentIteration: number;
  lastCheckedAt: string;
  autoResume: boolean;
}

export interface RequirementInfo {
  id: string;
  /** Milestone (里程碑) this requirement belongs to, or undefined = unassigned. */
  milestoneId?: string | null;
  title: string;
  description: string;
  /** D2: completion criteria — the observable state the acceptor judges "done" against. */
  completionCriteria?: string;
  status: string;
  priority: string;
  source: string;
  createdBy: string;
  approvedBy?: string;
  approvedAt?: string;
  rejectedReason?: string;
  /** 与 TaskInfo.blockedReason 同一判别位；服务端在 blocked 时才有值。 */
  blockedReason?: 'deps' | 'hold' | 'workflow' | null;
  taskIds: string[];
  tags?: string[];
  projectId?: string;
  goalConfig?: GoalConfig;
  createdAt: string;
  updatedAt: string;
}

export interface TaskLogEntry {
  id: string;
  taskId: string;
  agentId: string;
  seq: number;
  /** 'status' | 'text' | 'tool_start' | 'tool_end' | 'error' */
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
  executionRound?: number;
  createdAt: string;
}

export interface RoundSummary {
  round: number;
  logCount: number;
  toolCount: number;
  firstAt: string;
  lastAt: string;
  status: string;
}

export interface TaskComment {
  id: string;
  taskId: string;
  authorId: string;
  authorName: string;
  authorType: string;
  content: string;
  attachments?: Array<{ type: string; url: string; name: string }>;
  mentions?: string[];
  activityId?: string;
  replyTo?: string;
  replyToAuthor?: string;
  replyToContent?: string;
  createdAt: string;
}

export interface RequirementComment {
  id: string;
  requirementId: string;
  authorId: string;
  authorName: string;
  authorType: string;
  content: string;
  attachments?: Array<{ type: string; url: string; name: string }>;
  mentions?: string[];
  activityId?: string;
  replyTo?: string;
  replyToAuthor?: string;
  replyToContent?: string;
  createdAt: string;
}

export interface StatusTransitionInfo {
  id: number;
  fromStatus: string;
  toStatus: string;
  changedById: string | null;
  changedByType: 'human' | 'agent' | 'system';
  changedByName: string | null;
  reason: string | null;
  /**
   * 进入 toStatus 时记下的 blocked 缘由（仅 toStatus === 'blocked' 的行有值）。
   * 旧行为 null / 缺省 —— 服务端读取期按退出原因推断后给出，消费方不需要再猜。
   */
  blockedReason?: 'deps' | 'hold' | 'workflow' | null;
  createdAt: string;
}

export interface AgentToolInfo {
  name: string;
  description: string;
}

export interface ScheduledWakeup {
  id: string;
  note?: string;
  wakeAt: string;
  recurringMs?: number;
  deliveryMode: 'in_session' | 'mailbox';
}

export interface PendingCallbackInfo {
  id: string;
  type: 'background_exec' | 'wakeup';
  label: string;
  correlationId?: string;
  registeredAt: string;
  timeoutAt: string;
}

export interface AgentHeartbeatInfo {
  running: boolean;
  uptimeMs: number;
  intervalMs: number;
  lastHeartbeat?: string;
  lastSummary?: string;
  lastSummaryAt?: string;
  nextRunAt?: string;
  /** Earliest of the next scheduled wakeup and the safety-net tick. */
  nextWakeAt?: string;
  wakeups?: ScheduledWakeup[];
  pendingCallbacks?: PendingCallbackInfo[];
}

export interface RoleFileStatus {
  file: string;
  status: 'identical' | 'modified' | 'added_in_template' | 'agent_only';
}

export interface RoleUpdateStatus {
  agentId: string;
  roleId: string;
  templateId: string;
  hasTemplate: boolean;
  isUpToDate: boolean;
  files: RoleFileStatus[];
}

export interface AgentConfigInfo {
  llmConfig: { modelMode?: 'default' | 'custom'; primary: string; defaultModel?: string; fallback?: string; maxTokensPerRequest?: number; maxTokensPerDay?: number; reasoningEffort?: string };
  heartbeatIntervalMs: number;
  orgId: string;
  teamId?: string;
  createdAt: string;
}

export interface AgentMemorySummary {
  /**
   * `GET /agents/:id/memory` 的 entries —— 四键闭集（`MemoryReadEntry`，后端 T10b 契约）。
   *  - `provenance`：这条记忆从哪来（curated 策展段 / observation 观察 / claims 结论表）。
   *  - `state`：行状态三值。`draft` = 未被判断过的观察；`active` = 当前结论；
   *    `null` = **这个概念不适用**（curated 段 / 归档 / 无状态列的行），不是「未知」。
   *  - `timestamp`：`null` = 该来源没有单一时间（curated 段），不是空串。
   *  - 旧的四键（含被 provenance 取代的类型键、以及后端从未生产、已删掉的 P 徽标字段）都不在 wire 上。
   *
   * `state` 写字面量联合、**不 import `FactState`**：web-ui 不反向依赖 producer 的 facts
   * 类型，且 `superseded`/`expired` 不进这条 wire（路由 `states:['active','draft']`）。
   */
  entries: Array<{
    provenance: 'curated' | 'observation' | 'claims';
    state: 'active' | 'draft' | null;
    timestamp: string | null;
    content: string;
  }>;
  sessions: Array<{ id: string; agentId: string; messageCount: number; createdAt: string; updatedAt: string }>;
  dailyLog: string | null;
  recentDailyLogs: string | null;
  longTermMemory: string | null;
  // 审计 P-12/§9.1：记忆健康可观测字段（由 /agents/:id/memory 返回）。
  // 【两个独立预算，不共用一个分母】注入轴 = 本轮 prompt 实际注入 / 本轮注入上限；
  // 磁盘策展区 = knowledge.md 的 curated 区 / 15000（仅报告）。
  // 一个进度条只能代表一个轴，否则数字与长度会永远对不上。
  injectedChars?: number;
  injectionCapChars?: number;
  injectionPercent?: number;
  injectionOmittedCount?: number;
  injectionMeasured?: boolean;
  curatedChars?: number;
  curatedCap?: number;
  curatedPercent?: number;
  // 观察缓冲：第三个独立预算（不注入）
  observationChars?: number;
  observationLimit?: number;
  observationPercent?: number;
  observationCount?: number;
  curatedCount?: number;
  archivedChars?: number;
  lastConsolidatedAt?: string | null;
}

export interface AvailableSkillInfo {
  name: string;
  description: string;
  category: string;
  builtIn: boolean;
  alwaysOn: boolean;
}

export interface AgentDetail {
  id: string;
  name: string;
  role: string;
  roleDescription?: string;
  agentRole: string;
  skills: string[];
  availableSkills?: AvailableSkillInfo[];
  /**
   * H9: assigned skills the registry has no entry for (their tools are unavailable),
   * plus a capped catalog of skills that ARE installed. Always present on the detail
   * endpoint so the UI has a stable field for the degradation banner.
   */
  skillWarnings?: { missing: string[]; available?: string[] };
  activeTaskCount?: number;
  activeTaskIds?: string[];
  avatarUrl?: string;
  proficiency?: Record<string, { uses: number; successes: number; lastUsed?: string }>;
  config?: AgentConfigInfo;
  effectiveModel?: { provider?: string; model?: string; source: 'override' | 'custom' | 'global' };
  tools?: AgentToolInfo[];
  heartbeat?: AgentHeartbeatInfo;
  state: {
    status: string;
    tokensUsedToday: number;
    activeTaskCount?: number;
    activeTaskIds?: string[];
    currentTaskId?: string;
    containerId?: string;
    lastHeartbeat?: string;
    lastError?: string;
    lastErrorAt?: string;
  };
  /** OB-1：后端派生的可读运行阶段（phase/activityLabel/blockedBy/…） */
  runtime?: {
    phase: AgentRuntimePhase;
    status: string;
    activityType?: string;
    activityLabel?: string;
    currentTaskId?: string;
    activeTaskIds: string[];
    blockingTaskIds: string[];
    blockedBy: Array<{ taskId: string; title: string; status: string }>;
    startedAt?: string;
    runningMinutes?: number;
    lastHeartbeat?: string;
    lastActivityAt?: string;
    tokensUsedToday: number;
    lastError?: string;
    lastErrorAt?: string;
    stall?: boolean;
    dirty?: boolean;
    /** R9-3：与 list 同源的等待摘要 */
    wait?: AgentWaitSummary | null;
  };
  /** R9-3 原始层：完整订阅记录（id 仅为排障保留，默认界面不渲染） */
  waits?: AgentWaitRecord[];
}

export interface TeamTemplateInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  author: string;
  members: Array<{ templateId?: string; roleName?: string; name?: string; count?: number; role?: 'manager' | 'worker'; skills?: string[] }>;
  tags?: string[];
  category?: string;
  icon?: string;
  announcements?: string;
  norms?: string;
  i18n?: Record<string, { displayName?: string; name?: string; description?: string; members?: Record<string, string> }>;
}

export interface OpsDashboard {
  period: string;
  generatedAt: string;
  systemHealth: {
    overallScore: number;
    activeAgents: number;
    totalAgents: number;
    criticalAgents: Array<{ id: string; name: string; score: number }>;
    totalTokenCost: number;
    totalInteractions: number;
  };
  taskKPI: {
    totalTasks: number;
    statusCounts: Record<string, number>;
    successRate: number;
    blockedCount: number;
    stuckBlockedCount?: number;
    averageCompletionTimeMs: number;
    recentActivity: Array<{ taskId: string; title: string; status: string; updatedAt: string }>;
  };
  agentEfficiency: Array<{
    agentId: string;
    agentName: string;
    role: string;
    agentRole: string;
    status: string;
    healthScore: number;
    tokenUsage: { input: number; output: number; cost: number };
    taskMetrics: { completed: number; failed: number; cancelled: number; averageCompletionTimeMs: number };
    averageResponseTimeMs: number;
    errorRate: number;
    totalInteractions: number;
  }>;
}

export interface AgentMetrics {
  healthScore: number;
  tokenUsage: { input: number; output: number; cost: number };
  taskMetrics: { completed: number; failed: number; cancelled: number; averageCompletionTimeMs: number };
  averageResponseTimeMs: number;
  errorRate: number;
  totalInteractions: number;
}

export interface AgentUsageInfo {
  agentId: string;
  agentName: string;
  role: string;
  status: string;
  tokensUsedToday: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  requestCount: number;
  toolCalls: number;
  messages: number;
  estimatedCost: number;
  costToday: number;
  cuUsed?: number;
  cuUsedToday?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitRate?: number; // 0..1
  provider?: string;
}

/**
 * 单个会话（`cs_*`）的前缀缓存读数 —— `GET /api/sessions/:id/cache-metrics`。
 * 口径与 `/api/usage` 的 per-agent 数字同源：Σ cacheRead / Σ provider 感知的 prompt 侧。
 * `cacheHitRate === null` 表示**没有 provider 回报的样本**（不是 0%）。
 */
export interface SessionCacheMetrics {
  sessionId: string;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  promptTokensTotal: number;
  cacheHitRate: number | null;
  cacheHitRateUnknown?: boolean;
  cacheHitSamples: number;
  lastLlmAt: string | null;
  /** 最近一次调用的模型上下文窗口（tokens）；null ⇒ 没记录。 */
  contextWindow?: number | null;
  /** 最近一次调用的上下文水位（0..100，prompt ÷ (window − reserve)）；null ⇒ 没记录。 */
  contextUsedPct?: number | null;
  /** Whole-session turn/step/speed/total fields for the composer footer. */
  turnCount?: number;
  stepCount?: number;
  durationMs?: number;
  /** Summed wall time of usage-reported calls (TPS fallback denominator). */
  reportedDurationMs?: number | null;
  /** Summed provider-reported generation-phase duration; null when unavailable. */
  generationDurationMs?: number | null;
  tokensPerSec?: number | null;
  /** Whether tokensPerSec used provider generation timing or wall time. */
  tokensPerSecBasis?: 'generation' | 'request' | null;
  totalTokens?: number;
  /** Tool wall time (ms), for the activity dialog. */
  toolMs?: number;
  /** Prompt tokens of the latest request, for the context dialog. */
  contextUsedTokens?: number | null;
  /** Distinct resolved provider/model route labels for this course of calls. */
  routes?: string[];
}

/**
 * Handlers shared by the two chat stream endpoints (`agents.messageStream` and
 * `sessions.reattachStream`).
 *
 * Thinking is delivered STRUCTURED: the server emits `thinking_delta` with the
 * raw reasoning text, so `onChunk` only ever carries answer prose. Consumers
 * must not have to parse transport markers back out of prose — doing so was the
 * source of a whole class of display bugs (thinking leaking into the answer, or
 * silently disappearing when the marker spelling drifted).
 */
export interface ChatStreamHandlers {
  onChunk?: (chunk: string) => void;
  onThinking?: (thinking: string) => void;
  onActivity?: (event: AgentToolEvent) => void;
  onCommit?: (event: StreamCommitEvent) => void;
  onSnapshot?: (snapshot: { content: string; segments: StoredSegment[] }) => void;
}

/** Non-callback knobs for `agents.messageStream`. */
export interface MessageStreamOptions {
  signal?: AbortSignal;
  images?: string[];
  sessionId?: string | null;
  isRetry?: boolean;
  isResume?: boolean;
  fileNames?: string[];
  replyTo?: { id: string; sender: string; text: string } | null;
  /** The user's own typed text (without injected context chips); the server derives
   *  a clean session title from it. Omitted when the user typed nothing. */
  titleSource?: string;
  /** Structured context-chip sidecar: which kinds travelled and where they sit in
   *  `text`. Persisted as message metadata so the sent bubble can highlight chips
   *  instead of rendering a wall of payload. */
  chips?: MessageChipPlacement[];
  /**
   * 消息身份（Stage 1）：客户端铸的两个 id，服务端接受它们作为 `chat_messages` 的主键。
   *
   * 传了它们，乐观气泡与落库行就是**同一条消息**（不需要事后按相邻位置对账）；
   * 重连时复用同一个 id，于是原地更新那一行而不是追加第二行。
   * 不传 → 服务端自铸（完全旧的 "a_/u_ 乐观 + 相邻启发式" 行为）。
   */
  userMessageId?: string;
  assistantMessageId?: string;
}

/**
 * Single source of truth for routing a `thinking_delta` to consumers.
 *
 * Preference order: the structured `onThinking` handler. Only consumers that
 * implement `onChunk` alone (legacy inline implementations) get the old
 * `<think>…</think>` inline protocol, kept so their parser stays correct.
 */
export function dispatchThinkingDelta(
  handlers: Pick<ChatStreamHandlers, 'onChunk' | 'onThinking'>,
  thinking: string,
): void {
  if (handlers.onThinking) { handlers.onThinking(thinking); return; }
  handlers.onChunk?.(`<think>${thinking}</think>`);
}

/**
 * C9-E · facts 审计轨迹（只读，owner/admin）。
 *
 * 查询串由 `lib/factsAudit.ts#buildFactsQuery` 构造：空过滤器被省略（空串不是“等于空 id”）。
 * 服务端在 facts 层未接线时回 `disabled: true`，页面必须把它与「没有数据」分开呈现。
 */
export const factsAudit = {
  list: (query = '') => request<FactsResponse>(`/facts${query}`),
};

export const api = {
  /**
   * C10-F — external signals (webhook / RSS). The org-level ingress policy and
   * the per-agent source list are one surface: a toggle without the list hides
   * the doors it governs, and a list without the policy hides why they are shut.
   */
  externalSignals: {
    getIngress: (orgId: string) =>
      request<{ policy: ExternalIngressPolicy }>(`/orgs/${encodeURIComponent(orgId)}/external-ingress`),
    setIngress: (orgId: string, policy: ExternalIngressPolicy) =>
      request<{ ok: boolean; from: ExternalIngressPolicy; to: ExternalIngressPolicy }>(
        `/orgs/${encodeURIComponent(orgId)}/external-ingress`,
        { method: 'POST', body: JSON.stringify({ policy }) },
      ),
    list: (agentId: string) =>
      request<ExternalSourcesResponse>(`/external-sources?agentId=${encodeURIComponent(agentId)}`),
    setEnabled: (agentId: string, sourceId: string, enabled: boolean) =>
      request<{ status: string; enabled?: boolean; hint?: string }>(
        `/external-sources/${encodeURIComponent(sourceId)}/toggle`,
        { method: 'POST', body: JSON.stringify({ agentId, enabled }) },
      ),
    rotateSecret: (agentId: string, sourceId: string) =>
      request<{ status: string; secret?: string; secretPreview?: string; hint?: string }>(
        `/external-sources/${encodeURIComponent(sourceId)}/token`,
        { method: 'POST', body: JSON.stringify({ agentId }) },
      ),
  },
  agents: {
    /** `lean` skips the per-agent runtime derivation — use for pickers/searchers. */
    list: (opts?: { lean?: boolean }) => request<{ agents: AgentInfo[] }>(`/agents${opts?.lean ? '?lean=1' : ''}`).then(d => ({ ...d, agents: d.agents.filter(a => a.name) })),
    get: (id: string) => request<AgentDetail>(`/agents/${id}`),
    create: (name: string, roleName?: string, agentRole?: 'manager' | 'worker', teamId?: string) =>
      request('/agents', { method: 'POST', body: JSON.stringify({ name, ...(roleName ? { roleName } : {}), agentRole, teamId }) }),
    start: (id: string) => request(`/agents/${id}/start`, { method: 'POST' }),
    stop: (id: string) => request(`/agents/${id}/stop`, { method: 'POST' }),
    cancelProcessing: (id: string, target?: { itemId?: string; sessionId?: string }) =>
      request(`/agents/${id}/cancel-processing`, {
        method: 'POST',
        body: target ? JSON.stringify(target) : undefined,
        headers: target ? { 'Content-Type': 'application/json' } : undefined,
      }),
    /** 丢弃单条 mailbox 项（带理由，可回溯）——与 cancelProcessing（打断）不同。 */
    dropMailboxItem: (id: string, itemId: string, reason?: string) =>
      request<{ status: string; itemId: string; applied: boolean; dropReason?: string }>(`/agents/${id}/mailbox/${encodeURIComponent(itemId)}/drop`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
        headers: { 'Content-Type': 'application/json' },
      }),
    recoverStaleMailbox: (id: string) =>
      request<{ bounced: number }>(`/agents/${id}/mailbox/recover-stale`, { method: 'POST' }),
    evolveFromMessage: (
      id: string,
      body: {
        parentSessionId: string;
        sourceMessageId?: string;
        sourceText?: string;
        userNote?: string;
      },
    ) =>
      request<{
        sessionId: string;
        agentId: string;
        seedPrompt: string;
        truncated: boolean;
        focusMarked: boolean;
        parentSessionId: string;
      }>(`/agents/${id}/evolve-from-message`, { method: 'POST', body: JSON.stringify(body) }),
    /**
     * `purgeFiles: true` → 202 + deletion job (directory cleanup is the heavy part).
     * Without it the call only drops memory/DB rows, so it stays 200 and has no jobId.
     */
    remove: (id: string, opts?: { purgeFiles?: boolean }) =>
      request<{ deleted: boolean; purgedFiles: boolean; jobId?: string | null; status?: 'pending' }>(`/agents/${id}${opts?.purgeFiles ? '?purgeFiles=true' : ''}`, { method: 'DELETE' }),
    updateConfig: (id: string, patch: Record<string, unknown>) =>
      request<{ ok: boolean; config: AgentConfigInfo }>(`/agents/${id}/config`, { method: 'PATCH', body: JSON.stringify(patch) }),
    getMemory: (id: string) => request<AgentMemorySummary>(`/agents/${id}/memory`),
    getMemorySession: (id: string, sessionId: string) =>
      request<{ id: string; agentId: string; startedAt: string; lastActivityAt: string; messages: Array<{ role: string; content: string; toolCalls?: Array<{ id: string; name: string; arguments: string }>; toolCallId?: string }> }>(
        `/agents/${id}/memory/sessions/${encodeURIComponent(sessionId)}`
      ),
    updateDailyMemory: (id: string, content: string) =>
      request<{ ok: boolean }>(`/agents/${id}/memory/daily`, { method: 'PUT', body: JSON.stringify({ content }) }),
    updateLongTermMemory: (id: string, key: string, content: string) =>
      request<{ ok: boolean }>(`/agents/${id}/memory/longterm`, { method: 'PUT', body: JSON.stringify({ key, content }) }),
    getFiles: (id: string) => request<{ files: Array<{ name: string; content: string }> }>(`/agents/${id}/files`),
    getFilesMap: (id: string) => request<{ filesMap: Record<string, string> }>(`/agents/${id}/files`),
    updateFile: (id: string, filename: string, content: string) =>
      request<{ ok: boolean }>(`/agents/${id}/files/${encodeURIComponent(filename)}`, { method: 'PUT', body: JSON.stringify({ content }) }),
    updateSystemPrompt: (id: string, systemPrompt: string) =>
      request<{ ok: boolean }>(`/agents/${id}/system-prompt`, { method: 'PUT', body: JSON.stringify({ systemPrompt }) }),
    roleStatus: (id: string) =>
      request<RoleUpdateStatus>(`/agents/${id}/role-status`),
    roleDiff: (id: string, file = 'ROLE.md') =>
      request<{ file: string; agentContent: string | null; templateContent: string | null }>(`/agents/${id}/role-diff?file=${encodeURIComponent(file)}`),
    roleSync: (id: string, files?: string[]) =>
      request<{ agentId: string; success: boolean; error?: string; synced: string[] }>(`/agents/${id}/role-sync`, { method: 'POST', body: JSON.stringify(files ? { files } : {}) }),
    roleSmartSync: (id: string, file: string) =>
      request<{ success: boolean; mergedContent: string; explanation: string; error?: string }>(`/agents/${id}/role-smart-sync`, { method: 'POST', body: JSON.stringify({ file }) }),
    roleUpdates: () =>
      request<{ total: number; staleCount: number; stale: RoleUpdateStatus[] }>('/agents/role-updates'),
    addSkill: (id: string, skillName: string) =>
      request<{ ok: boolean; skills: string[] }>(`/agents/${id}/skills`, { method: 'POST', body: JSON.stringify({ skillName }) }),
    removeSkill: (id: string, skillName: string) =>
      request<{ ok: boolean; skills: string[] }>(`/agents/${id}/skills/${encodeURIComponent(skillName)}`, { method: 'DELETE' }),
    getHeartbeat: (id: string) => request<AgentHeartbeatInfo>(`/agents/${id}/heartbeat`),
    /**
     * 单个 agent 的磁盘占用（只扫它自己的目录）。
     *
     * 不要用 `system.storage()` 代替 —— 后者遍历整个数据目录（每个 agent 都扫一遍，
     * 实测 1.4s / 60KB+），而本页只要一个 agent 的数字。
     */
    storage: (id: string) =>
      request<{ agentId: string; dataDir: string; size: number; subItems: Array<{ name: string; size: number }>; depthLimited: boolean }>(
        `/agents/${id}/storage`,
      ),
    /**
     * 给单个 agent 发一条消息（= 用户自己开口），用于「让 Agent 整理记忆」这类
     * 需要 Agent 自己动手（memory_organize）的场景——平台不替 Agent 搬运记忆。
     */
    sendToAgent: (agentId: string, text: string) =>
      request<{ status: string }>('/message', {
        method: 'POST',
        body: JSON.stringify({ targetAgentId: agentId, text }),
      }),
    triggerHeartbeat: (id: string) => request<{ status: string; message: string }>(`/agents/${id}/heartbeat/trigger`, { method: 'POST' }),
    cancelWakeup: (id: string, wakeupId: string) => request<{ status: string; wakeupId: string }>(`/agents/${id}/wakeups/${wakeupId}`, { method: 'DELETE' }),
    getRecentActivities: (id: string) => request<{ activities: ActivitySummary[] }>(`/agents/${id}/recent-activities`),
    getActivityLogs: (id: string, activityId: string) =>
      request<{ logs: AgentActivityLogEntry[]; activity?: AgentActivityInfo }>(`/agents/${id}/activity-logs?activityId=${encodeURIComponent(activityId)}`),
    getActivities: (id: string, opts?: { type?: string; limit?: number; before?: string; taskId?: string }) => {
      const params = new URLSearchParams();
      if (opts?.type) params.set('type', opts.type);
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.before) params.set('before', opts.before);
      if (opts?.taskId) params.set('taskId', opts.taskId);
      const qs = params.toString();
      return request<{ activities: ActivityRecord[] }>(`/agents/${id}/activities${qs ? '?' + qs : ''}`);
    },
    getMindState: (id: string) => request<AgentMindState>(`/agents/${id}/mind`),
    sendCommand: (id: string, command: string, args?: string) =>
      request<{ status: string; command: string }>(`/agents/${id}/command`, { method: 'POST', body: JSON.stringify({ command, args }) }),
    getMailbox: (id: string, opts?: { limit?: number; offset?: number; category?: string; sourceType?: string; status?: string; itemId?: string; mode?: string; entity?: string; entityKind?: string }) => {
      const params = new URLSearchParams();
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.offset) params.set('offset', String(opts.offset));
      if (opts?.category) params.set('category', opts.category);
      if (opts?.sourceType) params.set('sourceType', opts.sourceType);
      if (opts?.status) params.set('status', opts.status);
      // 单条详情：列表把正文裁到 800 字，展开时用这个取全文。
      if (opts?.itemId) params.set('itemId', opts.itemId);
      // 工作记录：`mode=groups` = 左栏实体列表（服务端聚合 + 分页）；
      // `entity=<kind:id>` = 右栏该实体的**全部**记录。
      if (opts?.mode) params.set('mode', opts.mode);
      if (opts?.entity) params.set('entity', opts.entity);
      // 左栏实体类别筛选（task / requirement / channel / none）。
      if (opts?.entityKind) params.set('entityKind', opts.entityKind);
      const qs = params.toString();
      return request<AgentMailboxResponse>(`/agents/${id}/mailbox${qs ? '?' + qs : ''}`);    },
    // C8-E：「在跑」只读 work_units（status + claimed_by + lease_until）。
    workUnits: (id: string, status = 'running', limit = 50) =>
      request<AgentWorkUnitsResponse>(`/agents/${id}/work-units?status=${encodeURIComponent(status)}&limit=${limit}`),
    getDecisions: (id: string, limit = 50) =>
      request<AgentDecisionsResponse>(`/agents/${id}/decisions?limit=${limit}`),
    messageStream: (
      id: string,
      text: string,
      handlers: ChatStreamHandlers,
      options?: MessageStreamOptions,
    ): Promise<{ content: string; sessionId?: string; segments?: StoredSegment[]; merged?: boolean; cancelled?: boolean; emptyReply?: boolean; messageId?: string; softDisconnected?: boolean }> => {
      return new Promise(async (resolve, reject) => {
        const {
          signal, images, sessionId, isRetry, isResume, fileNames, replyTo, titleSource, chips,
          userMessageId, assistantMessageId,
        } = options ?? {};
        // Set only once we actually saw the terminal `done` event. Its absence is
        // exactly the soft-disconnect signal: the browser dropped the SSE (page
        // teardown / dead socket) while the agent kept running server-side. The
        // caller uses it to reattach or reload instead of freezing a truncated
        // bubble. (Kept as the single source of truth — a second boolean that was
        // never assigned used to shadow this and drift from it.)
        let sawTerminal = false;
        let fullContent = '';
        let resultSessionId: string | undefined;
        let resultSegments: StoredSegment[] | undefined;
        // Server-side id of the persisted assistant message. Threaded back to the
        // caller so the optimistic bubble can adopt the real id — that id is what
        // the session GET returns, and without it the reload path cannot collapse
        // the optimistic row with the persisted one (duplicate bubble).
        let resultMessageId: string | undefined;
        let watchdog: ReturnType<typeof createStreamWatchdog> | null = null;
        try {
          const res = await fetch(`${BASE}/agents/${id}/message`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              text,
              stream: true,
              images,
              fileNames,
              sessionId: sessionId ?? undefined,
              isRetry: isRetry || undefined,
              isResume: isResume || undefined,
              replyTo: replyTo || undefined,
              titleSource: titleSource || undefined,
              chips: chips && chips.length > 0 ? chips : undefined,
              userMessageId: userMessageId || undefined,
              assistantMessageId: assistantMessageId || undefined,
            }),
            signal,
          });
          if (!res.ok) { reject(new Error(`API error: ${res.status}`)); return; }
          const reader = res.body?.getReader();
          if (!reader) { reject(new Error('No reader')); return; }
          const decoder = new TextDecoder();
          let buffer = '';
          // 空转看门狗：若连接真正死亡（服务端每 15s 发 heartbeat，此处 60s 无任何数据），
          // 取消 reader 并优雅降级返回，避免「永久思考中」。见 lib/streamResilience.ts。
          if (signal) {
            watchdog = createStreamWatchdog({
              signal,
              onStall: () => {
                reader.cancel().catch(() => {});
              },
            });
          }
          while (true) {
            const { done, value } = await reader.read();
            watchdog?.bump();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data: ')) continue;
              try {
                const event = JSON.parse(trimmed.slice(6)) as { type: string; text?: string; content?: string; thinking?: string; tool?: string; phase?: 'start' | 'end'; success?: boolean; arguments?: unknown; result?: string; error?: string; durationMs?: number; toolCall?: { id?: string; name?: string }; sessionId?: string };
                if (event.type === 'session_start' && event.sessionId) {
                  resultSessionId = event.sessionId;
                  const userMessageId = (event as { userMessageId?: string }).userMessageId;
                  handlers.onCommit?.({
                    type: 'session_start',
                    content: '',
                    createdAt: new Date().toISOString(),
                    sessionId: event.sessionId,
                    userMessageId,
                  });
                } else if (event.type === 'text_delta' && event.text) {
                  fullContent += event.text;
                  handlers.onChunk?.(event.text);
                } else if (event.type === 'thinking_delta' && event.thinking) {
                  dispatchThinkingDelta(handlers, event.thinking);
                } else if (event.type === 'done') {
                  sawTerminal = true;
                  fullContent = event.content || fullContent;
                  if (event.sessionId) resultSessionId = event.sessionId;
                  {
                    const mid = (event as Record<string, unknown>).messageId
                      ?? (event as Record<string, unknown>).assistantMessageId
                      ?? (event as Record<string, unknown>).agentMessageId;
                    if (typeof mid === 'string' && mid) resultMessageId = mid;
                  }
                  const doneSegments = (event as Record<string, unknown>).segments as StoredSegment[] | undefined;
                  // Keep empty arrays too — distinguishes a real terminal `done` from soft disconnect.
                  if (doneSegments) resultSegments = doneSegments;
                  const merged = !!(event as Record<string, unknown>).merged;
                  const cancelled = !!(event as Record<string, unknown>).cancelled;
                  const emptyReply = !!(event as Record<string, unknown>).emptyReply;
                  resolve({
                    content: fullContent,
                    sessionId: resultSessionId,
                    segments: resultSegments,
                    merged,
                    cancelled,
                    emptyReply,
                    messageId: resultMessageId,
                    // 终态 `done` 就是「传输没断」的权威事实。
                    // 缺这一行时，消费方只能拿 `segments === undefined` 猜断线，
                    // 而纯文本回复的 done 本来就可以不带 segments → 正常结束被误判成
                    // 断线、多走一次 reattach（气泡闪一下、滚动跳回）。W42。
                    softDisconnected: !sawTerminal,
                  });
                  reader.cancel().catch(() => {});
                  watchdog?.stop();
                  return;
                } else if (event.type === 'error') {
                  const errEvent = event as { type: string; message?: string; error?: string; sessionId?: string };
                  if (errEvent.sessionId) resultSessionId = errEvent.sessionId;
                  const err = new Error(errEvent.message ?? errEvent.error ?? 'Unknown stream error');
                  (err as Error & { sessionId?: string }).sessionId = errEvent.sessionId;
                  reject(err);
                  reader.cancel().catch(() => {});
                  watchdog?.stop();
                  return;
                } else if (event.type === 'thinking_commit' && event.thinking) {
                  handlers.onCommit?.({ type: 'thinking_commit', content: event.thinking, createdAt: (event as Record<string, unknown>).createdAt as string ?? new Date().toISOString() });
                } else if (event.type === 'text_commit' && event.text) {
                  handlers.onCommit?.({ type: 'text_commit', content: event.text, createdAt: (event as Record<string, unknown>).createdAt as string ?? new Date().toISOString() });
                } else if (event.type === 'tool_call_start' && event.toolCall?.name) {
                  handlers.onActivity?.({ tool: event.toolCall.name, phase: 'start' });
                } else if (event.type === 'agent_tool' && event.tool && event.phase) {
                  if (event.phase === 'start') handlers.onActivity?.({ tool: event.tool, phase: 'start', arguments: event.arguments });
                  else if (event.phase === 'end') handlers.onActivity?.({ tool: event.tool, phase: 'end', success: event.success, arguments: event.arguments, result: event.result, error: event.error, durationMs: event.durationMs });
                } else if (event.type === 'tool_output' && event.tool) {
                  handlers.onActivity?.({ tool: event.tool, phase: 'output', output: event.text });
                } else if (event.type === 'subagent_progress' && event.tool) {
                  handlers.onActivity?.({ tool: event.tool, phase: 'subagent_progress', subagentEvent: (event as Record<string, unknown>).subagentEvent as SubagentProgressEvent });
                } else if (event.type === 'heartbeat') {
                  handlers.onActivity?.({ tool: '', phase: 'heartbeat' });
                }
              } catch { /* skip */ }
            }
          }
          watchdog?.stop();
          resolve({
            content: fullContent,
            sessionId: resultSessionId,
            segments: resultSegments,
            messageId: resultMessageId,
            softDisconnected: !sawTerminal,
          });
        } catch (err) {
          watchdog?.stop();
          if (err instanceof Error && err.name === 'AbortError') {
            resolve({
              content: fullContent,
              sessionId: resultSessionId,
              segments: resultSegments,
              messageId: resultMessageId,
              softDisconnected: !sawTerminal,
            });
          }
          else { reject(err); }
        }
      });
    },
  },
  roles: {
    list: () => request<{ roles: RoleInfo[] }>('/roles'),
  },
  teams: {
    list: (orgId?: string) => request<{ teams: TeamInfo[]; ungrouped: TeamMemberInfo[] }>(`/teams?orgId=${orgId ?? 'default'}`),
    create: (name: string, description?: string) =>
      request<{ team: TeamInfo }>('/teams', { method: 'POST', body: JSON.stringify({ name, description }) }),
    update: (id: string, data: { name?: string; description?: string; managerId?: string; managerType?: 'human' | 'agent' }) =>
      request<{ team: TeamInfo }>(`/teams/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
    /**
     * Always 202: the DB row is gone in the same transaction and the file cleanup runs
     * as a background deletion job. `jobId === null` means the work already finished
     * synchronously — there is nothing to poll in either case.
     */
    delete: (id: string, deleteMembers?: boolean, opts?: { purgeFiles?: boolean }) =>
      request<{ deleted: boolean; purgedFiles: boolean; jobId: string | null; status?: 'pending' }>(`/teams/${id}?deleteMembers=${deleteMembers ? 'true' : 'false'}${opts?.purgeFiles ? '&purgeFiles=true' : ''}`, { method: 'DELETE' }),
    addMember: (teamId: string, memberId: string, memberType: 'human' | 'agent') =>
      request(`/teams/${teamId}/members`, { method: 'POST', body: JSON.stringify({ memberId, memberType }) }),
    removeMember: (teamId: string, memberId: string) =>
      request(`/teams/${teamId}/members/${memberId}`, { method: 'DELETE' }),
    startAll: (teamId: string) =>
      request<{ success: string[]; failed: Array<{ id: string; error: string }> }>(`/teams/${teamId}/start`, { method: 'POST' }),
    stopAll: (teamId: string) =>
      request<{ success: string[]; failed: Array<{ id: string; error: string }>; skipped?: string[] }>(`/teams/${teamId}/stop`, { method: 'POST' }),
    status: (teamId: string) =>
      request<{ agents: Array<{ id: string; name: string; status: string; role?: string }> }>(`/teams/${teamId}/status`),
    getFiles: (teamId: string) =>
      request<{ files: string[] }>(`/teams/${teamId}/files`),
    getFile: (teamId: string, filename: string) =>
      request<{ filename: string; content: string }>(`/teams/${teamId}/files/${encodeURIComponent(filename)}`),
    updateFile: (teamId: string, filename: string, content: string) =>
      request<{ ok: boolean }>(`/teams/${teamId}/files/${encodeURIComponent(filename)}`, { method: 'PUT', body: JSON.stringify({ content }) }),
    exportTeam: (teamId: string) =>
      request<{ path: string; config: Record<string, unknown> }>(`/teams/${teamId}/export`, { method: 'POST' }),
    getFilesMap: (teamId: string) =>
      request<{ files: Record<string, string>; team: { id: string; name: string; description: string } }>(`/teams/${teamId}/export`),
  },
  externalAgents: {
    list: (orgId?: string) => request<{ agents: ExternalAgentInfo[] }>(`/external-agents?orgId=${orgId ?? 'default'}`),
  },
  tasks: {
    list: (filters?: {
      assignedAgentId?: string;
      status?: string;
      projectId?: string;
      requirementId?: string;
      priority?: string;
      search?: string;
      sortBy?: string;
      sortOrder?: string;
      page?: number;
      pageSize?: number;
      /** Drop heavy embedded fields (description/notes/subtasks/deliverables/result). */
      lean?: boolean;
    }) => {
      const params = new URLSearchParams();
      if (filters?.lean) params.set('lean', '1');
      if (filters?.assignedAgentId) params.set('assignedAgentId', filters.assignedAgentId);
      if (filters?.status) params.set('status', filters.status);
      if (filters?.projectId) params.set('projectId', filters.projectId);
      if (filters?.requirementId) params.set('requirementId', filters.requirementId);
      if (filters?.priority) params.set('priority', filters.priority);
      if (filters?.search) params.set('search', filters.search);
      if (filters?.sortBy) params.set('sortBy', filters.sortBy);
      if (filters?.sortOrder) params.set('sortOrder', filters.sortOrder);
      if (filters?.page !== null && filters?.page !== undefined) params.set('page', String(filters.page));
      if (filters?.pageSize !== null && filters?.pageSize !== undefined) params.set('pageSize', String(filters.pageSize));
      const qs = params.toString();
      // (lean handled above)
      return request<{ tasks: TaskInfo[]; total: number; page: number; pageSize: number; totalPages: number }>(`/tasks${qs ? `?${qs}` : ''}`)
        .then(r => ({ ...r, tasks: (r.tasks ?? []).map(normalizeTask) }));
    },
    get: (id: string) => request<{ task: TaskInfo; threadStage?: string; evidence?: ThreadEvidenceInfo[] }>(`/tasks/${id}`)
      // C9-C: 阶段与证据是**同一个响应的一部分**（服务端派生一次），挂到任务视图上再交给
      // 页面，避免每个读取点各自再拼一次「现在需要人做什么」。
      .then(r => ({ ...r, task: { ...normalizeTask(r.task), threadStage: r.threadStage, evidence: r.evidence ?? [] } })),
    create: (title: string, description: string, assignedAgentId: string, reviewerId: string, priority?: string, projectId?: string, blockedBy?: string[], requirementId?: string, taskType?: string, scheduleConfig?: { every?: string; cron?: string; maxRuns?: number; timezone?: string }, reviewerType?: 'agent' | 'human') =>
      request<{ task: TaskInfo }>('/tasks', { method: 'POST', body: JSON.stringify({ title, description, assignedAgentId, reviewerId, priority, projectId, blockedBy, requirementId, taskType, scheduleConfig, reviewerType }) }),
    update: (id: string, data: { title?: string; description?: string; priority?: string; projectId?: string | null; requirementId?: string | null; blockedBy?: string[]; reviewerId?: string; reviewerType?: 'agent' | 'human' }) =>
      request(`/tasks/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    updateStatus: (id: string, status: string) =>
      request(`/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ status }) }),
    assign: (id: string, agentId: string | null) =>
      request(`/tasks/${id}`, { method: 'PUT', body: JSON.stringify({ assignedAgentId: agentId }) }),
    approve: (id: string, runNow?: boolean) => request<{ task: TaskInfo }>(`/tasks/${id}/approve`, { method: 'POST', body: JSON.stringify({ runNow: runNow ?? undefined }) }),
    reject: (id: string) => request<{ task: TaskInfo }>(`/tasks/${id}/reject`, { method: 'POST' }),
    /** 建卡闸「重新发起审批」入口 — re-open the creation gate after a 打回. */
    requestApproval: (id: string) => request<{ taskId: string; approvalId: string }>(`/tasks/${id}/request-approval`, { method: 'POST' }),
    cancel: (id: string, cascade = false) => request<{ task: TaskInfo }>(`/tasks/${id}/cancel`, { method: 'POST', body: JSON.stringify({ cascade }) }),
    getDependentCount: (id: string) => request<{ count: number }>(`/tasks/${id}/dependents`),
    board: (filters?: { projectId?: string }) => {
      const params = new URLSearchParams();
      if (filters?.projectId) params.set('projectId', filters.projectId);
      const qs = params.toString();
      return request<{ board: Record<string, TaskInfo[]>; counts: Record<string, number>; boardRev?: TaskBoardRev }>(`/taskboard${qs ? `?${qs}` : ''}`)
        .then(r => ({
          ...r,
          board: Object.fromEntries(
            Object.entries(r.board ?? {}).map(([status, rows]) => [status, (rows ?? []).map(normalizeTask)]),
          ),
        }));
    },
    /**
     * Lightweight board for dashboards: active columns (+ recent `failed`) with the
     * authoritative per-status `counts`, but no (potentially huge) terminal lists.
     * Prefer this over `board()` when you only need counts + actionable tasks.
     */
    boardSummary: (filters?: { projectId?: string }) => {
      const params = new URLSearchParams();
      if (filters?.projectId) params.set('projectId', filters.projectId);
      const qs = params.toString();
      return request<{ board: Record<string, TaskInfo[]>; counts: Record<string, number> }>(`/taskboard/summary${qs ? `?${qs}` : ''}`);
    },
    listSubtasks: (taskId: string) => request<{ subtasks: Array<{ id: string; title: string; status: string; createdAt?: string; completedAt?: string }> }>(`/tasks/${taskId}/subtasks`),
    createSubtask: (taskId: string, title: string) =>
      request<{ subtask: { id: string; title: string; status: string } }>(`/tasks/${taskId}/subtasks`, { method: 'POST', body: JSON.stringify({ title }) }),
    completeSubtask: (taskId: string, subtaskId: string) =>
      request<{ subtask: { id: string; title: string; status: string } }>(`/tasks/${taskId}/subtasks/${subtaskId}/complete`, { method: 'POST' }),
    cancelSubtask: (taskId: string, subtaskId: string) =>
      request<{ subtask: { id: string; title: string; status: string } }>(`/tasks/${taskId}/subtasks/${subtaskId}/cancel`, { method: 'POST' }),
    deleteSubtask: (taskId: string, subtaskId: string) =>
      request(`/tasks/${taskId}/subtasks/${subtaskId}`, { method: 'DELETE' }),
    run: (id: string) => request<{ status: string; taskId: string }>(`/tasks/${id}/run`, { method: 'POST' }),
    getLogs: (id: string, round?: number) => request<{ logs: TaskLogEntry[] }>(`/tasks/${id}/logs${round !== null && round !== undefined ? `?round=${round}` : ''}`),
    getLogsSummary: (id: string) => request<{ rounds: RoundSummary[] }>(`/tasks/${id}/logs/summary`),
    accept: (id: string, reviewerId?: string) => request<{ task: TaskInfo }>(`/tasks/${id}/accept`, { method: 'POST', body: JSON.stringify({ reviewerId: reviewerId ?? 'human' }) }),
    revision: (id: string, reason: string, reviewerId?: string) => request<{ task: TaskInfo }>(`/tasks/${id}/revision`, { method: 'POST', body: JSON.stringify({ reason, reviewerId: reviewerId ?? 'human' }) }),
    archive: (id: string) => request<{ task: TaskInfo }>(`/tasks/${id}/archive`, { method: 'POST' }),
    pause: (id: string) => request<{ status: string; taskId: string }>(`/tasks/${id}/pause`, { method: 'POST' }),
    resume: (id: string) => request<{ status: string; taskId: string }>(`/tasks/${id}/resume`, { method: 'POST' }),
    retry: (id: string) => request<{ task: TaskInfo }>(`/tasks/${id}/retry`, { method: 'POST' }),
    getComments: (id: string) => request<{ comments: TaskComment[] }>(`/tasks/${id}/comments`),
    getHistory: (id: string) => request<{ history: StatusTransitionInfo[] }>(`/tasks/${id}/history`),
    addComment: (id: string, content: string, authorName?: string, attachments?: Array<{ type: string; url: string; name: string }>, authorId?: string, mentions?: string[], replyTo?: string) =>
      request<{ comment: TaskComment; /** Agents actually woken by this comment (server truth). */ notifiedAgentIds?: string[] }>(`/tasks/${id}/comments`, { method: 'POST', body: JSON.stringify({ content, authorId: authorId ?? 'human', authorName: authorName ?? 'User', authorType: 'human', attachments, mentions, replyTo }) }),
    pauseSchedule: (id: string) => request<{ task: TaskInfo }>(`/tasks/${id}/schedule/pause`, { method: 'POST' }),
    resumeSchedule: (id: string) => request<{ task: TaskInfo }>(`/tasks/${id}/schedule/resume`, { method: 'POST' }),
    runNow: (id: string) => request<{ status: string; taskId: string }>(`/tasks/${id}/schedule/run-now`, { method: 'POST' }),
    updateSchedule: (id: string, config: { every?: string; cron?: string; maxRuns?: number; timezone?: string }) =>
      request<{ task: TaskInfo }>(`/tasks/${id}/schedule`, { method: 'PUT', body: JSON.stringify(config) }),
    deliverables: (projectId?: string) => {
      const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
      return request<{ items: DeliverableItem[] }>(`/tasks/deliverables${qs}`);
    },
  },
  files: {
    preview: (filePath: string) =>
      request<{
        type: string;
        name: string;
        content?: string;
        mimeType?: string;
        path?: string;
        size?: number;
        streamUrl?: string;
        extension?: string;
        format?: string;
        /** Present when `type === 'directory'`. */
        entries?: DirectoryEntry[];
      }>(`/files/preview?path=${encodeURIComponent(filePath)}`),
    streamUrl: (filePath: string) =>
      `${BASE}/files/stream?path=${encodeURIComponent(filePath)}`,
    /** Cheap metadata probe (mtime/size) used by the right-panel auto-refresh. */
    stat: (filePath: string) =>
      request<{
        exists: boolean;
        path: string;
        isFile?: boolean;
        isDirectory?: boolean;
        size?: number;
        mtimeMs?: number;
      }>(`/files/stat?path=${encodeURIComponent(filePath)}`),
    reveal: (filePath: string) =>
      request<{ ok: boolean; path: string }>('/files/reveal', { method: 'POST', body: JSON.stringify({ path: filePath }) }),
    check: (paths: string[]) =>
      request<{ results: Record<string, { exists: boolean; isFile: boolean; type: string }> }>('/files/check', { method: 'POST', body: JSON.stringify({ paths }) }),
    write: (filePath: string, content: string) =>
      request<{ ok: boolean; path: string }>('/files/write', { method: 'POST', body: JSON.stringify({ path: filePath, content }) }),
  },
  requirements: {
    list: (filters?: { orgId?: string; status?: string; source?: string; projectId?: string; limit?: number; offset?: number; lean?: boolean }) => {
      const params = new URLSearchParams();
      if (filters?.orgId) params.set('orgId', filters.orgId);
      if (filters?.status) params.set('status', filters.status);
      if (filters?.source) params.set('source', filters.source);
      if (filters?.projectId) params.set('projectId', filters.projectId);
      if (filters?.limit) params.set('limit', String(filters.limit));
      if (filters?.offset) params.set('offset', String(filters.offset));
      // lean: omit `description` (large) — use for lists that only need titles/counts.
      if (filters?.lean) params.set('lean', '1');
      const qs = params.toString();
      return request<{ requirements: RequirementInfo[] }>(`/requirements${qs ? `?${qs}` : ''}`)
        .then(r => ({ ...r, requirements: (r.requirements ?? []).map(normalizeRequirement) }));
    },
    get: (id: string) => request<{ requirement: RequirementInfo }>(`/requirements/${id}`)
      .then(r => ({ ...r, requirement: normalizeRequirement(r.requirement) })),
    create: (data: { title: string; description: string; completionCriteria?: string; priority?: string; projectId?: string; milestoneId?: string; tags?: string[] }) =>
      request<{ requirement: RequirementInfo }>('/requirements', { method: 'POST', body: JSON.stringify(data) })
        .then(r => ({ ...r, requirement: normalizeRequirement(r.requirement) })),
    /** `milestoneId: null` detaches the requirement from its milestone. */
    update: (id: string, data: { title?: string; description?: string; priority?: string; tags?: string[]; projectId?: string | null; milestoneId?: string | null }) =>
      request<{ requirement: RequirementInfo }>(`/requirements/${id}`, { method: 'PUT', body: JSON.stringify(data) })
        .then(r => ({ ...r, requirement: normalizeRequirement(r.requirement) })),
    updateStatus: (id: string, status: string) =>
      request<{ requirement: RequirementInfo }>(`/requirements/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
    approve: (id: string) =>
      request<{ requirement: RequirementInfo }>(`/requirements/${id}/approve`, { method: 'POST' }),
    /**
     * 批量批准需求下的待批任务。`dryRun` 只做预检（零副作用），用于确认弹窗；
     * 真实调用会逐条走既有 approveTask —— 标准任务立即开始，定时任务等原定
     * `nextRunAt` 触发（与单条批准同一默认）。每条 item 的 `timing` 就是这条事实。
     */
    approveTasksBulk: (id: string, opts?: { dryRun?: boolean }) =>
      request<{
        approved: Array<{ id: string; title: string; timing: 'now' | 'scheduled'; nextRunAt?: string }>;
        skipped: Array<{ id: string; title: string; reason: string }>;
        failed: Array<{ id: string; title: string; error: string }>;
        dryRun: boolean;
      }>(`/requirements/${id}/tasks/approve-bulk`, {
        method: 'POST',
        body: JSON.stringify({ dryRun: opts?.dryRun === true }),
      }),
    reject: (id: string, reason: string) =>
      request<{ requirement: RequirementInfo }>(`/requirements/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }),
    /** 需求闸「重新发起审批」入口 — re-open the approval gate after a 打回. */
    requestApproval: (id: string) => request<{ requirementId: string; approvalId: string }>(`/requirements/${id}/request-approval`, { method: 'POST' }),
    cancel: (id: string) => request<{ requirement: RequirementInfo }>(`/requirements/${id}/cancel`, { method: 'POST' }),
    delete: (id: string) => request(`/requirements/${id}`, { method: 'DELETE' }),
    getComments: (id: string) => request<{ comments: RequirementComment[] }>(`/requirements/${id}/comments`),
    getHistory: (id: string) => request<{ history: StatusTransitionInfo[] }>(`/requirements/${id}/history`),
    addComment: (id: string, content: string, authorName?: string, attachments?: Array<{ type: string; url: string; name: string }>, authorId?: string, mentions?: string[], replyTo?: string) =>
      request<{ comment: RequirementComment; /** Agents actually woken by this comment (server truth). */ notifiedAgentIds?: string[] }>(`/requirements/${id}/comments`, { method: 'POST', body: JSON.stringify({ content, authorId: authorId ?? 'human', authorName: authorName ?? 'User', authorType: 'human', attachments, mentions, replyTo }) }),
  },
  users: {
    list: (orgId?: string) => request<{ users: HumanUserInfo[] }>(`/users?orgId=${orgId ?? 'default'}`),
    create: (name: string, role: string, orgId?: string, email?: string, password?: string, teamId?: string) =>
      request<{ user: HumanUserInfo; inviteToken?: string; teamError?: string }>('/users', { method: 'POST', body: JSON.stringify({ name, role, orgId, email, password, teamId }) }),
    update: (id: string, data: { name?: string; role?: string; email?: string }) =>
      request<{ user: HumanUserInfo }>(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
    resetPassword: (id: string, password: string) =>
      request<{ ok: boolean }>(`/users/${id}/reset-password`, { method: 'POST', body: JSON.stringify({ password }) }),
    reinvite: (id: string) =>
      request<{ inviteToken: string }>(`/users/${id}/reinvite`, { method: 'POST' }),
    remove: (id: string) => request(`/users/${id}`, { method: 'DELETE' }),
  },
  teamTemplates: {
    list: (q?: string) => {
      const params = q ? `?q=${encodeURIComponent(q)}` : '';
      return request<{ templates: TeamTemplateInfo[] }>(`/team-templates${params}`);
    },
    get: (id: string) => request<{ template: TeamTemplateInfo }>(`/team-templates/${id}`),
  },
  ops: {
    dashboard: (period: '1h' | '24h' | '7d' = '24h') =>
      request<OpsDashboard>(`/ops/dashboard?period=${period}`),
  },
  agentMetrics: (id: string, period: '1h' | '24h' | '7d' = '24h') =>
    request<AgentMetrics>(`/agents/${id}/metrics?period=${period}`),
  usage: {
    summary: (orgId = 'default', period?: string) => {
      const params = new URLSearchParams({ orgId });
      if (period) params.set('period', period);
      return request<{
        usage: { orgId: string; period: string; llmTokens: number; toolCalls: number; messages: number; storageBytes: number };
        plan: { orgId: string; tier: string; limits: { maxAgents: number; maxTokensPerMonth: number; maxToolCallsPerDay: number; maxMessagesPerDay: number; maxStorageBytes: number } };
      }>(`/usage?${params}`);
    },
    agents: (orgId = 'default') =>
      request<{ agents: AgentUsageInfo[] }>(`/usage/agents?orgId=${orgId}`),
  },
  cu: {
    status: () => request<{ available: boolean; cuCost: number; cuRemaining: number; cuLimit: number; cuUsedToday?: number; totalCuUsed?: number }>('/cu/status'),
  },
  health: () => request<{ status: string; version: string; agents: number; latestVersion?: string; updateAvailable?: boolean; bindHost?: string; lanExposed?: boolean }>('/health'),
  system: {
    openPath: (path: string) =>
      request<{ ok: boolean }>('/system/open-path', { method: 'POST', body: JSON.stringify({ path }) }),
    /** 系统文件夹选择器（web 端唤起 OS 对话框）；ok=false 表示取消或不支持。 */
    pickDirectory: (title?: string) =>
      request<{ ok: boolean; path?: string; cancelled?: boolean; unsupported?: boolean }>('/system/pick-directory', { method: 'POST', body: JSON.stringify({ title: title ?? '' }) }),
    storage: () => request<StorageInfo>('/system/storage'),
    // 只取部署常量（数据目录路径），不触发全目录扫描。需要路径、不需要体积明细时用它。
    info: () => request<{ dataDir: string }>('/system/info'),
    orphans: () => request<OrphanInfo>('/system/storage/orphans'),
    purgeOrphans: (ids?: string[]) => request<PurgeResult>('/system/storage/orphans', {
      method: 'DELETE',
      body: ids ? JSON.stringify({ ids }) : undefined,
    }),
  },
  browser: {
    tabOwnership: () =>
      request<{ ownership: Array<{ pageId: number; agentId: string; agentName: string }> }>('/browser/tab-ownership'),
  },
  terminal: {
    sessionOwnership: () =>
      request<{ ownership: Array<{ terminalId: string; agentId: string; agentName: string }> }>('/terminal/session-ownership'),
  },
  settings: {
    getLlm: () => request<{ defaultProvider: string; providers: Record<string, { model: string; configured: boolean; displayName?: string }> }>('/settings/llm'),
    /** Local preferred org name (markus.json). Applied to Hub org on connect. */
    getOrg: () => request<{ org: { id: string; name: string } }>('/settings/org'),
    updateOrg: (name: string) =>
      request<{ ok: boolean; org: { id: string; name: string } }>('/settings/org', {
        method: 'PUT',
        body: JSON.stringify({ name }),
      }),
    /** Re-fetch OpenRouter member key from Hub and configure the Markus provider. */
    syncOpenRouter: () =>
      request<{ ok: boolean; settings?: { defaultProvider: string; providers: Record<string, { model: string; configured: boolean }> } }>(
        '/settings/llm/sync-openrouter',
        { method: 'POST', body: JSON.stringify({}) },
      ),
    getRouting: () => request<{ capabilityRouting: CapabilityRoutingConfigDTO }>('/settings/llm/routing'),
    updateRouting: (data: {
      capabilityRouting?: Partial<CapabilityRoutingConfigDTO>;
      routingDefaultModel?: { provider: string; model: string } | null;
      /** Org-wide reasoning-effort default; null clears it. */
      routingDefaultReasoningEffort?: string | null;
      defaultProvider?: string;
    }) =>
      request('/settings/llm', { method: 'POST', body: JSON.stringify(data) }),
    getAgent: () => request<{
      maxToolIterations: number;
      concurrent: { enabled: boolean; maxWorkers?: number; conflictPolicy?: 'auto' | 'report' };
      maxPendingTasksPerAgent: number;
      maxPendingRequirementProposals: number;
    }>('/settings/agent'),
    updateAgent: (settings: {
      maxToolIterations?: number;
      concurrent?: { enabled?: boolean; maxWorkers?: number; conflictPolicy?: 'auto' | 'report' };
      maxPendingTasksPerAgent?: number;
      maxPendingRequirementProposals?: number;
    }) =>
      request<{
        maxToolIterations: number;
        concurrent: { enabled: boolean; maxWorkers?: number; conflictPolicy?: 'auto' | 'report' };
        maxPendingTasksPerAgent: number;
        maxPendingRequirementProposals: number;
      }>('/settings/agent', { method: 'POST', body: JSON.stringify(settings) }),
    getBrowser: () => request<{ mode: 'embedded' | 'system-chrome'; elementSelection: 'direct' | 'jev'; bringToFront: boolean; remoteDebuggingPort: number; autoCloseTabs: boolean; autoClickAllowDialog: boolean; extensionBridgePort: number; extensionConnected: boolean }>('/settings/browser'),
    updateBrowser: (settings: { mode?: 'embedded' | 'system-chrome'; elementSelection?: 'direct' | 'jev'; bringToFront?: boolean; remoteDebuggingPort?: number; autoCloseTabs?: boolean; autoClickAllowDialog?: boolean }) =>
      request<{ mode: 'embedded' | 'system-chrome'; elementSelection: 'direct' | 'jev'; bringToFront: boolean; remoteDebuggingPort: number; autoCloseTabs: boolean; autoClickAllowDialog: boolean; extensionBridgePort: number; extensionConnected: boolean }>('/settings/browser', { method: 'POST', body: JSON.stringify(settings) }),
    testAutoClick: () => request<{
      checkResult: { platform: string; supported: boolean; accessibilityPermission: boolean; chromeRunning: boolean; binaryAvailable: boolean };
      openedAccessibilitySettings: boolean;
      clickResult: 'success' | 'no_permission' | 'chrome_not_running' | 'unsupported' | 'error';
      pageLoaded: boolean;
      pageTitle?: string;
      error?: string;
    }>('/settings/browser/test-auto-click', { method: 'POST' }),
    downloadExtensionZip: () => {
      const url = `${BASE}/settings/browser/extension.zip`;
      const headers: Record<string, string> = {};
      const token = localStorage.getItem('markus_token');
      if (token) headers['Authorization'] = `Bearer ${token}`;
      return fetch(url, { headers }).then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.blob();
      }).then(blob => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'markus-browser-extension.zip';
        a.click();
        URL.revokeObjectURL(a.href);
      });
    },
    openExtensionsPage: () => request<{ ok: boolean }>('/settings/browser/open-extensions-page', { method: 'POST' }),
    testConcurrentBrowserQuick: () => request<{
      connected: boolean;
      steps: Array<{ name: string; group: string; passed: boolean; durationMs: number; error?: string; detail?: string }>;
      totalDurationMs: number; passed: number; failed: number; summary: string;
    }>('/settings/browser/test-concurrent', { method: 'POST', body: JSON.stringify({ mode: 'quick' }) }),
    testConcurrentBrowserChaos: async (
      opts: { durationSec?: number; agents?: number },
      onEvent: (ev: { type: string; [k: string]: unknown }) => void,
    ): Promise<void> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const token = localStorage.getItem('markus_token');
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`${BASE}/settings/browser/test-concurrent`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode: 'chaos', durationSec: opts.durationSec ?? 120, agents: opts.agents ?? 3 }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        let currentEvent = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) { currentEvent = line.slice(7).trim(); }
          else if (line.startsWith('data: ')) {
            try { onEvent({ type: currentEvent || 'unknown', ...JSON.parse(line.slice(6)) }); } catch { /* skip */ }
            currentEvent = '';
          }
        }
      }
    },
    stopConcurrentBrowserTest: () => request<{ ok: boolean }>('/settings/browser/test-concurrent', { method: 'DELETE' }),
    getSearch: () => request<SearchSettingsStatus>('/settings/search'),
    updateSearch: (keys: { serperApiKey?: string; tavilyApiKey?: string; bingApiKey?: string; googleSearchApiKey?: string; googleSearchCx?: string; serpApiKey?: string; braveApiKey?: string; exaApiKey?: string; bochaApiKey?: string; useMarkusHosted?: boolean; markusSearchModel?: string; serperEnabled?: boolean; tavilyEnabled?: boolean; bingEnabled?: boolean; googleEnabled?: boolean; serpapiEnabled?: boolean; braveEnabled?: boolean; exaEnabled?: boolean; bochaEnabled?: boolean; language?: string }) =>
      request<SearchSettingsStatus>('/settings/search', { method: 'POST', body: JSON.stringify(keys) }),
    testSearch: (provider: string, extra?: { apiKey?: string; cx?: string }) =>
      request<{ ok: boolean; latencyMs?: number; count?: number; sample?: { title: string; url: string }; error?: string }>(
        '/settings/search/test',
        { method: 'POST', body: JSON.stringify({ provider, ...extra }) },
      ),
    getRemote: () => request<RemoteStatus>('/settings/remote'),
    enableRemote: () => request<{ ok: boolean; status: RemoteStatus }>('/settings/remote/enable', { method: 'POST' }),
    disableRemote: () => request<{ ok: boolean }>('/settings/remote/disable', { method: 'POST' }),
    // ── Tunnel-based remote access (T9) ──────────────────────────────────────
    // getRemoteV2 adapts whatever `/settings/remote` returns: a V2 payload passes
    // through, the legacy relay payload is mapped (see lib/remoteAccess.ts). This
    // lets the new wizard ship before T8 flips the server to V2.
    getRemoteV2: async (): Promise<RemoteStatusV2 | null> =>
      adaptRemoteStatus(await request<unknown>(REMOTE_LOCAL_ROUTES.status)),
    /** Detect which tunnel binaries are installed on this machine (cloudflared / tailscale). */
    remoteDetect: () =>
      request<{ cloudflared: boolean; tailscale: boolean }>(REMOTE_LOCAL_ROUTES.detect),
    remoteTunnelRestart: () =>
      request<{ ok: boolean; status?: unknown }>(REMOTE_LOCAL_ROUTES.tunnelRestart, { method: 'POST' }),
    /** Re-register / rotate the public address (quick tunnels get a new hostname on restart). */
    remoteTunnelRotate: () =>
      request<{ ok: boolean; publicUrl?: string }>(REMOTE_LOCAL_ROUTES.tunnelRotate, { method: 'POST' }),
    remoteTunnelStop: () =>
      request<{ ok: boolean }>(REMOTE_LOCAL_ROUTES.tunnelStop, { method: 'POST' }),
    /** Register / replace the public address (manual re-entry after a failed verify). */
    remoteTunnelRegister: (data: { kind: RemoteEndpointKind; publicUrl: string }) =>
      request<{ ok: boolean; publicUrl?: string }>(REMOTE_LOCAL_ROUTES.tunnelRegister, {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    /** Path B — build the Agent handoff for the remote-access setup.
     *  Previews only: the contract + prompt are built server-side (one source for
     *  what will run) and returned; the caller prefills `prompt` into the chosen
     *  Agent's Team-Chat composer. It does NOT send anything to the Agent.
     *  `agentId` is optional (the server recommends one). */
    remoteAgentSetup: (data: {
      kind: RemoteEndpointKind;
      platform?: Platform;
      agentId?: string;
      username?: string;
      instanceName?: string;
    }) =>
      request<{ ok: boolean; agentId?: string; contract?: AgentTunnelTaskContract; prompt?: string; error?: string }>(
        REMOTE_LOCAL_ROUTES.agentSetup,
        { method: 'POST', body: JSON.stringify(data) },
      ),
    /** Path B — candidate recipient Agents for the picker. */
    remoteSetupTargets: () =>
      request<RemoteSetupTargets>(REMOTE_LOCAL_ROUTES.agentSetupTargets),
    // Feishu *extensions* that have no generic equivalent (issue #340). The
    // generic credential read/write lives on the manifest endpoints below;
    // these three are the extras the generic form cannot express.
    sendFeishuTestMessage: (data: { chatId: string; instanceId?: string }) =>
      request<{ success: boolean; message?: string }>('/settings/integrations/feishu/test-message', { method: 'POST', body: JSON.stringify(data) }),
    listFeishuChats: () =>
      request<{ chats: Array<{ chatId: string; name: string; description?: string; avatar?: string }>; error?: string }>('/settings/integrations/feishu/chats'),
    registerFeishuApp: (data?: { label?: string; agentId?: string }) =>
      request<{ success: boolean; appId?: string; instanceId?: string; connected?: boolean; userInfo?: { open_id?: string; tenant_brand?: string }; error?: string; message?: string }>('/settings/integrations/feishu/register', { method: 'POST', body: JSON.stringify(data ?? {}) }),
    getFeishuRegisterStatus: () =>
      request<{ active: boolean; url?: string; expireIn?: number; status?: string; elapsed?: number }>('/settings/integrations/feishu/register/status'),
    // ── Generic, platform-manifest driven integrations (issue #340) ──────────
    // These serve every registered platform; the per-platform detail comes back
    // as `fields`/`secrets` on each status. Feishu's own extensions stay above.
    listIntegrations: () => request<PlatformListResponse>('/settings/integrations'),
    getIntegration: (platform: string) =>
      request<PlatformStatus>(`/settings/integrations/${encodeURIComponent(platform)}`),
    saveIntegration: (platform: string, body: Record<string, unknown>) =>
      request<PlatformStatus & { success?: boolean }>(
        `/settings/integrations/${encodeURIComponent(platform)}`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    deleteIntegration: (platform: string) =>
      request<{ success?: boolean; ok?: boolean }>(
        `/settings/integrations/${encodeURIComponent(platform)}`,
        { method: 'DELETE' },
      ),
    testIntegration: (platform: string, body?: Record<string, unknown>) =>
      request<TestConnectionResponse>(
        `/settings/integrations/${encodeURIComponent(platform)}/test`,
        { method: 'POST', body: JSON.stringify(body ?? {}) },
      ),
    // ── Bot instances (slice G5): one platform, many bots ───────────────────
    // Same manifest-driven shape as above, but addressed by *instance* id, so
    // two bots of one platform no longer share a single row of settings.
    listInstances: () => request<InstanceListResponse>('/settings/integrations/instances'),
    createInstance: (platform: string, label: string) =>
      request<{ instance: InstanceStatus }>('/settings/integrations/instances', {
        method: 'POST',
        body: JSON.stringify({ platform, label }),
      }),
    saveInstance: (id: string, body: Record<string, unknown>) =>
      request<{ instance: InstanceStatus }>(
        `/settings/integrations/instances/${encodeURIComponent(id)}`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    deleteInstance: (id: string) =>
      request<{ success?: boolean; ok?: boolean }>(
        `/settings/integrations/instances/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      ),
    testInstance: (id: string, body?: Record<string, unknown>) =>
      request<TestConnectionResponse>(
        `/settings/integrations/instances/${encodeURIComponent(id)}/test`,
        { method: 'POST', body: JSON.stringify(body ?? {}) },
      ),
    // Two-leg connection verification (outbound prompt → inbound reply). A
    // different question from `testInstance` above ("are the credentials
    // valid?"), so a different endpoint: this one proves the bot can actually
    // post into the conversation and that replies come back.
    startConnectionTest: (id: string, body?: { channelId?: string; channelName?: string }) =>
      request<{ test: ConnectionTestSnapshot }>(
        `/settings/integrations/instances/${encodeURIComponent(id)}/connection-test`,
        { method: 'POST', body: JSON.stringify(body ?? {}) },
      ),
    getConnectionTest: (id: string) =>
      request<ConnectionTestResponse>(
        `/settings/integrations/instances/${encodeURIComponent(id)}/connection-test`,
      ),
    listInstanceChannels: (id: string) =>
      request<InstanceChannelsResponse>(
        `/settings/integrations/instances/${encodeURIComponent(id)}/channels`,
      ),
    saveInstanceChannels: (id: string, channels: InstanceChannelBinding[]) =>
      request<{ instance: InstanceStatus }>(
        `/settings/integrations/instances/${encodeURIComponent(id)}/channels`,
        { method: 'PUT', body: JSON.stringify({ channels }) },
      ),
    getCodingTools: () => request<CodingToolsSettingsResponse>('/settings/coding-tools'),
    updateCodingTools: (data: { enabled?: boolean; tools?: Partial<Record<CodingToolName, CodingToolConfigDTO>> }) =>
      request<CodingToolsSettingsResponse>('/settings/coding-tools', { method: 'POST', body: JSON.stringify(data) }),
    detectCodingTools: () => request<{ tools: CodingToolDetection[] }>('/settings/coding-tools/detect'),
    detectCodingTool: (tool: CodingToolName) => request<CodingToolDetection>(`/settings/coding-tools/detect/${tool}`),
    authCodingTool: (tool: CodingToolName, method: 'cli_login' | 'api_key', apiKey?: string) =>
      request<{ success: boolean; method: string; authenticated?: boolean; error?: string; envVar?: string; output?: string }>(
        `/settings/coding-tools/${tool}/auth`,
        { method: 'POST', body: JSON.stringify({ method, apiKey }) },
      ),
    listCodingToolModels: (tool: CodingToolName) =>
      request<CodingToolModelsResponse>(`/settings/coding-tools/${tool}/models`),
    testCodingTool: (tool: CodingToolName) =>
      request<{ success: boolean; apiKeySource?: string | null; model?: string | null; detail?: string; error?: string; output?: string }>(
        `/settings/coding-tools/${tool}/test`,
        { method: 'POST' },
      ),
  },
  modelCatalog: {
    getByProvider: (provider: string) => request<{ provider: string; models: CatalogModel[] }>(`/models/catalog/${provider}`),
    getLive: (provider: string) => request<{ provider: string; models: CatalogModel[]; source: string; recommended?: string }>(`/models/live/${provider}`),
    getAll: (provider?: string) => {
      const qs = provider ? `?provider=${provider}` : '';
      return request<{ models?: CatalogModel[]; providers?: Record<string, CatalogModel[]> }>(`/models/catalog${qs}`);
    },
    getStatus: () => request<CatalogStatus>('/models/catalog/status'),
    /** Provider directory (id / label / envKey / baseUrl / default model) from the server. */
    providerCatalog: () =>
      request<{ providers: Array<{ id: string; label: string; envKey: string; baseUrl?: string; defaultModel: string }> }>(
        '/llm/provider-catalog',
      ),
    refresh: () => request<{ success: boolean; status: CatalogStatus }>('/models/catalog/refresh', { method: 'POST' }),
    validateKey: (provider: string, apiKey: string, baseUrl?: string) =>
      request<ValidateKeyResponse>('/models/validate-key', {
        method: 'POST',
        body: JSON.stringify({ provider, apiKey, baseUrl }),
      }),
  },
  skills: {
    list: () => request<{ skills: Array<{ name: string; version: string; description?: string; author?: string; category?: string; tags?: string[]; tools?: Array<{ name: string; description: string }>; requiredPermissions?: string[]; type: 'builtin' | 'filesystem' | 'imported'; sourcePath?: string; agentIds: string[] }> }>('/skills'),
    builtin: () => request<{ skills: Array<{ name: string; version: string; description?: string; author?: string; category?: string; tags: string[]; hasMcpServers: boolean; hasInstructions: boolean; requiredPermissions: string[]; installed: boolean; installedVersion?: string | null; updateAvailable?: boolean; i18n?: Record<string, { displayName?: string; description?: string }> }> }>('/skills/builtin'),
    /** Builtin template skills where the local copy is older than this Markus build. */
    updates: () => request<{
      updates: Array<{
        type: 'skill';
        name: string;
        displayName?: string;
        description?: string;
        installedVersion: string;
        availableVersion: string;
        localPath: string;
      }>;
      count: number;
    }>('/skills/updates'),
    registry: (source?: string) => request<{ skills: Array<{ name: string; description: string; category: string; source: string; sourceUrl: string; author: string; addedAt?: string }>; source: string; cached: boolean }>(`/skills/registry${source ? `?source=${source}` : ''}`),
    registrySkillhub: (opts?: { q?: string; category?: string; page?: number; limit?: number; sort?: string }) => {
      const params = new URLSearchParams();
      if (opts?.q) params.set('q', opts.q);
      if (opts?.category) params.set('category', opts.category);
      if (opts?.page) params.set('page', String(opts.page));
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.sort) params.set('sort', opts.sort);
      const qs = params.toString();
      return request<{ skills: Array<{ slug: string; name: string; description: string; description_zh?: string; version: string; homepage: string; tags: string[]; downloads: number; stars: number; installs: number; score: number }>; total: number; page: number; limit: number; categories: string[]; featured: string[]; cached: boolean }>(`/skills/registry/skillhub${qs ? `?${qs}` : ''}`);
    },
    registrySkillssh: (q?: string) =>
      request<{ skills: Array<{ name: string; author: string; repo: string; installs: string; url: string; description?: string }>; cached: boolean }>(`/skills/registry/skillssh${q ? `?q=${encodeURIComponent(q)}` : ''}`),
    import: (name: string, sourceUrl?: string, description?: string, category?: string) =>
      request('/skills/import', { method: 'POST', body: JSON.stringify({ name, sourceUrl, description, category }) }),
    install: (opts: { name: string; source?: string; slug?: string; sourceUrl?: string; description?: string; category?: string; version?: string; githubRepo?: string; githubSkillPath?: string }) =>
      request<{ installed: boolean; name: string; path: string; method: string }>('/skills/install', { method: 'POST', body: JSON.stringify(opts) }),
    /**
     * 202 `{deleted, name, jobId, removedFromAgents}` (packages/org-manager/src/routes/skills.ts).
     *
     * There is deliberately no `deletedFs` (it used to mean "already gone" and would now
     * mean "enqueued" — a renamed lie) and no `status` (it used to be a hardcoded 'done',
     * claiming work that had not happened yet). `jobId === null` means the file work
     * already finished inline. The directory is still on disk while a job runs, and
     * `GET /api/skills` re-scans well-known dirs, so a caller must not drop the entry
     * before the job is done.
     */
    uninstall: (name: string) =>
      request<{ deleted: boolean; name: string; jobId: string | null; removedFromAgents: string[] }>(`/skills/installed/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    getFilesMap: (name: string) =>
      request<{ files: Record<string, string> }>(`/skills/${encodeURIComponent(name)}/files`),
  },
  /**
   * Background deletion jobs (async team/agent/skill cleanup).
   *
   * There is no WebSocket event for these — polling is the contract. The client
   * never sends orgId: the endpoint is org-scoped from the session.
   */
  deletionJobs: {
    get: (id: string) =>
      request<DeletionJobResponse>(`/deletion-jobs/${encodeURIComponent(id)}`),
    list: (opts?: { statuses?: string[]; limit?: number }) => {
      const params = new URLSearchParams();
      if (opts?.statuses?.length) params.set('status', opts.statuses.join(','));
      if (opts?.limit) params.set('limit', String(opts.limit));
      const qs = params.toString();
      return request<DeletionJobsListResponse>(`/deletion-jobs${qs ? `?${qs}` : ''}`);
    },
    /** 202 { job, status: 'pending' }; 409 DELETION_JOB_NOT_FAILED when the job is not failed. */
    retry: (id: string) =>
      request<DeletionJobResponse & { status: 'pending' }>(`/deletion-jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  },
  // marketplace object removed — publishing now goes through Markus Hub
  builder: {
    artifacts: {
      list: () =>
        request<{ artifacts: Array<{ type: string; name: string; meta: Record<string, unknown>; path: string; updatedAt: string }> }>('/builder/artifacts'),
      get: (type: string, name: string) =>
        request<{ type: string; name: string; path: string; files: Record<string, string> }>(`/builder/artifacts/${type}s/${encodeURIComponent(name)}`),
      save: (mode: 'agent' | 'team' | 'skill', artifact: Record<string, unknown>) =>
        request<{ type: string; name: string; path: string }>('/builder/artifacts/save', { method: 'POST', body: JSON.stringify({ mode, artifact }) }),
      import: (type: 'agent' | 'team' | 'skill', name: string, files: Record<string, string>, source?: { type: string; hubItemId?: string; url?: string }, version?: string) =>
        request<{ type: string; name: string; path: string }>('/builder/artifacts/import', { method: 'POST', body: JSON.stringify({ type, name, files, source, version }) }),
      install: (type: string, name: string) =>
        request<Record<string, unknown>>(`/builder/artifacts/${type}s/${encodeURIComponent(name)}/install`, { method: 'POST' }),
      /**
       * 202 `{uninstalled, type, name, jobId, removedAgents, removedTeamId?}` (routes/skills.ts
       * uninstallMatch). `jobId` is `string | null`: null means the file work finished inline
       * (degraded backend with no job service), so there is nothing to poll. Callers bind the
       * tracked row straight from this jobId — they must not drop the return value and re-query
       * the job list (that compensation existed only because the old response omitted jobId).
       */
      uninstall: (type: string, name: string) =>
        request<{ uninstalled: boolean; type: string; name: string; jobId: string | null; removedAgents: string[]; removedTeamId?: string }>(`/builder/artifacts/${type}s/${encodeURIComponent(name)}/uninstall`, { method: 'POST' }),
      delete: (type: string, name: string) =>
        request<{ deleted: boolean }>(`/builder/artifacts/${type}s/${encodeURIComponent(name)}`, { method: 'DELETE' }),
      /** Auto-convert legacy Chinese / invalid folder names to a valid English kebab-case slug. */
      ensureSlug: (type: string, name: string) =>
        request<{
          converted: boolean;
          type: string;
          previousName?: string;
          name: string;
          slug: string;
          displayName?: string;
          path: string;
        }>(`/builder/artifacts/${type}s/${encodeURIComponent(name)}/ensure-slug`, { method: 'POST' }),
      /**
       * Prefer a no-op when the folder name is already a valid slug (avoids depending on
       * a newly added ensure-slug route). Falls back to local slug if the API is missing.
       */
      ensureSlugSafe: async (type: string, name: string, displayName?: string) => {
        const local = toPackageSlug(name);
        if (local && local === name) {
          return { converted: false as const, type, name, slug: local, displayName, path: '' };
        }
        try {
          return await api.builder.artifacts.ensureSlug(type, name);
        } catch (err) {
          if (local) {
            return { converted: false as const, type, name: local, slug: local, displayName, path: '' };
          }
          throw err;
        }
      },
      installed: () =>
        request<{ installed: Record<string, { agentId?: string; agentIds?: string[]; teamId?: string }> }>('/builder/artifacts/installed'),
    },
  },
  auth: {
    status: () => request<{ initialized: boolean; hasOwner: boolean; hasMultipleUsers: boolean }>('/auth/status'),
    init: (name: string, email: string, password: string) =>
      request<{ user: AuthUser; needsOnboarding?: boolean }>('/auth/init', { method: 'POST', body: JSON.stringify({ name, email, password }) }),
    login: (email: string, password: string) =>
      request<{ user: AuthUser; needsOnboarding?: boolean }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
    hubLogin: (hubToken: string, hubUser: { id: string; username: string; email?: string; displayName?: string; avatarUrl?: string }) =>
      request<{ user: AuthUser; needsOnboarding?: boolean; cloudAiReady?: boolean; cloudAiError?: string }>(
        '/auth/hub-login',
        { method: 'POST', body: JSON.stringify({ hubToken, hubUser }) },
      ),
    logout: () => request('/auth/logout', { method: 'POST' }),
    me: () => request<{ user: AuthUser }>('/auth/me'),
    changePassword: (currentPassword: string, newPassword: string) =>
      request<{ ok: boolean }>('/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
    updateProfile: (name: string, email: string) =>
      request<{ user: AuthUser }>('/auth/profile', { method: 'PUT', body: JSON.stringify({ name, email }) }),
    updatePreferences: (prefs: { locale?: string; timezone?: string; guideHidden?: boolean }) =>
      request<{ ok: boolean; preferences: { locale?: string; timezone?: string; guideHidden?: boolean; [key: string]: unknown } }>('/auth/me/preferences', { method: 'PUT', body: JSON.stringify(prefs) }),
    setup: (token: string, password: string) =>
      request<{ ok: boolean; email: string }>('/auth/setup', { method: 'POST', body: JSON.stringify({ token, password }) }),
    inviteInfo: (token: string) =>
      request<{ name: string; email: string }>(`/auth/invite-info?token=${encodeURIComponent(token)}`),
    uploadAvatar: (image: string, type: 'user' | 'agent' = 'user', id?: string) =>
      request<{ avatarUrl: string }>('/avatars/upload', { method: 'POST', body: JSON.stringify({ image, type, id }) }),
  },
  sessions: {
    hasAny: () =>
      request<{ hasAny: boolean }>('/sessions/has-any'),
    /**
     * Mint a fresh chat session up-front (the "New Chat" button) so the FIRST
     * message already carries its own conversation identity. That identity is
     * what the backend's entity affinity keys on (`conv:<sessionId>`), so
     * without it two brand-new tabs are indistinguishable and get serialised.
     */
    create: (agentId: string) =>
      request<{ session: ChatSessionInfo }>(`/agents/${agentId}/sessions`, { method: 'POST' }),
    listByAgent: (agentId: string, limit = 10, page = 1) =>
      request<{ sessions: ChatSessionInfo[]; total: number; page: number; pageSize: number; hasMore: boolean }>(
        `/agents/${agentId}/sessions?page=${page}&limit=${limit}`
      ),
    /** Batch last-message previews for the Team sidebar (one request instead of per-agent N+1). */
    sidebarPreviews: (body: { agentIds: string[]; channels: string[] }) =>
      request<{
        agents: Record<string, { text?: string; at?: string; earliestCreatedAt?: string }>;
        channels: Record<string, { text: string; at: string }>;
      }>('/sidebar-previews', { method: 'POST', body: JSON.stringify(body) }),
    renameTitle: (sessionId: string, title: string) =>
      request<{ ok: boolean; session: ChatSessionInfo }>(
        `/sessions/${sessionId}/title`,
        { method: 'PATCH', body: JSON.stringify({ title }) }
      ),
    getMessages: (sessionId: string, limit = 30, before?: string) =>
      request<{ messages: ChatMessageInfo[]; hasMore: boolean }>(
        `/sessions/${sessionId}/messages?limit=${limit}${before ? `&before=${before}` : ''}`
      ),
    /**
     * Full execution trace for ONE message. History pages ship a lean view
     * (`metadata.segmentsTruncated`); this returns the unclipped original when
     * the user expands a process block.
     */
    getMessageDetail: (sessionId: string, messageId: string) =>
      request<{ message: ChatMessageInfo }>(
        `/sessions/${sessionId}/messages/${encodeURIComponent(messageId)}`
      ),
    /** 该会话的前缀缓存命中率。带 `messageId` 时绑定到那一条气泡（该回复所属那一轮）。 */
    cacheMetrics: (sessionId: string, messageId?: string) =>
      request<SessionCacheMetrics>(
        `/sessions/${encodeURIComponent(sessionId)}/cache-metrics${messageId ? `?messageId=${encodeURIComponent(messageId)}` : ''}`,
      ),
    /** Batched per-bubble usage for the loaded transcript (one request, not N). */
    messageUsages: (sessionId: string, messageIds: string[]) =>
      request<{ usages: Record<string, SessionCacheMetrics | null> }>(
        `/sessions/${encodeURIComponent(sessionId)}/message-usages`,
        { method: 'POST', body: JSON.stringify({ messageIds }) },
      ),
    /** Create a branch conversation from the latest completed assistant reply. */
    fork: (sessionId: string, messageId: string) =>
      request<{
        sessionId: string;
        agentId: string;
        title: string;
        metadata: NonNullable<ChatSessionInfo['metadata']>;
        parentSessionId: string;
        sourceMessageId: string;
        inheritedMessageCount: number;
      }>(`/sessions/${encodeURIComponent(sessionId)}/fork`, {
        method: 'POST',
        body: JSON.stringify({ messageId }),
      }),
    delete: (sessionId: string) => request(`/sessions/${sessionId}`, { method: 'DELETE' }),
    /**
     * @deprecated Retired: the backend no longer honours session-level model
     * overrides (see `ChatSessionInfo.metadata.modelOverride`). Kept only so an
     * older client that still calls it gets a valid response instead of a 404;
     * nothing in this app calls it any more.
     */
    setModelOverride: (sessionId: string, override: { provider: string; model: string } | null) =>
      request<{ modelOverride: { provider: string; model: string } | null }>(
        `/sessions/${sessionId}/model-override`,
        {
          method: 'PUT',
          body: JSON.stringify(override ?? { provider: '', model: '' }),
        },
      ),
    streamStatus: (agentId: string, sessionId: string) =>
      request<{ active: boolean; streamId?: string; messageId?: string; lastSeq?: number; status?: string }>(
        `/agents/${agentId}/sessions/${sessionId}/stream/status`,
      ),
    /**
     * 批量流存活性 —— 客户端对打开的 session tab 做兜底对账时用（一次请求覆盖全部 tab）。
     * `at` 是**服务端**时钟：客户端据此排序，晚到的旧结果不得覆盖更新的权威状态。
     */
    streamStatusBatch: (agentId: string, sessionIds: string[]) =>
      request<{ agentId: string; streaming: Record<string, boolean>; at?: number }>(
        '/sessions/stream/status',
        {
          method: 'POST',
          body: JSON.stringify({ agentId, sessionIds }),
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    /**
     * Reattach to an in-flight generation after page refresh.
     * Resolves on done/error; 204 means nothing active.
     */
    reattachStream: (
      agentId: string,
      sessionId: string,
      handlers: ChatStreamHandlers,
      signal?: AbortSignal,
      afterSeq = 0,
    ): Promise<{ content: string; sessionId?: string; segments?: StoredSegment[]; messageId?: string; attached: boolean; terminal: boolean }> => {
      return new Promise(async (resolve, reject) => {
        let fullContent = '';
        let resultSessionId: string | undefined = sessionId;
        let resultSegments: StoredSegment[] | undefined;
        // Server-persisted id of the reply, surfaced so the reattached bubble can
        // converge its synthetic id to it (see alignStreamedAgentId in useChatStream).
        let resultMessageId: string | undefined;
        let watchdog: ReturnType<typeof createStreamWatchdog> | null = null;
        try {
          const res = await fetch(
            `${BASE}/agents/${agentId}/sessions/${sessionId}/stream?afterSeq=${afterSeq}`,
            { method: 'GET', credentials: 'include', signal },
          );
          if (res.status === 204) {
            resolve({ content: '', sessionId, attached: false, terminal: false });
            return;
          }
          if (!res.ok) {
            reject(new Error(`API error: ${res.status}`));
            return;
          }
          const reader = res.body?.getReader();
          if (!reader) {
            reject(new Error('No reader'));
            return;
          }
          const decoder = new TextDecoder();
          let buffer = '';
          // 只有真正收到服务端终态（done）才算「回合结束」。socket 被切断时这里保持
          // false —— 调用方据此重连，而不是把半截回复定型成「已完成」。
          let sawTerminal = false;
          // 空转看门狗：重连时若连接再次死亡（无任何数据 60s），取消 reader，
          // 结束本次 attach（调用方据此清掉「思考中」），避免永久挂起。见 lib/streamResilience.ts。
          if (signal) {
            watchdog = createStreamWatchdog({
              signal,
              onStall: () => {
                reader.cancel().catch(() => {});
              },
            });
          }
          while (true) {
            const { done, value } = await reader.read();
            watchdog?.bump();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data: ')) continue;
              try {
                const event = JSON.parse(trimmed.slice(6)) as Record<string, unknown>;
                const type = event.type as string;
                if (type === 'snapshot') {
                  const snapSegs = (event.segments as StoredSegment[] | undefined) ?? [];
                  const snapContent = typeof event.content === 'string' ? event.content : '';
                  fullContent = snapContent;
                  if (snapSegs.length) resultSegments = snapSegs;
                  handlers.onSnapshot?.({ content: snapContent, segments: snapSegs });
                } else if (type === 'text_delta' && typeof event.text === 'string') {
                  // Snapshot attach skips historical ring events; these are live deltas.
                  fullContent += event.text;
                  handlers.onChunk?.(event.text);
                } else if (type === 'thinking_delta' && typeof event.thinking === 'string') {
                  dispatchThinkingDelta(handlers, event.thinking);
                } else if (type === 'done') {
                  fullContent = (event.content as string) || fullContent;
                  if (typeof event.sessionId === 'string') resultSessionId = event.sessionId;
                  if (typeof event.messageId === 'string') resultMessageId = event.messageId;
                  const doneSegments = event.segments as StoredSegment[] | undefined;
                  if (doneSegments) resultSegments = doneSegments;
                  // 真·回合终态 —— 只有这里才允许调用方定型气泡。
                  sawTerminal = true;
                  resolve({ content: fullContent, sessionId: resultSessionId, segments: resultSegments, messageId: resultMessageId, attached: true, terminal: true });
                  reader.cancel().catch(() => {});
                  watchdog?.stop();
                  return;
                } else if (type === 'error') {
                  reject(new Error((event.message as string) ?? (event.error as string) ?? 'Stream error'));
                  reader.cancel().catch(() => {});
                  watchdog?.stop();
                  return;
                } else if (type === 'thinking_commit' && typeof event.thinking === 'string') {
                  handlers.onCommit?.({ type: 'thinking_commit', content: event.thinking, createdAt: (event.createdAt as string) ?? new Date().toISOString() });
                } else if (type === 'text_commit' && typeof event.text === 'string') {
                  handlers.onCommit?.({ type: 'text_commit', content: event.text, createdAt: (event.createdAt as string) ?? new Date().toISOString() });
                } else if (type === 'agent_tool' && event.tool && event.phase) {
                  if (event.phase === 'start') {
                    handlers.onActivity?.({ tool: event.tool as string, phase: 'start', arguments: event.arguments });
                  } else if (event.phase === 'end') {
                    handlers.onActivity?.({
                      tool: event.tool as string,
                      phase: 'end',
                      success: event.success as boolean | undefined,
                      arguments: event.arguments,
                      result: event.result as string | undefined,
                      error: event.error as string | undefined,
                      durationMs: event.durationMs as number | undefined,
                    });
                  }
                } else if (type === 'subagent_progress' && event.tool) {
                  handlers.onActivity?.({
                    tool: event.tool as string,
                    phase: 'subagent_progress',
                    subagentEvent: event.subagentEvent as SubagentProgressEvent,
                  });
                } else if (type === 'heartbeat') {
                  handlers.onActivity?.({ tool: '', phase: 'heartbeat' });
                }
              } catch { /* skip */ }
            }
          }
          // Stream ended WITHOUT a terminal `done` — a TRANSPORT end, not a TURN end
          // (socket cut / proxy stall / watchdog). Report it as such so the caller
          // re-attaches instead of finalizing a half-rendered reply as "complete".
          watchdog?.stop();
          resolve({ content: fullContent, sessionId: resultSessionId, segments: resultSegments, messageId: resultMessageId, attached: true, terminal: sawTerminal });
        } catch (err) {
          watchdog?.stop();
          // Abort is not a successful attach — caller must not finalize the turn.
          reject(err);
        }
      });
    },
  },
  channels: {
    getMessages: (channel: string, limit = 30, before?: string) =>
      request<{ messages: ChannelMessageInfo[]; hasMore: boolean }>(
        `/channels/${encodeURIComponent(channel)}/messages?limit=${limit}${before ? `&before=${before}` : ''}`
      ),
    sendMessage: (channel: string, data: { text: string; senderId?: string; senderName?: string; mentions?: string[]; targetAgentId?: string; orgId?: string; humanOnly?: boolean; replyToId?: string; images?: string[]; fileNames?: string[] }) =>
      request<{
        userMessage: ChannelMessageInfo | null; agentMessage: ChannelMessageInfo | null;
        /** Set when the addressed agent is stopped by a human: nothing was queued for it. */
        agentStopped?: boolean;
        /** Server-supplied explanation for `agentStopped`, meant to be shown to the human. */
        notice?: string;
      }>(
        `/channels/${encodeURIComponent(channel)}/messages`,
        { method: 'POST', body: JSON.stringify(data) }
      ),
  },
  // ─── Governance ────────────────────────────────────────────────────
  governance: {
    getSystemStatus: () =>
      request<{ emergencyMode: boolean }>('/system/status'),
    emergencyStop: (reason?: string) =>
      request<{ status: string; message: string }>('/system/emergency-stop', { method: 'POST', body: JSON.stringify({ reason }) }),

    getAnnouncements: () =>
      request<{ announcements: AnnouncementInfo[] }>('/system/announcements'),
    createAnnouncement: (data: { title: string; message: string; priority: string; scope: string }) =>
      request<{ announcement: AnnouncementInfo }>('/system/announcements', { method: 'POST', body: JSON.stringify(data) }),

    getPolicy: () =>
      request<{ policy: GovernancePolicyInfo | null }>('/governance/policy'),
    setPolicy: (policy: GovernancePolicyInfo) =>
      request<{ policy: GovernancePolicyInfo }>('/governance/policy', { method: 'PUT', body: JSON.stringify(policy) }),
  },

  // ─── Approvals & Notifications ─────────────────────────────────────
  approvals: {
    list: (status?: string, opts?: { limit?: number; offset?: number }) => {
      const qs = new URLSearchParams();
      if (status) qs.set('status', status);
      if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
      if (opts?.offset !== undefined) qs.set('offset', String(opts.offset));
      const s = qs.toString();
      return request<{ approvals: ApprovalInfo[]; total: number; limit: number; offset: number }>(`/approvals${s ? `?${s}` : ''}`);
    },
    respond: (id: string, approved: boolean, respondedBy?: string, comment?: string, selectedOption?: string, answers?: UserInputAnswer[]) =>
      request<{ approval: ApprovalInfo }>(`/approvals/${id}`, { method: 'POST', body: JSON.stringify({ approved, respondedBy, comment, selectedOption, answers }) }),
  },
  notifications: {
    list: (userId?: string, unread?: boolean, opts?: { type?: string; limit?: number; offset?: number }) => {
      const params = new URLSearchParams();
      if (userId) params.set('userId', userId);
      if (unread) params.set('unread', 'true');
      if (opts?.type) params.set('type', opts.type);
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.offset) params.set('offset', String(opts.offset));
      return request<{ notifications: NotificationInfo[]; totalCount?: number; unreadCount?: number }>(`/notifications?${params}`);
    },
    create: (opts: { title: string; body: string; type?: string; priority?: string; metadata?: Record<string, unknown> }) =>
      request<{ notification: NotificationInfo }>('/notifications', { method: 'POST', body: JSON.stringify(opts) }),
    markRead: (id: string) => request<{ success: boolean }>(`/notifications/${id}`, { method: 'POST' }),
    markAllRead: (userId: string) => request<{ success: boolean; count: number }>('/notifications/mark-all-read', { method: 'POST', body: JSON.stringify({ userId }) }),
  },

  // ─── Unread Tracking ───────────────────────────────────────────────
  unread: {
    getCounts: () => request<{ counts: Record<string, number>; sessionAgentMap: Record<string, string> }>('/unread'),
    markRead: (conversationKey: string, lastReadAt: string, lastReadId?: string) =>
      request<{ success: boolean }>('/unread/mark-read', { method: 'POST', body: JSON.stringify({ conversationKey, lastReadAt, lastReadId }) }),
    /** One request for many conversations — see /api/unread/mark-read-batch. */
    markReadBatch: (items: ReadonlyArray<{ conversationKey: string; lastReadAt: string; lastReadId?: string }>) =>
      request<{ success: boolean; count: number }>('/unread/mark-read-batch', { method: 'POST', body: JSON.stringify({ items }) }),
    markAllRead: () =>
      request<{ success: boolean }>('/unread/mark-all-read', { method: 'POST' }),
  },

  // ─── Message Search ───────────────────────────────────────────────
  messages: {
    search: (query: string, opts?: { scope?: 'all' | 'channel' | 'direct'; channel?: string; limit?: number; agentId?: string }) => {
      const params = new URLSearchParams({ q: query });
      if (opts?.scope) params.set('scope', opts.scope);
      if (opts?.channel) params.set('channel', opts.channel);
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.agentId) params.set('agentId', opts.agentId);
      return request<{ results: SearchResult[] }>(`/messages/search?${params}`);
    },
  },

  // ─── Activity Feed ────────────────────────────────────────────────
  activity: {
    list: (opts?: { limit?: number; type?: string }) => {
      const params = new URLSearchParams();
      if (opts?.limit) params.set('limit', String(opts.limit));
      if (opts?.type) params.set('type', opts.type);
      const qs = params.toString();
      return request<{ items: { id: string; type: string; title: string; body: string; timestamp: string; source: string; metadata?: Record<string, unknown> }[]; totalCount: number }>(`/activity${qs ? `?${qs}` : ''}`);
    },
  },

  // ─── Projects ──────────────────────────────────────────────────────
  milestones: {
    /** `progress` is derived server-side (single definition) — never recomputed in the UI. */
    list: (opts?: { projectId?: string; orgId?: string }) => {
      const params = new URLSearchParams();
      if (opts?.projectId) params.set('projectId', opts.projectId);
      if (opts?.orgId) params.set('orgId', opts.orgId);
      const qs = params.toString();
      return request<{ milestones: MilestoneInfo[] }>(`/milestones${qs ? `?${qs}` : ''}`);
    },
    get: (id: string) => request<{ milestone: MilestoneInfo }>(`/milestones/${id}`),
    create: (data: { projectId: string; name: string; description?: string; dueDate?: string | null }) =>
      request<{ milestone: MilestoneInfo }>('/milestones', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: { name?: string; description?: string; dueDate?: string | null }) =>
      request<{ milestone: MilestoneInfo }>(`/milestones/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    /** Requirements are unlinked (not deleted); `detachedRequirements` says how many. */
    remove: (id: string) =>
      request<{ deleted: boolean; detachedRequirements: number }>(`/milestones/${id}`, { method: 'DELETE' }),
  },

  projects: {
    list: (orgId?: string) => {      const qs = orgId ? `?orgId=${orgId}` : '';
      return request<{ projects: ProjectInfo[] }>(`/projects${qs}`);
    },
    get: (id: string) => request<{ project: ProjectInfo }>(`/projects/${id}`),
    create: (data: Partial<ProjectInfo>) =>
      request<{ project: ProjectInfo }>('/projects', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: Partial<ProjectInfo>) =>
      request<{ project: ProjectInfo }>(`/projects/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    delete: (id: string) =>
      request<{ deleted: boolean }>(`/projects/${id}`, { method: 'DELETE' }),
    syncKnowledge: (id: string, knowledgeRoots?: string[]) =>
      request<{ projectId: string; roots: string[]; scanned: number; registered: number; updated: number; outdated: number; errors: string[] }>(`/projects/${id}/knowledge/sync`, { method: 'POST', body: JSON.stringify({ knowledgeRoots }) }),

  },

  // ─── Knowledge (legacy, redirects to deliverables) ──────────────────
  knowledge: {
    search: (query: string, scope?: string, category?: string) => {
      const params = new URLSearchParams();
      if (query) params.set('query', query);
      if (scope) params.set('scope', scope);
      if (category) params.set('category', category);
      return request<{ results: KnowledgeEntryInfo[] }>(`/knowledge/search?${params}`);
    },
    contribute: (data: Partial<KnowledgeEntryInfo>) =>
      request<{ entry: KnowledgeEntryInfo }>('/knowledge', { method: 'POST', body: JSON.stringify(data) }),
    flagOutdated: (id: string, reason: string) =>
      request<{ status: string }>(`/knowledge/${id}/flag-outdated`, { method: 'POST', body: JSON.stringify({ reason }) }),
    verify: (id: string) =>
      request<{ status: string }>(`/knowledge/${id}/verify`, { method: 'POST', body: JSON.stringify({ verifiedBy: 'human' }) }),
    remove: (id: string) =>
      request<{ status: string }>(`/knowledge/${id}`, { method: 'DELETE' }),
  },

  // ─── Deliverables (unified) ──────────────────────────────────────────
  deliverables: {
    search: (opts?: { q?: string; projectId?: string; agentId?: string; taskId?: string; type?: string; status?: string; artifactType?: string; source?: 'agent' | 'knowledge'; offset?: number; limit?: number }) => {
      const params = new URLSearchParams();
      if (opts?.q) params.set('q', opts.q);
      if (opts?.projectId) params.set('projectId', opts.projectId);
      if (opts?.agentId) params.set('agentId', opts.agentId);
      if (opts?.taskId) params.set('taskId', opts.taskId);
      if (opts?.type) params.set('type', opts.type);
      if (opts?.status) params.set('status', opts.status);
      if (opts?.artifactType) params.set('artifactType', opts.artifactType);
      if (opts?.source) params.set('source', opts.source);
      if (opts?.offset) params.set('offset', String(opts.offset));
      if (opts?.limit) params.set('limit', String(opts.limit));
      return request<{ results: DeliverableInfo[]; total: number }>(`/deliverables?${params}`);
    },
    get: (id: string) =>
      request<{ deliverable: DeliverableInfo }>(`/deliverables/${id}`)
        .then(r => ({ ...r, deliverable: normalizeDeliverable(r.deliverable) })),
    create: (data: Partial<DeliverableInfo>) =>
      request<{ deliverable: DeliverableInfo }>('/deliverables', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: Partial<DeliverableInfo>) =>
      request<{ deliverable: DeliverableInfo }>(`/deliverables/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    remove: (id: string) =>
      request<{ status: string }>(`/deliverables/${id}`, { method: 'DELETE' }),
    verify: (id: string) =>
      request<{ deliverable: DeliverableInfo }>(`/deliverables/${id}`, { method: 'PUT', body: JSON.stringify({ status: 'verified' }) }),
    checkHealth: (agentId?: string) => {
      const params = new URLSearchParams();
      if (agentId) params.set('agentId', agentId);
      return request<{ missingFiles: string[] }>(`/deliverables/health?${params}`);
    },
  },

  // ─── Code Reviews ──────────────────────────────────────────────────
  codeReviews: {
    list: (taskId?: string, limit = 20) => {
      const params = new URLSearchParams();
      if (taskId) params.set('taskId', taskId);
      params.set('limit', String(limit));
      return request<{ reports: CodeReviewInfo[] }>(`/reviews?${params}`);
    },
    get: (id: string) => request<{ report: CodeReviewInfo }>(`/reviews/${id}`),
    run: (data: { taskId?: string; agentId?: string; description?: string }) =>
      request<CodeReviewInfo>('/reviews', { method: 'POST', body: JSON.stringify(data) }),
  },

  // ─── Reports ───────────────────────────────────────────────────────
  reports: {
    list: () => request<{ reports: ReportInfo[] }>('/reports'),
    get: (id: string) => request<{ report: ReportInfo }>(`/reports/${id}`),
    generate: (data: { period: string; scope: string; orgId?: string; projectId?: string }) =>
      request<{ report: ReportInfo }>('/reports/generate', { method: 'POST', body: JSON.stringify(data) }),
    approvePlan: (reportId: string, data: { approvedBy: string; comments?: string }) =>
      request<{ report: ReportInfo }>(`/reports/${reportId}/plan/approve`, { method: 'POST', body: JSON.stringify(data) }),
    rejectPlan: (reportId: string, data: { rejectedBy: string; reason: string }) =>
      request<{ report: ReportInfo }>(`/reports/${reportId}/plan/reject`, { method: 'POST', body: JSON.stringify(data) }),
    addFeedback: (reportId: string, data: { author: string; type: string; content: string; targetAgentIds?: string[]; actions?: Record<string, unknown>[] }) =>
      request<{ feedback: ReportFeedbackInfo }>(`/reports/${reportId}/feedback`, { method: 'POST', body: JSON.stringify(data) }),
    getFeedback: (reportId: string) =>
      request<{ feedback: ReportFeedbackInfo[] }>(`/reports/${reportId}/feedback`),
  },
  executionLogs: {
    get: (sourceType: string, sourceId: string) =>
      request<{ logs: ExecutionStreamEntryAPI[] }>(`/execution-logs?sourceType=${encodeURIComponent(sourceType)}&sourceId=${encodeURIComponent(sourceId)}`),
  },
  groupChats: {
    list: () => request<{ chats: GroupChatInfo[] }>('/group-chats'),
    create: (data: { name: string; memberIds: string[]; ownerId: string; memberTypes?: Record<string, string>; memberNames?: Record<string, string>; creatorId?: string; creatorName?: string }) =>
      request<{ chat: GroupChatInfo }>('/group-chats', { method: 'POST', body: JSON.stringify(data) }),
    getById: (id: string) => request<{ chat: GroupChatInfo }>(`/group-chats/${id}`),
    /**
     * `ownerId` 走 T7 的窄写通道：只写 `group_chat_members.role` 这一列。
     * `string` = 设为 owner（必须已是该群 agent 成员，否则后端 400）；
     * `null`   = 清空 owner；团队频道 `group:<teamId>` 请求 ownerId 会 400（owner 由 team manager 派生）。
     */
    update: (id: string, data: { name?: string; ownerId?: string | null }) =>
      request<{ ok: boolean; ownerId?: string | null }>(`/group-chats/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
    delete: (id: string) => request<{ ok: boolean }>(`/group-chats/${id}`, { method: 'DELETE' }),
    addMember: (id: string, memberId: string, memberType: string, memberName: string) =>
      request<{ ok: boolean }>(`/group-chats/${id}/members`, { method: 'POST', body: JSON.stringify({ memberId, memberType, memberName }) }),
    removeMember: (id: string, memberId: string) =>
      request<{ ok: boolean }>(`/group-chats/${id}/members/${memberId}`, { method: 'DELETE' }),
  },
  uploads: {
    /**
     * Upload files (base64 data URLs) to the server.
     * Returns server-managed URLs that can be used as attachment references.
     */
    upload: (files: Array<{ dataUrl: string; name: string }>, prefix?: string) =>
      request<{ files: Array<{ url: string; key: string; name: string }> }>('/uploads', {
        method: 'POST',
        body: JSON.stringify({ files, prefix }),
      }),
  },
  hubOrgs: {
    mine: () => hubRequest<{ orgs: Array<{ id: string; name: string; slug: string; role: string; memberCount: number; license: { id: string; plan: string; status: string; validUntil: string; maxSeats: number | null; isTrial?: boolean } | null }> }>('/orgs/mine'),
    get: (id: string) => hubRequest<{ org: { id: string; name: string; slug: string; ownerId: string; memberCount: number; role: string } }>(`/orgs/${id}`),
    update: (id: string, data: { name?: string }) => hubRequest<{ ok: boolean }>(`/orgs/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    create: (name: string) => hubRequest<{ id: string; name: string; slug: string }>('/orgs', { method: 'POST', body: JSON.stringify({ name }) }),
    members: (id: string) => hubRequest<{ members: Array<{ id: string; userId: string; role: string; status: string; joinedAt: string; username: string; email: string | null; displayName: string | null; avatarUrl: string | null }> }>(`/orgs/${id}/members`),
    invite: (id: string, data: { username?: string; email?: string; role?: string }) => hubRequest<{ ok: boolean; method: string }>(`/orgs/${id}/members`, { method: 'POST', body: JSON.stringify(data) }),
    removeMember: (orgId: string, userId: string) => hubRequest<{ ok: boolean }>(`/orgs/${orgId}/members/${userId}`, { method: 'DELETE' }),
    updateMemberRole: (orgId: string, userId: string, role: string) => hubRequest<{ ok: boolean }>(`/orgs/${orgId}/members/${userId}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    invitations: () => hubRequest<{ invitations: Array<{ orgId: string; orgName: string; invitedBy: string }> }>('/orgs/invitations'),
    acceptInvitation: (orgId: string) => hubRequest<{ ok: boolean }>(`/orgs/${orgId}/members/accept`, { method: 'POST' }),
    leave: (orgId: string) => hubRequest<{ ok: boolean }>(`/orgs/${orgId}/leave`, { method: 'POST' }),
  },
  workflows: {
    list: (teamId: string) =>
      request<{ workflows: WorkflowInfo[] }>(`/teams/${teamId}/workflows`),
    /**
     * 聚合读口（GET /api/workflow-templates）：Workflows tab 的 per-team list +
     * per-workflow runs 扇出（实测 13+3 请求）收成 1 个。条目 = WorkflowInfo 原样
     * + teamId + runs（同生产者，无第二种形状）。无 teamIds = 会话 org 全部团队。
     */
    templates: (teamIds?: string[], runsLimit?: number) => {
      const params = new URLSearchParams();
      if (teamIds && teamIds.length > 0) params.set('teamIds', teamIds.join(','));
      if (runsLimit != null) params.set('runsLimit', String(runsLimit));
      const qs = params.toString();
      return request<{ workflows: Array<WorkflowInfo & { teamId: string; runs: WorkflowRunInfo[] }> }>(`/workflow-templates${qs ? `?${qs}` : ''}`);
    },
    get: (teamId: string, name: string) =>
      request<{ template: WorkflowTemplateInfo; yaml?: string }>(`/teams/${teamId}/workflows/${encodeURIComponent(name)}`),
    create: (teamId: string, name: string, yaml: string) =>
      request<{ template: { name: string; displayName?: string; description: string; version: string; stepCount: number } }>(`/teams/${teamId}/workflows`, { method: 'POST', body: JSON.stringify({ name, yaml }) }),
    update: (teamId: string, name: string, yaml: string) =>
      request<{ template: { name: string; displayName?: string; description: string; version: string } }>(`/teams/${teamId}/workflows/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ yaml }) }),
    remove: (teamId: string, name: string) =>
      request<{ ok: boolean }>(`/teams/${teamId}/workflows/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    roles: (teamId: string, name: string) =>
      request<{ roles: WorkflowRoleCandidate[] }>(`/teams/${teamId}/workflows/${encodeURIComponent(name)}/roles`),
    listRuns: (teamId: string, name: string, limit?: number) =>
      request<{ runs: WorkflowRunInfo[] }>(`/teams/${teamId}/workflows/${encodeURIComponent(name)}/runs${limit ? `?limit=${limit}` : ''}`),
    startRun: (teamId: string, name: string, projectId: string, params?: Record<string, string>, roleMapping?: Record<string, string>) =>
      request<{ run: WorkflowRunInfo }>(`/teams/${teamId}/workflows/${encodeURIComponent(name)}/runs`, { method: 'POST', body: JSON.stringify({ projectId, params, roleMapping }) }),
    getRun: (runId: string) =>
      request<{ run: WorkflowRunInfo }>(`/workflow-runs/${runId}`),
    cancelRun: (runId: string) =>
      request<{ run: WorkflowRunInfo }>(`/workflow-runs/${runId}`, { method: 'DELETE' }),
    pauseRun: (runId: string) =>
      request<{ run: WorkflowRunInfo }>(`/workflow-runs/${runId}/pause`, { method: 'POST' }),
    resumeRun: (runId: string) =>
      request<{ run: WorkflowRunInfo }>(`/workflow-runs/${runId}/resume`, { method: 'POST' }),
  },
};

export interface ExecutionStreamEntryAPI {
  id: string;
  sourceType: string;
  sourceId: string;
  agentId: string;
  seq: number;
  type: 'status' | 'text' | 'tool_start' | 'tool_end' | 'error' | 'subagent_start' | 'subagent_progress' | 'subagent_end';
  content: string;
  metadata?: Record<string, unknown>;
  executionRound?: number;
  createdAt: string;
}

export function taskLogToStreamEntry(e: TaskLogEntry): ExecutionStreamEntryAPI {
  return {
    id: e.id, sourceType: 'task', sourceId: e.taskId, agentId: e.agentId,
    seq: e.seq, type: e.type as ExecutionStreamEntryAPI['type'],
    content: e.content, metadata: e.metadata, executionRound: e.executionRound,
    createdAt: e.createdAt,
  };
}

export function activityLogToStreamEntry(e: AgentActivityLogEntry, activityId: string, agentId: string): ExecutionStreamEntryAPI | null {
  if (e.type === 'llm_request') return null;
  return {
    id: `alog_${activityId}_${e.seq}`, sourceType: 'activity', sourceId: activityId, agentId,
    seq: e.seq, type: e.type as ExecutionStreamEntryAPI['type'],
    content: e.content, metadata: e.metadata,
    createdAt: e.createdAt,
  };
}

export interface WSEvent {
  type: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

/**
 * 服务端在 pending 审批**创建的那一刻**广播（`hitl-service.requestApproval` →
 * `emitApprovalRequested`）。契约冻结自后端制品，逐字段对齐：
 *   · `packages/org-manager/test/fixtures/approval-requested-v1.sample.json`
 *   · `docs/api/guides/websocket.md` §Contract: approval-requested v1
 * `payload.approval` 与 `GET /api/approvals` 的 `approvals[]` 条目逐字段相同
 * （后端整对象回显），`status` 在该事件里恒为 `'pending'`；可选字段只在 set
 * 时出现。消费端用 `lib/approvalRequested.ts` 的解析函数，不在各处各自断言。
 */
export interface ApprovalRequestedEvent {
  type: 'approval:requested';
  payload: { approval: ApprovalInfo };
  timestamp: string;
}

type WSEventHandler = (event: WSEvent) => void;

export class WSClient {
  private ws: WebSocket | null = null;
  private handlers = new Map<string, Set<WSEventHandler>>();
  private stateListeners = new Set<(connected: boolean) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private intentionalClose = false;
  private currentUserId: string | undefined;
  private reconnectAttempts = 0;
  /** ISO timestamp of the last received event, used for message recovery after reconnection */
  lastEventTimestamp: string | null = null;

  private static BACKOFF_BASE = 1000;
  private static BACKOFF_MAX = 30000;
  private static HEARTBEAT_INTERVAL = 25000;

  connect(userId?: string): void {
    if (userId !== undefined) this.currentUserId = userId;

    if (this.ws && (
      this.ws.readyState === WebSocket.CONNECTING ||
      this.ws.readyState === WebSocket.OPEN
    )) {
      if (userId !== undefined && this.ws.url && !this.ws.url.includes(`userId=${userId}`)) {
        this.ws.onclose = null;
        this.ws.close();
        this.ws = null;
      } else {
        return;
      }
    }

    this.intentionalClose = false;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams();
    if (this.currentUserId) params.set('userId', this.currentUserId);
    if (this.lastEventTimestamp) params.set('since', this.lastEventTimestamp);
    const qs = params.toString();
    const wsUrl = `${protocol}//${window.location.host}/ws${qs ? `?${qs}` : ''}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.startHeartbeat(ws);
      this.emitState(true);
    };

    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      try {
        const event = JSON.parse(e.data as string) as WSEvent;
        if (event.timestamp) this.lastEventTimestamp = event.timestamp;
        if (event.type === 'pong') return;
        const typeHandlers = this.handlers.get(event.type);
        if (typeHandlers) {
          for (const handler of typeHandlers) handler(event);
        }
        const allHandlers = this.handlers.get('*');
        if (allHandlers) {
          for (const handler of allHandlers) handler(event);
        }
      } catch { /* ignore parse errors */ }
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      this.emitState(false);
      if (this.intentionalClose) return;
      const delay = Math.min(
        WSClient.BACKOFF_BASE * Math.pow(2, this.reconnectAttempts),
        WSClient.BACKOFF_MAX,
      );
      this.reconnectAttempts++;
      this.reconnectTimer = setTimeout(() => this.connect(this.currentUserId), delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, WSClient.HEARTBEAT_INTERVAL);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  on(type: string, handler: WSEventHandler): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)?.delete(handler);
  }

  /**
   * Socket 当前是否 OPEN。连接状态的唯一事实源是 `readyState` 本身 ——
   * 消费方（如审批横幅的轮询兜底）读它，不在 UI 侧维护第二个布尔。
   */
  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /** 订阅连接状态迁移（open→true / close→false 各触发一次）。返回退订函数。 */
  onStateChange(listener: (connected: boolean) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  private emitState(connected: boolean): void {
    for (const listener of this.stateListeners) listener(connected);
  }
}

export const wsClient = new WSClient();

// ── Markus Hub API Client ────────────────────────────────────────────────────

let HUB_URL = typeof window !== 'undefined'
  ? (window as unknown as Record<string, string>).__MARKUS_HUB_URL__ ?? 'https://markus.global'
  : 'https://markus.global';
let _hubUrlReady: Promise<void> | null = null;

// Fetch hub URL from server config (overrides default if available),
// and sync existing Hub token to backend for agent tool access.
// Skip in preview/showcase mode (no backend available).
/** Fetch Hub identity for the current token and persist it (keeps UI in sync with billing). */
async function refreshHubUserFromToken(): Promise<HubUser | null> {
  if (!getHubToken()) return null;
  try {
    const data = await hubRequest<{ user: HubUser }>('/auth/me');
    if (data?.user?.id) {
      const token = getHubToken()!;
      saveHubAuth(token, data.user);
      return data.user;
    }
  } catch { /* token invalid — validateHubSession / hubRequest clear on 401 */ }
  return getHubUser();
}

async function refreshHubUrlFromSettings(): Promise<void> {
  if ((window as unknown as Record<string, boolean>).__MARKUS_PREVIEW__) return;
  try {
    const r = await request<{ hubUrl: string }>('/settings/hub');
    if (r.hubUrl) HUB_URL = r.hubUrl;
  } catch { /* keep default */ }
}

function ensureHubUrlLoaded(): Promise<void> {
  if (!_hubUrlReady) {
    _hubUrlReady = refreshHubUrlFromSettings().finally(() => { /* keep settled promise */ });
  }
  return _hubUrlReady;
}

if (!(window as unknown as Record<string, boolean>).__MARKUS_PREVIEW__) {
  _hubUrlReady = refreshHubUrlFromSettings()
    .then(async () => {
      const existingToken = localStorage.getItem('markus_hub_token');
      if (existingToken) {
        request('/settings/hub-token', { method: 'POST', body: JSON.stringify({ token: existingToken }) }).catch(() => {});
        // Token may exist without markus_hub_user (e.g. restored from disk only).
        // refreshHubUserFromToken → saveHubAuth already emits markus:hub-auth when state changes.
        void refreshHubUserFromToken();
      } else {
        try {
          // SECURITY (需求 9 / T6 P0-2): only restore a hub token from the
          // backend when we already have a valid local session. The server now
          // 401s this GET for unauthenticated clients, and the explicit
          // api.auth.me() gate prevents the login page from ever pulling a
          // server-side token into this browser's localStorage.
          await api.auth.me();
          const saved = await request<{ token: string | null }>('/settings/hub-token');
          if (saved.token) {
            localStorage.setItem('markus_hub_token', saved.token);
            await refreshHubUserFromToken();
          }
        } catch { /* not logged in / backend denied — do not restore */ }
      }
    })
    .catch(() => {});
}

const HUB_TOKEN_KEY = 'markus_hub_token';
const HUB_USER_KEY = 'markus_hub_user';

export interface HubUser {
  id: string;
  username: string;
  email?: string;
  displayName?: string;
  avatarUrl?: string;
}

export type HubVisibility = 'public' | 'org' | 'unlisted';
export type HubModerationStatus = 'pending' | 'approved' | 'rejected';

export interface HubItem {
  id: string;
  itemType: 'agent' | 'team' | 'skill';
  /** Skill facet: 'connector' = a skill whose value is the MCP servers it wires up. */
  subtype?: 'connector' | null;
  name: string;
  slug?: string;
  description: string;
  version: string;
  category: string;
  tags: string[];
  icon?: string;
  thumbnailUrl?: string;
  images?: Array<{ url: string; alt: string; order: number }>;
  priceCents?: number;
  currency?: string;
  donationsEnabled?: boolean;
  donationCount?: number;
  donationTotal?: number;
  purchasedByCurrentUser?: boolean;
  visibility?: HubVisibility;
  orgId?: string;
  moderationStatus?: HubModerationStatus;
  moderationNote?: string;
  pendingReview?: boolean;
  downloadCount: number;
  avgRating: string;
  ratingCount: number;
  /** curation signals */
  featured?: boolean;
  editorial?: string | null;
  trendingScore?: number;
  licenseAttribution?: string | null;
  createdAt: string;
  author: { id: string; username: string; displayName?: string; avatarUrl?: string };
  config?: Record<string, unknown>;
  readme?: string;
}

export interface HubMyItem {
  id: string;
  itemType: string;
  name: string;
  slug: string;
  description: string;
  version: string;
  visibility?: HubVisibility;
  orgId?: string;
  priceCents?: number;
  donationsEnabled?: boolean;
  moderationStatus?: HubModerationStatus;
  moderationNote?: string;
  pendingReview?: boolean;
  updatedAt: string;
}

export interface HubOrg {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export function getHubToken(): string | null {
  return localStorage.getItem(HUB_TOKEN_KEY);
}

/**
 * Restore Hub JWT from the backend (per-user, server requires auth) into
 * localStorage when the renderer cache is empty. Safe to call repeatedly.
 *
 * SECURITY (需求 9 / T6 P0-2): only restore when this browser already holds a
 * valid local session — the server 401s unauthenticated reads anyway, and a
 * local auth check here keeps the login page from ever pulling a token into
 * this browser's localStorage.
 */
export async function restoreHubTokenFromBackend(): Promise<string | null> {
  const existing = getHubToken();
  if (existing) return existing;
  try {
    await api.auth.me();
  } catch {
    return null;
  }
  try {
    const saved = await request<{ token: string | null }>('/settings/hub-token');
    if (saved.token) {
      localStorage.setItem(HUB_TOKEN_KEY, saved.token);
      // Refresh user quietly — do not fire markus:hub-auth here (login already
      // does). Extra events caused Overview/claim-modal refresh loops.
      void refreshHubUserFromToken();
      return saved.token;
    }
  } catch { /* backend unavailable / still unauthenticated */ }
  return null;
}

export function getHubUser(): HubUser | null {
  try {
    const raw = localStorage.getItem(HUB_USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

/**
 * Whether the current Hub user can install a paid item without buying again.
 * Matches Hub detail semantics: purchase row OR author (authors never appear in /purchases/mine).
 */
export function ownsHubItem(item: HubItem, purchasedIds?: Set<string> | null): boolean {
  if (item.purchasedByCurrentUser) return true;
  if (purchasedIds?.has(item.id)) return true;
  const me = getHubUser();
  if (!me?.id) return false;
  const authorId = item.author?.id ?? (item as { authorId?: string }).authorId;
  return !!authorId && authorId === me.id;
}

export function clearHubAuth(): void {
  localStorage.removeItem(HUB_TOKEN_KEY);
  localStorage.removeItem(HUB_USER_KEY);
  syncHubTokenToBackend(null);
  window.dispatchEvent(new CustomEvent('markus:hub-auth'));
}

/**
 * Local account logout is a LOCAL session event — it is not a Hub logout.
 * The Hub link (per-user token row + owner ~/.markus/hub-token) belongs to the
 * local account and survives a logout; re-login restores it through
 * restoreHubTokenFromBackend(). This only drops THIS browser's copy of the
 * Hub token so the next local account signing in on the same machine cannot
 * inherit it.
 */
export function clearHubLocalCache(): void {
  localStorage.removeItem(HUB_TOKEN_KEY);
  localStorage.removeItem(HUB_USER_KEY);
  window.dispatchEvent(new CustomEvent('markus:hub-auth'));
}

export function saveHubAuth(token: string, user: HubUser): void {
  const prevToken = localStorage.getItem(HUB_TOKEN_KEY);
  const prevUser = localStorage.getItem(HUB_USER_KEY);
  const nextUser = JSON.stringify(user);
  // Idempotent: validateHubSession → refreshHubUserFromToken used to re-save identical
  // auth and re-emit markus:hub-auth, which UserAccountMenu listened to with another
  // validate — flooding POST /settings/hub-token (~800/s) and starving the API server.
  if (prevToken === token && prevUser === nextUser) return;
  localStorage.setItem(HUB_TOKEN_KEY, token);
  localStorage.setItem(HUB_USER_KEY, nextUser);
  syncHubTokenToBackend(token);
  window.dispatchEvent(new CustomEvent('markus:hub-auth'));
}

function syncHubTokenToBackend(token: string | null): void {
  request('/settings/hub-token', { method: 'POST', body: JSON.stringify({ token }) }).catch(() => {});
}

/** Persist Hub connect OpenRouter member credentials (chat + search). */
async function syncOpenRouterCredentialsToBackend(opts: { openrouter?: OpenRouterConnect }): Promise<void> {
  if (!opts.openrouter?.key) return;
  await request('/settings/subscription-key', {
    method: 'POST',
    body: JSON.stringify({ openrouter: opts.openrouter }),
  }).catch(() => {});
}

// ── Hub sign-in handoff ──────────────────────────────────────────────────────
// Both flows share one server-side connect session that the app polls via
// /api/auth/connect-status (proxied through the local backend):
//   • Desktop (Electron): open the Hub connect page in the *system browser* and
//     let the OS route markus://auth back to the app. Polling is the built-in
//     fallback if the deep link is ever missed, so login always completes.
//   • Web: open a popup and poll (a plain browser has no OS deep-link handler).

interface OpenRouterConnect { key: string; baseUrl: string; modelsUrl: string }
interface ConnectStatus {
  ready?: boolean;
  token?: string;
  user?: HubUser;
  openrouter?: OpenRouterConnect;
}

async function fetchConnectStatus(sessionId: string): Promise<ConnectStatus | null> {
  try {
    // Lives under /auth (not /hub) on purpose: this poll runs from the login
    // page, before this browser has a session, and /api/hub is the authenticated
    // Hub data proxy behind the deny-by-default gate.
    return await request<ConnectStatus>(`/auth/hub-connect-status?session=${encodeURIComponent(sessionId)}&_t=${Date.now()}`);
  } catch { return null; }
}

async function applyHubConnect(data: ConnectStatus): Promise<void> {
  if (!data.token || !data.user) return;
  saveHubAuth(data.token, data.user);
  if (data.openrouter?.key) {
    await syncOpenRouterCredentialsToBackend({ openrouter: data.openrouter });
  }
  // Best-effort: push locally preferred org name (from onboarding) to Hub.
  void syncPreferredOrgNameToHub();
}

/** Rename the user's Hub org to match markus.json org.name when connected. */
export async function syncPreferredOrgNameToHub(): Promise<void> {
  if (!getHubToken()) return;
  try {
    const { org } = await request<{ org: { name: string } }>('/settings/org');
    const name = org?.name?.trim();
    if (!name || name === 'My Organization') return;
    const mine = await hubRequest<{ orgs: Array<{ id: string; name: string; role: string }> }>('/orgs/mine');
    const owned = (mine.orgs ?? []).find((o) => o.role === 'owner');
    if (!owned || owned.name === name) return;
    await hubRequest(`/orgs/${owned.id}`, { method: 'PUT', body: JSON.stringify({ name }) });
  } catch {
    /* best effort — hub-login also syncs server-side */
  }
}

interface DesktopBridge {
  openExternal: (url: string) => void | Promise<unknown>;
  focusWindow?: () => void | Promise<unknown>;
  onDeepLinkAuth?: (cb: (d: { session?: string }) => void) => void;
  peekPendingDeepLinkAuth?: () => Promise<string | null>;
  consumePendingDeepLinkAuth?: () => Promise<string | null>;
  clearPendingDeepLinkAuth?: () => Promise<void> | void;
}
function desktopBridge(): DesktopBridge | undefined {
  return (window as unknown as { markusDesktop?: DesktopBridge }).markusDesktop;
}

/**
 * Poll a known connect session until the Hub reports it ready (or timeout).
 * Used for the desktop cold-start case, where the app is launched by the
 * markus://auth deep link and adopts the session id it carries.
 * When the session is ready, always overwrite the local Hub token (stale tokens
 * must not short-circuit a fresh connect).
 */
export async function completeHubAuthFromSession(sessionId: string, timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await fetchConnectStatus(sessionId);
    if (data?.ready && data.token && data.user) {
      await applyHubConnect(data);
      return true;
    }
    await new Promise(r => setTimeout(r, 1200));
  }
  return false;
}

// Single global deep-link listener that forwards to whichever sign-in is active.
let _deepLinkAuthHandler: ((session: string) => void) | null = null;
desktopBridge()?.onDeepLinkAuth?.((d) => { _deepLinkAuthHandler?.(d?.session ?? ''); });

let _cancelDesktopHubAuth: (() => void) | null = null;

/** Cancel an in-flight desktop Hub sign-in (user clicked Cancel on Login). */
export function cancelHubAuth(): void {
  _cancelDesktopHubAuth?.();
  _hubAuthPromise = null;
}

function runDesktopHubAuth(sessionId: string, method: string | undefined, desktop: DesktopBridge): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let inFlight = false;
    const finish = (ok: boolean, err?: Error) => {
      if (settled) return;
      settled = true;
      _cancelDesktopHubAuth = null;
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      if (_deepLinkAuthHandler === onDeepLink) _deepLinkAuthHandler = null;
      if (ok) {
        void desktop.focusWindow?.();
        resolve();
      } else {
        reject(err);
      }
    };
    _cancelDesktopHubAuth = () => finish(false, new Error('Hub login cancelled'));
    const tryComplete = async () => {
      if (settled || inFlight) return;
      inFlight = true;
      try {
        const data = await fetchConnectStatus(sessionId);
        if (data?.ready && data.token && data.user) {
          await applyHubConnect(data);
          finish(true);
        }
      } finally {
        inFlight = false;
      }
    };
    // Deep-link accelerator: complete immediately when the OS routes the return
    // URL back. Ignore events for other sessions (a stale/overlapping sign-in).
    const onDeepLink = (session: string) => { if (!session || session === sessionId) void tryComplete(); };
    _deepLinkAuthHandler = onDeepLink;

    // Chromium throttles timers hard while the app is backgrounded (user is in
    // the system browser). Kick the poll as soon as Markus is focused again.
    const onFocus = () => { void tryComplete(); };
    const onVisibility = () => { if (document.visibilityState === 'visible') void tryComplete(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);

    let url = `${HUB_URL}/auth/connect?session=${encodeURIComponent(sessionId)}&redirect=${encodeURIComponent('markus://auth')}`;
    if (method) url += `&method=${encodeURIComponent(method)}`;
    void Promise.resolve(desktop.openExternal(url)).then(() => {
      void tryComplete();
    }).catch((err) => {
      finish(false, err instanceof Error ? err : new Error('Failed to open browser'));
    });

    const pollTimer = setInterval(() => { void tryComplete(); }, 1500);
    const timeoutTimer = setTimeout(() => finish(false, new Error('Hub login timed out')), 5 * 60_000);
  });
}

function runPopupHubAuth(sessionId: string, method?: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let url = `${HUB_URL}/auth/connect?session=${encodeURIComponent(sessionId)}`;
    if (method) url += `&method=${encodeURIComponent(method)}`;
    const w = 460, h = 580;
    const left = Math.round(window.screenX + (window.outerWidth - w) / 2);
    const top = Math.round(window.screenY + (window.outerHeight - h) / 2);
    const popup = window.open(url, 'markus_hub_auth', `popup=yes,width=${w},height=${h},left=${left},top=${top}`);

    if (!popup) {
      reject(new Error('Popup blocked by browser. Please allow popups for this site.'));
      return;
    }

    let settled = false;
    let finalCheckTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      clearInterval(pollTimer);
      clearInterval(closedTimer);
      if (finalCheckTimer) clearInterval(finalCheckTimer);
      document.removeEventListener('visibilitychange', onVisible);
    };

    const pollStatus = async () => {
      if (settled) return;
      const data = await fetchConnectStatus(sessionId);
      if (data?.ready && data.token && data.user) {
        settled = true;
        await applyHubConnect(data);
        cleanup();
        popup?.close();
        resolve();
      }
    };

    const pollTimer = setInterval(() => { void pollStatus(); }, 1500);

    const onVisible = () => { if (!settled && document.visibilityState === 'visible') void pollStatus(); };
    document.addEventListener('visibilitychange', onVisible);

    const closedTimer = setInterval(() => {
      if (settled) return;
      if (popup?.closed) {
        clearInterval(closedTimer);
        let retries = 0;
        finalCheckTimer = setInterval(async () => {
          if (settled) { clearInterval(finalCheckTimer!); return; }
          retries++;
          await pollStatus();
          if (retries >= 5 && !settled) {
            settled = true;
            cleanup();
            if (getHubToken()) resolve(); else reject(new Error('Hub login cancelled'));
          }
        }, 1000);
      }
    }, 500);
  });
}

export type EnsureHubAuthOpts = {
  /** Drop any cached Hub token and open a fresh sign-in (user-initiated reconnect). */
  force?: boolean;
  method?: string;
};

/**
 * Ensure a Hub session exists, launching the appropriate sign-in flow.
 * Desktop uses the system browser + markus://auth deep link; web uses a popup.
 * Resolves once the token is received and saved.
 *
 * With `{ force: true }`, clears a stale local token first — needed when the UI
 * shows "Connect" but localStorage still has an expired/invalid session (otherwise
 * this would no-op and the button would appear broken).
 */
let _hubAuthPromise: Promise<void> | null = null;
export function ensureHubAuth(methodOrOpts?: string | EnsureHubAuthOpts): Promise<void> {
  const opts: EnsureHubAuthOpts = typeof methodOrOpts === 'string'
    ? { method: methodOrOpts }
    : (methodOrOpts ?? {});

  if (opts.force) {
    // Cancel any in-flight non-forced auth and clear the stale session.
    _cancelDesktopHubAuth?.();
    _hubAuthPromise = null;
    if (getHubToken() || getHubUser()) clearHubAuth();
  } else if (getHubToken()) {
    return Promise.resolve();
  }
  if (_hubAuthPromise) return _hubAuthPromise;

  const sessionId = `cs_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const desktop = desktopBridge();
  const p = (async () => {
    // Avoid opening prod Hub while local/dev settings still loading.
    await ensureHubUrlLoaded();
    if (desktop) await runDesktopHubAuth(sessionId, opts.method, desktop);
    else await runPopupHubAuth(sessionId, opts.method);
  })();
  _hubAuthPromise = p;
  void p.catch(() => {}).finally(() => { if (_hubAuthPromise === p) _hubAuthPromise = null; });
  return p;
}

let _hubRefreshInFlight: Promise<void> | null = null;

/**
 * Sliding Hub session: exchange a soon-to-expire JWT for a fresh 7-day one
 * before it dies, so an actively used machine never hits "not connected".
 * Hub accepts POST /api/auth/refresh from any still-valid token (expired
 * tokens are 401 — renewal never resurrects a dead session).
 *
 * Runs inside hubRequest so every Hub call (plan, orgs, share, …) keeps the
 * session fresh without anyone remembering to call it. Deduped to one
 * in-flight request; a failed renewal keeps the current token and retries on
 * the next call (a 401 already cleared auth in hubRequest).
 */
async function refreshHubTokenIfDue(): Promise<void> {
  const token = getHubToken();
  if (!token || !hubTokenNeedsRefresh(token)) return;
  if (_hubRefreshInFlight) return _hubRefreshInFlight;
  _hubRefreshInFlight = (async () => {
    try {
      const data = await hubRequest<{ token: string; user: HubUser }>(
        '/auth/refresh',
        { method: 'POST' },
        { skipRefresh: true },
      );
      if (data?.token && data.user) saveHubAuth(data.token, data.user);
    } catch {
      /* Invalid/expired token → hubRequest already cleared auth on 401. */
    } finally {
      _hubRefreshInFlight = null;
    }
  })();
  return _hubRefreshInFlight;
}

async function hubRequest<T>(path: string, init?: RequestInit, opts?: { skipRefresh?: boolean }): Promise<T> {
  if (!opts?.skipRefresh && path !== '/auth/refresh') {
    await refreshHubTokenIfDue();
  }
  const token = getHubToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...init?.headers as Record<string, string> };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}/hub${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });
  const data = await res.json();
  if (res.status === 401 && token) {
    clearHubAuth();
  }
  if (!res.ok) {
    const err = new Error(data.error ?? `Hub HTTP ${res.status}`) as Error & {
      code?: string;
      retryAfterSeconds?: number;
      status?: number;
    };
    err.code = typeof data.code === 'string' ? data.code : undefined;
    err.retryAfterSeconds = typeof data.retryAfterSeconds === 'number' ? data.retryAfterSeconds : undefined;
    err.status = res.status;
    throw err;
  }
  return data as T;
}

/**
 * Probe whether the cached Hub token still works against the Hub API.
 * On 401, hubRequest already clears local auth.
 */
export async function validateHubSession(): Promise<boolean> {
  if (!getHubToken()) return false;
  try {
    // Probe only — do not refresh+saveHubAuth here (that re-emits hub-auth and can loop).
    await hubRequest('/user/plan');
    return true;
  } catch {
    // hubRequest clears the cached token only on a real 401. Any other failure
    // (offline, Hub 5xx, local proxy 502) says nothing about the session — treat
    // it as "still connected" instead of flashing "not connected" on a blip.
    return getHubToken() !== null;
  }
}

export const hubApi = {
  getUrl: () => HUB_URL,
  /** True when a Hub token is cached locally — not a live server check. Prefer validateHubSession(). */
  isAuthenticated: () => !!getHubToken(),
  getUser: getHubUser,
  logout: () => { clearHubAuth(); },
  /** Open Hub popup for login/register. Resolves when auth is complete. */
  ensureAuth: ensureHubAuth,
  validateSession: validateHubSession,
  login: async (email: string, password: string) => {
    const data = await hubRequest<{ user: HubUser; token: string }>('/auth/login', {
      method: 'POST', body: JSON.stringify({ email, password }),
    });
    saveHubAuth(data.token, data.user);
    return data;
  },
  register: async (username: string, email: string, password: string) => {
    const data = await hubRequest<{ user: HubUser; token: string }>('/auth/register', {
      method: 'POST', body: JSON.stringify({ username, email, password }),
    });
    saveHubAuth(data.token, data.user);
    return data;
  },
  search: (opts?: { type?: string; subtype?: string; q?: string; category?: string; sort?: string; page?: number; limit?: number }) => {
    const params = new URLSearchParams();
    if (opts?.type) params.set('type', opts.type);
    if (opts?.subtype) params.set('subtype', opts.subtype);
    if (opts?.q) params.set('q', opts.q);
    if (opts?.category) params.set('category', opts.category);
    if (opts?.sort) params.set('sort', opts.sort);
    if (opts?.page) params.set('page', String(opts.page));
    if (opts?.limit) params.set('limit', String(opts.limit));
    // 探索页按当前 UI 语言搜：Hub 侧 `resolveLocales` 用 `lang` 选 item 的标题/描述
    params.set('lang', i18n.language || 'en');
    const qs = params.toString();
    return hubRequest<{ items: HubItem[]; total: number }>(`/items${qs ? `?${qs}` : ''}`);
  },
  getItem: (id: string) => hubRequest<{ item: HubItem }>(`/items/${id}?lang=${encodeURIComponent(i18n.language || 'en')}`),
  download: async (id: string) => {
    await ensureHubAuth();
    try {
      return await hubRequest<{ config: unknown; name: string; itemType: string; version: string; files?: Record<string, string> }>(`/items/${id}/download`, { method: 'POST' });
    } catch (e) {
      if (!getHubToken()) { await ensureHubAuth(); return hubRequest<{ config: unknown; name: string; itemType: string; version: string; files?: Record<string, string> }>(`/items/${id}/download`, { method: 'POST' }); }
      throw e;
    }
  },
  publish: async (data: { itemType: string; name: string; slug?: string; description: string; category?: string; tags?: string[]; config: unknown; files?: Record<string, string>; readme?: string }) => {
    await ensureHubAuth();
    try {
      return await hubRequest<{ id: string; name: string; slug: string; updated?: boolean }>('/items', { method: 'POST', body: JSON.stringify(data) });
    } catch (e) {
      if (!getHubToken()) { await ensureHubAuth(); return hubRequest<{ id: string; name: string; slug: string; updated?: boolean }>('/items', { method: 'POST', body: JSON.stringify(data) }); }
      throw e;
    }
  },
  uploadImage: async (file: File): Promise<{ url: string; thumbnailUrl: string } | null> => {
    await ensureHubAuth();
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await fetch(`/api/hub/upload`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Authorization': `Bearer ${getHubToken()}` },
        body: formData,
      });
      if (!res.ok) return null;
      return await res.json() as { url: string; thumbnailUrl: string };
    } catch { return null; }
  },
  uploadMediaBatch: async (files: Array<{ key?: string; filename: string; base64: string }>): Promise<{ files: Array<{ key?: string; filename: string; url: string }>; errors: Array<{ key?: string; filename: string; error: string }> }> => {
    await ensureHubAuth();
    try {
      const res = await fetch(`/api/hub/deliverables/media`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${getHubToken()}`,
        },
        body: JSON.stringify({ files }),
      });
      if (!res.ok) return { files: [], errors: [{ filename: 'batch', error: `HTTP ${res.status}` }] };
      return await res.json() as { files: Array<{ filename: string; url: string }>; errors: Array<{ filename: string; error: string }> };
    } catch (err) {
      return { files: [], errors: [{ filename: 'batch', error: String(err) }] };
    }
  },
  publishViaProxy: async (payload: { itemType: string; name: string; slug?: string; description: string; category?: string; tags?: string[]; icon?: string; version?: string; config?: unknown; files?: Record<string, string>; readme?: string; thumbnailUrl?: string; images?: Array<{ url: string; alt: string; order: number }>; priceCents?: number; donationsEnabled?: boolean; visibility?: HubVisibility; orgId?: string }) => {
    await ensureHubAuth();
    try {
      return await hubRequest<{ id?: string; name?: string; slug?: string; error?: string; updated?: boolean; visibility?: HubVisibility; moderationStatus?: HubModerationStatus; pendingReview?: boolean }>('/items', { method: 'POST', body: JSON.stringify(payload) });
    } catch (e) {
      if (!getHubToken()) { await ensureHubAuth(); return hubRequest<{ id?: string; name?: string; slug?: string; error?: string; updated?: boolean; visibility?: HubVisibility; moderationStatus?: HubModerationStatus; pendingReview?: boolean }>('/items', { method: 'POST', body: JSON.stringify(payload) }); }
      throw e;
    }
  },
  updateItem: async (id: string, data: { priceCents?: number; donationsEnabled?: boolean; thumbnailUrl?: string; images?: Array<{ url: string; alt: string; order: number }> }) => {
    await ensureHubAuth();
    return hubRequest<{ ok: boolean }>(`/items/${id}`, { method: 'PUT', body: JSON.stringify(data) });
  },
  myItems: async () => {
    if (!getHubToken()) return { items: [] as HubMyItem[] };
    return hubRequest<{ items: HubMyItem[] }>('/items/mine');
  },
  browseItems: async (opts?: { type?: string; orgId?: string; q?: string; page?: number; limit?: number }) => {
    const params = new URLSearchParams();
    if (opts?.type) params.set('type', opts.type);
    if (opts?.orgId) params.set('orgId', opts.orgId);
    if (opts?.q) params.set('q', opts.q);
    if (opts?.page) params.set('page', String(opts.page));
    if (opts?.limit) params.set('limit', String(opts.limit ?? 50));
    const qs = params.toString();
    return hubRequest<{ items: HubItem[]; total: number }>(`/items${qs ? `?${qs}` : ''}`);
  },
  myOrgs: async () => {
    if (!getHubToken()) return { memberships: [] as HubOrg[] };
    return hubRequest<{ orgs: Array<{ id: string; name: string; slug: string; role: string }> }>('/orgs/mine').then(data => ({
      memberships: (data.orgs ?? []).map(o => ({ id: o.id, name: o.name, slug: o.slug, role: o.role })),
    }));
  },
  deleteItem: async (id: string) => {
    await ensureHubAuth();
    return hubRequest<{ ok: boolean }>(`/items/${id}`, { method: 'DELETE' });
  },
  purchases: {
    checkout: (itemId: string) =>
      hubRequest<{ ok?: boolean; checkoutUrl?: string; sessionId?: string; alreadyOwned?: boolean }>('/purchases/checkout', { method: 'POST', body: JSON.stringify({ itemId }) }),
    payWithEarnings: (itemId: string) =>
      hubRequest<{ ok?: boolean; purchaseId?: string; alreadyOwned?: boolean }>('/purchases/pay-with-earnings', { method: 'POST', body: JSON.stringify({ itemId }) }),
    mine: () =>
      hubRequest<{ purchases: Array<{ id: string; itemId: string; amount: number; createdAt: string }> }>('/purchases/mine'),
  },
  creator: {
    getBalance: () =>
      hubRequest<{ availableBalance: number; totalEarnings: number }>('/creator/balance'),
  },
  /**
   * 问题反馈 / 建议。截图先经 {@link hubApi.uploadImage} 拿到 Hub URL，
   * 再把 URL 数组传进来——Hub 侧只存快照，不重复处理上传。
   */
  feedback: {
    create: (data: {
      title: string;
      content?: string;
      contact?: string;
      images?: string[];
      appVersion?: string;
      platform?: string;
      locale?: string;
    }) => hubRequest<{ id: string; status: string }>('/feedback', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  },
  user: {
    plan: () => hubRequest<{
      orgId?: string | null;
      planType: string; planStatus: string;
      monthlyQuotaCu: number; cuUsed: number; cuResetAt: string | null;
      bonusCu: number; purchasedCu: number; windowQuotaCu: number;
      windowCuUsed?: number;
      totalConsumedThisPeriod?: number;
      /** Progress total = used + wallet remaining (survives B/P burns). */
      creditsBudgetCu?: number;
      memberCuLimit?: number | null;
      memberCuUsed?: number;
    }>('/user/plan'),
    cuStats: (days = 30, granularity: 'day' | 'hour' = 'day') =>
      hubRequest<{ stats: Array<{ period: string; model: string | null; totalCu: number; totalInput: number; totalOutput: number; totalCached: number; requestCount: number }>; granularity: string; days: number }>(
        `/user/cu/stats?days=${days}&granularity=${granularity}`
      ),
    /** Status of the one-time free starter credit claim. */
    claimFreeCreditsStatus: () => hubRequest<{
      claimable: boolean;
      claimed: boolean;
      claimedAt?: string | null;
      amountCu: number;
      bonusCu?: number;
      monthlyQuotaCu?: number;
      minAccountAgeSeconds: number;
      retryAfterSeconds: number;
      isOwner?: boolean;
    }>('/user/claim-free-credits'),
    /** Claim one-time free starter credits (bonusCu). May return TOO_SOON. */
    claimFreeCredits: () => hubRequest<{
      ok: boolean;
      alreadyClaimed?: boolean;
      claimedAt?: string;
      bonusCu?: number;
      monthlyQuotaCu?: number;
      grantedCu?: number;
      error?: string;
      code?: string;
      retryAfterSeconds?: number;
      minAccountAgeSeconds?: number;
    }>('/user/claim-free-credits', { method: 'POST' }),
    /**
     * 成长大使：邀请码 + 已邀请 / 已奖励统计。
     * 与 Hub 设置页「邀请奖励」同一数据源（`getReferralStats`），
     * 数值（`rewardCuPerPaid` / `claimBonusCu`）由服务端下发，前端不写死。
     */
    referral: () => hubRequest<{
      code: string;
      shareUrl: string;
      invitedCount: number;
      paidCount: number;
      rewardedCount: number;
      rewardCuTotal: number;
      rewardCuPerPaid: number;
      claimBonusCu: number;
      referredBy?: { userId: string; username: string } | null;
    }>('/user/referral'),
  },
};

/** English kebab-case package / Hub slug (mirrors @markus/shared). */
export const PACKAGE_SLUG_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export function isValidPackageSlug(s: string): boolean {
  return typeof s === 'string' && s.length >= 2 && s.length <= 64 && PACKAGE_SLUG_RE.test(s);
}

/** Normalize toward a package slug; null when input cannot become valid English kebab-case. */
export function toPackageSlug(s: string): string | null {
  const result = s.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return isValidPackageSlug(result) ? result : null;
}

/** Ensure a valid slug; Chinese / invalid names become a stable `pkg-<hash>`. */
export function ensurePackageSlug(raw: string): { slug: string; converted: boolean } {
  const input = String(raw || '').trim();
  if (isValidPackageSlug(input)) return { slug: input, converted: false };
  const normalized = toPackageSlug(input);
  if (normalized) return { slug: normalized, converted: normalized !== input };
  return { slug: kebab(input || 'package'), converted: true };
}

/** Convert a string to a kebab-case slug. Must match the server-side kebab() in @markus/shared. */
export function kebab(s: string, fallback?: string): string {
  const normalized = toPackageSlug(s);
  if (normalized) return normalized;
  if (fallback) {
    const fb = toPackageSlug(fallback);
    if (fb) return fb;
    if (isValidPackageSlug(fallback)) return fallback;
  }
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  return `pkg-${Math.abs(hash).toString(36)}`;
}
