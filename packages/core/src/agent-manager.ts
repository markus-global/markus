import { cpus } from 'node:os';
import {
  createLogger,
  agentId as genAgentId,
  generateId,
  stripInternalBlocks,
  type AgentConfig,
  type AgentAutonomy,
  type OrgTrustBoundaryPort,
  type AgentConcurrentConfig,
  type AgentProfile,
  type LLMAssignment,
  type AgentActivity,
  type IdentityContext,
  type HumanUser,
  type SystemAnnouncement,
  type PathAccessPolicy,
  type RoleTemplate,
  type RoleCategory,
  saveConfig,
  markusPath,
  type CodingToolName,
  type CodingToolConfig,
  type GoalConfig,
  type UserInputQuestion,
  type UserInputAnswer,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  MailboxPriorityLevel,
  type SignalAddressLookup,
} from '@markus/shared';
import { Agent, type AgentToolHandler, type AgentOptions } from './agent.js';
import type { SubscriptionPersistence } from './trigger.js';
import type { DelegationWorkUnitPort } from './tools/subagent.js';
import type { MailboxIdentityPort } from './mailbox.js';
import { AgentStoppedByHumanError, decideStart, type StartCause } from './agent-start-cause.js';
import { loopSessionId, resolveTarget } from './session-target.js';

/**
 * Peer agent as seen by `askAgent` (the `agent_ask_agent` tool).
 *
 * The options bag is typed with the REAL `sendMessage` signature on purpose.
 * An earlier version declared it as `o?: unknown`, which silently disabled the
 * compiler check and let `sourceType: 'a2a'` through. `'a2a'` is not a
 * `MailboxItemType`, so the mailbox had no registry entry for it →
 * `detectAbnormalCompletion()` returned "normal" → the item was marked
 * `completed` in 0 ms without ever running an LLM turn, and the caller's
 * responsePromise never resolved. The tool failed 100% of the time, silently.
 * Deriving the type from `Agent['sendMessage']` makes that class of typo a
 * compile error instead of a silent runtime no-op.
 */
type PeerSendOptions = NonNullable<Parameters<Agent['sendMessage']>[3]>;
type PeerAgent = {
  sendMessage: (
    message: string,
    senderId?: string,
    senderInfo?: { name?: string; role?: string },
    options?: PeerSendOptions,
  ) => Promise<string>;
};
import type { OrgContext } from './context-engine.js';
import type { LLMRouter } from './llm/router.js';
import { RoleLoader } from './role-loader.js';
import { EventBus } from './events.js';
import { initTokenCounter } from './token-counter.js';
import { createBuiltinTools } from './tools/builtin.js';
import { MCPClientManager } from './tools/mcp-client.js';
import { BrowserSessionManager } from './tools/browser-session.js';
import { createManagerTools, createPackageTools, createSecretaryTools, type SecretaryToolsContext } from './tools/manager.js';
import { createWorkflowTools, type WorkflowToolsContext } from './tools/workflow-tools.js';
import { createA2ATools, type A2AContext } from './tools/a2a.js';
import { createStructuredA2ATools } from './tools/a2a-structured.js';
import { createAgentTaskTools, type AgentTaskContext } from './tools/task-tools.js';
import { createProjectTools, type ProjectServiceBridge, type DeliverableServiceBridge, type ProjectToolsContext, type MilestoneServiceBridge } from './tools/project-tools.js';
import { extractTextFromFile } from './file-converter.js';
import { createOfficeGenerateTool } from './tools/office-generate.js';
import { createMemoryTools } from './tools/memory.js';
import { createMailboxTools, type MailboxToolContext } from './tools/mailbox-tools.js';
import { createFactTools } from './tools/fact-tools.js';
import { CLAIMS_DIR_MAX_ROWS, toClaimsRow, toFactView, type FactsPromptContext } from './facts/facts-block.js';
import type { FactService } from './facts/fact-service.js';
// C8-D: action-tool reachability — the whitelist is asserted against the live
// face at assembly (below), so an "always reachable" tool can never be missing
// without a loud failure.
import { assertActionToolReachability, toolFaceNames } from './capability-packs.js';
import { createAddressTools, type AddressBindingPort, type AddressToolContext } from './tools/address-tools.js';
import { createExternalSourceTools, type ExternalSourcePort, type ExternalSourceToolContext } from './tools/external-source-tools.js';
import { createOrgTools, type OrgQueryPort, type OrgToolContext } from './tools/org-tools.js';
import { createSettingsTools, type SettingsAgentContext } from './tools/settings.js';
import { createMultiModalTools } from './tools/multimodal.js';
import { createFeishuTools, type FeishuToolsConfig } from './tools/feishu.js';
import { createRecallTool, type RecallCallbacks } from './tools/recall.js';
import { createSessionTool, createMemorySessionRepo, type SessionRepo, type SessionCompactor, type SessionSlotStore, type SessionFragmentStore } from './tools/session.js';
import { SemanticMemorySearch, OpenAIEmbeddingProvider, LocalVectorStore } from './memory/semantic-search.js';
import type { SkillRegistry } from './skills/types.js';
import {
  buildSkillWarnings,
  setAgentSkillWarnings,
  getAgentSkillWarnings,
  type SkillWarnings,
} from './skill-warnings.js';
import { clickChromeAllowDialog } from './tools/chrome-dialog-clicker.js';
import { MarkusBrowserBridge } from './tools/markus-browser-bridge.js';
import { createBridgeToolHandlers, getBridgeToolDescriptors } from './tools/markus-browser-mcp.js';
import type { EmbeddedBrowserHost } from './tools/embedded-browser-host.js';
import type { EmbeddedTerminalHost } from './tools/embedded-terminal-host.js';
import {
  TerminalSessionManager,
  createTerminalToolHandlers,
} from './tools/terminal-session.js';
import { runQuickBrowserTest, runChaosBrowserTest, type BrowserTestResult, type ChaosEvent } from './tools/browser-test.js';
import { SecurityGuard, type SecurityPolicy } from './security.js';
import { DelegationManager, type TaskDelegation } from '@markus/a2a';
import type { TemplateRegistry } from './templates/registry.js';
import type { TemplateInstantiateRequest } from './templates/types.js';
import { join, dirname, resolve, sep } from 'node:path';
import { mkdirSync, readFileSync, existsSync, copyFileSync, rmSync, readdirSync, writeFileSync } from 'node:fs';

const log = createLogger('agent-manager');

/**
 * Resolve the task ID for submitForReview from **execution context only**:
 * ALS `getCurrentTaskId()` then `activeTasks` with status `in_progress`.
 * Does NOT guess from the TaskService board — outside a task session the
 * caller must pass `task_id` explicitly.
 */
function resolveCurrentTaskId(
  agentObj: Agent | undefined,
  ts: { getTask(id: string): { status: string } | undefined },
  agentId: string,
): string {
  const activeTasks = agentObj?.getActiveTasks?.() ?? [];

  const currentId = agentObj?.getCurrentTaskId?.();
  if (currentId && (activeTasks.length === 0 || activeTasks.some(t => t.taskId === currentId))) {
    const currentTask = ts.getTask(currentId);
    if (currentTask?.status === 'in_progress') return currentId;
    if (currentId && activeTasks.some(t => t.taskId === currentId)) {
      log.warn('Agent currentTaskId is no longer in_progress, searching activeTasks for a valid candidate', {
        agentId, currentTaskId: currentId, actualStatus: currentTask?.status,
      });
    }
  }

  for (const t of activeTasks) {
    const task = ts.getTask(t.taskId);
    if (task?.status === 'in_progress') return t.taskId;
  }

  // Clean up stale local activeTasks entries
  for (const t of activeTasks) {
    const task = ts.getTask(t.taskId);
    if (task && ['completed', 'failed', 'cancelled', 'archived'].includes(task.status)) {
      log.warn('Removing stale task from agent activeTasks', { agentId, taskId: t.taskId, status: task.status });
      agentObj?.removeActiveTask(t.taskId);
    }
  }

  if (activeTasks.length === 0) {
    throw new Error(
      'No active task execution context — cannot submit for review. Call `task_submit_review` from a task session (auto-fills task_id), or pass `task_id` explicitly.',
    );
  }
  throw new Error(
    `No in_progress task in execution context for agent ${agentId}. Active task IDs: [${activeTasks.map(t => t.taskId).join(', ')}]. Pass task_id explicitly if you are outside a task execution session.`,
  );
}

/** Validate an explicit task_id for submitForReview (no board guessing). */
function assertSubmittableTask(
  ts: { getTask(id: string): { status: string; assignedAgentId?: string } | undefined },
  taskId: string,
  agentId: string,
): { id: string; status: string; assignedAgentId?: string; reviewerId?: string } {
  const task = ts.getTask(taskId) as
    | { id?: string; status: string; assignedAgentId?: string; reviewerId?: string }
    | undefined;
  if (!task) throw new Error(`Task not found: ${taskId}`);
  if (task.assignedAgentId && task.assignedAgentId !== agentId) {
    throw new Error(
      `Cannot submit task ${taskId}: assigned to ${task.assignedAgentId}, not ${agentId}.`,
    );
  }
  if (task.status !== 'in_progress') {
    throw new Error(
      `Cannot submit task ${taskId}: status is "${task.status}", expected "in_progress".`,
    );
  }
  return { id: task.id ?? taskId, status: task.status, assignedAgentId: task.assignedAgentId, reviewerId: task.reviewerId };
}

/** Minimal interface that AgentManager needs from TaskService */
export interface RequirementServiceBridge {
  proposeRequirement(request: {
    orgId: string;
    title: string;
    description: string;
    priority?: string;
    source: string;
    createdBy: string;
    projectId?: string;
    tags?: string[];
  }): { id: string; title: string; status: string };
  listRequirements(filters?: {
    orgId?: string;
    status?: string;
    projectId?: string;
    createdBy?: string;
  }): Array<{
    id: string;
    title: string;
    description: string;
    status: string;
    priority: string;
    source: string;
    createdBy?: string;
    taskIds: string[];
  }>;
  updateRequirementStatus(
    id: string,
    status: string,
    userId?: string,
    actorType?: 'human' | 'agent' | 'system',
  ): { id: string; title: string; status: string };
  rejectRequirement(
    id: string,
    userId: string,
    reason: string
  ): { id: string; title: string; status: string };
  cancelRequirement(id: string, cancelledBy?: string, cancelledByType?: 'human' | 'agent' | 'system'): { id: string; title: string; status: string };
  updateRequirement(
    id: string,
    data: { title?: string; description?: string; priority?: string; tags?: string[]; projectId?: string | null; milestoneId?: string | null }
  ): { id: string; title: string; status: string };
  resubmitRequirement(
    id: string,
    updates?: { title?: string; description?: string; priority?: string; tags?: string[] }
  ): { id: string; title: string; status: string };
  getRequirement(id: string): {
    id: string; title: string; description: string; status: string;
    priority: string; source: string; createdBy?: string;
    approvedBy?: string; approvedAt?: string; rejectedReason?: string;
    taskIds: string[]; tags?: string[]; createdAt: string; updatedAt: string;
  } | undefined;
  getRequirementStatusHistory?(requirementId: string, limit?: number): unknown[];
  getActiveGoals?(orgId: string): Array<{ id: string; title: string; status: string; taskIds: string[]; goalConfig?: GoalConfig }>;
  enableGoalLoop?(reqId: string, config: { completionCriteria: string; maxIterations?: number; autoResume?: boolean }): Promise<void>;
  disableGoalLoop?(reqId: string): Promise<void>;
  getById?(id: string): { id: string; title: string; status: string; taskIds: string[]; goalConfig?: GoalConfig } | undefined;
}

export interface TaskServiceBridge {
  createTask(request: {
    orgId: string;
    title: string;
    description: string;
    priority?: string;
    assignedAgentId: string;
    reviewerId: string;
    reviewerType?: 'agent' | 'human';
    requirementId?: string;
    projectId?: string;
    blockedBy?: string[];
    createdBy?: string;
    creatorRole?: string;
    taskType?: string;
    notes?: string;
    acceptanceCriteria?: string;
    deadline?: string;
    scheduleConfig?: {
      cron?: string;
      every?: string;
      runAt?: string;
      timezone?: string;
      maxRuns?: number;
    };
  }): { id: string; title: string; status: string };
  listTasks(filters?: { orgId?: string; status?: string; assignedAgentId?: string; requirementId?: string; projectId?: string }): Array<{
    id: string;
    title: string;
    description: string;
    status: string;
    priority: string;
    updatedAt: string;
    assignedAgentId?: string;
    requirementId?: string;
  }>;
  queryTasks(opts?: {
    orgId?: string;
    status?: string;
    assignedAgentId?: string;
    priority?: string;
    projectId?: string;
    requirementId?: string;
    search?: string;
    sortBy?: string;
    sortOrder?: string;
    page?: number;
    pageSize?: number;
  }): {
    tasks: Array<{
      id: string;
      title: string;
      description: string;
      status: string;
      priority: string;
      updatedAt: string;
      assignedAgentId?: string;
      requirementId?: string;
    }>;
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
  updateTaskStatus(id: string, status: string, updatedBy?: string, internal?: boolean, skipAutoStart?: boolean, updatedByType?: 'human' | 'agent' | 'system'): { id: string; title: string; status: string };
  getTask(
    id: string
  ):
    | {
        id: string;
        title: string;
        description: string;
        status: string;
        priority: string;
        assignedAgentId?: string;
        reviewerId?: string;
        subtasks?: Array<{ id: string; title: string; status: string }>;
      }
    | undefined;
  assignTask(id: string, agentId: string, updatedBy?: string): { id: string; status: string };
  addTaskNote(id: string, note: string, author?: string): void;
  updateTask(id: string, data: { description?: string; blockedBy?: string[] }, updatedBy?: string): { id: string; title: string; status: string };
  rejectTask(id: string, userId?: string): { id: string; title: string; status: string };
  addSubtask(taskId: string, title: string): { id: string; title: string; status: string };
  completeSubtask(taskId: string, subtaskId: string): { id: string; title: string; status: string };
  cancelSubtask(taskId: string, subtaskId: string): { id: string; title: string; status: string };
  getSubtasks?(taskId: string): Array<{ id: string; title: string; status: string }>;
  submitForReview(taskId: string, deliverables: Array<{ type: string; reference: string; summary: string; diffStats?: unknown; testResults?: unknown }>, reviewerId?: string, completionSummary?: string): Promise<{ id: string; status: string }>;
  requestRevision(taskId: string, reason: string, author?: string): Promise<{ id: string; title: string; status: string }>;
  /** Re-open a pending task's creation-gate approval after a 打回 (see TaskService.requestTaskApproval). */
  requestTaskApproval?(taskId: string, actorId?: string): { taskId: string; approvalId: string };
  findDuplicateTasks?(orgId: string): Array<{ group: string; tasks: Array<{ id: string; title: string; status: string; createdAt: string }> }>;
  cleanupDuplicateTasks?(orgId: string): { cancelledIds: string[]; count: number };
  getTaskBoardHealth?(orgId: string): Record<string, unknown>;
  postTaskComment?(taskId: string, authorId: string, authorName: string, content: string, mentions?: string[], activityId?: string, opts?: { replyToId?: string }): Promise<{ id: string; comment?: Record<string, unknown> }>;
  postRequirementComment?(requirementId: string, authorId: string, authorName: string, content: string, mentions?: string[], activityId?: string, opts?: { replyToId?: string }): Promise<{ id: string; comment?: Record<string, unknown> }>;
  getRequirementComments?(requirementId: string): Array<{ id: string; authorId: string; authorName: string; content: string; replyToId?: string; replyToAuthor?: string; replyToContent?: string; createdAt: string }>;
  getTaskComments?(taskId: string): Promise<Array<{ id: string; authorId: string; authorName: string; content: string; replyToId?: string; replyToAuthor?: string; replyToContent?: string; createdAt: string }>>;
  getTaskStatusHistory?(taskId: string, limit?: number): unknown[];
  updateScheduleFields?(taskId: string, fields: { every?: string; cron?: string; maxRuns?: number; timezone?: string }): Promise<{ id: string; title: string; status: string }>;
}

export interface MCPServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface CreateAgentRequest {
  name: string;
  roleName?: string;
  orgId?: string;
  teamId?: string;
  agentRole?: 'manager' | 'worker';
  skills?: string[];
  heartbeatIntervalMs?: number;
  /** C10-C: autonomy axis — 'observe' = read-only tier (no self-initiated patrol). Default 'act'. */
  autonomy?: AgentAutonomy;
  tools?: AgentToolHandler[];
  orgContext?: OrgContext;
  enableSandbox?: boolean;
  mcpServers?: Record<string, MCPServerConfig>;
  securityPolicy?: SecurityPolicy;
  profile?: AgentProfile;
  /** Override model config: when provided with modelMode 'custom', agent uses this provider */
  llmProvider?: string;
  /** When true, skip copying template role files (caller will provide custom files) */
  skipTemplateCopy?: boolean;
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

export interface RoleFileDiff {
  file: string;
  agentContent: string | null;
  templateContent: string | null;
}

export interface RoleSyncResult {
  agentId: string;
  success: boolean;
  error?: string;
  synced: string[];
}

/**
 * Agent 私有 EventBus → manager EventBus 的**转发白名单**。
 *
 * 契约（由 `scripts/architecture-guard.mjs` 的 `event-reachability` 规则强制）：
 * 凡是在 agent 私有 bus 上 `emit`、又在 agent 私有 bus 之外被订阅的事件，必须登记在本表；
 * 否则订阅方（`cli/start.ts` 的 WS 广播、TaskService 的自愈等）永远收不到 —— 相关路径会静默
 * 变成死代码。历史事故（审计 P0-1）：`agent:incomplete` 漏登，导致「任务执行闭包丢失 → 自动
 * 重调度」这条自愈路径从引入至今不可达，任务可永久卡在 `in_progress`。
 */
export const AGENT_FORWARDED_EVENTS = [
  'agent:activity-log',
  'agent:activity_log',
  'agent:started',
  'agent:stopped',
  'agent:paused',
  'agent:resumed',
  'agent:focus-changed',
  'agent:message',
  'agent:notify-user',
  'agent:ui-layout',
  'agent:escalation',
  'agent:heartbeat-interval-changed',
  // P0-1：任务执行闭包丢失的自愈信号（agent.ts / attention.ts 在私有 bus 上 emit，
  // start.ts 在 manager bus 上订阅）。补登前该事件永不可达。
  'agent:incomplete',
  // P0-1 同族：实体亲和锁冲突（conflictPolicy:'report'）的可见性信号。
  'agent:entity-conflict',
  'task:completed',
  'task:failed',
  'mailbox:new-item',
  'attention:decision',
  'attention:state-changed',
  'attention:triage',
] as const;

/**
 * 把 agent 私有 bus 上的事件转发到 manager bus。
 *
 * 抽为纯函数，便于单测直接验证「agent bus emit → manager bus 收到」的可达性契约
 * （`test/agent-event-forwarding.test.ts`），而不必构造完整的 AgentManager。
 */
export function wireAgentEventForwarding(
  agentBus: EventBus,
  managerBus: EventBus,
  events: readonly string[] = AGENT_FORWARDED_EVENTS,
): void {
  for (const eventName of events) {
    agentBus.on(eventName, (payload: unknown) => {
      managerBus.emit(eventName, payload);
    });
  }
}

/**
 * C9-A：从一段文本里取第一个 `tsk_…` 主体 id。
 *
 * 纯正则、无推断：`tsk_` 前缀是平台自己的结构记号，用户点了名才命中；命中就注入那个 task
 * 的事实，没点名就什么都不做（聊天回合默认不注入任何 facts）。
 */
function firstTaskIdIn(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = text.match(/\btsk_[a-z0-9]{6,}/i);
  return m ? m[0] : undefined;
}

/**
 * 并发 worker 的**默认值**：由硬件推导，而不是一个魔数。
 *
 * 第一性原理：这个上限保护的是本机 CPU / 内存，它的合理值必然随机器规模变化，
 * 所以默认值只能由硬件决定 —— 写死 3 只对开发者的笔记本成立，在 18 核机器上等于
 * 让 15 个核空转（本轮 Owner 实遇）。
 *
 * `min(8, max(2, cores - 1))`：留一个核给主线程与 UI；上限 8 是因为并发不是免费的 ——
 * 每个 worker 都是一条独立的 LLM 流，再多也不会更快，只会把 provider 的速率限制
 * 和本地内存打满。4 核给 3，8 核给 7，16 核及以上封顶 8。
 *
 * 显式配置（POST /api/settings/agent → concurrent.maxWorkers）永远优先；本函数只是默认值。
 */
export function defaultMaxWorkers(cores: number = cpus().length): number {
  return Math.min(8, Math.max(2, cores - 1));
}

/**
 * The concrete milestone service (org-manager `MilestoneService`) as seen from core.
 *
 * Structural on purpose: core must not import org-manager. Every field is a fact or a command,
 * never cached state — progress in particular is computed on read by the service.
 */
export interface MilestoneServiceHandle {
  listWithProgress(filters: { orgId?: string; projectId?: string }): Array<{
    id: string; projectId: string; name: string; description: string; dueDate: string | null;
    progress: { total: number; done: number; active: number; blocked: number; percent: number };
  }>;
  getMilestone(id: string): { id: string; projectId: string; name: string; description: string; dueDate: string | null } | undefined;
  createMilestone(o: { orgId: string; projectId: string; name: string; description?: string; dueDate?: string | null; createdBy?: string }): { id: string; name: string };
  updateMilestone(id: string, d: { name?: string; description?: string; dueDate?: string | null }, actorId?: string): { id: string; name: string };
  deleteMilestone(id: string, actorId?: string): { deleted: boolean; detachedRequirements: number };
}

export class AgentManager {
  private agents = new Map<string, Agent>();
  private eventBus: EventBus;
  private llmRouter: LLMRouter;
  private roleLoader: RoleLoader;
  private dataDir: string;
  private sharedDataDir?: string;
  private mcpManager: MCPClientManager;
  private browserSessionManager: BrowserSessionManager;
  private terminalSessionManager: TerminalSessionManager;
  private remoteDebuggingPort = 0;
  private autoClickAllowDialog = false;
  private chromeAutoClickRunning = false;
  /** Selected browser backend: 'embedded' (built-in Electron) or 'system-chrome' (Chrome extension). */
  private browserMode: 'embedded' | 'system-chrome' = 'embedded';
  /**
   * Element-selection strategy. Orthogonal to `browserMode`: that one picks WHICH browser runs,
   * this one picks HOW the agent chooses the element to act on.
   */
  private browserElementSelection: 'direct' | 'jev' = 'direct';
  private browserBridge: MarkusBrowserBridge;
  /** Desktop-only: Electron WebContentsView CDP backend (preferred over npx when set). */
  private embeddedBrowserHost: EmbeddedBrowserHost | null = null;
  /** Desktop-only: node-pty right-panel terminal backend. */
  private embeddedTerminalHost: EmbeddedTerminalHost | null = null;
  private globalSecurityPolicy?: SecurityPolicy;
  private globalMcpServers?: Record<string, MCPServerConfig>;
  /** When set, register native Feishu send tools (incl. local image upload). */
  private feishuToolsConfig?: FeishuToolsConfig;
  private skillRegistry?: SkillRegistry;
  private skillSearcher?: (query: string) => Promise<Array<{ name: string; description: string; source: string; slug?: string; author?: string; githubRepo?: string; githubSkillPath?: string }>>;
  private skillInstaller?: (request: Record<string, unknown>) => Promise<{ installed: boolean; name: string; method: string }>;
  private skillImporter?: (request: { path: string; name?: string; targetDir?: string; force?: boolean; sourceUrl?: string }) => Promise<{ name: string; method: string; path: string }>;
  private userApprovalRequester?: (opts: {
    agentId: string; agentName: string; title: string; description: string;
    options?: Array<{ id: string; label: string; description?: string }>;
    questions?: UserInputQuestion[];
    allowFreeform?: boolean; priority?: string; relatedTaskId?: string;
  }) => Promise<{ approved: boolean; comment?: string; selectedOption?: string; answers?: UserInputAnswer[] }>;
  private userNotifier?: (opts: { type: string; title: string; body: string; priority?: string; actionType?: string; actionTarget?: string; metadata?: Record<string, unknown> }) => void;
  private runtimeViewerContext?: { locale?: string; timezone?: string };
  /** org-manager injects this so session_rename on cs_* sessions persists to Sqlite + broadcasts to UI. */
  private sessionTitleUpdater?: (sessionId: string, title: string) => void;
  private taskService?: TaskServiceBridge;
  private projectService?: ProjectServiceBridge;
  private milestoneService?: MilestoneServiceHandle;
  private deliverableService?: DeliverableServiceBridge;
  private webUiBaseUrl?: string;
  private semanticSearch?: SemanticMemorySearch;
  private requirementService?: RequirementServiceBridge;
  private agentAuditCallback?: (
    agentId: string,
    event: {
      type: string;
      action: string;
      tokensUsed?: number;
      durationMs?: number;
      success: boolean;
      detail?: string;
    }
  ) => void;
  private escalationHandler?: (agentId: string, reason: string) => void;
  private approvalHandler?: (
    agentId: string,
    request: { toolName: string; toolArgs: Record<string, unknown>; reason: string; taskId?: string; sessionId?: string; chatSessionId?: string }
  ) => Promise<{ approved: boolean; comment?: string }>;
  private stateChangeHandler?: (
    agentId: string,
    state: { status: string; tokensUsedToday: number; activeTaskIds: string[]; lastError?: string; lastErrorAt?: string; currentActivity?: AgentActivity; lastHeartbeat?: string }
  ) => void;
  private disabledChangeHandler?: (agentId: string, disabled: boolean) => void;

  /**
   * 人类明确停止的 agent —— **唯一的内存真相**（持久镜像 = `agents.disabled`）。
   *
   * 判据是「人类意图」，不是运行时的 `offline`：后者把「崩溃 / 未启动 / 被人类停止」
   * 混为一谈，于是 Agent 之间一条消息就能把人刚停止的 agent 拉起来（修复前的 P0）。
   */
  private humanStopped = new Set<string>();
  /** Grace timers for releasing scoped MCP processes after agent goes idle */
  private mcpReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private static readonly MCP_IDLE_GRACE_MS = 30_000;
  private activityCallbacks?: {
    onStart: (activity: AgentActivity & { agentId: string }) => void;
    onLog: (data: { activityId: string; agentId: string; seq: number; type: string; content: string; metadata?: Record<string, unknown>; workUnitRef?: string | null }) => void;
    onEnd: (activityId: string, summary: { endedAt: string; totalTokens: number; totalTools: number; success: boolean }) => void;
  };
  private recallCallbacks?: RecallCallbacks;
  /** 邮箱地址绑定端口（第六刀 C1）。未接线 ⇒ 地址工具不注册（见 setAddressBindingPort）。 */
  private addressBindingPort?: AddressBindingPort;
  private delegationManager: DelegationManager;
  private _maxToolIterations = Infinity;
  private _concurrentConfig?: AgentConcurrentConfig;
  private _maxPendingTasksPerAgent?: number;
  /**
   * 每个 agent 允许同时持有的**待审需求提案**上限。
   *
   * 为什么它与 `maxPendingTasksPerAgent` 同形：两者都是「每个 agent 的待办队列上限」
   * 这一类产品策略，不该一个可配一个硬编码（2026-11-27 Owner 指出：需求配额 3 既看不见
   * 也改不了，agent 提 3 条就瘫）。`undefined` = 未配置 → RequirementService 回退默认值。
   */
  private _maxPendingRequirementProposals?: number;
  private _codingToolsEnabled = false;
  private _codingToolsConfigs?: Record<string, CodingToolConfig>;
  private templateRegistry?: TemplateRegistry;
  private builderService?: { listArtifacts: (type?: 'agent' | 'team' | 'skill') => Array<{ type: string; name: string; description?: string }>; installArtifact: (type: 'agent' | 'team' | 'skill', name: string, teamId?: string) => Promise<{ type: string; installed: unknown }> };
  private hubClient?: { search: (opts?: { type?: string; query?: string }) => Promise<Array<{ id: string; name: string; type: string; description: string; author: string; version?: string; downloads?: number }>>; downloadAndInstall: (itemId: string) => Promise<{ type: string; installed: unknown }> };
  private teamUpdater?: (teamId: string, data: { name?: string; description?: string }) => Promise<{ id: string; name: string; description?: string }>;
  private teamCreator?: (orgId: string, name: string, description?: string) => Promise<{ id: string; name: string; description?: string }>;
  private orgTeamLister?: (orgId: string) => Array<{ id: string; name: string; description?: string; memberAgentIds: string[] }>;
  private agentConfigPersister?: (agentId: string, data: Record<string, unknown>) => Promise<void>;

  private groupChatHandlers?: {
    sendGroupMessage: (
      channelKey: string,
      message: string,
      senderId: string,
      senderName: string,
      replyToId?: string,
      /** Parent exchange (trace-style): outbound inherits it so a request and
       *  the answer it provokes share one chainId. Absent = new conversation. */
      chain?: { chainId?: string; depth?: number },
    ) => Promise<string>;
    createGroupChat: (
      name: string,
      creatorId: string,
      creatorName: string,
      memberIds: string[]
    ) => Promise<{ id: string; name: string }>;
    listGroupChats: () => Promise<
      Array<{ id: string; name: string; type: string; channelKey: string }>
    >;
    getChannelMessages?: (
      channelKey: string,
      limit: number,
      before?: string
    ) => Promise<{ messages: Array<{ id?: string; senderName: string; senderType: string; text: string; replyToId?: string; replyToSender?: string; replyToText?: string; createdAt: string }>; hasMore: boolean }>;
    getChatSessionMessages?: (
      sessionId: string,
      limit: number,
      before?: string,
      agentId?: string,
    ) => Promise<{ messages: Array<{ id?: string; role: string; text: string; createdAt: string }>; hasMore: boolean }>;
    ensureDmChannel?: (
      channelKey: string,
      member1: { id: string; name: string },
      member2: { id: string; name: string },
    ) => Promise<{ channelKey: string }>;
  };

  private buildDeliverableCallbacks(agentId: string, projectId?: string): Pick<
    ProjectToolsContext,
    'deliverableCreate' | 'deliverableSearch' | 'deliverableList' | 'deliverableUpdate' | 'deliverableRead'
  > {
    if (!this.deliverableService) return {};
    const ds = this.deliverableService;
    return {
      deliverableCreate: async (opts) => {
        // `tags` 是 string[] 直通：deliverable_create 不再 join 成逗号串，这里
        // 也就不该再 split。那段“join → split”往返正是把数组写成 `"a,b"` 的来源。
        const tags = opts.tags;
        return ds.create({
          type: opts.type as 'file' | 'directory',
          title: opts.title,
          summary: opts.summary,
          reference: opts.reference,
          format: opts.format,
          tags,
          agentId,
          // Prefer per-call project_id from the tool; fall back to callback-scoped project.
          projectId: opts.projectId ?? projectId,
          source: opts.source,
          knowledgeRoot: opts.knowledgeRoot,
          content: opts.content,
        });
      },
      deliverableSearch: async (opts) => {
        return ds.search({
          query: opts.query,
          projectId: opts.projectId,
          agentId: opts.agentId,
          type: opts.type,
          source: opts.source,
          limit: opts.limit,
        }).results;
      },
      deliverableList: async (opts) => {
        return ds.search({
          projectId: opts.projectId,
          agentId: opts.agentId,
          type: opts.type,
          status: opts.status,
          source: opts.source,
          limit: opts.limit,
        }).results;
      },
      deliverableUpdate: async (id, data) => {
        // string[] 直通（同 deliverableCreate：join→split 往返已删除）
        const tags = data.tags;
        return ds.update(id, {
          title: data.title,
          summary: data.summary,
          reference: data.reference,
          status: data.status,
          tags,
        });
      },
      deliverableRead: async ({ reference, projectId }) => {
        if (!reference) return null;
        // Knowledge-read prefix guard (T4 review suggestion ①): when the caller
        // scopes the read to a project, only allow files inside the project's
        // bound knowledge directories (knowledge_base_paths). This keeps the
        // knowledge tool from degrading into an arbitrary file-read primitive.
        if (projectId && this.projectService) {
          const roots = this.projectService.getProject(projectId)?.knowledgeBasePaths ?? [];
          // A project with NO bound knowledge roots has nothing to read — the
          // unbound case must not silently open arbitrary files.
          if (roots.length === 0) {
            log.warn('kb_read rejected: project has no knowledge base paths', { projectId });
            return null;
          }
          const resolvedRef = resolve(reference);
          const withinRoot = roots.some((root) => {
            const resolvedRoot = resolve(root);
            return resolvedRef === resolvedRoot || resolvedRef.startsWith(resolvedRoot + sep);
          });
          if (!withinRoot) return null;
        }
        // A missing file is not readable — report null so the tool returns an
        // error instead of a misleading success with empty content.
        if (!existsSync(reference)) return null;
        try {
          const content = await extractTextFromFile(reference);
          return { content, reference };
        } catch {
          return null;
        }
      },
    };
  }

  constructor(options: {
    llmRouter: LLMRouter;
    roleLoader?: RoleLoader;
    dataDir?: string;
    sharedDataDir?: string;
    eventBus?: EventBus;
    securityPolicy?: SecurityPolicy;
    mcpServers?: Record<string, MCPServerConfig>;
    feishuToolsConfig?: FeishuToolsConfig;
    skillRegistry?: SkillRegistry;
    taskService?: TaskServiceBridge;
    templateRegistry?: TemplateRegistry;
  }) {
    this.llmRouter = options.llmRouter;
    this.roleLoader = options.roleLoader ?? new RoleLoader();
    this.dataDir = options.dataDir ?? markusPath('agents');
    this.sharedDataDir = options.sharedDataDir;
    this.eventBus = options.eventBus ?? new EventBus();
    // P1-10：启动期接线 Anthropic 精确 token 计数。
    // 此前 `initTokenCounter()` 只在测试里被调用，生产启动路径从未启用它 →
    // Claude 全部走启发式估算，长上下文预算精度无保证（“入口存在、接线缺失”类）。
    // 按已配置的环境变量初始化；缺 key 时保持启发式，不影响启动。
    initTokenCounter({
      anthropicApiKey: process.env['ANTHROPIC_API_KEY'],
      anthropicBaseUrl: process.env['ANTHROPIC_BASE_URL'],
    });
    this.mcpManager = new MCPClientManager();
    this.mcpManager.setOnReconnect((serverName) => {
      this.triggerChromeDialogAutoClick(serverName);
    });
    // P1-11：MCP 工具清单变化（退出→[] / 连接→最新 tools/list）时保持可见，
    // 避免 stale 工具静默残留、新增工具不可见。
    this.mcpManager.setOnToolsChanged((serverName, tools) => {
      log.info('MCP tool set changed', {
        serverName,
        toolCount: tools.length,
        tools: tools.map(t => t.name),
      });
      this.eventBus.emit('agent:mcp-tools-changed', {
        serverName,
        toolCount: tools.length,
        toolNames: tools.map(t => t.name),
      });
    });
    this.browserSessionManager = new BrowserSessionManager();
    this.browserSessionManager.onOwnershipChange((event) => {
      this.eventBus.emit('browser:tab-ownership', event);
    });
    this.terminalSessionManager = new TerminalSessionManager();
    this.terminalSessionManager.onOwnershipChange((event) => {
      this.eventBus.emit('terminal:session-ownership', event);
    });
    this.browserBridge = new MarkusBrowserBridge();
    this.globalSecurityPolicy = options.securityPolicy;
    this.globalMcpServers = options.mcpServers;
    this.feishuToolsConfig = options.feishuToolsConfig;
    this.skillRegistry = options.skillRegistry;
    this.taskService = options.taskService;

    const embeddingApiKey = process.env['OPENAI_API_KEY'] ?? process.env['EMBEDDING_API_KEY'];
    if (embeddingApiKey) {
      const embeddingProvider = new OpenAIEmbeddingProvider({
        apiKey: embeddingApiKey,
        baseUrl: process.env['EMBEDDING_BASE_URL'] ?? process.env['OPENAI_BASE_URL'],
        model: process.env['EMBEDDING_MODEL'],
      });
      const vectorStore = new LocalVectorStore(this.dataDir);
      this.semanticSearch = new SemanticMemorySearch(embeddingProvider, vectorStore);
      this.semanticSearch.initialize().then(ok => {
        if (ok) log.info('Semantic memory search initialized (LocalVectorStore)');
        else log.warn('Semantic memory search initialization failed');
      }).catch(err => {
        log.warn('Semantic memory search init error', { error: String(err) });
      });
    }

    this.delegationManager = new DelegationManager();
    this.delegationManager.onDelegationReceived(async (envelope, delegation) => {
      const targetAgent = this.agents.get(envelope.to);
      if (!targetAgent) {
        log.warn('Delegation target agent not found', { to: envelope.to });
        return;
      }

      if (this.taskService) {
        const task = this.taskService.createTask({
          orgId: targetAgent.config.orgId,
          title: delegation.title,
          description: delegation.description,
          priority: delegation.priority ?? 'medium',
          assignedAgentId: envelope.to,
          reviewerId: envelope.from,
          createdBy: envelope.from,
          creatorRole: 'manager',
          notes: delegation.context,
          acceptanceCriteria: delegation.expectedOutput,
          deadline: delegation.deadline,
        });
        log.info('Delegation created real task', {
          taskId: task.id,
          delegatedTo: envelope.to,
          from: envelope.from,
          status: task.status,
        });
      } else {
        // No task service = an ASSEMBLY ERROR, not a routing decision: a delegation is work
        // owned by a task, so with no task there is no entity to open a session for. Route it
        // to the agent's Loop session — the one destination for signals without an identity
        // (M2) — instead of inventing a `sys_<sender>_<ts>` placeholder that nobody will ever
        // read again (and that makes the agent amnesiac by construction).
        log.warn('Delegation has no task service — routing to the Loop session, not a placeholder session', {
          to: envelope.to,
          from: envelope.from,
          title: delegation.title,
        });
        await targetAgent.sendMessage(
          `[Delegated Task from ${envelope.from}]\nTitle: ${delegation.title}\nDescription: ${delegation.description}\nPriority: ${delegation.priority}`,
          envelope.from,
          { name: envelope.from, role: 'manager' },
          { sourceType: 'a2a_message', scenario: 'a2a', sessionId: loopSessionId(envelope.to), waitForReply: false }
        );
      }
    });
    this.templateRegistry = options.templateRegistry;
    mkdirSync(this.dataDir, { recursive: true });
  }

  get maxToolIterations(): number {
    return this._maxToolIterations;
  }

  set maxToolIterations(value: number) {
    this._maxToolIterations = value <= 0 ? Infinity : value;
  }

  /**
   * Per-agent *pending-task* cap（智能体设置 → 任务上限）。
   *
   * 语义：该上限对**每个 agent 各自独立计数**生效（每个 agent 累计自己名下未
   * 终结任务数后与该值比较）。`undefined` 表示「未配置」→ TaskService 回退到
   * 治理策略默认值（20）。
   *
   * 单一事实源：唯一写入点 = POST /api/settings/agent（与 maxToolIterations /
   * concurrentConfig 同一条链路），落库 markus.json `agent.maxPendingTasksPerAgent`，
   * 启动时由 createServices 读回。本 getter 只被 TaskService.checkTaskLimits 读取。
   */
  get maxPendingTasksPerAgent(): number | undefined {
    return this._maxPendingTasksPerAgent;
  }

  set maxPendingTasksPerAgent(value: number | undefined) {
    this._maxPendingTasksPerAgent = value && value > 0 ? value : undefined;
  }

  /** 每个 agent 的待审需求提案上限；`undefined` = 未配置（回退默认值）。见字段注释。 */
  get maxPendingRequirementProposals(): number | undefined {
    return this._maxPendingRequirementProposals;
  }

  set maxPendingRequirementProposals(value: number | undefined) {
    this._maxPendingRequirementProposals = value && value > 0 ? value : undefined;
  }

  get concurrentConfig(): AgentConcurrentConfig | undefined {
    return this._concurrentConfig;
  }

  set concurrentConfig(value: AgentConcurrentConfig | undefined) {
    this._concurrentConfig = value;
    // 热传播：同步到所有已加载 agent 的 attention（无需重启进程）。
    for (const info of this.listAgents()) {
      try {
        const agent = this.getAgent(info.id);
        if (!agent) continue;
        const cfg = value ?? { enabled: true, maxWorkers: defaultMaxWorkers() };
        if (agent.config) agent.config.concurrent = cfg;
        // 统一并发闸：worker 数与任务并发上限一起改（applyConcurrency 内部同源计算）。
        // 旧实现只在 `enabled === true` 时下发，导致「运行中关掉并发」不会把
        // workerCount / 任务闸降回 1；这里始终下发，enabled:false ⇒ 两者都回 1。
        agent.applyConcurrency?.(cfg);
        agent.attention?.setConflictPolicy(cfg.conflictPolicy ?? 'auto');
      } catch { /* 单个 agent 传播失败不阻塞整体 */ }
    }
  }

  get codingToolsEnabled(): boolean {
    return this._codingToolsEnabled;
  }

  setCodingToolsConfig(config?: {
    enabled?: boolean;
    tools?: Record<string, {
      enabled?: boolean;
      binaryPath?: string;
      defaultArgs?: string[];
      timeoutMs?: number;
      env?: Record<string, string>;
      defaultModel?: string;
      maxBudgetPerSessionUsd?: number;
      approvalRequired?: boolean;
    }>;
  }): void {
    this._codingToolsEnabled = config?.enabled ?? false;
    if (config?.tools) {
      this._codingToolsConfigs = {};
      for (const [name, cfg] of Object.entries(config.tools)) {
        this._codingToolsConfigs[name] = {
          tool: name as CodingToolName,
          enabled: cfg.enabled ?? true,
          binaryPath: cfg.binaryPath,
          defaultArgs: cfg.defaultArgs,
          timeoutMs: cfg.timeoutMs,
          env: cfg.env,
          defaultModel: cfg.defaultModel,
          maxBudgetPerSessionUsd: cfg.maxBudgetPerSessionUsd,
          approvalRequired: cfg.approvalRequired,
        };
      }
    } else {
      this._codingToolsConfigs = undefined;
    }
  }

  private async registerCodingTools(agent: Agent): Promise<void> {
    // ── TEMPORARY DISABLING (2026-08) ─────────────────────────────────────────
    // 编程工具（Claude Code / Codex / Cursor）集成被判定为过度工程，暂从 agent
    // 工具面移除，避免出现在 agent 上下文中。agent 如需写代码，自行直接用
    // 文件/终端工具即可。要恢复时，删除下面两行 return 即可（连同下面的
    // !_codingToolsEnabled 检查一起恢复）。
    void agent;
    return;
    // ── /TEMPORARY DISABLING ──────────────────────────────────────────────────
    // if (!this._codingToolsEnabled) return;

    const { createCodingTools } = await import('./coding-tools/index.js');
    const codingTools = createCodingTools({
      serverUrl: this.webUiBaseUrl,
      getConfigs: () => this._codingToolsConfigs,
    });
    for (const tool of codingTools) {
      agent.registerTool(tool);
    }
  }

  setBrowserBringToFront(value: boolean): void {
    this.browserSessionManager.bringToFront = value;
  }

  setBrowserAutoCloseTabs(value: boolean): void {
    this.browserSessionManager.autoCloseTabs = value;
  }

  setBrowserRemoteDebuggingPort(port: number): void {
    this.remoteDebuggingPort = port;
  }

  setBrowserAutoClickAllowDialog(enabled: boolean): void {
    this.autoClickAllowDialog = enabled;
  }

  setBrowserMode(mode: 'embedded' | 'system-chrome'): void {
    this.browserMode = mode;
  }

  /**
   * 'direct' (default) = the model reads the a11y snapshot and picks the element itself.
   * 'jev' = code enumerates candidates and a decision model ranks them.
   */
  setBrowserElementSelection(mode: 'direct' | 'jev'): void {
    this.browserElementSelection = mode;
  }

  getBrowserElementSelection(): 'direct' | 'jev' {
    return this.browserElementSelection;
  }

  /**
   * Wire the Electron embedded-browser CDP host (desktop only).
   * When available, browser tools prefer this over npx chrome-devtools-mcp
   * so the agent operates on the same right-panel tabs the user sees.
   * The Chrome extension bridge still wins when connected (user's real Chrome).
   */
  setEmbeddedBrowserHost(host: EmbeddedBrowserHost | null): void {
    this.embeddedBrowserHost = host;
  }

  /**
   * Wire the Electron embedded-terminal PTY host (desktop only).
   * When available, terminal__* tools operate on the same right-panel tabs the user sees.
   */
  setEmbeddedTerminalHost(host: EmbeddedTerminalHost | null): void {
    this.embeddedTerminalHost = host;
    this.terminalSessionManager.setHost(host);
    // Register tools on already-loaded agents so host hot-wiring after create still works.
    if (host?.available()) {
      for (const [agentId, agent] of this.agents) {
        this.attachTerminalTools(agent, agentId);
      }
    }
  }

  /** Current agent→terminal ownership for right-panel UI badges. */
  getTerminalSessionOwnership(): Array<{ terminalId: string; agentId: string; agentName: string }> {
    return this.terminalSessionManager.listOwnership().map(({ terminalId, agentId }) => {
      let agentName = agentId;
      try {
        const agent = this.agents.get(agentId);
        if (agent) agentName = agent.config.name || agentId;
      } catch { /* agent may be mid-removal */ }
      return { terminalId, agentId, agentName };
    });
  }

  private attachTerminalTools(agent: Agent, agentId: string): void {
    const host = this.embeddedTerminalHost;
    if (!host?.available()) return;
    // Avoid duplicate registration if host is re-wired.
    if (agent.hasToolPrefix('terminal')) return;
    const handlers = this.terminalSessionManager.wrapToolHandlers(
      createTerminalToolHandlers(host),
      agentId,
    );
    for (const tool of handlers) agent.registerTool(tool);
  }

  startBrowserBridge(port?: number): void {
    if (port !== undefined) {
      this.browserBridge = new MarkusBrowserBridge(port);
    }
    this.browserBridge.onEvent((event, data) => {
      if (event === 'tab_closed') {
        const { pageId } = (data ?? {}) as { pageId?: number };
        this.browserSessionManager.handleTabClosed(pageId);
      }
    });
    this.browserBridge.start();
  }

  stopBrowserBridge(): void {
    this.browserBridge.stop();
  }

  get browserExtensionConnected(): boolean {
    return this.browserBridge.connected;
  }

  getBrowserBridge(): MarkusBrowserBridge {
    return this.browserBridge;
  }

  /** Current agent→page ownership for embedded-browser UI badges. */
  getBrowserTabOwnership(): Array<{ pageId: number; agentId: string; agentName: string }> {
    return this.browserSessionManager.listOwnership().map(({ pageId, agentId }) => {
      let agentName = agentId;
      try {
        const agent = this.agents.get(agentId);
        if (agent) agentName = agent.config.name || agentId;
      } catch { /* agent may be mid-removal */ }
      return { pageId, agentId, agentName };
    });
  }

  async runQuickBrowserTest(): Promise<BrowserTestResult> {
    // 'system-chrome' mode: the full quick test targets the Chrome extension bridge.
    // Default 'embedded' mode: run a lightweight check against the built-in browser.
    if (this.browserMode === 'system-chrome') {
      return runQuickBrowserTest(this.browserBridge, this.browserSessionManager);
    }
    return this.runEmbeddedBrowserQuickTest();
  }

  /**
   * Lightweight connectivity check for the embedded (built-in) browser backend.
   * Creates a throwaway about:blank page, evaluates a script, then closes it.
   * Returns the same BrowserTestResult shape the Settings UI already consumes.
   */
  private async runEmbeddedBrowserQuickTest(): Promise<BrowserTestResult> {
    const t0 = Date.now();
    const steps: BrowserTestResult['steps'] = [];
    const host = this.embeddedBrowserHost;

    const fail = (summary: string): BrowserTestResult => ({
      connected: false,
      steps,
      totalDurationMs: Date.now() - t0,
      passed: 0,
      failed: 0,
      summary,
    });

    if (!host || !host.available()) {
      return fail('Embedded browser not available (desktop host not injected or browser window closed)');
    }

    let created = 0;

    const step = async (group: string, name: string, fn: () => Promise<void>): Promise<void> => {
      const st = Date.now();
      try {
        await fn();
        steps.push({ name, group, passed: true, durationMs: Date.now() - st });
      } catch (err) {
        steps.push({
          name,
          group,
          passed: false,
          durationMs: Date.now() - st,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    await step('Setup', 'new_page (about:blank)', async () => {
      const r = await host!.callTool('new_page', { url: 'about:blank' });
      if (r.error) throw new Error(`Failed to create embedded page: ${r.error}`);
      const m = /(\d+):.*\[selected\]/.exec(r.content);
      if (!m) throw new Error(`Could not parse created pageId: ${String(r.content).slice(0, 80)}`);
      created = parseInt(m[1], 10);
    });

    await step('Verify', 'evaluate_script (document.title)', async () => {
      const r = await host!.callTool('evaluate_script', { expression: 'document.title' });
      if (r.error) throw new Error(r.error);
    });

    if (created > 0) {
      await step('Cleanup', 'close_page', async () => {
        const r = await host!.callTool('close_page', { pageId: created });
        if (r.error) throw new Error(r.error);
      });
    }

    const passed = steps.filter((s) => s.passed).length;
    const failed = steps.length - passed;
    return {
      connected: failed === 0 && created > 0,
      steps,
      totalDurationMs: Date.now() - t0,
      passed,
      failed,
      summary: failed === 0 ? 'Embedded browser OK' : `Embedded browser check failed (${failed}/${steps.length} steps)`,
    };
  }

  runChaosBrowserTest(opts: {
    durationMs?: number;
    agentCount?: number;
    signal?: AbortSignal;
  }): AsyncGenerator<ChaosEvent> {
    return runChaosBrowserTest(this.browserBridge, this.browserSessionManager, opts);
  }

  /**
   * When remoteDebuggingPort is configured, replace --autoConnect with
   * --browserUrl so that the chrome-devtools MCP server reuses a persistent
   * debugging connection instead of requesting a new permission each time.
   */
  private enrichChromeDevtoolsConfig(
    serverName: string,
    config: { command: string; args?: string[]; env?: Record<string, string> },
  ): { command: string; args?: string[]; env?: Record<string, string> } {
    if (serverName !== 'chrome-devtools' || this.remoteDebuggingPort <= 0) return config;
    const args = [...(config.args ?? [])];
    const autoIdx = args.indexOf('--autoConnect');
    if (autoIdx !== -1) args.splice(autoIdx, 1);
    if (!args.includes('--browserUrl') && !args.includes('--browser-url')) {
      args.push('--browserUrl', `http://127.0.0.1:${this.remoteDebuggingPort}`);
    }
    return { ...config, args };
  }

  /**
   * Native Feishu tools that cover gaps in lark-mcp (local image upload/send).
   * Register only — LIVE schemas require discover_tools (progressive disclosure).
   */
  private registerFeishuTools(agent: Agent): void {
    if (!this.feishuToolsConfig) return;
    try {
      const tools = createFeishuTools(this.feishuToolsConfig);
      const names: string[] = [];
      for (const tool of tools) {
        agent.registerTool(tool);
        names.push(tool.name);
      }
      log.info('Native Feishu tools registered (inactive until discover_tools)', {
        toolCount: tools.length,
        tools: names,
      });
    } catch (error) {
      log.warn('Failed to register native Feishu tools', { error: String(error) });
    }
  }

  /**
   * Trigger Chrome dialog auto-click with smart mutex.
   * Only one clicker process runs at a time. If triggered while already running,
   * it's a no-op (the running clicker will detect the dialog when it appears).
   */
  private triggerChromeDialogAutoClick(serverName: string): void {
    if (serverName !== 'chrome-devtools' || !this.autoClickAllowDialog) return;
    if (this.chromeAutoClickRunning) return;
    this.chromeAutoClickRunning = true;
    clickChromeAllowDialog(60)
      .catch((err) => { log.debug('Chrome dialog auto-click failed', { error: String(err) }); })
      .finally(() => { this.chromeAutoClickRunning = false; });
  }

  /**
   * Register chrome-devtools tools for an agent WITHOUT starting the MCP process.
   *
   * Tool handlers dynamically choose backend at CALL TIME:
   * - If the Chrome extension is connected, use the WebSocket bridge (no dialog, instant).
   * - Else if the Electron embedded browser host is available, use WebContentsView CDP.
   * - Otherwise, fall back to npx chrome-devtools-mcp (lazy-started on first call).
   *
   * This ensures agents created before the extension connects can still
   * use the bridge once it becomes available, and vice versa.
   */
  private async registerChromeDevtoolsLazy(
    agentId: string,
    serverName: string,
    serverConfig: { command: string; args?: string[]; env?: Record<string, string> },
  ): Promise<AgentToolHandler[]> {
    const toolDescriptors = getBridgeToolDescriptors();

    // Register npx config lazily so callToolScoped can auto-connect when needed.
    this.mcpManager.registerLazyScoped(serverName, serverConfig, agentId, toolDescriptors);

    let mcpTools: AgentToolHandler[] = toolDescriptors.map((tool) => ({
      name: `${serverName}__${tool.name}`,
      description: `[MCP:${serverName}] ${tool.description}`,
      inputSchema: tool.inputSchema,
      execute: async (args: Record<string, unknown>) => {
        if (this.browserMode === 'system-chrome') {
          // System Chrome mode: extension only — no embedded fallback.
          if (this.browserBridge.connected) {
            const result = await this.browserBridge.callTool(tool.name, args);
            if (result.error) return `Error: ${result.error}`;
            return result.content;
          }
          return `Browser backend unavailable: browser.mode is set to "system-chrome" but the Chrome extension is not connected. Open Settings → Browser Automation → switch to "内置浏览器", or install & connect the Chrome extension (tool: ${tool.name}).`;
        }
        // Default 'embedded' mode: prefer built-in browser, then extension, then npx.
        if (this.embeddedBrowserHost?.available()) {
          const result = await this.embeddedBrowserHost.callTool(tool.name, args);
          if (result.error) return `Error: ${result.error}`;
          return result.content;
        }
        if (this.browserBridge.connected) {
          const result = await this.browserBridge.callTool(tool.name, args);
          if (result.error) return `Error: ${result.error}`;
          return result.content;
        }
        // npx fallback — strip _pageId (npx MCP doesn't understand it;
        // tab selection is handled by ensureCorrectPage + select_page)
        const { _pageId, ...cleanArgs } = args;
        return this.mcpManager.callToolScoped(serverName, agentId, tool.name, cleanArgs);
      },
    }));

    mcpTools = this.browserSessionManager.wrapToolHandlers(mcpTools, agentId);
    this.browserSessionManager.setReconnector(agentId, serverName, async () => {
      if (!this.browserBridge.connected && !this.embeddedBrowserHost?.available()) {
        await this.mcpManager.disconnectServerScoped(serverName, agentId);
        await this.mcpManager.connectServerScoped(serverName, serverConfig, agentId);
      }
    });
    return mcpTools;
  }

  setTaskService(taskService: TaskServiceBridge): void {
    this.taskService = taskService;
  }

  setProjectService(projectService: ProjectServiceBridge): void {
    this.projectService = projectService;
  }

  /** The concrete MilestoneService (org-manager) — wired once at bootstrap. */
  setMilestoneService(svc: MilestoneServiceHandle): void {
    this.milestoneService = svc;
  }

  /**
   * Adapter: concrete milestone service → tool-facing bridge.
   *
   * `assignRequirements` routes EVERY id through the requirement update path on purpose:
   * `requirements.milestone_id` has exactly one writer, and an agent tool must not become the
   * second one. Per-id results turn a partial bind into a visible fact instead of a silent
   * half-success.
   */
  private buildMilestoneBridge(actorId?: string): MilestoneServiceBridge | undefined {
    const ms = this.milestoneService;
    const rs = this.requirementService;
    if (!ms || !rs) return undefined;
    return {
      list: (opts) => ms.listWithProgress({ orgId: opts.orgId, projectId: opts.projectId }),
      get: (id) => ms.getMilestone(id),
      create: (o) => ms.createMilestone(o),
      update: (mid, d) => ms.updateMilestone(mid, d, actorId),
      delete: (mid) => ms.deleteMilestone(mid, actorId),
      assignRequirements: (reqIds, milestoneId) => {
        const updated: string[] = [];
        const failed: Array<{ id: string; error: string }> = [];
        for (const reqId of reqIds) {
          try {
            rs.updateRequirement(reqId, { milestoneId });
            updated.push(reqId);
          } catch (e) {
            failed.push({ id: reqId, error: e instanceof Error ? e.message : String(e) });
          }
        }
        return { updated, failed };
      },
    };
  }

  setRequirementService(requirementService: RequirementServiceBridge): void {
    this.requirementService = requirementService;
  }


  setDeliverableService(deliverableService: DeliverableServiceBridge): void {
    this.deliverableService = deliverableService;
  }

  private workflowToolsFactory?: (teamId: string) => WorkflowToolsContext | null;

  setWorkflowToolsFactory(factory: (teamId: string) => WorkflowToolsContext | null): void {
    this.workflowToolsFactory = factory;
  }

  private wireWorkflowForManager(agent: Agent, teamId: string): void {
    if (!this.workflowToolsFactory) return;
    const wfFactory = this.workflowToolsFactory;

    agent.setWorkflowContextFetcher(() => {
      try {
        const wfCtx = wfFactory(teamId);
        if (!wfCtx) return undefined;
        return {
          activeRuns: wfCtx.getActiveRuns().map(r => ({
            workflowName: r.workflowName,
            runNumber: r.runNumber,
            status: r.status,
            taskCount: r.taskIds.length,
            startedAt: r.startedAt,
          })),
          availableWorkflows: wfCtx.listWorkflows().map(w => ({
            name: w.name,
            description: w.description,
            stepCount: w.stepCount,
          })),
        };
      } catch (err) {
        log.debug('Failed to fetch workflow context', { teamId, error: String(err) });
        return undefined;
      }
    });

    const wfCtx = wfFactory(teamId);
    if (wfCtx) {
      for (const tool of createWorkflowTools(wfCtx)) {
        agent.registerTool(tool);
      }
    }
  }

  setWebUiBaseUrl(url: string): void {
    this.webUiBaseUrl = url.replace(/\/+$/, '');
  }

  setSkillSearcher(cb: (query: string) => Promise<Array<{ name: string; description: string; source: string; slug?: string; author?: string; githubRepo?: string; githubSkillPath?: string }>>): void {
    this.skillSearcher = cb;
  }

  setSkillInstaller(cb: (request: Record<string, unknown>) => Promise<{ installed: boolean; name: string; method: string }>): void {
    this.skillInstaller = cb;
  }

  setSkillImporter(cb: (request: { path: string; name?: string; targetDir?: string; force?: boolean; sourceUrl?: string }) => Promise<{ name: string; method: string; path: string }>): void {
    this.skillImporter = cb;
  }

  setUserApprovalRequester(cb: (opts: {
    agentId: string; agentName: string; title: string; description: string;
    options?: Array<{ id: string; label: string; description?: string }>;
    questions?: UserInputQuestion[];
    allowFreeform?: boolean; priority?: string; relatedTaskId?: string;
  }) => Promise<{ approved: boolean; comment?: string; selectedOption?: string; answers?: UserInputAnswer[] }>): void {
    this.userApprovalRequester = cb;
    for (const info of this.listAgents()) {
      try { this.getAgent(info.id).setUserApprovalRequester(cb); } catch (err) { log.debug('Failed to set approval requester on agent', { agentId: info.id, error: String(err) }); }
    }
  }

  /**
   * Set the locale/timezone used to localize prompts for autonomous runs
   * (typically the org owner's preferences). Applies to all current agents
   * and is remembered for agents created later.
   */
  setRuntimeViewerContext(ctx: { locale?: string; timezone?: string } | undefined): void {
    this.runtimeViewerContext = ctx;
    for (const info of this.listAgents()) {
      try { this.getAgent(info.id).setRuntimeViewerContext(ctx); } catch (err) { log.debug('Failed to set runtime viewer context on agent', { agentId: info.id, error: String(err) }); }
    }
  }

  /**
   * Inject a hook that persists a chat (cs_*) session title renames into the
   * Sqlite chat store and broadcasts to the web UI (wired by the org-manager
   * server). Lets agents rename the current chat session via session_rename.
   */
  setSessionTitleUpdater(fn: (sessionId: string, title: string) => void): void {
    this.sessionTitleUpdater = fn;
  }

  setUserNotifier(cb: (opts: { type: string; title: string; body: string; priority?: string; actionType?: string; actionTarget?: string; metadata?: Record<string, unknown> }) => void): void {
    this.userNotifier = cb;
    for (const info of this.listAgents()) {
      try { this.getAgent(info.id).setUserNotifier(cb); } catch (err) { log.debug('Failed to set notifier on agent', { agentId: info.id, error: String(err) }); }
    }
  }

  getSharedDataDir(): string | undefined {
    return this.sharedDataDir;
  }

  getDataDir(): string {
    return this.dataDir;
  }

  /**
   * Build a PathAccessPolicy for an agent, including shared workspace
   * and any project repos as read-only paths.
   */
  private static readonly BUILDER_ROLES = new Set(['agent-father', 'team-factory', 'skill-architect']);

  /**
   * Deliver an A2A message (status-broadcast shortcut + DM channel routing).
   *
   * This logic used to be duplicated verbatim in two tool-context factories in
   * this file, and only one copy forwarded the parent `chainId`. The effect was
   * that trace propagation worked or silently did nothing depending on which
   * context object a caller happened to receive — a bug that cannot be seen by
   * reading either copy alone. One implementation, one behaviour.
   */
  private async deliverA2AMessage(args: {
    targetId: string;
    message: string;
    fromId: string;
    fromName: string;
    priority?: number;
    waitForReply?: boolean;
  }): Promise<string> {
    const { targetId, message, fromId, fromName, priority, waitForReply } = args;

    // Lightweight path: informational broadcasts go to the daily log instead of
    // paying for a full LLM turn.
    try {
      const parsed = JSON.parse(message) as {
        type?: string;
        sender?: { name?: string };
        payload?: { status?: string; currentTask?: { title?: string } };
      };
      if (parsed.type === 'status_broadcast') {
        const target = this.getAgent(targetId);
        const senderName = parsed.sender?.name ?? fromName;
        const payload = parsed.payload ?? {};
        target.getMemory().writeDailyLog(
          targetId,
          `[Status] ${senderName}: ${payload.status ?? 'unknown'}${payload.currentTask?.title ? ' — ' + payload.currentTask.title : ''}`
        );
        return `Status from ${senderName} noted.`;
      }
    } catch { /* not JSON — expected for normal messages, fall through */ }

    // Route through a deterministic DM channel for persistent history and a
    // stable session: dm:a2a:{sorted_id_1}:{sorted_id_2}
    const dmChannelKey = this.getA2ADmChannelKey(fromId, targetId);
    if (this.groupChatHandlers?.ensureDmChannel) {
      const target = this.getAgent(targetId);
      await this.groupChatHandlers.ensureDmChannel(
        dmChannelKey,
        { id: fromId, name: fromName },
        { id: targetId, name: target.config.name },
      );
      // Parent exchange = the sender's current chain, so a request and the
      // answer it provokes can be correlated (trace-id rule).
      await this.groupChatHandlers.sendGroupMessage(
        dmChannelKey, message, fromId, fromName, undefined, this.getAgent(fromId)?.currentChain(),
      );
      return `Message sent via DM channel ${dmChannelKey}`;
    }

    // Fallback: direct enqueue when group chat handlers are not wired.
    //
    // The session comes from the SAME resolver as every other signal (M1). A DM's channel
    // key IS its conversational identity, so two deliveries in the same DM land in one
    // session; the old `a2a_<target>_<ts>` opened a brand-new session per message, which is
    // the historical "every a2a is amnesiac" defect (618k tokens, 0% cache hit). A resolver
    // miss cannot happen here (the channel key is always supplied) but would still route to
    // the Loop session rather than being guessed.
    const target = this.getAgent(targetId);
    const routed = resolveTarget({
      sourceType: 'a2a_message',
      agentId: targetId,
      conversationId: dmChannelKey,
      channelSessionId: dmChannelKey,
      ts: Date.now(),
    });
    const reply = await target.sendMessage(
      message,
      fromId,
      { name: fromName, role: this.getAgent(fromId)?.config.agentRole ?? 'worker' },
      {
        sourceType: 'a2a_message',
        sessionId: routed?.sessionId ?? loopSessionId(targetId),
        scenario: 'a2a',
        channelKey: dmChannelKey,
        priority: priority as 0 | 1 | 2 | 3 | 4 | undefined,
        waitForReply,
      }
    );
    return stripInternalBlocks(reply);
  }

  buildPathPolicy(agentId: string, workspacePath: string, roleDir?: string, teamDataDir?: string, builderArtifactsDir?: string): PathAccessPolicy {
    // Block writes to other agents' directories only.
    // The agent's own directory is excluded from the deny list.
    const agentOwnDir = join(this.dataDir, agentId);
    const denyWritePaths: string[] = [];
    if (existsSync(this.dataDir)) {
      for (const entry of readdirSync(this.dataDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== agentId) {
          denyWritePaths.push(join(this.dataDir, entry.name));
        }
      }
    }

    const policy: PathAccessPolicy = {
      primaryWorkspace: workspacePath,
      denyWritePaths: denyWritePaths.length ? denyWritePaths : undefined,
    };
    if (this.sharedDataDir) {
      policy.sharedWorkspace = this.sharedDataDir;
    }
    if (roleDir) {
      policy.roleDir = roleDir;
    }
    if (teamDataDir) {
      policy.teamDataDir = teamDataDir;
    }
    if (builderArtifactsDir) {
      policy.builderArtifactsDir = builderArtifactsDir;
    }
    return policy;
  }

  async createAgent(request: CreateAgentRequest): Promise<Agent> {
    if (!request.name?.trim()) throw new Error('Agent name is required');
    const id = genAgentId();
    const roleName = request.roleName || 'custom';
    const buildCustomRole = (): RoleTemplate => ({
      id: generateId('role'),
      name: request.name,
      description: '',
      category: 'custom' as RoleCategory,
      systemPrompt: `# ${request.name}\n\nYou are ${request.name}.`,
      defaultSkills: [],
      heartbeatChecklist: '',
      defaultPolicies: [],
      builtIn: false,
    });

    // A roleName may be a built-in template id (e.g. 'developer') or an
    // arbitrary custom slug from a builder-authored artifact (e.g. a team
    // member's 'content-director'). Custom slugs have no built-in template, so
    // loading them would throw — fall back to a placeholder custom role. The
    // caller copies the real ROLE.md files afterward and calls reloadRole(),
    // which replaces this transient role with the artifact's actual content.
    let isCustomRole = roleName === 'custom';
    let role: RoleTemplate;
    if (isCustomRole) {
      role = buildCustomRole();
    } else {
      try {
        role = this.roleLoader.loadRole(roleName);
      } catch {
        role = buildCustomRole();
        isCustomRole = true;
      }
    }

    const agentDataDir = join(this.dataDir, id);
    mkdirSync(agentDataDir, { recursive: true });

    const agentRoleDir = join(agentDataDir, 'role');
    mkdirSync(agentRoleDir, { recursive: true });

    if (!isCustomRole && !request.skipTemplateCopy) {
      const templateDir = this.roleLoader.resolveTemplateDir(roleName);
      if (templateDir) {
        for (const file of ['ROLE.md', 'HEARTBEAT.md', 'POLICIES.md', 'CONTEXT.md']) {
          const src = join(templateDir, file);
          if (existsSync(src)) copyFileSync(src, join(agentRoleDir, file));
        }
      }
    }

    const heartbeatPath = join(agentRoleDir, 'HEARTBEAT.md');
    if (!existsSync(heartbeatPath)) {
      writeFileSync(heartbeatPath, [
        '# Heartbeat Checklist',
        '',
        '- [ ] Check mailbox for new messages and respond to urgent items',
        '- [ ] Review assigned tasks — update progress, unblock if possible',
        '- [ ] Check team announcements for new information',
        '- [ ] Scan recent channel messages for anything requiring attention',
      ].join('\n'), 'utf-8');
    }

    // Create memory system directories (sessions/, daily-logs/) and knowledge.md.
    // NOTE: state.md is intentionally NOT created any more — it was the "short-lived
    // situational state" half of an old dual store that never got a write tool, and its
    // job is covered by the notebook's `system` tier. Not creating it keeps new agents
    // from inheriting a store nobody writes to.
    // See docs/architecture/memory-system.md §10.2 (option A).
    const sessionsDir = join(agentDataDir, 'sessions');
    const dailyLogsDir = join(agentDataDir, 'daily-logs');
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(dailyLogsDir, { recursive: true });
    const knowledgePath = join(agentDataDir, 'knowledge.md');
    if (!existsSync(knowledgePath)) {
      writeFileSync(knowledgePath, [
        '# Knowledge',
        '',
        '## procedures',
        '',
        '## architecture',
        '',
        '## lessons-learned',
        '',
      ].join('\n'), 'utf-8');
    }

    const config: AgentConfig = {
      id,
      name: request.name,
      roleId: roleName,
      orgId: request.orgId ?? 'default',
      teamId: request.teamId,
      agentRole: request.agentRole ?? 'worker',
      skills: request.skills ?? role.defaultSkills,
      profile: request.profile,
      llmConfig: request.llmProvider
        ? { modelMode: 'custom' as const, primary: request.llmProvider }
        : { modelMode: 'default' as const, primary: this.llmRouter.defaultProviderName },
      channels: [],
      heartbeatIntervalMs: request.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      autonomy: request.autonomy ?? 'act',
      concurrent: this._concurrentConfig,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    // Determine workspace: profile.workspacePath or default per-agent directory
    const workspacePath = request.profile?.workspacePath ?? join(this.dataDir, id, 'workspace');
    mkdirSync(workspacePath, { recursive: true });

    // Team managers get write access to team data dir for announcements/norms
    const teamDataDir = (request.teamId && request.agentRole === 'manager')
      ? markusPath('teams', request.teamId)
      : undefined;

    const builderArtifactsDir = markusPath('builder-artifacts');

    const pathPolicy = this.buildPathPolicy(id, workspacePath, agentRoleDir, teamDataDir, builderArtifactsDir);

    const basePolicy = request.securityPolicy ?? this.globalSecurityPolicy;
    const security = new SecurityGuard({
      ...basePolicy,
    });
    const agentMeta = {
      agentId: id,
      agentName: request.name,
      teamName: request.teamId,
      orgId: request.orgId ?? 'default',
    };
    const tools = request.tools ?? createBuiltinTools({ agentId: id, agentMeta, security, workspacePath, pathPolicy });

    const agentOpts: AgentOptions = {
      config,
      role,
      llmRouter: this.llmRouter,
      dataDir: agentDataDir,
      tools,
      orgContext: request.orgContext,
      pathPolicy,
      skillRegistry: this.skillRegistry,
      maxToolIterations: this._maxToolIterations,
      handbookPath: this.resolveHandbookPath(roleName),
    };

    const agent = new Agent(agentOpts);
    this.applyWorkUnitPort(agent);
    this.applyTrustBoundaryPort(agent);
    this.applyFactService(agent);

    // (0.9.7 context-root-fix) Agent-driven context compaction: agents may
    // actively collapse stale session history on demand via the session tool.
    // ContextOS: also expose slot pinning + fragment archive management.
    const mem = agent.getMemory();
    const compactor: SessionCompactor = {
      compactOnDemand: (sessionId: string, keepLast: number) =>
        mem.compactSession(sessionId, keepLast),
      compactWithAnchor: (sessionId, keepLast, anchor) => {
        // Pin the structured anchor into the durable [SLOTS] segment so the
        // agent keeps its position even after compaction, then compact.
        if (mem.setSlot && anchor.goal) mem.setSlot(sessionId, 'goal', anchor.goal);
        if (mem.setSlot && anchor.done) mem.setSlot(sessionId, 'done', anchor.done);
        if (mem.setSlot && anchor.next) mem.setSlot(sessionId, 'next', anchor.next);
        const res = mem.compactSession(sessionId, keepLast);
        return { ...res, anchorKey: ['goal', 'done', 'next'].filter((k) => anchor[k as keyof typeof anchor]).join(',') || 'anchor' };
      },
    };
    const slotStore: SessionSlotStore = {
      getSlots: (sid) => mem.getSlots ? mem.getSlots(sid) : [],
      setSlot: (sid, k, v) => { if (mem.setSlot) mem.setSlot(sid, k, v); },
      removeSlot: (sid, k) => { if (mem.removeSlot) mem.removeSlot(sid, k); },
      serialize: (sid) => mem.serializeSlots ? mem.serializeSlots(sid) : '',
    };
    const fragmentStore: SessionFragmentStore = {
      retrieveFragments: (q, mx) => mem.retrieveFragments ? mem.retrieveFragments(q, mx) : [],
      includeFragment: (sid, fid) => mem.includeFragment ? mem.includeFragment(sid, fid) : { ok: false, message: 'unavailable' },
      purgeSessionFragments: (sid) => mem.purgeSessionFragments ? mem.purgeSessionFragments(sid) : 0,
      sessionStats: (sid) => mem.sessionStats ? mem.sessionStats(sid) : { messageCount: 0, slotKeys: [], fragmentCount: 0 },
    };

    // Progressive disclosure: skill catalog is metadata-only (name + description).
    // Full SKILL.md bodies enter context only after discover_tools activation.
    if (this.skillRegistry) {
      agent.setAvailableSkillCatalog(this.skillRegistry.getSkillCatalog());
    }

    // H9: resolve assigned skills that are not installed and stamp the agent so
    // the degradation is structurally visible (agent state → API → UI), not only
    // a log line. Shared computation with the restore path (see skill-warnings.ts);
    // the startup aggregate warn lives in OrgService after the restore loop.
    const skillWarnings = buildSkillWarnings(config, this.skillRegistry);
    setAgentSkillWarnings(agent, skillWarnings);
    if (skillWarnings.missing.length > 0) {
      log.debug(`Agent ${config.name} (${id}) references skills not found in registry`, {
        missing: skillWarnings.missing,
        available: skillWarnings.available,
      });
    }

    // Connect MCP servers for assigned skills (tools only — instructions on demand)
    if (this.skillRegistry && config.skills.length > 0) {
      // Connect MCP servers declared by explicitly assigned skills
      for (const skillName of config.skills) {
        const skill = this.skillRegistry.get(skillName);
        if (skill?.manifest.mcpServers) {
          const isolation = skill.manifest.isolation ?? 'shared';
          for (const [serverName, rawServerConfig] of Object.entries(skill.manifest.mcpServers)) {
            try {
              let mcpTools: AgentToolHandler[];
              const serverConfig = this.enrichChromeDevtoolsConfig(serverName, rawServerConfig);
              if (serverName === 'chrome-devtools') {
                // Lazy start: register tools now, connect on first call.
                // Startup semaphore in MCPClientManager serializes connections.
                mcpTools = await this.registerChromeDevtoolsLazy(id, serverName, serverConfig);
              } else if (isolation === 'per-agent' || isolation === 'pooled') {
                await this.mcpManager.connectServerScoped(serverName, serverConfig, id);
                mcpTools = this.mcpManager.getToolHandlersScoped(serverName, id);
                mcpTools = this.browserSessionManager.wrapToolHandlers(mcpTools, id);
                this.browserSessionManager.setReconnector(id, serverName, async () => {
                  await this.mcpManager.disconnectServerScoped(serverName, id);
                  await this.mcpManager.connectServerScoped(serverName, serverConfig, id);
                });
              } else {
                await this.mcpManager.connectServer(serverName, serverConfig);
                mcpTools = this.mcpManager.getToolHandlers(serverName);
              }
              const toolNames: string[] = [];
              for (const tool of mcpTools) {
                agent.registerTool(tool);
                toolNames.push(tool.name);
              }
              // Register only — activate via discover_tools when the agent needs them.
              log.info(`Skill ${skillName} MCP server ${serverName} registered for agent ${id}`, {
                toolCount: mcpTools.length, isolation, live: false,
              });
            } catch (error) {
              log.warn(`Failed to connect skill ${skillName} MCP server ${serverName} for agent ${id}`, {
                error: String(error),
              });
            }
          }
        }
      }
    }

    // Set skill MCP activator callback for runtime activation via discover_tools
    agent.setSkillMcpActivator(async (skillName, mcpServers) => {
      let tools: AgentToolHandler[] = [];
      const skill = this.skillRegistry?.get(skillName);
      const isolation = skill?.manifest.isolation ?? 'shared';
      for (const [serverName, rawSrvConfig] of Object.entries(mcpServers)) {
        // reuseGlobal: reuse the globally-configured MCP server (with real credentials from config)
        if ((rawSrvConfig as Record<string, unknown>).reuseGlobal === true) {
          const globalConfig = this.globalMcpServers?.[serverName];
          if (globalConfig) {
            const gc = this.enrichChromeDevtoolsConfig(serverName, globalConfig);
            await this.mcpManager.connectServer(serverName, gc);
          }
          const handlers = this.mcpManager.getToolHandlers(serverName);
          if (handlers.length > 0) tools.push(...handlers);
          continue;
        }
        const srvConfig = this.enrichChromeDevtoolsConfig(serverName, rawSrvConfig);
        if (serverName === 'chrome-devtools') {
          const chromeTools = await this.registerChromeDevtoolsLazy(id, serverName, srvConfig);
          tools.push(...chromeTools);
        } else if (isolation === 'per-agent' || isolation === 'pooled') {
          await this.mcpManager.connectServerScoped(serverName, srvConfig, id);
          tools.push(...this.mcpManager.getToolHandlersScoped(serverName, id));
        } else {
          await this.mcpManager.connectServer(serverName, srvConfig);
          tools.push(...this.mcpManager.getToolHandlers(serverName));
        }
      }
      // Wrap with BrowserSessionManager for per-agent tools (tab isolation)
      const hasChromeDevtools = Object.keys(mcpServers).includes('chrome-devtools');
      if (!hasChromeDevtools && (isolation === 'per-agent' || isolation === 'pooled')) {
        tools = this.browserSessionManager.wrapToolHandlers(tools, id);
        for (const [serverName, rawSrvConfig] of Object.entries(mcpServers)) {
          const srvConfig = this.enrichChromeDevtoolsConfig(serverName, rawSrvConfig);
          this.browserSessionManager.setReconnector(id, serverName, async () => {
            await this.mcpManager.disconnectServerScoped(serverName, id);
            await this.mcpManager.connectServerScoped(serverName, srvConfig, id);
          });
        }
      }
      return tools;
    });

    // Set skill search/install callbacks (injected by org-manager layer)
    if (this.skillSearcher) agent.setSkillSearcher(this.skillSearcher);
    if (this.skillInstaller) agent.setSkillInstaller(this.skillInstaller);
    if (this.skillImporter) agent.setSkillImporter(this.skillImporter);
    if (this.userApprovalRequester) agent.setUserApprovalRequester(this.userApprovalRequester);
    if (this.userNotifier) agent.setUserNotifier(this.userNotifier);
    if (this.runtimeViewerContext) agent.setRuntimeViewerContext(this.runtimeViewerContext);

    // A2A tools — every agent can message colleagues (all agents visible for cross-team)
    const a2aContext: A2AContext = {
      selfId: id,
      selfName: config.name,
      wakeAgent: async (agentId: string) => { await this.startAgent(agentId); },
      isRunning: (agentId: string) => {
        const a = this.agents.get(agentId);
        return !!a && a.getState().status !== 'offline';
      },
      listColleagues: () =>
        this.listAgents().map(a => {
          try {
            const ag = this.getAgent(a.id);
            return { ...a, skills: ag.config.skills };
          } catch (err) {
            log.debug('Agent not found while listing colleagues', { agentId: a.id, error: String(err) });
            return { ...a, skills: [] };
          }
        }),
      sendMessage: async (targetId: string, message: string, fromId: string, fromName: string, priority?: number, waitForReply?: boolean) =>
        this.deliverA2AMessage({ targetId, message, fromId, fromName, priority, waitForReply }),
      delegateTask: async (targetId: string, delegation: TaskDelegation) =>
        this.delegationManager.delegateTask(id, delegation, targetId),
      ...(this.groupChatHandlers
        ? {
            sendGroupMessage: this.groupChatHandlers.sendGroupMessage,
            createGroupChat: (name: string, memberIds: string[]) =>
              this.groupChatHandlers!.createGroupChat(name, id, config.name, memberIds),
            listGroupChats: this.groupChatHandlers.listGroupChats,
            getChannelMessages: this.groupChatHandlers.getChannelMessages,
            getChatSessionMessages: this.groupChatHandlers.getChatSessionMessages
              ? (sessionId: string, limit: number, before?: string) =>
                  this.groupChatHandlers!.getChatSessionMessages!(sessionId, limit, before, id)
              : undefined,
          }
        : {}),
    };
    for (const tool of createA2ATools(a2aContext)) agent.registerTool(tool);
    for (const tool of createStructuredA2ATools(a2aContext)) agent.registerTool(tool);

    // Memory tools — every agent can save/search/list memories
    for (const tool of createMemoryTools({
      agentId: id,
      agentName: config.name,
      memory: agent.getMemory(),
      semanticSearch: this.semanticSearch,
      updateWorkingMemory: (key, content) => agent.updateWorkingMemory(key, content),
      clearWorkingMemory: (key) => agent.clearWorkingMemory(key),
    })) {
      agent.registerTool(tool);
    }

    // Mailbox + working memory tools — every agent can inspect/manage queue and cognition
    const attnCtrl = agent.getAttentionController();
    const mailboxToolCtx: MailboxToolContext = {
      agentId: id,
      getMindState: () => attnCtrl.getMindState(),
      deferItem: (itemId, reason, ms) => attnCtrl.deferItem(itemId, reason, ms),
      dropItem: (itemId, reason) => attnCtrl.dropItem(itemId, reason),
      prioritizeItem: (itemId, p) => attnCtrl.prioritizeItem(itemId, p),
      updateWorkingMemory: (key, content) => agent.updateWorkingMemory(key, content),
      clearWorkingMemory: (key) => agent.clearWorkingMemory(key),
      getWorkingMemorySnapshot: () => agent.getWorkingMemorySnapshot(),
      // 第六刀 C3：路由取证 + catch-all 概览。两者都直读持久层；未接线时
      // mailbox 返回空集（工具仍可用，但会诚实地回 not_found / 空概览）。
      routeOfMessage: (messageId) => agent.getMailbox().routeOfMessage(messageId),
      catchAll: () => agent.getMailbox().catchAll(),
      // 第七刀 C7-A：自省端口。**总是注册**，取值在调用时惰性解析。
      //
      // 曾经的写法是「provider 没注入就不注册工具」，结果：装配一旦晚于建 agent，
      // 工具就**不存在**，而 agent 无法区分「这个部署没接台账」和「我没有这个能力」——
      // 2026-11-14 真机事故里它就是这么静默消失的。现在工具始终在，
      // 未接线时诚实地回 `unavailable`（可行动），而不是变成一个不存在的名字。
      workStatus: (opts: { limit?: number }) =>
        this.workUnitStatusProvider
          ? this.workUnitStatusProvider(id, opts)
          : { status: 'unavailable', reason: 'work unit ledger is not wired in this deployment' },
    };
    for (const tool of createMailboxTools(mailboxToolCtx)) agent.registerTool(tool);

    // 第九刀 C9-A：facts 三工具。
    //
    // 未接线（没注入 FactService）时**不注册**：与 work_status 的「恒在但诚实地回
    // unavailable」不同，facts 是能力而不是自省 —— 一个不存在的事实层不应向模型
    // 暴露一个永远拒绝的工具（那是把部署限制伪装成模型错）。
    this.applyFactsCapability(agent);

    // 邮箱地址自助工具（第六刀 C1）：未接线时 helper 内部直接返回，不注册空能力。
    this.registerAddressTools(agent, id);
    // C10-D：组织身份与余额查询（同样：未接线不注册）。
    this.registerOrgTools(agent, id);
    // C10-B：外部信号源工具 + 地址簿只读端口（同一装配纪律：两条建 Agent 路径都走）。
    this.applyExternalSource(agent, id);

    // Recall tool — agents can query their own execution history
    if (this.recallCallbacks) {
      agent.registerTool(createRecallTool({ agentId: id, ...this.recallCallbacks }));
    }
    // Session tool — agents can query and manage their OWN conversation sessions.
    // Uses the Memory-backed repo (the same session space the agent's context is
    // built from) so list/get/compact/pin/status/fragments stay consistent.
    // ContextOS fix: previously wired to the Sqlite `cs_*` repo here (split-brain
    // with MemoryStore `sess_*`); memory is the single source of truth.
    agent.registerTool(createSessionTool({
      agentId: id, chatSessionRepo: createMemorySessionRepo(mem),
      compactor, slotStore, fragmentStore,
      titleUpdater: this.sessionTitleUpdater,
      currentDbSessionId: () => agent.getDbSessionId(),
      currentMemorySessionId: () => agent.getCurrentSessionId(),
      resolveMemorySessionByDbSessionId: (dbId) => agent.getMemorySessionIdForDbSession(dbId),
      diskSessionCount: () => mem.countSessionsOnDisk?.() ?? 0,
    }));

    // Settings tools — agents can list providers and switch models via chat
    for (const tool of createSettingsTools({
      llmRouter: this.llmRouter,
      persistConfig: (updates) => { try { saveConfig(updates); } catch (err) { log.debug('Failed to persist config', { error: String(err) }); } },
      agent: this.buildSettingsAgentContext(id),
    })) {
      agent.registerTool(tool);
    }

    // Multi-modal tools — image generation, TTS, STT, video generation
    for (const tool of createMultiModalTools({
      resolveCandidates: (capabilityType) => this.llmRouter.resolveModalityCandidates(capabilityType),
      resolveProvider: (name) => {
        const hit = this.llmRouter.resolveProviderByName(name);
        return hit ? { provider: hit.provider, name: hit.name } : undefined;
      },
      listProviderNames: () => this.llmRouter.listRegisteredProviderNames(),
      isProviderDisabled: (name) => this.llmRouter.isProviderDisabled(name),
      resolveHubCredentials: () => this.llmRouter.getHubCredentials(),
    })) {
      agent.registerTool(tool);
    }

    await this.registerCodingTools(agent);

    if (this.semanticSearch) {
      agent.getContextEngine().setSemanticSearch(this.semanticSearch);
      agent.setSemanticSearch(this.semanticSearch);
    }

    // Task tools — every agent can create/list/update tasks
    if (this.taskService) {
      const ts = this.taskService;
      const orgId = config.orgId;
      const taskCtx: AgentTaskContext = {
        agentId: id,
        agentName: config.name,
        createTask: async params => {
          return ts.createTask({
            orgId,
            title: params.title,
            description: params.description,
            priority: params.priority,
            assignedAgentId: params.assignedAgentId,
            reviewerId: params.reviewerId,
            reviewerType: params.reviewerType,
            requirementId: params.requirementId,
            projectId: params.projectId,
            blockedBy: params.blockedBy,
            taskType: params.taskType,
            scheduleConfig: params.scheduleConfig,
            createdBy: id,
            creatorRole: 'worker',
          });
        },
        listTasks: async filter => {
          return ts.queryTasks({
            orgId,
            status: filter?.status as any,
            assignedAgentId: filter?.assignedToMe ? id : undefined,
            priority: filter?.priority as any,
            requirementId: filter?.requirementId,
            projectId: filter?.projectId,
            search: filter?.search,
            sortBy: filter?.sortBy as any,
            sortOrder: filter?.sortOrder as any,
            page: filter?.page,
            pageSize: filter?.pageSize,
          });
        },
        updateTaskStatus: async (taskId, status) => {
          // Explicit actor type — the platform must never INFER "who am I" from the
          // payload. T25 (2026-10-17): inference defaulted unknown ids to 'human'
          // and let an agent revert a completed card.
          return ts.updateTaskStatus(taskId, status, id, false, false, 'agent');
        },
        askAgent: async (toAgentId, question, contextText, timeoutSeconds) => {
          if (!toAgentId) throw new Error('agent_id is required');
          if (toAgentId === id) throw new Error('You cannot ask yourself — settle it from evidence, or ask the human with request_user_input.');
          let target: PeerAgent | undefined;
          try { target = this.getAgent(toAgentId) as unknown as PeerAgent; } catch { target = undefined; }
          if (!target) throw new Error(`Unknown agent "${toAgentId}" — use agent_list_colleagues to find a real one.`);
          const timeoutMs = Math.min(Math.max((timeoutSeconds ?? 300) * 1000, 5_000), 900_000);
          let fromName = 'another agent';
          try { fromName = (this.getAgent(id) as unknown as { name?: string }).name ?? fromName; } catch { /* keep fallback */ }
          const message = [
            question.trim(),
            contextText?.trim() ? `\n\nContext provided by ${fromName}:\n${contextText.trim()}` : '',
            '\n\n(You are being asked directly by another agent. Your reply is returned to them verbatim — answer in one paragraph. You may ask the human if you truly cannot answer; you cannot ask another agent.)',
          ].join('');
          const started = Date.now();
          try {
            const reply = await Promise.race([
              target.sendMessage(
                message, id, { name: fromName, role: 'agent' },
                { scenario: 'peer_query', sourceType: 'a2a_message', peerQueryDepth: 1, priority: MailboxPriorityLevel.high },
              ),
              new Promise<never>((_, reject) => {
                const t = setTimeout(() => reject(new Error('PEER_QUERY_TIMEOUT')), timeoutMs);
                (t as unknown as { unref?: () => void }).unref?.();
              }),
            ]);
            return { status: 'answered' as const, agent: { id: toAgentId }, answer: String(reply ?? '').trim(), elapsed_ms: Date.now() - started };
          } catch (err) {
            if (String(err).includes('PEER_QUERY_TIMEOUT')) {
              return {
                status: 'timeout' as const,
                agent: { id: toAgentId },
                elapsed_ms: Date.now() - started,
                message: `No answer within ${Math.round(timeoutMs / 1000)}s. Proceed on your best judgement and state the assumption you used, or ask the human with request_user_input.`,
              };
            }
            return { status: 'unavailable' as const, agent: { id: toAgentId }, elapsed_ms: Date.now() - started, message: String(err) };
          }
        },
        requestRevision: async (taskId, reason) => {
          return ts.requestRevision(taskId, reason, id);
        },
        requestTaskApproval: ts.requestTaskApproval
          ? async (taskId: string) => ts.requestTaskApproval!(taskId, id)
          : undefined,
        getTask: async taskId => {
          return ts.getTask(taskId) ?? null;
        },
        assignTask: async (taskId, agentId) => {
          return ts.assignTask(taskId, agentId, id);
        },
        addTaskNote: async (taskId, note, author) => {
          ts.addTaskNote(taskId, note, author);
        },
        updateTaskFields: async (taskId, fields) => {
          const task = ts.updateTask(taskId, fields, id);
          return { id: task.id, title: task.title, status: task.status };
        },
        updateScheduleConfig: async (taskId, config) => {
          if (!ts.updateScheduleFields) throw new Error('Schedule editing not supported');
          const task = await ts.updateScheduleFields(taskId, config);
          return { id: task.id, title: task.title, status: task.status };
        },
        cancelPendingTask: async (taskId) => {
          const task = ts.rejectTask(taskId, id);
          return { id: task.id, title: task.title, status: task.status };
        },
        addSubtask: async (taskId, title) => {
          return ts.addSubtask(taskId, title);
        },
        completeSubtask: async (taskId, subtaskId) => {
          return ts.completeSubtask(taskId, subtaskId);
        },
        cancelSubtask: async (taskId, subtaskId) => {
          return ts.cancelSubtask(taskId, subtaskId);
        },
        getSubtasks: async (taskId) => {
          const task = ts.getTask(taskId);
          return task?.subtasks ?? [];
        },
        submitForReview: async (summary, inputDeliverables, knownIssues, explicitTaskId) => {
          const taskId = explicitTaskId?.trim()
            ? assertSubmittableTask(ts, explicitTaskId.trim(), id).id
            : resolveCurrentTaskId(this.agents.get(id), ts, id);
          const task = assertSubmittableTask(ts, taskId, id);
          const reviewerId = task.reviewerId;
          const _validTypes = new Set(['file', 'directory']);
          const completionSummary = `${summary}${knownIssues ? `\n\nKnown issues: ${knownIssues}` : ''}`;
          const deliverables: Array<{ type: string; reference: string; summary: string }> = [];
          if (Array.isArray(inputDeliverables)) {
            for (const d of inputDeliverables) {
              if (d?.reference) {
                deliverables.push({
                  type: _validTypes.has(d.type ?? '') ? d.type! : 'file',
                  reference: d.reference, summary: d.summary || String(d.reference),
                });
              }
            }
          }
          return ts.submitForReview(taskId, deliverables, reviewerId, completionSummary);
        },
        proposeRequirement: this.requirementService
          ? async params => {
              return this.requirementService!.proposeRequirement({
                orgId,
                title: params.title,
                description: params.description,
                priority: params.priority,
                source: 'agent',
                createdBy: id,
                projectId: params.projectId,
                tags: params.tags,
              });
            }
          : undefined,
        listRequirements: this.requirementService
          ? async filter => {
              return this.requirementService!.listRequirements({
                orgId,
                status: filter?.status,
                projectId: filter?.projectId,
                createdBy: filter?.createdBy,
              });
            }
          : undefined,
        getRequirement: this.requirementService
          ? async (reqId) => {
              const req = this.requirementService!.getRequirement(reqId);
              if (!req) return null;
              const comments = ts.getRequirementComments?.(reqId) ?? [];
              return { ...req, comments };
            }
          : undefined,
        updateRequirementStatus: this.requirementService
          ? async (reqId, status, reason) => {
              if (status === 'rejected') {
                return this.requirementService!.rejectRequirement(reqId, id, reason ?? '');
              }
              if (status === 'cancelled') {
                return this.requirementService!.cancelRequirement(reqId, id, 'agent');
              }
              return this.requirementService!.updateRequirementStatus(reqId, status, id, 'agent');
            }
          : undefined,
        updateRequirement: this.requirementService
          ? async (reqId, data) => {
              return this.requirementService!.updateRequirement(reqId, data);
            }
          : undefined,
        resubmitRequirement: this.requirementService
          ? async (reqId, updates) => {
              return this.requirementService!.resubmitRequirement(reqId, updates);
            }
          : undefined,
        getTaskComments: ts.getTaskComments
          ? async (taskId) => ts.getTaskComments!(taskId)
          : undefined,
        postTaskComment: ts.postTaskComment
          ? async (taskId, content, mentions, activityId, replyToId?) => ts.postTaskComment!(taskId, id, config.name, content, mentions, activityId, { replyToId })
          : undefined,
        postRequirementComment: ts.postRequirementComment
          ? async (reqId, content, mentions, activityId, replyToId?) => ts.postRequirementComment!(reqId, id, config.name, content, mentions, activityId, { replyToId })
          : undefined,
        getCurrentActivityId: () => agent.getCurrentActivityId(),
        getStatusHistory: ts.getTaskStatusHistory
          ? async (entityType, entityId) => {
              if (entityType === 'task') return ts.getTaskStatusHistory!(entityId) as any[];
              if (entityType === 'requirement' && this.requirementService?.getRequirementStatusHistory) return this.requirementService.getRequirementStatusHistory(entityId) as any[];
              return [];
            }
          : undefined,
        requirementService: this.requirementService?.getActiveGoals ? {
          create: async (data: any) => this.requirementService!.proposeRequirement(data),
          enableGoalLoop: (rid: string, cfg: any) => this.requirementService!.enableGoalLoop!(rid, cfg),
          disableGoalLoop: (rid: string) => this.requirementService!.disableGoalLoop!(rid),
          getById: (gid: string) => this.requirementService!.getById?.(gid) ?? this.requirementService!.getRequirement(gid) as any,
          getActiveGoals: (oid: string) => this.requirementService!.getActiveGoals!(oid),
        } : undefined,
        orgId,
      };
      for (const tool of createAgentTaskTools(taskCtx)) {
        agent.registerTool(tool);
      }

      // Live colleague liveness for Team Status (prompt tail) — read at
      // prompt-build time; the identity snapshot only refreshes on org changes.
      agent.setColleagueStatusProvider(() => {
        const statuses: Record<string, string> = {};
        for (const a of this.agents.values()) {
          try { statuses[a.id] = a.getState().status; } catch { /* skip */ }
        }
        return statuses;
      });

      // Wire tasks fetcher — show all org tasks so agents have full board visibility
      agent.setTasksFetcher(() => {
        try {
          return ts.listTasks({ orgId }).map(t => ({
            id: t.id,
            title: t.title,
            description: t.description,
            status: t.status,
            priority: t.priority,
            assignedAgentId: t.assignedAgentId,
            assignedAgentName: t.assignedAgentId
              ? this.agents.get(t.assignedAgentId)?.config.name
              : undefined,
          }));
        } catch (err) {
          log.debug('Failed to list tasks for agent context', { error: String(err) });
          return [];
        }
      });

      if (this.requirementService?.getActiveGoals) {
        const rs = this.requirementService;
        agent.setGoalFetcher(() => {
          try { return rs.getActiveGoals!(orgId); } catch { return []; }
        });
      }

      log.info(`Task tools injected for agent ${id}`);
    }

    // Workflow context + tools for manager agents
    if (request.agentRole === 'manager' && request.teamId) {
      this.wireWorkflowForManager(agent, request.teamId);
    }

    // Project tools — every agent can list/view/create/update/delete projects + knowledge + stats
    if (this.projectService) {
      const ah = this.approvalHandler;
      const ps = this.projectService;
      const ts = this.taskService;
      const rs = this.requirementService;
      const dvCallbacks = this.buildDeliverableCallbacks(id);
      for (const tool of createProjectTools({
        agentId: id,
        orgId: config.orgId,
        webUiBaseUrl: this.webUiBaseUrl,
        projectService: ps,
        milestoneService: this.buildMilestoneBridge(id),
        requestApproval: ah ? (req) => ah(id, req) : undefined,
        getProjectInfo: async (projectId?: string) => {
          let resolvedId = projectId;
          if (!resolvedId && config.teamId) {
            resolvedId = ps.listProjects(config.orgId).find(p =>
              p.teamIds.includes(config.teamId!)
            )?.id;
          }
          if (!resolvedId) return null;
          const project = ps.getProject(resolvedId);
          return project ?? null;
        },
        getProjectStats: ts ? async (projectId: string) => {
          const tasks = ts.listTasks({ orgId: config.orgId, projectId });
          const reqs = rs?.listRequirements?.({ projectId }) ?? [];
          const stats = {
            totalTasks: tasks.length,
            completed: 0, inProgress: 0, inReview: 0, blocked: 0, pending: 0, failed: 0,
            totalRequirements: reqs.length,
            completedRequirements: 0,
          };
          for (const t of tasks) {
            if (t.status === 'completed' || t.status === 'accepted') stats.completed++;
            else if (t.status === 'in_progress') stats.inProgress++;
            else if (t.status === 'review' || t.status === 'revision') stats.inReview++;
            else if (t.status === 'blocked') stats.blocked++;
            else if (t.status === 'failed') stats.failed++;
            else stats.pending++;
          }
          for (const r of reqs) {
            if ((r as any).status === 'completed') stats.completedRequirements++;
          }
          return stats;
        } : undefined,
        ...dvCallbacks,
      })) {
        agent.registerTool(tool);
      }

      // Office 产出物生成工具（T6）：docx/xlsx/pptx/pdf，
      // 成功后自动经既有 deliverableCreate 桥接登记为 source='agent' 交付物。
      if (dvCallbacks.deliverableCreate) {
        agent.registerTool(
          createOfficeGenerateTool({
            agentId: id,
            webUiBaseUrl: this.webUiBaseUrl,
            deliverableCreate: dvCallbacks.deliverableCreate,
          }),
        );
      }
    }

    // If this is a manager agent, inject manager-specific tools (scoped to own team)
    if (request.agentRole === 'manager') {
      const myTeamId = config.teamId;
      const filterByTeam = <T extends { teamId?: string }>(list: T[]): T[] =>
        myTeamId ? list.filter(a => a.teamId === myTeamId) : list;
      const managerTools = createManagerTools({
        listAgents: () =>
          filterByTeam(this.listAgents()).map(a => {
            try {
              const ag = this.getAgent(a.id);
              return { ...a, skills: ag.config.skills };
            } catch (err) {
              log.debug('Agent not found while listing for manager tools', { agentId: a.id, error: String(err) });
              return { ...a, skills: [] };
            }
          }),
        delegateMessage: async (targetId, message, _from) => {
          const target = this.getAgent(targetId);
          const reply = await target.sendMessage(message, id, { name: config.name, role: 'manager' }, { sourceType: 'a2a_message', scenario: 'a2a', waitForReply: false });
          return stripInternalBlocks(reply);
        },
        getTeamStatus: () =>
          filterByTeam(this.listAgents()).map(a => {
            try {
              const ag = this.getAgent(a.id);
              const state = ag.getState();
              return {
                ...a,
                currentTask: state.currentTaskId,
                tokensUsedToday: state.tokensUsedToday,
              };
            } catch (err) {
              log.debug('Agent not found while getting team status', { agentId: a.id, error: String(err) });
              return { ...a, tokensUsedToday: 0 };
            }
          }),
        findDuplicateTasks: this.taskService?.findDuplicateTasks
          ? (orgId: string) => this.taskService!.findDuplicateTasks!(orgId)
          : undefined,
        cleanupDuplicateTasks: this.taskService?.cleanupDuplicateTasks
          ? (orgId: string) => this.taskService!.cleanupDuplicateTasks!(orgId)
          : undefined,
        getTaskBoardHealth: this.taskService?.getTaskBoardHealth
          ? (orgId: string) => this.taskService!.getTaskBoardHealth!(orgId)
          : undefined,
        updateTeam: this.teamUpdater
          ? async (teamId: string, data: { name?: string; description?: string }) => this.teamUpdater!(teamId, data)
          : undefined,
        updateAgentConfig: async (agentId: string, data: { name?: string }) => {
          const targetAgent = this.getAgent(agentId);
          if (data.name !== undefined) {
            (targetAgent.config as unknown as Record<string, unknown>).name = data.name;
          }
          if (this.agentConfigPersister) {
            await this.agentConfigPersister(agentId, data);
          }
          return { id: agentId, name: targetAgent.config.name };
        },
        stopAgent: async (agentId: string) => { await this.stopAgent(agentId); },
        startAgent: async (agentId: string) => { await this.startAgent(agentId); },
      });
      for (const tool of managerTools) {
        agent.registerTool(tool);
      }
    }

    // Secretary tools (list_teams, team_stop, team_start)
    if (request.roleName?.toLowerCase() === 'secretary') {
      const secretaryTools = createSecretaryTools(this.buildSecretaryToolsContext(config.orgId ?? 'default'));
      for (const tool of secretaryTools) agent.registerTool(tool);
    }

    // Package tools (package_install, package_list, hub_search, hub_install) — available to all agents
    // Uses getter functions (late-binding) so services set after agent creation are still accessible
    {
      const pkgAh = this.approvalHandler;
      const packageTools = createPackageTools({
        installArtifact: () => this.builderService
          ? (type: 'agent' | 'team' | 'skill', name: string, teamId?: string) => this.builderService!.installArtifact(type, name, teamId)
          : undefined,
        listArtifacts: () => this.builderService
          ? (type?: 'agent' | 'team' | 'skill') => this.builderService!.listArtifacts(type)
          : undefined,
        hireFromTemplate: () => this.templateRegistry
          ? async (templateId: string, name: string, skills?: string[], teamId?: string) => {
              const newAgent = await this.createAgentFromTemplate({
                templateId,
                name,
                orgId: config.orgId ?? 'default',
                teamId: teamId || config.teamId,
                overrides: skills ? { skills } : undefined,
              });
              await this.startAgent(newAgent.id);
              return { id: newAgent.id, name: newAgent.config.name, role: newAgent.role.name };
            }
          : undefined,
        listTemplates: () => this.templateRegistry
          ? () => this.templateRegistry!.list().map(t => ({
              id: t.id, name: t.name, description: t.description, roleId: t.roleId, category: t.category ?? 'general',
            }))
          : undefined,
        searchHub: () => this.hubClient
          ? (opts) => this.hubClient!.search(opts)
          : undefined,
        downloadAndInstall: () => this.hubClient
          ? (itemId) => this.hubClient!.downloadAndInstall(itemId)
          : undefined,
        ensureTeam: async (name: string, description?: string) =>
          this.ensureTeam(config.orgId ?? 'default', name, description),
        requestApproval: pkgAh ? (req) => pkgAh(id, req) : undefined,
      });
      for (const tool of packageTools) agent.registerTool(tool);
    }

    // Connect MCP servers and register their tools
    const mcpConfigs = request.mcpServers ?? this.globalMcpServers;
    if (mcpConfigs) {
      for (const [serverName, rawServerConfig] of Object.entries(mcpConfigs)) {
        try {
          const serverConfig = this.enrichChromeDevtoolsConfig(serverName, rawServerConfig);
          let mcpTools: AgentToolHandler[];
          if (serverName === 'chrome-devtools') {
            mcpTools = await this.registerChromeDevtoolsLazy(id, serverName, serverConfig);
          } else {
            await this.mcpManager.connectServer(serverName, serverConfig);
            mcpTools = this.mcpManager.getToolHandlers(serverName);
          }
          for (const tool of mcpTools) {
            agent.registerTool(tool);
          }
          log.info(`MCP server ${serverName} tools registered for agent ${id}`, {
            toolCount: mcpTools.length,
          });
        } catch (error) {
          log.warn(`Failed to connect MCP server ${serverName} for agent ${id}`, {
            error: String(error),
          });
        }
      }
    }

    this.registerFeishuTools(agent);

    if (this.agentAuditCallback) {
      const cb = this.agentAuditCallback;
      agent.setAuditCallback(event => cb(id, event));
    }
    if (this.escalationHandler) {
      agent.setEscalationCallback(this.escalationHandler);
    }
    if (this.approvalHandler) {
      const ah = this.approvalHandler;
      agent.setApprovalCallback(
        async (req: { toolName: string; toolArgs: Record<string, unknown>; reason: string; taskId?: string; sessionId?: string; chatSessionId?: string }) =>
          ah(id, req)
      );
    }

    agent.setStateChangeCallback(this.buildStateChangeCallback());
    if (this.activityCallbacks) {
      agent.setActivityCallbacks(this.activityCallbacks);
    }
    agent.setBrowserCloseTabsHelper((sessionId) =>
      this.browserSessionManager.consumeCloseTabsReminder(id, sessionId),
    );
    // Callback, not a snapshot: the setting can change while agents are already running.
    agent.setBrowserElementSelectionProvider(() => this.browserElementSelection);
    this.forwardAgentEvents(agent);

    if (config.teamId) {
      agent.setTeamDataDir(markusPath('teams', config.teamId));
    }

    this.attachTerminalTools(agent, id);
    this.agents.set(id, agent);
    this.delegationManager.registerAgentCard({
      agentId: id,
      name: config.name,
      role: role.name,
      capabilities: config.skills,
      skills: config.skills,
      status: 'idle',
    });
    this.eventBus.emit('agent:created', { agentId: id, name: request.name });
    log.info(`Agent created: ${request.name} (${id})`);

    // C8-D fail-fast: the tool face is final at this point, so the action
    // whitelist must resolve on it. A deployment without a task service states
    // that capability as not provided — an explicit degradation, not a silent
    // filter (a task tool the agent is told to call must never just be absent).
    //
    // `getTools` is the real registry accessor. Test doubles that replace the
    // Agent class wholesale expose no registry at all; there is then nothing to
    // assert, and that is said here rather than pretended — the check is skipped
    // for "not a real agent", never for "some ids are missing".
    const actionFace = typeof agent.getTools === 'function'
      ? toolFaceNames(agent.getTools().keys())
      : null;
    if (actionFace) {
      assertActionToolReachability(actionFace, {
        notWired: this.taskService ? [] : (['task'] as const),
      });
    }

    return agent;
  }

  /**
   * Restore an agent from a persisted DB row, reusing its original ID.
   * Used on server startup to rebuild in-memory state from the database.
   */
  async restoreAgent(row: {
    id: string;
    name: string;
    orgId: string;
    teamId: string | null;
    roleId: string;
    roleName: string;
    agentRole: string;
    skills: unknown;
    llmConfig: unknown;
    heartbeatIntervalMs: number;
    autonomy?: string;
    profile?: unknown;
    tokensUsedToday?: number;
    activeTaskIds?: unknown;
  }): Promise<Agent> {
    const id = row.id;
    const agentDataDir = join(this.dataDir, id);
    mkdirSync(agentDataDir, { recursive: true });

    // Prefer agent's own role dir; fall back to template and migrate
    const agentRoleDir = join(agentDataDir, 'role');
    let role: RoleTemplate;
    if (existsSync(join(agentRoleDir, 'ROLE.md'))) {
      role = this.roleLoader.loadRole(agentRoleDir);
    } else if (row.roleId === 'custom') {
      role = {
        id: generateId('role'),
        name: row.name,
        description: '',
        category: 'custom' as RoleCategory,
        systemPrompt: `# ${row.name}\n\nYou are ${row.name}.`,
        defaultSkills: [],
        heartbeatChecklist: '',
        defaultPolicies: [],
        builtIn: false,
      };
    } else {
      role = (() => {
        try { return this.roleLoader.loadRole(row.roleId); } catch (err) { log.debug('Role not found by roleId, trying roleName', { roleId: row.roleId, error: String(err) }); }
        try { return this.roleLoader.loadRole(row.roleName); } catch (err) { log.debug('Role not found by roleName, scanning templates', { roleName: row.roleName, error: String(err) }); }
        const available = this.roleLoader.listAvailableRoles();
        for (const templateName of available) {
          try {
            const candidate = this.roleLoader.loadRole(templateName);
            if (candidate.name.toLowerCase() === row.roleName.toLowerCase()) return candidate;
          } catch (err) { log.debug('Failed to load role template', { templateName, error: String(err) }); }
        }
        throw new Error(`Role not found: ${row.roleName} (roleId: ${row.roleId})`);
      })();
      const templateDir = this.roleLoader.resolveTemplateDir(row.roleId)
        ?? this.roleLoader.resolveTemplateDir(row.roleName);
      if (templateDir) {
        mkdirSync(agentRoleDir, { recursive: true });
        for (const file of ['ROLE.md', 'HEARTBEAT.md', 'POLICIES.md', 'CONTEXT.md']) {
          const src = join(templateDir, file);
          if (existsSync(src)) copyFileSync(src, join(agentRoleDir, file));
        }
      }
    }

    const agentRole = (row.agentRole as 'manager' | 'worker') ?? 'worker';

    const config: AgentConfig = {
      id,
      name: row.name,
      roleId: row.roleId,
      orgId: row.orgId,
      teamId: row.teamId ?? undefined,
      agentRole,
      skills: Array.isArray(row.skills) ? (row.skills as string[]) : role.defaultSkills,
      profile: row.profile as AgentProfile | undefined,
      llmConfig: (() => {
        const raw = (row.llmConfig ?? {}) as Record<string, unknown>;
        return {
          modelMode: (raw.modelMode as 'default' | 'custom') ?? 'default',
          primary: (raw.primary as string) ?? 'anthropic',
          defaultModel: raw.defaultModel as string | undefined,
          fallback: raw.fallback as string | undefined,
          maxTokensPerRequest: raw.maxTokensPerRequest as number | undefined,
          maxTokensPerDay: raw.maxTokensPerDay as number | undefined,
        };
      })(),
      channels: [],
      heartbeatIntervalMs: row.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      autonomy: (row.autonomy as AgentAutonomy | undefined) ?? 'act',
      concurrent: (row as Record<string, unknown>)['concurrent'] as AgentConfig['concurrent'] ?? this._concurrentConfig,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const workspacePath = config.profile?.workspacePath ?? join(this.dataDir, id, 'workspace');
    mkdirSync(workspacePath, { recursive: true });

    const teamDataDir = (config.teamId && config.agentRole === 'manager')
      ? markusPath('teams', config.teamId)
      : undefined;

    const builderArtifactsDir = markusPath('builder-artifacts');

    const pathPolicy = this.buildPathPolicy(id, workspacePath, agentRoleDir, teamDataDir, builderArtifactsDir);

    const basePolicy = this.globalSecurityPolicy;
    const security = new SecurityGuard({
      ...basePolicy,
    });
    const agentMeta = {
      agentId: id,
      agentName: row.name ?? 'unknown',
      teamName: row.teamId as string | undefined,
      orgId: (row.orgId as string) ?? 'default',
    };
    const tools = createBuiltinTools({ agentId: id, agentMeta, security, workspacePath, pathPolicy });

    const agent = new Agent({
      config,
      role,
      llmRouter: this.llmRouter,
      dataDir: agentDataDir,
      tools,
      pathPolicy,
      restoredState: { tokensUsedToday: row.tokensUsedToday ?? 0 },
      skillRegistry: this.skillRegistry,
      maxToolIterations: this._maxToolIterations,
      handbookPath: this.resolveHandbookPath(row.roleId ?? row.roleName),
    });
    this.applyWorkUnitPort(agent);
    this.applyTrustBoundaryPort(agent);
    this.applyFactService(agent);

    // Progressive disclosure: catalog metadata only; full bodies via discover_tools
    if (this.skillRegistry) {
      agent.setAvailableSkillCatalog(this.skillRegistry.getSkillCatalog());
    }

    // H9: same structured-missing-skill computation as the create path. A single
    // aggregate warn is emitted by OrgService after the whole restore loop, so no
    // per-agent warn here (dozens of restored agents must not flood the log).
    const skillWarnings = buildSkillWarnings(config, this.skillRegistry);
    setAgentSkillWarnings(agent, skillWarnings);
    if (skillWarnings.missing.length > 0) {
      log.debug(`Restored agent ${config.name} (${id}) references skills not found in registry`, {
        missing: skillWarnings.missing,
        available: skillWarnings.available,
      });
    }

    // Connect MCP servers for assigned skills (tools only — instructions on demand)
    if (this.skillRegistry && config.skills.length > 0) {
      // Connect MCP servers declared by explicitly assigned skills (background, non-blocking).
      // Skip chrome-devtools during restore — it connects lazily when the agent actually
      // needs browser tools. This prevents flooding Chrome with 20+ concurrent CDP connections
      // on startup which causes Chrome to crash.
      const mcpConnections: Array<Promise<void>> = [];
      for (const skillName of config.skills) {
        const skill = this.skillRegistry.get(skillName);
        if (skill?.manifest.mcpServers) {
          const isolation = skill.manifest.isolation ?? 'shared';
          for (const [serverName, rawServerConfig] of Object.entries(skill.manifest.mcpServers)) {
            if (serverName === 'chrome-devtools') {
              mcpConnections.push((async () => {
                try {
                  const serverConfig = this.enrichChromeDevtoolsConfig(serverName, rawServerConfig);
                  const mcpTools = await this.registerChromeDevtoolsLazy(id, serverName, serverConfig);
                  for (const tool of mcpTools) {
                    agent.registerTool(tool);
                  }
                  log.info(`Skill ${skillName} chrome-devtools registered lazily for agent ${id} (inactive until discover_tools)`);
                } catch (error) {
                  log.warn(`Failed to register chrome-devtools lazily for agent ${id}`, { error: String(error) });
                }
              })());
              continue;
            }
            mcpConnections.push((async () => {
              try {
                let mcpTools: AgentToolHandler[];
                if (isolation === 'per-agent' || isolation === 'pooled') {
                  const serverConfig = this.enrichChromeDevtoolsConfig(serverName, rawServerConfig);
                  await this.mcpManager.connectServerScoped(serverName, serverConfig, id);
                  mcpTools = this.mcpManager.getToolHandlersScoped(serverName, id);
                  mcpTools = this.browserSessionManager.wrapToolHandlers(mcpTools, id);
                  this.browserSessionManager.setReconnector(id, serverName, async () => {
                    await this.mcpManager.disconnectServerScoped(serverName, id);
                    await this.mcpManager.connectServerScoped(serverName, serverConfig, id);
                  });
                } else {
                  const serverConfig = this.enrichChromeDevtoolsConfig(serverName, rawServerConfig);
                  await this.mcpManager.connectServer(serverName, serverConfig);
                  mcpTools = this.mcpManager.getToolHandlers(serverName);
                }
                for (const tool of mcpTools) {
                  agent.registerTool(tool);
                }
                log.info(`Skill ${skillName} MCP server ${serverName} restored for agent ${id}`, {
                  toolCount: mcpTools.length, isolation, live: false,
                });
              } catch (error) {
                log.warn(`Failed to restore skill ${skillName} MCP server ${serverName} for agent ${id}`, {
                  error: String(error),
                });
              }
            })());
          }
        }
      }
      void Promise.all(mcpConnections);
    }

    // Connect global MCP servers (e.g. feishu-lark) for booted agents — same as createAgentFromRequest
    if (this.globalMcpServers) {
      for (const [serverName, rawServerConfig] of Object.entries(this.globalMcpServers)) {
        if (agent.hasToolPrefix(serverName)) continue; // already connected via skill
        void (async () => {
          try {
            const serverConfig = this.enrichChromeDevtoolsConfig(serverName, rawServerConfig);
            await this.mcpManager.connectServer(serverName, serverConfig);
            const mcpTools = this.mcpManager.getToolHandlers(serverName);
            for (const tool of mcpTools) {
              agent.registerTool(tool);
            }
            log.info(`Global MCP server ${serverName} registered for booted agent ${id}`, {
              toolCount: mcpTools.length, live: false,
            });
          } catch (error) {
            log.warn(`Failed to connect global MCP server ${serverName} for booted agent ${id}`, {
              error: String(error),
            });
          }
        })();
      }
    }

    this.registerFeishuTools(agent);

    // Set skill MCP activator callback for runtime activation via discover_tools
    agent.setSkillMcpActivator(async (skillName, mcpServers) => {
      let tools: AgentToolHandler[] = [];
      const skill = this.skillRegistry?.get(skillName);
      const isolation = skill?.manifest.isolation ?? 'shared';
      for (const [serverName, rawSrvConfig] of Object.entries(mcpServers)) {
        // reuseGlobal: reuse the globally-configured MCP server (with real credentials from config)
        if ((rawSrvConfig as Record<string, unknown>).reuseGlobal === true) {
          const globalConfig = this.globalMcpServers?.[serverName];
          if (globalConfig) {
            const gc = this.enrichChromeDevtoolsConfig(serverName, globalConfig);
            await this.mcpManager.connectServer(serverName, gc);
          }
          const handlers = this.mcpManager.getToolHandlers(serverName);
          if (handlers.length > 0) tools.push(...handlers);
          continue;
        }
        const srvConfig = this.enrichChromeDevtoolsConfig(serverName, rawSrvConfig);
        if (serverName === 'chrome-devtools') {
          const chromeTools = await this.registerChromeDevtoolsLazy(id, serverName, srvConfig);
          tools.push(...chromeTools);
        } else if (isolation === 'per-agent' || isolation === 'pooled') {
          await this.mcpManager.connectServerScoped(serverName, srvConfig, id);
          tools.push(...this.mcpManager.getToolHandlersScoped(serverName, id));
        } else {
          await this.mcpManager.connectServer(serverName, srvConfig);
          tools.push(...this.mcpManager.getToolHandlers(serverName));
        }
      }
      const hasChromeDevtools = Object.keys(mcpServers).includes('chrome-devtools');
      if (!hasChromeDevtools && (isolation === 'per-agent' || isolation === 'pooled')) {
        tools = this.browserSessionManager.wrapToolHandlers(tools, id);
        for (const [serverName, rawSrvConfig] of Object.entries(mcpServers)) {
          const srvConfig = this.enrichChromeDevtoolsConfig(serverName, rawSrvConfig);
          this.browserSessionManager.setReconnector(id, serverName, async () => {
            await this.mcpManager.disconnectServerScoped(serverName, id);
            await this.mcpManager.connectServerScoped(serverName, srvConfig, id);
          });
        }
      }
      return tools;
    });

    // Set skill search/install callbacks (injected by org-manager layer)
    if (this.skillSearcher) agent.setSkillSearcher(this.skillSearcher);
    if (this.skillInstaller) agent.setSkillInstaller(this.skillInstaller);
    if (this.skillImporter) agent.setSkillImporter(this.skillImporter);
    if (this.userApprovalRequester) agent.setUserApprovalRequester(this.userApprovalRequester);
    if (this.userNotifier) agent.setUserNotifier(this.userNotifier);
    if (this.runtimeViewerContext) agent.setRuntimeViewerContext(this.runtimeViewerContext);

    const a2aCtx = {
      selfId: id,
      selfName: config.name,
      wakeAgent: async (agentId: string) => { await this.startAgent(agentId); },
      isRunning: (agentId: string) => {
        const a = this.agents.get(agentId);
        return !!a && a.getState().status !== 'offline';
      },
      listColleagues: () =>
        this.listAgents().map(a => {
          try {
            const ag = this.getAgent(a.id);
            return { ...a, skills: ag.config.skills };
          } catch (err) {
            log.debug('Agent not found while listing colleagues', { agentId: a.id, error: String(err) });
            return { ...a, skills: [] };
          }
        }),
      sendMessage: async (targetId: string, message: string, fromId: string, fromName: string, priority?: number, waitForReply?: boolean) =>
        this.deliverA2AMessage({ targetId, message, fromId, fromName, priority, waitForReply }),
      delegateTask: async (targetId: string, delegation: TaskDelegation) =>
        this.delegationManager.delegateTask(id, delegation, targetId),
      ...(this.groupChatHandlers
        ? {
            sendGroupMessage: this.groupChatHandlers.sendGroupMessage,
            createGroupChat: (name: string, memberIds: string[]) =>
              this.groupChatHandlers!.createGroupChat(name, id, config.name, memberIds),
            listGroupChats: this.groupChatHandlers.listGroupChats,
            getChannelMessages: this.groupChatHandlers.getChannelMessages,
            getChatSessionMessages: this.groupChatHandlers.getChatSessionMessages
              ? (sessionId: string, limit: number, before?: string) =>
                  this.groupChatHandlers!.getChatSessionMessages!(sessionId, limit, before, id)
              : undefined,
          }
        : {}),
    };
    for (const tool of createA2ATools(a2aCtx)) agent.registerTool(tool);
    for (const tool of createStructuredA2ATools(a2aCtx)) agent.registerTool(tool);

    for (const tool of createMemoryTools({
      agentId: id,
      agentName: config.name,
      memory: agent.getMemory(),
      semanticSearch: this.semanticSearch,
      updateWorkingMemory: (key, content) => agent.updateWorkingMemory(key, content),
      clearWorkingMemory: (key) => agent.clearWorkingMemory(key),
    })) {
      agent.registerTool(tool);
    }

    // Mailbox + working memory tools
    const attnCtrl2 = agent.getAttentionController();
    const mailboxToolCtx2: MailboxToolContext = {
      agentId: id,
      getMindState: () => attnCtrl2.getMindState(),
      deferItem: (itemId, reason, ms) => attnCtrl2.deferItem(itemId, reason, ms),
      dropItem: (itemId, reason) => attnCtrl2.dropItem(itemId, reason),
      prioritizeItem: (itemId, p) => attnCtrl2.prioritizeItem(itemId, p),
      updateWorkingMemory: (key, content) => agent.updateWorkingMemory(key, content),
      clearWorkingMemory: (key) => agent.clearWorkingMemory(key),
      getWorkingMemorySnapshot: () => agent.getWorkingMemorySnapshot(),
      routeOfMessage: (messageId) => agent.getMailbox().routeOfMessage(messageId),
      catchAll: () => agent.getMailbox().catchAll(),
      // 第七刀 C7-A：自省端口（同第一条建 agent 路径，总是注册、惰性解析）。
      workStatus: (opts: { limit?: number }) =>
        this.workUnitStatusProvider
          ? this.workUnitStatusProvider(id, opts)
          : { status: 'unavailable', reason: 'work unit ledger is not wired in this deployment' },
    };
    for (const tool of createMailboxTools(mailboxToolCtx2)) agent.registerTool(tool);

    this.registerAddressTools(agent, id);
    this.registerOrgTools(agent, id);
    this.applyExternalSource(agent, id);

    if (this.recallCallbacks) {
      agent.registerTool(createRecallTool({ agentId: id, ...this.recallCallbacks }));
    }
    // Memory-backed session repo — see createMemorySessionRepo doc for the
    // split-brain fix (was: this.sessionRepo Sqlite cs_*).
    {
      const mem2 = agent.getMemory();
      agent.registerTool(createSessionTool({
        agentId: id,
        chatSessionRepo: createMemorySessionRepo(mem2),
        compactor: {
          compactOnDemand: (sid, keep) => mem2.compactSession(sid, keep),
          compactWithAnchor: (sid, keep, anchor) => {
            if (mem2.setSlot && anchor.goal) mem2.setSlot(sid, 'goal', anchor.goal);
            if (mem2.setSlot && anchor.done) mem2.setSlot(sid, 'done', anchor.done);
            if (mem2.setSlot && anchor.next) mem2.setSlot(sid, 'next', anchor.next);
            const res = mem2.compactSession(sid, keep);
            return { ...res, anchorKey: ['goal', 'done', 'next'].filter((k) => anchor[k as keyof typeof anchor]).join(',') || 'anchor' };
          },
        },
        slotStore: {
          getSlots: (sid) => mem2.getSlots ? mem2.getSlots(sid) : [],
          setSlot: (sid, k, v) => { if (mem2.setSlot) mem2.setSlot(sid, k, v); },
          removeSlot: (sid, k) => { if (mem2.removeSlot) mem2.removeSlot(sid, k); },
          serialize: (sid) => mem2.serializeSlots ? mem2.serializeSlots(sid) : '',
        },
        fragmentStore: {
          retrieveFragments: (q, mx) => mem2.retrieveFragments ? mem2.retrieveFragments(q, mx) : [],
          includeFragment: (sid, fid) => mem2.includeFragment ? mem2.includeFragment(sid, fid) : { ok: false, message: 'unavailable' },
          purgeSessionFragments: (sid) => mem2.purgeSessionFragments ? mem2.purgeSessionFragments(sid) : 0,
          sessionStats: (sid) => mem2.sessionStats ? mem2.sessionStats(sid) : { messageCount: 0, slotKeys: [], fragmentCount: 0 },
        },
        titleUpdater: this.sessionTitleUpdater,
        currentDbSessionId: () => agent.getDbSessionId(),
        currentMemorySessionId: () => agent.getCurrentSessionId(),
        resolveMemorySessionByDbSessionId: (dbId) => agent.getMemorySessionIdForDbSession(dbId),
        diskSessionCount: () => mem2.countSessionsOnDisk?.() ?? 0,
      }));
    }

    for (const tool of createSettingsTools({
      llmRouter: this.llmRouter,
      persistConfig: (updates) => { try { saveConfig(updates); } catch (err) { log.debug('Failed to persist config', { error: String(err) }); } },
      agent: this.buildSettingsAgentContext(id),
    })) {
      agent.registerTool(tool);
    }

    for (const tool of createMultiModalTools({
      resolveCandidates: (capabilityType) => this.llmRouter.resolveModalityCandidates(capabilityType),
      resolveProvider: (name) => {
        const hit = this.llmRouter.resolveProviderByName(name);
        return hit ? { provider: hit.provider, name: hit.name } : undefined;
      },
      listProviderNames: () => this.llmRouter.listRegisteredProviderNames(),
      isProviderDisabled: (name) => this.llmRouter.isProviderDisabled(name),
      resolveHubCredentials: () => this.llmRouter.getHubCredentials(),
    })) {
      agent.registerTool(tool);
    }

    await this.registerCodingTools(agent);

    if (this.semanticSearch) {
      agent.getContextEngine().setSemanticSearch(this.semanticSearch);
      agent.setSemanticSearch(this.semanticSearch);
    }

    if (this.taskService) {
      const ts = this.taskService;
      const orgId = config.orgId;
      const taskCtx: AgentTaskContext = {
        agentId: id,
        agentName: config.name,
        createTask: async params => ts.createTask({ orgId, ...params, createdBy: id, creatorRole: 'worker' }),
        listTasks: async filter =>
          ts.queryTasks({
            orgId,
            status: filter?.status as any,
            assignedAgentId: filter?.assignedToMe ? id : undefined,
            priority: filter?.priority as any,
            requirementId: filter?.requirementId,
            projectId: filter?.projectId,
            search: filter?.search,
            sortBy: filter?.sortBy as any,
            sortOrder: filter?.sortOrder as any,
            page: filter?.page,
            pageSize: filter?.pageSize,
          }),
        updateTaskStatus: async (taskId, status) =>
          ts.updateTaskStatus(taskId, status, id, false, false, 'agent'),
        askAgent: async (toAgentId, question, contextText, timeoutSeconds) => {
          if (!toAgentId) throw new Error('agent_id is required');
          if (toAgentId === id) throw new Error('You cannot ask yourself — settle it from evidence, or ask the human with request_user_input.');
          let target: PeerAgent | undefined;
          try { target = this.getAgent(toAgentId) as unknown as PeerAgent; } catch { target = undefined; }
          if (!target) throw new Error(`Unknown agent "${toAgentId}" — use agent_list_colleagues to find a real one.`);
          const timeoutMs = Math.min(Math.max((timeoutSeconds ?? 300) * 1000, 5_000), 900_000);
          let fromName = 'another agent';
          try { fromName = (this.getAgent(id) as unknown as { name?: string }).name ?? fromName; } catch { /* keep fallback */ }
          const message = [
            question.trim(),
            contextText?.trim() ? `\n\nContext provided by ${fromName}:\n${contextText.trim()}` : '',
            '\n\n(You are being asked directly by another agent. Your reply is returned to them verbatim — answer in one paragraph. You may ask the human if you truly cannot answer; you cannot ask another agent.)',
          ].join('');
          const started = Date.now();
          try {
            const reply = await Promise.race([
              target.sendMessage(
                message, id, { name: fromName, role: 'agent' },
                { scenario: 'peer_query', sourceType: 'a2a_message', peerQueryDepth: 1, priority: MailboxPriorityLevel.high },
              ),
              new Promise<never>((_, reject) => {
                const t = setTimeout(() => reject(new Error('PEER_QUERY_TIMEOUT')), timeoutMs);
                (t as unknown as { unref?: () => void }).unref?.();
              }),
            ]);
            return { status: 'answered' as const, agent: { id: toAgentId }, answer: String(reply ?? '').trim(), elapsed_ms: Date.now() - started };
          } catch (err) {
            if (String(err).includes('PEER_QUERY_TIMEOUT')) {
              return {
                status: 'timeout' as const,
                agent: { id: toAgentId },
                elapsed_ms: Date.now() - started,
                message: `No answer within ${Math.round(timeoutMs / 1000)}s. Proceed on your best judgement and state the assumption you used, or ask the human with request_user_input.`,
              };
            }
            return { status: 'unavailable' as const, agent: { id: toAgentId }, elapsed_ms: Date.now() - started, message: String(err) };
          }
        },
        requestRevision: async (taskId, reason) => ts.requestRevision(taskId, reason, id),
        requestTaskApproval: ts.requestTaskApproval
          ? async (taskId: string) => ts.requestTaskApproval!(taskId, id)
          : undefined,
        getTask: async taskId => ts.getTask(taskId) ?? null,
        assignTask: async (taskId, agentId) => ts.assignTask(taskId, agentId, id),
        addTaskNote: async (taskId, note, author) => {
          ts.addTaskNote(taskId, note, author);
        },
        updateTaskFields: async (taskId, fields) => {
          const task = ts.updateTask(taskId, fields, id);
          return { id: task.id, title: task.title, status: task.status };
        },
        updateScheduleConfig: async (taskId, config) => {
          if (!ts.updateScheduleFields) throw new Error('Schedule editing not supported');
          const task = await ts.updateScheduleFields(taskId, config);
          return { id: task.id, title: task.title, status: task.status };
        },
        cancelPendingTask: async (taskId) => {
          const task = ts.rejectTask(taskId, id);
          return { id: task.id, title: task.title, status: task.status };
        },
        addSubtask: async (taskId, title) => {
          return ts.addSubtask(taskId, title);
        },
        completeSubtask: async (taskId, subtaskId) => {
          return ts.completeSubtask(taskId, subtaskId);
        },
        cancelSubtask: async (taskId, subtaskId) => {
          return ts.cancelSubtask(taskId, subtaskId);
        },
        getSubtasks: async (taskId) => {
          const task = ts.getTask(taskId);
          return task?.subtasks ?? [];
        },
        submitForReview: async (summary, inputDeliverables, knownIssues, explicitTaskId) => {
          const taskId = explicitTaskId?.trim()
            ? assertSubmittableTask(ts, explicitTaskId.trim(), id).id
            : resolveCurrentTaskId(this.agents.get(id), ts, id);
          const task = assertSubmittableTask(ts, taskId, id);
          const reviewerId = task.reviewerId;
          const _validTypes = new Set(['file', 'directory']);
          const completionSummary = `${summary}${knownIssues ? `\n\nKnown issues: ${knownIssues}` : ''}`;
          const deliverables: Array<{ type: string; reference: string; summary: string }> = [];
          if (Array.isArray(inputDeliverables)) {
            for (const d of inputDeliverables) {
              if (d?.reference) {
                deliverables.push({
                  type: _validTypes.has(d.type ?? '') ? d.type! : 'file',
                  reference: d.reference, summary: d.summary || String(d.reference),
                });
              }
            }
          }
          return ts.submitForReview(taskId, deliverables, reviewerId, completionSummary);
        },
        proposeRequirement: this.requirementService
          ? async params => {
              return this.requirementService!.proposeRequirement({
                orgId,
                title: params.title,
                description: params.description,
                priority: params.priority,
                source: 'agent',
                createdBy: id,
                projectId: params.projectId,
                tags: params.tags,
              });
            }
          : undefined,
        listRequirements: this.requirementService
          ? async filter => {
              return this.requirementService!.listRequirements({
                orgId,
                status: filter?.status,
                projectId: filter?.projectId,
                createdBy: filter?.createdBy,
              });
            }
          : undefined,
        getRequirement: this.requirementService
          ? async (reqId) => {
              const req = this.requirementService!.getRequirement(reqId);
              if (!req) return null;
              const comments = ts.getRequirementComments?.(reqId) ?? [];
              return { ...req, comments };
            }
          : undefined,
        updateRequirementStatus: this.requirementService
          ? async (reqId, status, reason) => {
              if (status === 'rejected') {
                return this.requirementService!.rejectRequirement(reqId, id, reason ?? '');
              }
              if (status === 'cancelled') {
                return this.requirementService!.cancelRequirement(reqId, id, 'agent');
              }
              return this.requirementService!.updateRequirementStatus(reqId, status, id, 'agent');
            }
          : undefined,
        updateRequirement: this.requirementService
          ? async (reqId, data) => {
              return this.requirementService!.updateRequirement(reqId, data);
            }
          : undefined,
        resubmitRequirement: this.requirementService
          ? async (reqId, updates) => {
              return this.requirementService!.resubmitRequirement(reqId, updates);
            }
          : undefined,
        getTaskComments: ts.getTaskComments
          ? async (taskId) => ts.getTaskComments!(taskId)
          : undefined,
        postTaskComment: ts.postTaskComment
          ? async (taskId, content, mentions, _activityId?, replyToId?) => ts.postTaskComment!(taskId, id, config.name, content, mentions, undefined, { replyToId })
          : undefined,
        postRequirementComment: ts.postRequirementComment
          ? async (reqId, content, mentions, _activityId?, replyToId?) => ts.postRequirementComment!(reqId, id, config.name, content, mentions, undefined, { replyToId })
          : undefined,
        getStatusHistory: ts.getTaskStatusHistory
          ? async (entityType, entityId) => {
              if (entityType === 'task') return ts.getTaskStatusHistory!(entityId) as any[];
              if (entityType === 'requirement' && this.requirementService?.getRequirementStatusHistory) return this.requirementService.getRequirementStatusHistory(entityId) as any[];
              return [];
            }
          : undefined,
        requirementService: this.requirementService?.getActiveGoals ? {
          create: async (data: any) => this.requirementService!.proposeRequirement(data),
          enableGoalLoop: (rid: string, cfg: any) => this.requirementService!.enableGoalLoop!(rid, cfg),
          disableGoalLoop: (rid: string) => this.requirementService!.disableGoalLoop!(rid),
          getById: (gid: string) => this.requirementService!.getById?.(gid) ?? this.requirementService!.getRequirement(gid) as any,
          getActiveGoals: (oid: string) => this.requirementService!.getActiveGoals!(oid),
        } : undefined,
        orgId,
      };
      for (const tool of createAgentTaskTools(taskCtx)) agent.registerTool(tool);
      // Live colleague liveness for Team Status (prompt tail) — read at
      // prompt-build time; the identity snapshot only refreshes on org changes.
      agent.setColleagueStatusProvider(() => {
        const statuses: Record<string, string> = {};
        for (const a of this.agents.values()) {
          try { statuses[a.id] = a.getState().status; } catch { /* skip */ }
        }
        return statuses;
      });
      agent.setTasksFetcher(() => {
        try {
          return ts.listTasks({ orgId }).map(t => ({
            id: t.id,
            title: t.title,
            description: t.description,
            status: t.status,
            priority: t.priority,
            assignedAgentId: t.assignedAgentId,
            assignedAgentName: t.assignedAgentId
              ? this.agents.get(t.assignedAgentId)?.config.name
              : undefined,
          }));
        } catch (err) {
          log.debug('Failed to list tasks for restored agent context', { error: String(err) });
          return [];
        }
      });

      if (this.requirementService?.getActiveGoals) {
        const rs = this.requirementService;
        agent.setGoalFetcher(() => {
          try { return rs.getActiveGoals!(orgId); } catch { return []; }
        });
      }
    }

    // Workflow context + tools for restored manager agents
    if (config.agentRole === 'manager' && config.teamId) {
      this.wireWorkflowForManager(agent, config.teamId);
    }

    if (this.projectService) {
      const ah2 = this.approvalHandler;
      const ps2 = this.projectService;
      const ts2 = this.taskService;
      const rs2 = this.requirementService;
      const dvCallbacks2 = this.buildDeliverableCallbacks(id);
      for (const tool of createProjectTools({
        agentId: id,
        orgId: config.orgId,
        webUiBaseUrl: this.webUiBaseUrl,
        projectService: ps2,
        milestoneService: this.buildMilestoneBridge(id),
        requestApproval: ah2 ? (req) => ah2(id, req) : undefined,
        getProjectInfo: async (projectId?: string) => {
          let resolvedId2 = projectId;
          if (!resolvedId2 && config.teamId) {
            resolvedId2 = ps2.listProjects(config.orgId).find(p =>
              p.teamIds.includes(config.teamId!)
            )?.id;
          }
          if (!resolvedId2) return null;
          const project = ps2.getProject(resolvedId2);
          return project ?? null;
        },
        getProjectStats: ts2 ? async (projectId: string) => {
          const tasks = ts2.listTasks({ orgId: config.orgId, projectId });
          const reqs = rs2?.listRequirements?.({ projectId }) ?? [];
          const stats = {
            totalTasks: tasks.length,
            completed: 0, inProgress: 0, inReview: 0, blocked: 0, pending: 0, failed: 0,
            totalRequirements: reqs.length,
            completedRequirements: 0,
          };
          for (const t of tasks) {
            if (t.status === 'completed' || t.status === 'accepted') stats.completed++;
            else if (t.status === 'in_progress') stats.inProgress++;
            else if (t.status === 'review' || t.status === 'revision') stats.inReview++;
            else if (t.status === 'blocked') stats.blocked++;
            else if (t.status === 'failed') stats.failed++;
            else stats.pending++;
          }
          for (const r of reqs) {
            if ((r as any).status === 'completed') stats.completedRequirements++;
          }
          return stats;
        } : undefined,
        ...dvCallbacks2,
      })) {
        agent.registerTool(tool);
      }

      if (dvCallbacks2.deliverableCreate) {
        agent.registerTool(
          createOfficeGenerateTool({
            agentId: id,
            webUiBaseUrl: this.webUiBaseUrl,
            deliverableCreate: dvCallbacks2.deliverableCreate,
          }),
        );
      }
    }

    if (config.agentRole === 'manager') {
      const restoredTeamId = config.teamId;
      const filterByTeamRestored = <T extends { teamId?: string }>(list: T[]): T[] =>
        restoredTeamId ? list.filter(a => a.teamId === restoredTeamId) : list;
      const managerTools = createManagerTools({
        listAgents: () =>
          filterByTeamRestored(this.listAgents()).map(a => {
            try {
              const ag = this.getAgent(a.id);
              return { ...a, skills: ag.config.skills };
            } catch (err) {
              log.debug('Agent not found while listing for manager tools', { agentId: a.id, error: String(err) });
              return { ...a, skills: [] };
            }
          }),
        delegateMessage: async (targetId, message) => {
          const target = this.getAgent(targetId);
          const reply = await target.sendMessage(message, id, { name: config.name, role: 'manager' }, { sourceType: 'a2a_message', scenario: 'a2a', waitForReply: false });
          return stripInternalBlocks(reply);
        },
        getTeamStatus: () =>
          filterByTeamRestored(this.listAgents()).map(a => {
            try {
              const ag = this.getAgent(a.id);
              const state = ag.getState();
              return {
                ...a,
                currentTask: state.currentTaskId,
                tokensUsedToday: state.tokensUsedToday,
              };
            } catch (err) {
              log.debug('Agent not found while getting team status', { agentId: a.id, error: String(err) });
              return { ...a, tokensUsedToday: 0 };
            }
          }),
        findDuplicateTasks: this.taskService?.findDuplicateTasks
          ? (orgId: string) => this.taskService!.findDuplicateTasks!(orgId)
          : undefined,
        cleanupDuplicateTasks: this.taskService?.cleanupDuplicateTasks
          ? (orgId: string) => this.taskService!.cleanupDuplicateTasks!(orgId)
          : undefined,
        getTaskBoardHealth: this.taskService?.getTaskBoardHealth
          ? (orgId: string) => this.taskService!.getTaskBoardHealth!(orgId)
          : undefined,
        updateTeam: this.teamUpdater
          ? async (teamId: string, data: { name?: string; description?: string }) => this.teamUpdater!(teamId, data)
          : undefined,
        updateAgentConfig: async (agentId: string, data: { name?: string }) => {
          const targetAgent = this.getAgent(agentId);
          if (data.name !== undefined) {
            (targetAgent.config as unknown as Record<string, unknown>).name = data.name;
          }
          if (this.agentConfigPersister) {
            await this.agentConfigPersister(agentId, data);
          }
          return { id: agentId, name: targetAgent.config.name };
        },
        stopAgent: async (agentId: string) => { await this.stopAgent(agentId); },
        startAgent: async (agentId: string) => { await this.startAgent(agentId); },
      });
      for (const tool of managerTools) agent.registerTool(tool);
    }

    // Secretary tools (list_teams, team_stop, team_start)
    if (row.roleName?.toLowerCase() === 'secretary') {
      const secretaryTools = createSecretaryTools(this.buildSecretaryToolsContext(config.orgId ?? 'default'));
      for (const tool of secretaryTools) agent.registerTool(tool);
    }

    // Package tools (package_install, package_list, hub_search, hub_install) — available to all agents
    // Uses getter functions (late-binding) so services set after agent creation are still accessible
    {
      const pkgAh2 = this.approvalHandler;
      const packageTools = createPackageTools({
        installArtifact: () => this.builderService
          ? (type: 'agent' | 'team' | 'skill', name: string, teamId?: string) => this.builderService!.installArtifact(type, name, teamId)
          : undefined,
        listArtifacts: () => this.builderService
          ? (type?: 'agent' | 'team' | 'skill') => this.builderService!.listArtifacts(type)
          : undefined,
        hireFromTemplate: () => this.templateRegistry
          ? async (templateId: string, name: string, skills?: string[], teamId?: string) => {
              const newAgent = await this.createAgentFromTemplate({
                templateId,
                name,
                orgId: config.orgId ?? 'default',
                teamId: teamId || config.teamId,
                overrides: skills ? { skills } : undefined,
              });
              await this.startAgent(newAgent.id);
              return { id: newAgent.id, name: newAgent.config.name, role: newAgent.role.name };
            }
          : undefined,
        listTemplates: () => this.templateRegistry
          ? () => this.templateRegistry!.list().map(t => ({
              id: t.id, name: t.name, description: t.description, roleId: t.roleId, category: t.category ?? 'general',
            }))
          : undefined,
        searchHub: () => this.hubClient
          ? (opts) => this.hubClient!.search(opts)
          : undefined,
        downloadAndInstall: () => this.hubClient
          ? (itemId) => this.hubClient!.downloadAndInstall(itemId)
          : undefined,
        ensureTeam: async (name: string, description?: string) =>
          this.ensureTeam(config.orgId ?? 'default', name, description),
        requestApproval: pkgAh2 ? (req) => pkgAh2(id, req) : undefined,
      });
      for (const tool of packageTools) agent.registerTool(tool);
    }

    if (this.agentAuditCallback) {
      const cb = this.agentAuditCallback;
      agent.setAuditCallback(event => cb(id, event));
    }
    if (this.escalationHandler) {
      agent.setEscalationCallback(this.escalationHandler);
    }
    if (this.approvalHandler) {
      const ah = this.approvalHandler;
      agent.setApprovalCallback(
        async (req: { toolName: string; toolArgs: Record<string, unknown>; reason: string; taskId?: string; sessionId?: string; chatSessionId?: string }) =>
          ah(id, req)
      );
    }

    agent.setStateChangeCallback(this.buildStateChangeCallback());
    if (this.activityCallbacks) {
      agent.setActivityCallbacks(this.activityCallbacks);
    }
    agent.setBrowserCloseTabsHelper((sessionId) =>
      this.browserSessionManager.consumeCloseTabsReminder(id, sessionId),
    );
    // Callback, not a snapshot: the setting can change while agents are already running.
    agent.setBrowserElementSelectionProvider(() => this.browserElementSelection);
    this.forwardAgentEvents(agent);

    if (config.teamId) {
      agent.setTeamDataDir(markusPath('teams', config.teamId));
    }

    this.attachTerminalTools(agent, id);
    this.agents.set(id, agent);
    this.delegationManager.registerAgentCard({
      agentId: id,
      name: config.name,
      role: role.name,
      capabilities: config.skills,
      skills: config.skills,
      status: 'idle',
    });
    this.eventBus.emit('agent:restored', { agentId: id, name: row.name });
    log.info(`Agent restored: ${row.name} (${id})`, {
      profile: config.profile ? 'yes' : 'no',
      tokensUsedToday: row.tokensUsedToday ?? 0,
      activeTaskIds: Array.isArray(row.activeTaskIds) ? (row.activeTaskIds as string[]).length : 0,
    });

    // C8-D fail-fast — same contract as the create path above (including the
    // "test double has no registry" note).
    const restoredFace = typeof agent.getTools === 'function'
      ? toolFaceNames(agent.getTools().keys())
      : null;
    if (restoredFace) {
      assertActionToolReachability(restoredFace, {
        notWired: this.taskService ? [] : (['task'] as const),
      });
    }

    return agent;
  }

  /**
   * Re-queue interrupted tasks for a restored agent.
   * Called after all agents are restored and started.
   */
  async rehydrateAgentTasks(agentId: string, activeTaskIds: string[]): Promise<void> {
    if (!this.taskService || activeTaskIds.length === 0) return;

    const agent = this.agents.get(agentId);
    if (!agent) return;

    for (const taskId of activeTaskIds) {
      try {
        const task = this.taskService.getTask(taskId);
        if (!task) {
          log.warn('Task not found during rehydration, skipping', { agentId, taskId });
          continue;
        }
        if (
          task.status === 'completed' ||
          task.status === 'cancelled' ||
          task.status === 'failed'
        ) {
          log.debug('Task already terminal, skipping rehydration', {
            agentId,
            taskId,
            status: task.status,
          });
          continue;
        }
        // Re-assign and the task service will handle execution
        log.info('Re-queuing interrupted task', { agentId, taskId, title: task.title });
        this.taskService.assignTask(taskId, agentId);
      } catch (error) {
        log.warn('Failed to rehydrate task', { agentId, taskId, error: String(error) });
      }
    }
  }

  async startAgent(
    agentId: string,
    options?: { initialHeartbeatDelayMs?: number; skipDisabledFlag?: boolean; cause?: StartCause; force?: boolean },
  ): Promise<void> {
    // 启动原因**必须声明**；不声明 = `unattributed` = 不允许启动人类停掉的 agent。
    // 这是 fail-closed：未来新增一条启动路径即使忘了声明，也不可能静默推翻人类的决定。
    const cause: StartCause = options?.cause ?? 'unattributed';
    const decision = decideStart({
      cause,
      stoppedByHuman: this.humanStopped.has(agentId),
      force: options?.force,
    });
    if (!decision.allowed) {
      log.warn('Refused to start an agent the human stopped', { agentId, cause });
      throw new AgentStoppedByHumanError(agentId, cause);
    }

    const agent = this.getAgent(agentId);
    await agent.start({ initialHeartbeatDelayMs: options?.initialHeartbeatDelayMs });
    if (decision.clearsHumanStop && !options?.skipDisabledFlag) {
      this.humanStopped.delete(agentId);
      this.disabledChangeHandler?.(agentId, false);
    }
  }

  /**
   * 停止一个 agent。
   *
   * `cause='human'`（默认）：记录**人类意图**（内存 + `agents.disabled`），之后任何
   * agent 侧路径都启不动它。
   * `cause='system'`：仅停运行时（「暂停全部」/ 紧急停止），**不写人类意图** ——
   * 否则「暂停全部 → 全部恢复」会因为把自己标成人停的而互相死锁。
   */
  async stopAgent(agentId: string, opts?: { cause?: 'human' | 'system' }): Promise<void> {
    const cause = opts?.cause ?? 'human';
    const agent = this.getAgent(agentId);
    await agent.stop();
    this.cancelMcpRelease(agentId);
    this.browserSessionManager.cleanupAgent(agentId);
    this.terminalSessionManager.cleanupAgent(agentId);
    await this.mcpManager.removeAllForScope(agentId);
    if (cause === 'human') {
      this.humanStopped.add(agentId);
      this.disabledChangeHandler?.(agentId, true);
    }
  }

  /**
   * 开机时从存储的 `agents.disabled` 恢复「人类停掉的」意图。
   * 必须在本进程任何启动之前调用，否则闸门会误放行。
   */
  hydrateHumanStopped(ids: Iterable<string>): void {
    for (const id of ids) this.humanStopped.add(id);
    if (this.humanStopped.size > 0) {
      log.info('Restored human-stop intent', { count: this.humanStopped.size });
    }
  }

  /** 这个 agent 是否被人类明确停止（`agents.disabled === 1` 的读穿）。 */
  isStoppedByHuman(agentId: string): boolean {
    return this.humanStopped.has(agentId);
  }

  /** 当前被人类停止的 agent（供路由 / UI 展示，不产生第二份真相）。 */
  listHumanStopped(): string[] {
    return [...this.humanStopped];
  }

  /**
   * OB-3 兜底转发：清除该 agent 无存活任务支撑的残留活动并回收至 idle（非破坏性）。
   * @returns 是否实际清理/回收成功。
   */
  reconcileAgentToIdle(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    try {
      return agent.reconcileToIdle();
    } catch (err) {
      log.warn('reconcileAgentToIdle failed', { agentId, error: String(err) });
      return false;
    }
  }

  /** OB-3 兜底转发：触发一次心跳，让 agent 自行核对任务并自愈（私有 bus 上发事件）。 */
  triggerAgentHeartbeat(agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    try {
      agent.triggerHeartbeat();
      return true;
    } catch (err) {
      log.warn('triggerAgentHeartbeat failed', { agentId, error: String(err) });
      return false;
    }
  }

  async removeAgent(agentId: string, opts?: { purgeFiles?: boolean }): Promise<void> {
    const agent = this.agents.get(agentId);
    if (agent) {
      try { await agent.stop(); } catch (err) { log.warn('Agent stop failed during removal, proceeding', { agentId, error: String(err) }); }
      // R9-2：agent 本体消失时才真正撤销它的等待（stop 不再代劳）。**必须显式做**：
      // 否则库里会留下「已不存在的 agent 仍在等」的行，每次启动都被恢复。
      try { agent.clearSubscriptions(); } catch (err) { log.warn('Failed to cancel waits during removal', { agentId, error: String(err) }); }
      this.cancelMcpRelease(agentId);
      this.browserSessionManager.cleanupAgent(agentId);
      this.terminalSessionManager.cleanupAgent(agentId);
      await this.mcpManager.removeAllForScope(agentId);
      this.delegationManager.unregisterAgentCard(agentId);
      this.agents.delete(agentId);
      this.eventBus.emit('agent:removed', { agentId });
    }

    if (opts?.purgeFiles) {
      const agentDir = join(this.dataDir, agentId);
      if (existsSync(agentDir)) {
        try {
          rmSync(agentDir, { recursive: true, force: true });
          log.info(`Agent data directory purged: ${agentDir}`);
        } catch (err) {
          log.warn('Failed to purge agent data directory', { agentId, error: String(err) });
        }
      }
    }

    log.info(`Agent removed: ${agentId}`, { purgeFiles: !!opts?.purgeFiles });
  }

  /** Remove orphaned agent directories that have no matching DB record */
  purgeOrphanedAgentDirs(knownAgentIds: Set<string>): { removed: string[]; failed: string[] } {
    const removed: string[] = [];
    const failed: string[] = [];
    if (!existsSync(this.dataDir)) return { removed, failed };
    for (const entry of readdirSync(this.dataDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'vector-store') continue;
      if (knownAgentIds.has(entry.name)) continue;
      const dirPath = join(this.dataDir, entry.name);
      try {
        rmSync(dirPath, { recursive: true, force: true });
        removed.push(entry.name);
      } catch (err) {
        log.warn('Failed to remove orphaned agent directory', { dir: dirPath, error: String(err) });
        failed.push(entry.name);
      }
    }
    if (removed.length > 0) log.info(`Purged ${removed.length} orphaned agent directories`);
    return { removed, failed };
  }

  getAgent(agentId: string): Agent {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    return agent;
  }

  /**
   * C7-B：某个 agent **本轮**父 WU 的 ref（读内存中由 `onFocusChanged` 设置的回合 ref）。
   *
   * 名字里的 turn 就是约束：**只许读内存**，禁止用库查询实现（按 agentId 反查
   * 「当前 WU」在结构上不成立 —— 库里只有历史，查到的会是错的那一条）。
   * architecture-guard 守这条：本方法实现体内出现 `listByAgent` / `SELECT` / `repo.` 判红。
   *
   * agent 不在内存 / 尚未进入回合 = null（具名表态，不吞异常）。
   */
  turnWorkUnitRef(agentId: string): string | null {
    const agent = this.agents.get(agentId);
    return agent ? agent.turnWorkUnitRef() : null;
  }

  hasAgent(agentId: string): boolean {
    return this.agents.has(agentId);
  }


  setAuditCallback(
    cb: (
      agentId: string,
      event: {
        type: string;
        action: string;
        tokensUsed?: number;
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        cost?: number;
        cuCost?: number;
        provider?: string;
        durationMs?: number;
        success: boolean;
        detail?: string;
      }
    ) => void
  ): void {
    this.agentAuditCallback = cb;
    for (const [id, agent] of this.agents) {
      agent.setAuditCallback(event => cb(id, event));
    }
  }

  setEscalationHandler(handler: (agentId: string, reason: string) => void): void {
    this.escalationHandler = handler;
    for (const [, agent] of this.agents) {
      agent.setEscalationCallback(handler);
    }
  }

  setApprovalHandler(
    handler: (
      agentId: string,
      request: { toolName: string; toolArgs: Record<string, unknown>; reason: string; taskId?: string; sessionId?: string; chatSessionId?: string }
    ) => Promise<{ approved: boolean; comment?: string }>
  ): void {
    this.approvalHandler = handler;
    for (const [id, agent] of this.agents) {
      agent.setApprovalCallback(
        async (req: { toolName: string; toolArgs: Record<string, unknown>; reason: string; taskId?: string; sessionId?: string; chatSessionId?: string }) =>
          handler(id, req)
      );
    }
  }


  /**
   * Build the combined state-change callback for an agent. Handles:
   * 1. MCP scoped-process lifecycle (release on idle, cancel release on working)
   * 2. DelegationManager status sync
   * 3. External handler forwarding (DB persistence, WS broadcast, etc.)
   */
  private buildStateChangeCallback(): (
    agentId: string,
    state: { status: string; tokensUsedToday: number; activeTaskIds: string[]; lastError?: string; lastErrorAt?: string; currentActivity?: AgentActivity; lastHeartbeat?: string }
  ) => void {
    return (agentId, state) => {
      if (state.status === 'idle' && state.activeTaskIds.length === 0) {
        this.scheduleMcpRelease(agentId);
      } else if (state.status === 'working') {
        this.cancelMcpRelease(agentId);
      }
      this.delegationManager.updateAgentStatus(agentId, state.status);
      if (this.stateChangeHandler) {
        this.stateChangeHandler(agentId, state);
      }
    };
  }

  private scheduleMcpRelease(agentId: string): void {
    if (this.mcpReleaseTimers.has(agentId)) return;
    const timer = setTimeout(() => {
      this.mcpReleaseTimers.delete(agentId);
      // Disconnect idle non-browser MCP processes.
      // chrome-devtools manages its own lifecycle via the MCP idle timer (5min).
      this.mcpManager.disconnectAllForScope(agentId, { skip: ['chrome-devtools'] }).catch((err) => { log.debug('MCP disconnect failed for idle agent', { agentId, error: String(err) }); });
      log.info(`Released scoped MCP processes for idle agent: ${agentId}`);
    }, AgentManager.MCP_IDLE_GRACE_MS);
    timer.unref();
    this.mcpReleaseTimers.set(agentId, timer);
  }

  private cancelMcpRelease(agentId: string): void {
    const timer = this.mcpReleaseTimers.get(agentId);
    if (timer) {
      clearTimeout(timer);
      this.mcpReleaseTimers.delete(agentId);
    }
  }

  setStateChangeHandler(
    handler: (
      agentId: string,
      state: { status: string; tokensUsedToday: number; activeTaskIds: string[]; lastError?: string; lastErrorAt?: string; currentActivity?: AgentActivity; lastHeartbeat?: string }
    ) => void
  ): void {
    this.stateChangeHandler = handler;
    for (const [, agent] of this.agents) {
      agent.setStateChangeCallback(this.buildStateChangeCallback());
    }
  }

  setDisabledChangeHandler(handler: (agentId: string, disabled: boolean) => void): void {
    this.disabledChangeHandler = handler;
  }

  /**
   * Forward events from an agent's private EventBus to the manager's
   * EventBus so that external listeners (e.g. start.ts WS broadcasts) receive them.
   *
   * Each Agent creates its own EventBus. Without forwarding, events emitted by
   * the agent, its mailbox, and its attention controller would never reach the
   * manager-level bus where start.ts registers WS broadcast handlers.
   */
  private forwardAgentEvents(agent: Agent): void {
    // 白名单与转发实现见模块级 `AGENT_FORWARDED_EVENTS` / `wireAgentEventForwarding`：
    // 抽出去是为了让「事件可达性」既有单测、又能在 architecture-guard 里静态强制。
    wireAgentEventForwarding(agent.getEventBus(), this.eventBus);
  }

  setActivityCallbacks(cbs: {
    onStart: (activity: AgentActivity & { agentId: string }) => void;
    onLog: (data: { activityId: string; agentId: string; seq: number; type: string; content: string; metadata?: Record<string, unknown>; workUnitRef?: string | null }) => void;
    onEnd: (activityId: string, summary: { endedAt: string; totalTokens: number; totalTools: number; success: boolean; summary?: string; keywords?: string }) => void;
  }): void {
    this.activityCallbacks = cbs;
    for (const [, agent] of this.agents) {
      agent.setActivityCallbacks(cbs);
    }
  }

  setRecallCallbacks(cbs: RecallCallbacks): void {
    this.recallCallbacks = cbs;
    for (const [id, agent] of this.agents) {
      agent.registerTool(createRecallTool({ agentId: id, ...cbs }));
    }
  }

  /**
   * 接线邮箱地址绑定端口（第六刀 C1）。缺省 ⇒ 不注册地址工具。
   *
   * 为什么是可选的：工具存在但每次调用必然失败，比工具不存在更坏——Agent 会据此
   * 建模出一个它其实没有的能力。没接线就让它「看不见」这个能力。
   */
  setAddressBindingPort(port: AddressBindingPort): void {
    this.addressBindingPort = port;
    for (const [id, agent] of this.agents) this.registerAddressTools(agent, id);
  }

  /**
   * C10-D：组织查询端口（org_info / org_list / org_usage）。与地址端口同一装配
   * 纪律：未接线 ⇒ 工具不注册（空能力不注册，而不是注册一个必然失败的桩）。
   * core 不认识 storage，也不认识 hub 的 HTTP：它只拿到三个结构化函数。
   */
  private orgQueryPort?: OrgQueryPort;

  setOrgQueryPort(port: OrgQueryPort): void {
    this.orgQueryPort = port;
    for (const [id, agent] of this.agents) this.registerOrgTools(agent, id);
  }

  /** 单一注册点：两个建 Agent 的路径都调这里，避免两套工具集漂移。 */
  /**
   * 第七刀 C7-A：`work_status()` 自省端口的接入口（org-manager 装配时注入）。
   *
   * 为什么用 setter 而不是构造函数参数：core 不认识 org-manager 的
   * `WorkUnitService`（依赖方向），只能拿到一个「给定 agent 返回其 WU 视图」的函数。
   * 未注入 ⇒ 工具不注册（空能力不注册，而不是注册一个永远报错的空壳）。
   */
  private workUnitStatusProvider?: (agentId: string, opts: { limit?: number }) => unknown;

  /**
   * 第九刀 C9-A：facts 层的唯一写者（由 org-manager 注入 `SqliteFactService`）。
   *
   * core 只认 port —— 不认识 DatabaseSync，也不认识 SQL。不注入时三工具不注册、
   * `[FACTS:…]` 不渲染，行为与今天完全一致（关闭通道 = 不接这个依赖）。
   */
  private factService?: FactService | null;
  setWorkUnitStatusProvider(
    fn: ((agentId: string, opts: { limit?: number }) => unknown) | undefined,
  ): void {
    this.workUnitStatusProvider = fn;
  }

  /**
   * 第九刀 C9-A：接入 facts 的唯一写者（org-manager 装配时注入）。
   *
   * 传 `null` 与不调用等价：三工具不注册、`[FACTS:…]` 不渲染。
   * （`FACTS_ENABLED=0` 开关已于 2026-11-15 删除：事实层是核心能力，不再提供
   * “关掉整层”的运行形态；不接线的部署仍是合法的惰性状态。）
   */
  setFactService(service: FactService | null): void {
    this.factService = service;
    // 注入时对**已存在**的 agent 逐个补装，此后新建的 agent 在建时就接上（`applyFactService`）。
    for (const agent of this.agents.values()) this.applyFactService(agent);
  }

  /**
   * C9-E：把 facts 能力装到**已存在**的 agent 上（工具 + `[FACTS:…]`）。
   *
   * `null`/未注入 ⇒ **不触碰** agent：与 `setFactService` 的「不调用等价」口径一致，
   * 也让未接 facts 的部署里 agent 完全不知道这一层存在。
   *
   * 注：`FACTS_ENABLED=0` 开关已于 2026-11-15 删除（Owner 决定）。事实层是核心能力，
   * “关掉事实层”不该是长期可选的运行形态——开关存本身就是技术债：多 4 处分支、
   * 多一条为回退而存在的测试，并给了一个“出问题就关掉”的错误出口。
   *
   * 注（方案 A）：这里曾经还要 `agent.setFactService(...)`，唯一用途是 dream 回合把建议动作
   * 落成 `memory.consolidation_suggestion` 事实。那条机制已经整条删除（dream 现在直接用
   * memory 工具整理记忆），所以 Agent 侧不再持有 facts 写者 —— 写者只留在本类里，服务于
   * **工具**（`[FACTS:…]` 注入与四个 fact 工具）。
   */
  private applyFactService(agent: Agent): void {
    if (!this.factService) return;
    // 写者与入口必须同行：补装只给 service、不给工具时，已存在的 agent 有写者却
    // 没有任何调用入口，而终态钩子仍在要求它先断言事实 —— 任务流转会死锁
    // （2026-11-15 真机事故：重启后全体存量 agent 没有任何 fact 工具）。
    this.applyFactsCapability(agent);
  }

  /**
   * C9-A/C9-E：facts 能力的**唯一**装配点（工具 + `[FACTS:…]` 注入 + 写者句柄）。
   *
   * 两条建 agent 的路径（`createAgent` / `restoreAgent`）与运行期补装
   * （`setFactService` 对已存在 agent 的 re-apply）**都必须**走这里。
   * 曾经的写法是在 `createAgent` 里内联装配、补装只 `setFactService`：结果重启后
   * 所有存量 agent（全走 `restoreAgent`）都没有 fact 工具，而 `task_submit_review`
   * 强制要求 `task.completion_evidence` 事实 —— 等于要求模型调用一个它不具备的工具。
   *
   * `Agent.registerTool` 是 `Map.set`，重复装配幂等（同名覆盖）。
   */
  private applyFactsCapability(agent: Agent): void {
    const facts = this.factService;
    if (!facts) return;
    /**
     * 读可见性（T10 C1-b）：由运行时按回合上下文注入，**模型侧不可见**。
     * `queryActive` 只在传了 viewer 时过滤 ⇒ 漏传等于「能读全组织 private」；
     * teamIds 取本 agent 自己的 team，不从 payload 推导。
     */
    const viewer = (): { agentId: string; teamIds: string[]; orgId?: string } => ({
      agentId: agent.id,
      teamIds: agent.config.teamId ? [agent.config.teamId] : [],
    });
    for (const tool of createFactTools({
      agentId: agent.id,
      facts,
      // C8 身份链：本回合的 ref 从内存读，**不重新解析、不查库**。
      turnWorkUnitRef: () => agent.turnWorkUnitRef(),
      viewer,
    })) {
      agent.registerTool(tool);
    }
    // `[FACTS:<subject>]` —— 只注入**当前 subject**（本回合正在做的那个 task）。
    // 没有 task 的回合（chat / 心跳）不注入任何 facts：没有终态就不该有事实。
    agent.getContextEngine().setFactsProvider(() => {
      // 任务会话：认这一回合正在做的 task。
      // 聊天回合没有 `currentTaskId` —— 但人可以点名一个 task（`tsk_…` 是稳定结构记号，
      // 不是从自然语言里推断出来的），那就注入**那个 task** 的事实。否则"聊天里问某张卡
      // 现在什么状态"只能靠模型自己想起来去 fact_query，注入层等于不存在。
      const taskId = agent.getCurrentTaskId() ?? firstTaskIdIn(agent.getLastUserMessageText());
      if (!taskId) return null;
      // T10 C2-d②：任务块读 **prereq**（不是 index）且含 draft —— reviewer 必须看到
      // 它要判的未核验证据，而 draft 行不印 id 就没人能 verify。`limit:1000` = 端口上限：
      // 取数完整，截断发生在渲染层（渲染预算决定 prompt 显示多少，不由查询决定）。
      // `orderBy:'created_at_desc'`：没有它，候选集是「字母序前 N」，优先级选择发生在
      // 一个已经被字母序截断的集合上（>20 条同 subject 时必触）。
      const rows = facts.queryActive({
        subjectKind: 'task',
        subjectId: taskId,
        states: ['active', 'draft'],
        injections: ['prereq'],
        orderBy: 'created_at_desc',
        limit: 1000,
        viewer: viewer(),
      });
      const ctx: FactsPromptContext = {
        subjectKind: 'task',
        subjectId: taskId,
        facts: rows.map(toFactView),
        truncated: rows.length === 1000,
      };
      return ctx;
    });

    // ─── `[CLAIMS:]`：每回合目录（T10 item 1） ─────────────────────────────
    // 选序两层：T1 = 本回合 subject 的 index 行在前，T2 = viewer 可见的其余 index 行按 SQL 序
    // 在后；**跨层不重排**（重排一次 = LIMIT 处丢掉「本来会被选中的行」）。
    // 窗口故意比块宽（× 4），否则 T1 会把 T2 挤空。
    agent.getContextEngine().setClaimsProvider(() => {
      const taskId = agent.getCurrentTaskId() ?? firstTaskIdIn(agent.getLastUserMessageText());
      const window = CLAIMS_DIR_MAX_ROWS * 4;
      const first = taskId
        ? facts.queryActive({
            subjectKind: 'task',
            subjectId: taskId,
            states: ['active'],
            injections: ['index'],
            orderBy: 'created_at_asc',
            limit: window,
            viewer: viewer(),
          })
        : [];
      const rest = facts.queryActive({
        states: ['active'],
        injections: ['index'],
        orderBy: 'created_at_asc',
        limit: window,
        excludeSubject: taskId ? { kind: 'task', id: taskId } : undefined,
        viewer: viewer(),
      });
      const seen = new Set<string>();
      const merged = [...first, ...rest].filter(r => {
        if (seen.has(r.id)) return false;
        seen.add(r.id);
        return true;
      });
      const rows = merged.slice(0, CLAIMS_DIR_MAX_ROWS);
      return {
        rows: rows.map(toClaimsRow),
        truncated: merged.length > rows.length,
        now: Date.now(),
      };
    });
  }

  /**
   * C7-B：委派 WU 端口的接入口（org-manager 装配时注入）。
   *
   * 与 `workUnitStatusProvider` 同方向：core 只认最小端口，不认识 WorkUnitService。
   * 注入时对**已经存在**的 agent 逐个补装；此后新建的 agent 在建时就接上
   * （`applyWorkUnitPort`）—— 两条建 Agent 的路径都要走，否则必有一半没身份。
   */
  private workUnitPort?: DelegationWorkUnitPort;
  setWorkUnitPort(port: DelegationWorkUnitPort | undefined): void {
    this.workUnitPort = port;
    for (const agent of this.agents.values()) agent.setWorkUnitPort(port);
  }

  /** C10-0A：身份 ensure 端口 —— 与委派端口同一装配纪律：两条建 Agent 的路径都要走。 */
  private mailboxIdentityPort?: MailboxIdentityPort;
  setMailboxIdentityPort(port: MailboxIdentityPort | undefined): void {
    this.mailboxIdentityPort = port;
    for (const agent of this.agents.values()) agent.setMailboxIdentityPort(port);
  }

  private applyWorkUnitPort(agent: Agent): void {
    if (this.workUnitPort) agent.setWorkUnitPort(this.workUnitPort);
    if (this.mailboxIdentityPort) agent.setMailboxIdentityPort(this.mailboxIdentityPort);
    // R9-2：等待的持久化端口。同一守卫纪律（未注入 ⇒ 不触碰 agent）：测试替身
    // 没有新 setter 时必须能活——装配惰性 = 依赖缺席，不是崩溃。
    if (this.subscriptionPersistence) agent.setSubscriptionPersistence(this.subscriptionPersistence);
  }

  /**
   * R9-2：等待持久化的接入口（org-manager 在 `setStorage` 时注入）。
   *
   * 与 `setWorkUnitPort` 同一方向：core 只认最小端口（save/remove/loadAll），不认识
   * SqliteSubscriptionRepo。注入时对已存在的 agent 逐个补装（并从库里恢复等待），
   * 此后新建的 agent 在建时接上（`applyWorkUnitPort`）——两条建 Agent 路径都要走。
   */
  private subscriptionPersistence?: SubscriptionPersistence;
  setSubscriptionPersistence(port: SubscriptionPersistence | undefined): void {
    if (!port) return;
    this.subscriptionPersistence = port;
    for (const agent of this.agents.values()) agent.setSubscriptionPersistence(port);
  }

  /**
   * C10-C：信任边界端口 —— 与委派端口同一装配纪律（setter 对已存在 agent 逐个
   * 补装；两条建 Agent 路径都走 apply）。组织级端口带 receiverOrgId（api-server
   * 实现 org/policy 判定）；Agent 级端口按 agent 绑定接收方组织，Agent 契约保持
   * (senderAgentIds) => ceiling。未注入 ⇒ Agent 无天花板（自主轴本身照常咬人）。
   */
  private trustBoundaryPort?: OrgTrustBoundaryPort;
  setTrustBoundaryPort(port: OrgTrustBoundaryPort | undefined): void {
    this.trustBoundaryPort = port;
    for (const agent of this.agents.values()) this.applyTrustBoundaryPort(agent);
  }

  private applyTrustBoundaryPort(agent: Agent): void {
    // 与 applyWorkUnitPort 同一守卫纪律：端口未注入时不触碰 agent——
    // 测试替身没有新 setter 也必须能活（装配惰性=依赖缺席，不是崩溃）。
    const port = this.trustBoundaryPort;
    if (!port) return;
    agent.setTrustBoundaryPort({
      selfInitiationCeiling: (senderAgentIds, unverifiedExternal) =>
        port.selfInitiationCeiling(agent.config.orgId, senderAgentIds, unverifiedExternal),
    });
  }

  private registerAddressTools(agent: Agent, agentId: string): void {
    const port = this.addressBindingPort;
    if (!port) return;
    const orgId = agent.config.orgId ?? 'default';
    const ctx: AddressToolContext = {
      agentId,
      orgId,
      bind: (input) => port.bind(input),
      revoke: (input) => port.revoke(input),
      list: (input) => port.list(input),
    };
    for (const tool of createAddressTools(ctx)) agent.registerTool(tool);
  }

  /** C10-D：组织查询三工具。单一注册点 —— 两条建 Agent 路径都走这里，避免工具集漂移。 */
  private registerOrgTools(agent: Agent, agentId: string): void {
    const port = this.orgQueryPort;
    if (!port) return;
    const ctx: OrgToolContext = {
      agentId,
      orgId: agent.config.orgId ?? 'default',
      info: (input) => port.info(input),
      list: () => port.list(),
      usage: (input) => port.usage(input),
    };
    for (const tool of createOrgTools(ctx)) agent.registerTool(tool);
  }

  /**
   * C10-B：外部信号源端口 + 地址簿只读端口（D8）。与 address-binding 同纪律：
   * 未接线 ⇒ 工具不注册（空能力不注册）；两条建 Agent 路径 + 运行期补装都走
   * applyExternalSource，避免「一半 agent 有外部源工具、一半没有」。
   * addressLookup 让 mailbox 唯一解析器把外部信号路由到 active 绑定（跟绑定走，不跟源主走）。
   */
  private externalSourcePort?: ExternalSourcePort;
  private addressLookup?: SignalAddressLookup;
  setExternalSourcePort(port: ExternalSourcePort | undefined): void {
    this.externalSourcePort = port;
    for (const [id, agent] of this.agents) this.applyExternalSource(agent, id);
  }
  setAddressLookup(lookup: SignalAddressLookup | undefined): void {
    this.addressLookup = lookup;
    for (const agent of this.agents.values()) agent.setAddressLookup(lookup);
  }
  private applyExternalSource(agent: Agent, agentId: string): void {
    if (this.addressLookup) agent.setAddressLookup(this.addressLookup);
    const port = this.externalSourcePort;
    if (!port) return;
    const orgId = agent.config.orgId ?? 'default';
    const ctx: ExternalSourceToolContext = {
      agentId,
      orgId,
      register: (input) => port.register(input),
      list: (input) => port.list(input),
      toggle: (input) => port.toggle(input),
    };
    for (const tool of createExternalSourceTools(ctx)) agent.registerTool(tool);
  }
  /**
   * Legacy wiring hook kept for API compatibility. The session tool is now
   * ALWAYS Memory-backed (createSessionRepo) — the agent's context is built
   * from MemoryStore sessions, so the tool must read/write that same space.
   * Wiring it to the Sqlite `cs_*` repo (as before) split brain: ownership
   * checks passed for cs_* ids but MemoryStore had no such sessions, so
   * pin/compact silently persisted nothing. The external `repo` is ignored
   * for tool wiring (kept for any external consumers of this hook).
   */
  setSessionRepo(_repo: SessionRepo): void {
    for (const [id, agent] of this.agents) {
      const mem = agent.getMemory();
      agent.registerTool(createSessionTool({
        agentId: id,
        chatSessionRepo: createMemorySessionRepo(mem),
        compactor: {
          compactOnDemand: (sid, keep) => mem.compactSession(sid, keep),
          compactWithAnchor: (sid, keep, anchor) => {
            if (mem.setSlot && anchor.goal) mem.setSlot(sid, 'goal', anchor.goal);
            if (mem.setSlot && anchor.done) mem.setSlot(sid, 'done', anchor.done);
            if (mem.setSlot && anchor.next) mem.setSlot(sid, 'next', anchor.next);
            const res = mem.compactSession(sid, keep);
            return { ...res, anchorKey: ['goal', 'done', 'next'].filter((k) => anchor[k as keyof typeof anchor]).join(',') || 'anchor' };
          },
        },
        slotStore: {
          getSlots: (sid) => mem.getSlots ? mem.getSlots(sid) : [],
          setSlot: (sid, k, v) => { if (mem.setSlot) mem.setSlot(sid, k, v); },
          removeSlot: (sid, k) => { if (mem.removeSlot) mem.removeSlot(sid, k); },
          serialize: (sid) => mem.serializeSlots ? mem.serializeSlots(sid) : '',
        },
        fragmentStore: {
          retrieveFragments: (q, mx) => mem.retrieveFragments ? mem.retrieveFragments(q, mx) : [],
          includeFragment: (sid, fid) => mem.includeFragment ? mem.includeFragment(sid, fid) : { ok: false, message: 'unavailable' },
          purgeSessionFragments: (sid) => mem.purgeSessionFragments ? mem.purgeSessionFragments(sid) : 0,
          sessionStats: (sid) => mem.sessionStats ? mem.sessionStats(sid) : { messageCount: 0, slotKeys: [], fragmentCount: 0 },
        },
        titleUpdater: this.sessionTitleUpdater,
        currentDbSessionId: () => agent.getDbSessionId(),
        currentMemorySessionId: () => agent.getCurrentSessionId(),
        resolveMemorySessionByDbSessionId: (dbId) => agent.getMemorySessionIdForDbSession(dbId),
        diskSessionCount: () => mem.countSessionsOnDisk?.() ?? 0,
      }));
    }
  }

  listAgents(): Array<{
    id: string;
    name: string;
    role: string;
    status: string;
    agentRole: string;
    skills: string[];
    activeTaskCount: number;
    teamId?: string;
    teamName?: string;
    lastError?: string;
    lastErrorAt?: string;
    currentTaskId?: string;
    currentActivity?: AgentActivity;
    activeTaskIds?: string[];
    lastHeartbeat?: string;
    lastProgressAt?: string;
    tokensUsedToday?: number;
    mailboxDepth?: number;
    attentionState?: string;
    modelSupportsVision?: boolean;
  }> {
    return [...this.agents.values()].map(a => {
      const state = a.getState();
      let mailboxDepth: number | undefined;
      let attentionState: string | undefined;
      try {
        mailboxDepth = a.getMailbox().depth;
        attentionState = a.getAttentionController().getState();
      } catch (err) { log.debug('Mailbox/attention not initialized', { agentId: a.id, error: String(err) }); }
      return {
        id: a.id,
        name: a.config.name,
        role: a.role.name,
        status: state.status,
        agentRole: a.config.agentRole,
        skills: a.config.skills,
        activeTaskCount: state.activeTaskCount ?? 0,
        teamId: a.config.teamId,
        teamName: a.getTeamName(),
        lastError: state.lastError,
        lastErrorAt: state.lastErrorAt,
        currentTaskId: state.currentTaskId,
        currentActivity: state.currentActivity,
        activeTaskIds: state.activeTaskIds,
        lastHeartbeat: state.lastHeartbeat,
        lastProgressAt: state.lastProgressAt,
        tokensUsedToday: state.tokensUsedToday,
        mailboxDepth,
        attentionState,
        modelSupportsVision: a.getModelSupportsVision(),
      };
    });
  }

  listAvailableRoles(): string[] {
    return this.roleLoader.listAvailableRoles();
  }

  /**
   * Resolve the absolute path to the AGENT HANDBOOK (templates/roles/HANDBOOK.md) for a role.
   * resolveTemplateDir(roleName) returns the ROLE subdir (…/templates/roles/secretary); the
   * handbook is a sibling at the roles/ level (…/templates/roles/HANDBOOK.md), so we step up
   * one directory. Returning a definite absolute path means the agent reads it WITHOUT searching.
   * Returns undefined when the role is custom (no template dir), in which case ContextEngine
   * falls back to a source-dir default.
   */
  private resolveHandbookPath(roleIdOrName: string | undefined): string | undefined {
    const target = roleIdOrName && roleIdOrName !== 'custom'
      ? this.roleLoader.resolveTemplateDir(roleIdOrName)
      : undefined;
    return target ? join(dirname(target), 'HANDBOOK.md') : undefined;
  }

  getEventBus(): EventBus {
    return this.eventBus;
  }



  getDelegationManager(): DelegationManager {
    return this.delegationManager;
  }

  setTemplateRegistry(registry: TemplateRegistry): void {
    this.templateRegistry = registry;
  }

  getTemplateRegistry(): TemplateRegistry | undefined {
    return this.templateRegistry;
  }

  setBuilderService(service: { listArtifacts: (type?: 'agent' | 'team' | 'skill') => Array<{ type: string; name: string; description?: string }>; installArtifact: (type: 'agent' | 'team' | 'skill', name: string, teamId?: string) => Promise<{ type: string; installed: unknown }> }): void {
    this.builderService = service;
  }

  setTeamUpdater(updater: (teamId: string, data: { name?: string; description?: string }) => Promise<{ id: string; name: string; description?: string }>): void {
    this.teamUpdater = updater;
  }

  setTeamCreator(creator: (orgId: string, name: string, description?: string) => Promise<{ id: string; name: string; description?: string }>): void {
    this.teamCreator = creator;
  }

  setOrgTeamLister(lister: (orgId: string) => Array<{ id: string; name: string; description?: string; memberAgentIds: string[] }>): void {
    this.orgTeamLister = lister;
  }

  /** Find a team by display name, or create it (used by package_install team_name). */
  private async ensureTeam(
    orgId: string,
    name: string,
    description?: string,
  ): Promise<{ id: string; name: string; created: boolean }> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('team name is required');
    const existing = this.orgTeamLister?.(orgId)?.find(
      t => t.name.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (existing) return { id: existing.id, name: existing.name, created: false };
    if (!this.teamCreator) {
      throw new Error('Team ensure service is not available yet. Please try again in a moment.');
    }
    const created = await this.teamCreator(orgId, trimmed, description);
    return { id: created.id, name: created.name, created: true };
  }

  private buildSecretaryToolsContext(orgId: string): SecretaryToolsContext {
    return {
      listTeams: () => {
        if (this.orgTeamLister) {
          return this.orgTeamLister(orgId).map(t => ({
            id: t.id,
            name: t.name,
            description: t.description,
            memberCount: t.memberAgentIds.length,
            members: t.memberAgentIds.map(agentId => {
              try {
                const ag = this.getAgent(agentId);
                return { id: agentId, name: ag.config.name, status: ag.getState().status };
              } catch {
                return { id: agentId, name: agentId, status: 'unknown' };
              }
            }),
          }));
        }
        // Fallback: infer teams from agents that already have a teamId (misses empty teams).
        const teams: Array<{ id: string; name: string; memberCount: number; members: Array<{ id: string; name: string; status: string }> }> = [];
        for (const [, ag] of this.agents) {
          if (ag.config.teamId) {
            const teamId = ag.config.teamId;
            let team = teams.find(t => t.id === teamId);
            if (!team) {
              team = { id: teamId, name: teamId, memberCount: 0, members: [] };
              teams.push(team);
            }
            team.members.push({ id: ag.id, name: ag.config.name, status: ag.getState().status });
            team.memberCount = team.members.length;
          }
        }
        return teams;
      },
      stopTeam: async (teamId: string) => this.stopAgentsByIds(
        [...this.agents.values()].filter(a => a.config.teamId === teamId).map(a => a.id),
      ),
      startTeam: async (teamId: string) => this.startAgentsByIds(
        [...this.agents.values()].filter(a => a.config.teamId === teamId && a.getState().status === 'offline').map(a => a.id),
      ),
    };
  }

  setAgentConfigPersister(persister: (agentId: string, data: Record<string, unknown>) => Promise<void>): void {
    this.agentConfigPersister = persister;
  }

  /**
   * Build the per-agent context passed to the settings tools so an agent can
   * inspect and update its OWN default model. Mutates the live config (takes
   * effect next call) and persists to DB via the injected persister when set.
   */
  private buildSettingsAgentContext(agentId: string): SettingsAgentContext {
    return {
      agentId,
      getLlmConfig: () => this.getAgent(agentId)?.config.llmConfig,
      persistLlmConfig: (patch: Partial<LLMAssignment>) => this.persistAgentLlmConfig(agentId, patch),
    };
  }

  private async persistAgentLlmConfig(agentId: string, patch: Partial<LLMAssignment>): Promise<boolean> {
    const target = this.getAgent(agentId);
    if (!target) return false;
    try {
      // Mutate the nested object in place (readonly only bars reassigning `config`,
      // exactly like Agent.setHeartbeatInterval mutates config fields).
      target.config.llmConfig = { ...target.config.llmConfig, ...patch };
      if (this.agentConfigPersister) {
        try { await this.agentConfigPersister(agentId, { llmConfig: target.config.llmConfig }); } catch { /* best effort */ }
      }
      return true;
    } catch {
      return false;
    }
  }

  setHubClient(client: { search: (opts?: { type?: string; query?: string }) => Promise<Array<{ id: string; name: string; type: string; description: string; author: string; version?: string; downloads?: number }>>; downloadAndInstall: (itemId: string) => Promise<{ type: string; installed: unknown }> }): void {
    this.hubClient = client;
  }

  setGroupChatHandlers(handlers: {
    sendGroupMessage: (
      channelKey: string,
      message: string,
      senderId: string,
      senderName: string
    ) => Promise<string>;
    createGroupChat: (
      name: string,
      creatorId: string,
      creatorName: string,
      memberIds: string[]
    ) => Promise<{ id: string; name: string }>;
    listGroupChats: () => Promise<
      Array<{ id: string; name: string; type: string; channelKey: string }>
    >;
    getChannelMessages?: (
      channelKey: string,
      limit: number,
      before?: string
    ) => Promise<{ messages: Array<{ senderName: string; senderType: string; text: string; createdAt: string }>; hasMore: boolean }>;
    getChatSessionMessages?: (
      sessionId: string,
      limit: number,
      before?: string,
      agentId?: string,
    ) => Promise<{ messages: Array<{ id?: string; role: string; text: string; createdAt: string }>; hasMore: boolean }>;
    ensureDmChannel?: (
      channelKey: string,
      member1: { id: string; name: string },
      member2: { id: string; name: string },
    ) => Promise<{ channelKey: string }>;
  }): void {
    this.groupChatHandlers = handlers;
  }

  /** Deterministic channel key for A2A DM between two agents. Sorted to ensure one channel per pair. */
  getA2ADmChannelKey(agentId1: string, agentId2: string): string {
    const sorted = [agentId1, agentId2].sort();
    return `dm:a2a:${sorted[0]}:${sorted[1]}`;
  }

  /**
   * Create an agent from a template with optional overrides.
   */
  async createAgentFromTemplate(request: TemplateInstantiateRequest): Promise<Agent> {
    if (!this.templateRegistry) throw new Error('Template registry not configured');
    const template = this.templateRegistry.get(request.templateId);
    if (!template) throw new Error(`Template not found: ${request.templateId}`);

    const llmProvider = request.overrides?.llmProvider ?? template.llmProvider;
    return this.createAgent({
      name: request.name,
      roleName: template.roleId,
      orgId: request.orgId,
      teamId: request.teamId,
      agentRole: template.agentRole,
      skills: request.overrides?.skills ?? template.skills,
      heartbeatIntervalMs: request.overrides?.heartbeatIntervalMs ?? template.heartbeatIntervalMs,
      llmProvider,
    });
  }

  // ─── Batch Agent Control ───────────────────────────────────────────────────

  /**
   * 批量启动（「启动团队」）。
   *
   * **启动一个团队 = 启动团队里的每一个**（Owner 2026-11-08）：这是人的明确动作，
   * 所以调用方传 `cause: 'human'`，包括那些之前被单个停掉的成员 —— 不存在「跳过」。
   * 只有 **agent 自己**发起的路径才会被粘性停止拦住（见 `decideStart`）。
   */
  async startAgentsByIds(
    ids: string[],
    options?: { staggerHeartbeats?: boolean; cause?: StartCause },
  ): Promise<{ success: string[]; failed: Array<{ id: string; error: string }> }> {
    const stagger = options?.staggerHeartbeats ?? true;
    const success: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      try {
        let initialHeartbeatDelayMs: number | undefined;
        if (stagger && ids.length > 1) {
          const agent = this.getAgent(id);
          const intervalMs = agent.config.heartbeatIntervalMs || DEFAULT_HEARTBEAT_INTERVAL_MS;
          initialHeartbeatDelayMs = Math.floor((i / ids.length) * intervalMs);
        }
        await this.startAgent(id, {
          initialHeartbeatDelayMs,
          cause: options?.cause ?? 'unattributed',
        });
        success.push(id);
      } catch (err) {
        failed.push({ id, error: String(err) });
      }
    }
    return { success, failed };
  }

  async stopAgentsByIds(ids: string[]): Promise<{ success: string[]; failed: Array<{ id: string; error: string }> }> {
    const success: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const id of ids) {
      try {
        await this.stopAgent(id);
        success.push(id);
      } catch (err) {
        failed.push({ id, error: String(err) });
      }
    }
    return { success, failed };
  }


  // ─── Global Agent Control ──────────────────────────────────────────────────

  private emergencyMode = false;

  async emergencyStop(): Promise<void> {
    for (const [id, agent] of this.agents) {
      try {
        agent.cancelActiveStream();
        await agent.stop();
      } catch (err) {
        log.warn('Failed to stop agent during emergency', { agentId: id, error: String(err) });
      }
    }
    this.emergencyMode = true;
    this.eventBus.emit('system:emergency-stop', {});
    log.warn('EMERGENCY STOP — all agents stopped');
  }

  isEmergencyMode(): boolean {
    return this.emergencyMode;
  }

  clearEmergencyMode(): void {
    this.emergencyMode = false;
    log.info('Emergency mode cleared');
  }

  async shutdown(): Promise<void> {
    for (const [, agent] of this.agents) {
      try {
        await agent.stop();
      } catch (err) { log.debug('Agent stop failed during shutdown', { agentId: agent.id, error: String(err) }); }
    }
    await this.mcpManager.disconnectAll();
    log.info('AgentManager shutdown complete — all metrics flushed');
  }

  // ─── Role Template Versioning & Sync ──────────────────────────────────────

  private static readonly ROLE_FILES = ['ROLE.md', 'HEARTBEAT.md', 'POLICIES.md', 'CONTEXT.md'] as const;

  checkRoleUpdate(agentId: string): RoleUpdateStatus {
    const agent = this.getAgent(agentId);
    const { roleId } = agent.config;
    const agentRoleDir = join(this.dataDir, agentId, 'role');

    // Skip comparison for agents with custom roles (e.g. installed from builder artifacts)
    const originPath = join(agentRoleDir, '.role-origin.json');
    if (existsSync(originPath)) {
      try {
        const origin = JSON.parse(readFileSync(originPath, 'utf-8'));
        if (origin.customRole) {
          return { agentId, roleId, templateId: roleId, hasTemplate: false, isUpToDate: true, files: [] };
        }
      } catch (err) { log.debug('Malformed .role-origin.json', { agentId, error: String(err) }); }
    }

    const templateDir = this.roleLoader.resolveTemplateDir(roleId);

    if (!templateDir) {
      return { agentId, roleId, templateId: roleId, hasTemplate: false, isUpToDate: true, files: [] };
    }

    // Fallback heuristic: if the ROLE.md title (first # heading) differs from the
    // template's, this is a custom-built agent — skip template comparison.
    const agentRolePath = join(agentRoleDir, 'ROLE.md');
    const templateRolePath = join(templateDir, 'ROLE.md');
    if (existsSync(agentRolePath) && existsSync(templateRolePath)) {
      const headingOf = (text: string) => text.match(/^#\s+(.+)/m)?.[1]?.trim();
      const agentTitle = headingOf(readFileSync(agentRolePath, 'utf-8'));
      const templateTitle = headingOf(readFileSync(templateRolePath, 'utf-8'));
      if (agentTitle && templateTitle && agentTitle !== templateTitle) {
        return { agentId, roleId, templateId: roleId, hasTemplate: false, isUpToDate: true, files: [] };
      }
    }

    const files: RoleFileStatus[] = [];
    let allIdentical = true;

    for (const file of AgentManager.ROLE_FILES) {
      const tPath = join(templateDir, file);
      const aPath = join(agentRoleDir, file);
      const tExists = existsSync(tPath);
      const aExists = existsSync(aPath);

      if (!tExists && !aExists) continue;

      if (tExists && !aExists) {
        files.push({ file, status: 'added_in_template' });
        allIdentical = false;
      } else if (!tExists && aExists) {
        files.push({ file, status: 'agent_only' });
      } else {
        const tContent = readFileSync(tPath, 'utf-8');
        const aContent = readFileSync(aPath, 'utf-8');
        if (tContent === aContent) {
          files.push({ file, status: 'identical' });
        } else {
          files.push({ file, status: 'modified' });
          allIdentical = false;
        }
      }
    }

    return { agentId, roleId, templateId: roleId, hasTemplate: true, isUpToDate: allIdentical, files };
  }

  getRoleFileDiff(agentId: string, fileName: string): RoleFileDiff {
    const agent = this.getAgent(agentId);
    const { roleId } = agent.config;
    const templateDir = this.roleLoader.resolveTemplateDir(roleId);
    const agentRoleDir = join(this.dataDir, agentId, 'role');

    const aPath = join(agentRoleDir, fileName);
    const tPath = templateDir ? join(templateDir, fileName) : null;

    return {
      file: fileName,
      agentContent: existsSync(aPath) ? readFileSync(aPath, 'utf-8') : null,
      templateContent: tPath && existsSync(tPath) ? readFileSync(tPath, 'utf-8') : null,
    };
  }

  syncRoleFromTemplate(agentId: string, fileNames?: string[]): RoleSyncResult {
    const agent = this.getAgent(agentId);
    const { roleId } = agent.config;
    const templateDir = this.roleLoader.resolveTemplateDir(roleId);

    if (!templateDir) {
      return { agentId, success: false, error: `No template found for roleId: ${roleId}`, synced: [] };
    }

    const agentRoleDir = join(this.dataDir, agentId, 'role');
    mkdirSync(agentRoleDir, { recursive: true });

    const filesToSync = fileNames ?? [...AgentManager.ROLE_FILES];
    const synced: string[] = [];

    for (const file of filesToSync) {
      const src = join(templateDir, file);
      if (existsSync(src)) {
        copyFileSync(src, join(agentRoleDir, file));
        synced.push(file);
      }
    }

    agent.reloadRole();

    log.info('Synced agent role from template', { agentId, roleId, synced });
    return { agentId, success: true, synced };
  }

  checkAllRoleUpdates(): RoleUpdateStatus[] {
    const results: RoleUpdateStatus[] = [];
    for (const [agentId] of this.agents) {
      try {
        results.push(this.checkRoleUpdate(agentId));
      } catch (err) {
        log.debug('Role update check failed for agent', { agentId, error: String(err) });
      }
    }
    return results;
  }

  // ─── System Announcements ────────────────────────────────────────────────

  private announcements: SystemAnnouncement[] = [];

  broadcastAnnouncement(announcement: SystemAnnouncement): void {
    const now = new Date().toISOString();
    this.announcements = this.announcements.filter(a => !a.expiresAt || a.expiresAt > now);
    this.announcements.push(announcement);

    for (const [, agent] of this.agents) {
      if (agent.getState().status !== 'offline') {
        agent.enqueueToMailbox('system_event', {
          summary: `[Announcement] ${announcement.title}`.slice(0, 100),
          content: JSON.stringify(announcement),
        }, {
          metadata: { senderId: 'system', senderName: 'System' },
        });
      }
    }

    this.eventBus.emit('system:announcement', announcement);
    log.info('Announcement broadcast', { id: announcement.id, title: announcement.title });
  }

  getActiveAnnouncements(): SystemAnnouncement[] {
    const now = new Date().toISOString();
    return this.announcements.filter(a => !a.expiresAt || a.expiresAt > now);
  }

  acknowledgeAnnouncement(announcementId: string, agentId: string): void {
    const announcement = this.announcements.find(a => a.id === announcementId);
    if (announcement && !announcement.acknowledged.includes(agentId)) {
      announcement.acknowledged.push(agentId);
    }
  }

  /**
   * Rebuild and inject identity context for all agents in an organization.
   * Colleagues are scoped to the agent's own team; other teams are listed for cross-team awareness.
   */
  refreshIdentityContexts(
    orgId: string,
    orgName: string,
    humans: HumanUser[],
    teams?: Array<{ id: string; name: string; description?: string; memberAgentIds: string[] }>,
    projects?: Array<{ id: string; name: string; description: string; status: string; teamIds: string[] }>,
  ): void {
    const orgAgents = [...this.agents.values()].filter(a => a.config.orgId === orgId);

    const resolvedProjects = projects ?? (this.projectService
      ? this.projectService.listProjects(orgId)
      : []);

    const agentTeamMap = new Map<string, string>();
    for (const t of teams ?? []) {
      for (const aid of t.memberAgentIds) agentTeamMap.set(aid, t.id);
    }

    for (const agent of orgAgents) {
      const myTeamId = agent.config.teamId ?? agentTeamMap.get(agent.id);
      const myTeam = teams?.find(t => t.id === myTeamId);

      const sameTeamAgents = myTeamId
        ? orgAgents.filter(a => a.id !== agent.id && (a.config.teamId === myTeamId || agentTeamMap.get(a.id) === myTeamId))
        : orgAgents.filter(a => a.id !== agent.id);

      const colleagues = sameTeamAgents.map(a => ({
        id: a.id,
        name: a.config.name,
        role: a.role.name,
        type: 'agent' as const,
        skills: a.config.skills,
        status: a.getState().status,
      }));

      const teamManager = sameTeamAgents.find(a => a.config.agentRole === 'manager');

      const otherTeams = (teams ?? [])
        .filter(t => t.id !== myTeamId)
        .map(t => ({
          id: t.id,
          name: t.name,
          members: t.memberAgentIds
            .map(aid => {
              try {
                const a = this.getAgent(aid);
                return { id: a.id, name: a.config.name, role: a.role.name };
              } catch (err) { log.debug('Agent not found while mapping team members', { agentId: aid, error: String(err) }); return null; }
            })
            .filter((m): m is { id: string; name: string; role: string } => m !== null),
        }))
        .filter(t => t.members.length > 0);

      const teamProjects = myTeamId && resolvedProjects.length > 0
        ? resolvedProjects
            .filter(p => p.teamIds.includes(myTeamId))
            .map(p => ({ id: p.id, name: p.name, description: p.description, status: p.status }))
        : undefined;

      const identity: IdentityContext = {
        self: {
          id: agent.id,
          name: agent.config.name,
          role: agent.role.name,
          agentRole: agent.config.agentRole,
          skills: agent.config.skills,
        },
        organization: { id: orgId, name: orgName },
        team: myTeam ? { id: myTeam.id, name: myTeam.name, description: myTeam.description } : undefined,
        colleagues,
        otherTeams: otherTeams.length > 0 ? otherTeams : undefined,
        humans: humans.map(h => ({ id: h.id, name: h.name, role: h.role })),
        manager:
          teamManager && teamManager.id !== agent.id
            ? { id: teamManager.id, name: teamManager.config.name }
            : undefined,
        teamProjects: teamProjects && teamProjects.length > 0 ? teamProjects : undefined,
      };

      agent.setIdentityContext(identity);
    }

    log.info(`Refreshed identity contexts for ${orgAgents.length} agents in org ${orgId}`);
  }
}
