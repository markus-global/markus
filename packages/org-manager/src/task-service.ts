import type { WorkUnitService } from './work-unit-service.js';
import {
  createLogger,
  taskId,
  type Task,
  type SubTask,
  type SubTaskStatus,
  type TaskStatus,
  type TaskPriority,
  type TaskType,
  type ScheduleConfig,
  type TaskGovernancePolicy,
  type ApprovalTier,
  type TaskDeliverable,
  type BuilderArtifactType,
  manifestFilename,
  type PackageType,
  type TaskQueryOptions,
  type TaskQueryResult,
  type TaskSortField,
  isValidTaskTransition,
  WORK_UNIT_REF,
  TERMINAL_STATUSES,
  PROMPT_TASK_NOTES_MAX,
  PROMPT_TASK_NOTE_CHARS,
  PROMPT_DEP_NOTES_MAX,
  PROMPT_DEP_NOTE_CHARS,
  PROMPT_DEP_DESC_CHARS,
  PROMPT_EXECUTION_ROUNDS_MAX,
  PROMPT_LOG_ENTRY_CHARS,
  PROMPT_RECENT_ERRORS_MAX,
  PROMPT_HUMAN_COMMENTS_MAX,
  PROMPT_PROJECT_DESC_CHARS,
  PROMPT_REQUIREMENT_DESC_CHARS,
  REVIEWER_FILE_LIST_MAX,
  DELIVERABLE_TITLE_CHARS,
  REVISION_REASON_CHARS,
  TASK_MAX_RETRIES,
  TASK_MAX_NO_SUBMIT_RETRIES,
  TASK_RETRY_DELAYS_MS,
  TASK_LIST_PAGE_MAX,
  withJitter,
  PREEMPT_REQUEUE_DELAY_MS,
  tokenizeSearchQuery,
  scoreKeywordHaystack,
  cancelExecutionToken,
  stopPolicy,
  stopReasonLabel,
  type ExecutionStopReason,
  type BlockedReason,
} from '@markus/shared';
import {
  shouldDistillTask,
  getDistillationAllowlist,
  buildDistillationPrompt,
  pendingCallbackRegistry,
  type AgentManager,
  type TaskProjectContext,
  type ReviewService,
  type ReviewReport,
  type FactService,
} from '@markus/core';
import type { WSBroadcaster } from './ws-server.js';
import {
  TaskBoardDeltaTracker,
  DEFAULT_BOARD_TERMINAL_LIMIT,
  type TaskBoardRev,
} from './taskboard-delta.js';
import { assertValidProjectReference } from './project-reference.js';
import { backfillLegacyBlockedReason, type StatusHistoryRowLike } from './status-history-reason.js';
import type { TaskRepo, TaskLogRepo, TaskLogRow, TaskLogType, TaskCommentRepo, TaskCommentRow, RequirementCommentRepo } from '@markus/storage';
import type { HITLService, ApprovalIntent } from './hitl-service.js';
import type {
  ApprovalApplier,
  ApprovalApplyInput,
  ApprovalGateSubType,
  ApprovalTargetPort,
} from './approval-apply.js';
import type { AuditService } from './audit-service.js';
import type { DeliverableService } from './deliverable-service.js';
import type { OrganizationService } from './org-service.js';
import { isTerminalTaskStatus, resolveCommentAttention, shouldInjectIntoSession, type CommentAuthorType } from './task-attention.js';
import type { ProjectService } from './project-service.js';
import type { RequirementService, RequirementCommentKind } from './requirement-service.js';
import type { TrustService } from './trust-service.js';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { CronExpressionParser } from 'cron-parser';

const log = createLogger('task-service');

/**
 * Board buckets that accumulate unbounded over an org's lifetime (archived tasks
 * alone can reach tens of MB). The board endpoint caps these; active buckets
 * (pending/in_progress/blocked/review) stay complete.
 */
const TERMINAL_BOARD_STATUSES: ReadonlyArray<TaskStatus> = ['completed', 'failed', 'rejected', 'cancelled', 'archived'];

/** Format a Date as local time with timezone, e.g. "2026-03-17 22:45:59 (Asia/Shanghai, UTC+08:00)" */
function formatLocalTimestamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offset = d.getTimezoneOffset();
  const sign = offset <= 0 ? '+' : '-';
  const absH = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const absM = String(Math.abs(offset) % 60).padStart(2, '0');
  return `${dateStr} (${tz}, UTC${sign}${absH}:${absM})`;
}

export interface CreateTaskRequest {
  orgId: string;
  title: string;
  description: string;
  priority?: TaskPriority;
  assignedAgentId: string;
  reviewerId: string;
  reviewerType?: 'agent' | 'human';
  dueAt?: string;
  blockedBy?: string[];
  timeoutMs?: number;
  requirementId?: string;
  projectId?: string;
  createdBy?: string;
  creatorRole?: 'worker' | 'manager' | 'human';
  approvedVia?: string;
  planReportId?: string;
  taskType?: TaskType;
  scheduleConfig?: ScheduleConfig;
  /** Workflow identity (set by WorkflowRunner — never inferred from text). */
  workflowRunId?: string;
  workflowStepId?: string;
  acceptanceCriteria?: string;
  deadline?: string;
}

export type TaskEventType =
  | 'created'
  | 'status_changed'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'unblocked';
export interface TaskEvent {
  type: TaskEventType;
  taskId: string;
  taskTitle: string;
  orgId: string;
  status: TaskStatus;
  previousStatus?: TaskStatus;
  agentId?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export type TaskWebhook = (event: TaskEvent) => void | Promise<void>;

/**
 * T2 · 修订轮：派发意图 —— 决定「任务已有在飞执行时，本次派发」的语义。
 *
 * 依据 T1 §8.4「路径归属表」把 13 条重入路径归为两类：
 * - `dispatch`：**非调度意图**（外部/通用派发）。任务已经在跑即已满足本次意图，
 *   无工作丢失 → **拒绝**并留痕（`task.dispatch_rejected_duplicate`）。
 * - 其余为**调度意图**（自动启动 / 抢占重排 / 重试 / 重启恢复 / 丢失恢复 / fresh 重试）。
 *   这些请求代表「任务必须（再次）运行」，在旧执行 drain 期**拒绝 = 静默丢工作** →
 *   一律走 **deferred queue + settle 后 re-arm**（`task.dispatch_deferred[_coalesced]` → `task.dispatch_rearmed`）。
 */
/**
 * 重派发原因（唯一枚举，避免同一 union 在多处手写而漂移）：
 * - `error` —— 执行抛错后的重试；
 * - `no_submit` —— 上一个 run **零产出**就结束了（真中继失败，计 no-submit strike）；
 * - `continue` —— 上一个 run 有产出但没提交（续派发，**不**消耗预算，提示词也不得说「你忘了」）。
 */
export type TaskRetryReason = 'error' | 'no_submit' | 'continue';

export type TaskDispatchIntent =
  | 'dispatch'
  | 'auto-start'
  | 'preempted'
  | 'retry'
  | 'no_submit'
  | 'resume'
  | 'recover'
  | 'retry-fresh';

/** 调度意图集合：在飞期内必须延后重放而非拒绝（`dispatch` 不在其中）。 */
const DEFERRABLE_DISPATCH_INTENTS: ReadonlySet<TaskDispatchIntent> = new Set<TaskDispatchIntent>([
  'auto-start', 'preempted', 'retry', 'no_submit', 'resume', 'recover', 'retry-fresh',
]);

/**
 * 单个执行纪元的在飞登记记录。**键 = 执行身份** `task_<taskId>_r<round>`（不是 taskId）。
 *
 * `settled` 是单飞闸的**唯一权威判据**（CAS）：执行实际收口时由 settle 信号首次置位，
 * 同身份后续信号一律 no-op。`{cancelled:boolean}` 结构上无法表达「已实际停止」，
 * 故 token 不再参与闸判定。
 */
interface TaskExecutionRecord {
  /** 执行身份 `task_<taskId>_r<round>`（在飞登记表的键，由 `WORK_UNIT_REF.task()` 构造） */
  identity: string;
  taskId: string;
  round: number;
  startedAt: number;
  /** 本纪元由哪条调度意图启动 */
  initiatedBy: TaskDispatchIntent;
  /** 本纪元的取消信号通道（派生缓存，非单飞判据；仅供执行方协作式终止） */
  cancelToken: { cancelled: boolean };
  /** settle CAS：首次信号置 true；后续同身份信号 no-op */
  settled: boolean;
  settledAt?: number;
  /** settle 来源：① `.finally()` 实际收口；② `recoverLostTaskExecution` 兜底（孤儿执行） */
  settleSource?: 'finally' | 'recover';
}

/**
 * deferred queue 条目（键 = taskId）。N 笔 pending → **1 次**执行（coalesce run-once），
 * 请求方上下文按 **latest-wins** 覆盖。
 */
interface DeferredDispatch {
  taskId: string;
  /** 最新请求方上下文（latest-wins） */
  intent: TaskDispatchIntent;
  /** 是否走 `runTaskFresh`（无历史上下文） */
  fresh: boolean;
  /** 目标执行轮次（re-arm 时的 executionRound 依据） */
  round: number;
  retryAttempt: number;
  retryReason?: TaskRetryReason;
  requestedBy: string;
  firstRequestedAt: number;
  lastRequestedAt: number;
  /** 被合并进本条的 pending 请求数（≥1） */
  coalescedCount: number;
}

/**
 * Marker persisted in `task.notes` when the dependency engine auto-fails a
 * dependent. Used (a) to make the auto-fail reversible — only tasks the engine
 * itself failed may be auto-recovered — and (b) to survive a restart, since the
 * note is the durable record while the in-memory map is not.
 */
const DEPENDENCY_AUTO_FAIL_MARK = '[dependency-auto-fail]';
/** Marker appended when an auto-failed dependent is restored because its blockers recovered. */
const DEPENDENCY_AUTO_RECOVER_MARK = '[dependency-auto-recover]';

/**
 * Default dependency recovery window: how long a blocker may stay `failed`
 * before its dependents count as permanently unsatisfiable. See
 * `TaskService.setDependencyFailureGraceMs`.
 */
const DEFAULT_DEPENDENCY_FAILURE_GRACE_MS = 30 * 60_000;

/**
 * How a blocker's **current** state relates to a dependent's ability to run.
 *
 * Computed fresh on every evaluation from the live task map — the dependency
 * engine keeps **no persisted verdict cache**, which is what makes a stale
 * judgement structurally impossible (defect: a blocker that failed at 06:29
 * auto-failed its dependent at 09:00 even though it had completed at 07:32).
 */
type BlockerVerdictKind =
  /** completed | archived — the dependency is met. */
  | 'satisfied'
  /** pending | in_progress | review | blocked | rejected | unknown — not decided yet. */
  | 'waiting'
  /** cancelled — terminal, non-recoverable outcome (cancel propagation). */
  | 'dead'
  /** failed, still inside the recovery window — may be retried / resumed. */
  | 'failed-recoverable'
  /** failed past the recovery window — no satisfiable path remains. */
  | 'failed-terminal';

interface BlockerVerdict {
  blockerId: string;
  blockerTitle: string;
  /** The blocker's status **at the moment of evaluation** (never a cached one). */
  blockerStatus: TaskStatus | 'missing';
  kind: BlockerVerdictKind;
  /** Non-empty, human-readable judgement basis — copied verbatim into the transition `reason`. */
  basis: string;
  recoverable: boolean;
  /** Age of the blocker's current `failed` state in ms (only for `failed-*` kinds). */
  failedForMs?: number;
}

/** Structured task error carrying a machine-readable code for the UI to i18n. */
export class TaskServiceError extends Error {
  code: string;
  data?: Record<string, unknown>;
  constructor(code: string, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'TaskServiceError';
    this.code = code;
    this.data = data;
  }
}

export class TaskService implements ApprovalTargetPort {
  private tasks = new Map<string, Task>();
  private agentManager?: AgentManager;
  private ws?: WSBroadcaster;
  private taskRepo?: TaskRepo;
  /**
   * taskboard 增量 delta 的**唯一**组装者（契约：docs/architecture/taskboard-delta.md）。
   *
   * 写点只调 `markBoardDirty(orgId)` 说一声「这行变了」；发什么由 `flushBoardDeltas()`
   * 把当前默认板面与快照 diff 后一次算出 —— 不在各写点拼 payload（多一处就是 R1）。
   */
  private boardDelta = new TaskBoardDeltaTracker();
  private boardDirtyOrgs = new Set<string>();
  private boardDeltaScheduled = false;
  private taskLogRepo?: TaskLogRepo;
  /** The platform-wide single execution point for approval outcomes. */
  private approvalApplier?: ApprovalApplier;
  private executionStreamRepo?: { append(data: { sourceType: string; sourceId: string; agentId: string; seq: number; type: string; content: string; metadata?: unknown; executionRound?: number; workUnitRef?: string | null }): unknown };
  private hitlService?: HITLService;
  /**
   * Cancel tokens for active task executions — keyed by taskId。
   *
   * ⚠ 修订轮**降级为派生缓存 / 非权威**：它只承载「向执行方传递协作式取消信号」
   * （`sendTaskExecution` 的 cancelToken 通道；`cleanupOnLeaveStatus` 置位/清理）。
   * **不得**再作为单飞判据 —— `{cancelled:boolean}` 结构上无法表达「已实际停止」，
   * 旧判据 `!token.cancelled` + TTL 会把「已请求取消但仍在 drain」的旧执行误判为已停，
   * 从而放行新会话 = 第二个 worktree 写入方（本卡修复的缺陷本身）。
   * 单飞判据唯一化到 `taskExecutions` 记录的 `settled` 状态（见 `settleTaskExecution`）。
   */
  private taskCancelTokens = new Map<string, { cancelled: boolean }>();
  /**
   * T2 · 修订轮：**在飞执行登记表（settle 语义 SSOT）**，键 = **执行身份**
   * `task_<taskId>_r<round>`（不是 taskId —— 差距 3；每笔 pending 的上下文按身份寻址）。
   *
   * - 记录生命周期：派发时登记 → 执行**实际收口**时由 settle CAS 置 `settled` 并移除；
   * - 闸判定：`getLiveExecution()` 只看「存在且未 settled」的记录（不看 token、不看 TTL）；
   * - CAS 依据是**记录对象引用**：同身份的迟到 / 重复 settle 信号命中同一对象 → no-op，
   *   保证「每个执行纪元 settle 恰一次」（双次 settle ⇒ 双次重派发 ⇒ 新的第二写入方）。
   */
  private taskExecutions = new Map<string, TaskExecutionRecord>();
  /** 派生索引：taskId → 当前在飞执行身份（由 `taskExecutions` 派生，不一致时自愈重建） */
  private liveExecutionByTask = new Map<string, string>();
  /**
   * T2 · 修订轮：**deferred queue**（合法重派发的延后重放），键 = taskId。
   *
   * 任务已有在飞执行时，**调度意图**的派发不得被拒绝（拒绝 = 静默丢工作）→ 挂起于此；
   * 旧执行实际 settle 后由 `armDeferredDispatch()` 取出**一次**重派发并**再过同一单飞闸**。
   * coalesce = run-once：N 笔 pending 合并为 1 次执行（latest-wins），`coalescedCount` 计数。
   */
  private deferredDispatches = new Map<string, DeferredDispatch>();
  /**
   * 评审通知去重键（P1 · 根因 #1）：`${taskId}:r${round}`（**轮次化**）。
   *
   * 旧实现 key 只有 taskId，且发送**成功后立即 delete** → 去重窗口只覆盖「发送中」，
   * 重启 / 跨进程即失效；同一任务第 2 轮评审也会被上一轮残留键误抑制。
   * 轮次化后：同 (taskId, round) 的重复投递被抑制，进入新一轮自然放行；
   * **仅发送失败时**移除该键（允许重试）。键在任务离开 review 时按前缀清理。
   */
  private activeReviews = new Set<string>();

  /**
   * 评审收口幂等记录（P1 · 根因 #1）：taskId → 当前评审轮的结算状态。
   *
   * `round` = **被评审的轮次**（进入 review 时的 executionRound）；`verdict`：
   * - `pending` —— 该轮仍在评审中（进入 review 时写入）
   * - `approved` / `revision` —— 该轮已收口
   *
   * 用途：识别「同一 (taskId, round) 的重复 / 迟到 approve·revision」→ **返回当前状态、
   * 不再触发第二次状态转移**。直接消除「多分身各自持有同一 review_request、互相让位 +
   * 逐轮空转」，并防止迟到 approve 把已 revision 的任务错误标 completed。
   */
  private reviewSettlements = new Map<string, {
    round: number;
    verdict: 'pending' | 'approved' | 'revision';
    at: string;
    by?: string;
  }>();
  /** Tracks tasks where submitForReview was called in the current execution round.
   *  Used to avoid false "did not call task_submit_review" when a fast reviewer
   *  transitions the task back to in_progress before execution_finished fires. */
  private tasksSubmittedForReview = new Set<string>();
  /**
   * 「正常收尾但没提交」的独立计数（strike），按 taskId。
   *
   * 为什么必须与 `_retryAttempt` 分开：`_retryAttempt` 数的是**执行轮次**
   * （含 provider 瞬时错误、执行报错、抢占恢复），而这里的 strike 数的是
   * **agent 该提交却没提交**这一种事实。混用一个计数器会出现「一次网络抖动
   * 吃掉一次提交机会」，8 次之后把仍在推进的任务判死。
   *
   * 重置时机：任务被重新派发（`_retryAttempt === 0`，即人工/评审/自动启动，
   * 而非内部重试）。
   */
  private taskNoSubmitStrikes = new Map<string, number>();
  /**
   * 「本次 agent run 到底干了没干活」台账：键 = taskId，值 = 本 run 的动作计数。
   *
   * 为什么需要它：`execution_finished` 是**一个 agent run（回合段）的结束**，
   * 不是「任务执行纪元结束」。一个长任务会因重入 / 队列唤醒 / 抢占恢复产生
   * **多个 run**（同一个 executionRound）。旧实现把每个 run 的结束都读成
   * 「这次执行没收尾就退出了」并扣一次 no-submit 预算 —— 等于让预算数「回合边界」
   * 而不是「agent 放弃提审」。实证 T8（2026-12-06）：第 1 轮 8 个 run 边界
   * （12:09:32–12:16:12，日志里每个 run 都有实际动作）在 6 分钟内耗尽 8 次预算，
   * 12:15:21 判 failed；而 agent 12:15:38 才写完收尾、**41 秒后**仍在写注记、
   * 12:16:52 提审成功。
   *
   * 现在的语义：run 内出现过**动作类日志**（非 status / text）或**尝试过提审**
   * （即使被闸门拒绝）⇒ 这个 run 是在推进，不扣预算、只续派发；
   * 只有连续 {@link TaskService.MAX_IN_PROGRESS_RETRIES} 个**零产出** run
   * 才判定 agent 真的卡死。
   */
  private taskRunProgress = new Map<string, { round: number; actions: number; submitAttempted: boolean }>();
  private webhooks: TaskWebhook[] = [];
  private timeoutCheckInterval?: ReturnType<typeof setInterval>;
  /**
   * How long a blocker may stay `failed` before its dependents count as
   * permanently unsatisfiable.
   *
   * `failed` is **recoverable by default** (a human or the platform may retry /
   * resume it), so a transient blocker failure must NOT kill its dependents.
   * The window bounds the wait instead: a genuinely dead dependency does not
   * deadlock its dependents forever — which is the reason cascade-fail existed
   * in the first place (feedback #27/#28 "全部停了不会自己跑").
   */
  private dependencyFailureGraceMs = DEFAULT_DEPENDENCY_FAILURE_GRACE_MS;
  private projectService?: ProjectService;
  private requirementService?: RequirementService;
  /**
   * D5：信任层级→审批档的唯一消费者。未装配 = 不按信任层级下放（退化为旧政策行为），
   * 而不是「默认信所有人」—— 开关未接时行为可预测、可解释。
   */
  private trustService?: TrustService;
  private reviewService?: ReviewService;
  private taskCommentRepo?: TaskCommentRepo;
  private requirementCommentRepo?: RequirementCommentRepo;
  private auditService?: AuditService;
  private deliverableService?: DeliverableService;
  private sharedDataDir?: string;
  private orgService?: OrganizationService;
  private statusTransitionRepo?: { record(data: { entityType: 'task' | 'requirement'; entityId: string; fromStatus: string; toStatus: string; changedById?: string | null; changedByType: 'human' | 'agent' | 'system'; changedByName?: string | null; reason?: string | null; blockedReason?: string | null }): void; getByEntity(entityType: 'task' | 'requirement', entityId: string, limit?: number): unknown[] };
  private userNameLookup?: (userId: string) => string | null;

  setUserNameLookup(fn: (userId: string) => string | null): void {
    this.userNameLookup = fn;
  }

  /**
   * Whether the task's assigned agent runtime loop is currently up.
   * A stopped/offline agent has no active attention loop to consume mailbox
   * items — dispatching a task to it would leave the task stranded in
   * `in_progress` forever. Scheduled triggers and retries should gate on this.
   */
  isAssignedAgentOnline(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || !task.assignedAgentId || !this.agentManager) return false;
    try {
      const agent = this.agentManager.getAgent(task.assignedAgentId);
      if (!agent) return false;
      return agent.getState().status !== 'offline';
    } catch {
      return false;
    }
  }

  /**
   * Reclaim a scheduled task that is stuck in `in_progress` because its assigned
   * agent went offline after the round was fired but before it was consumed
   * (mailbox sits unconsumed, task never advances to review/completed).
   *
   * Recovery goes through a legal FSM path: mark the round `failed` (nothing was
   * produced), so `resetTaskForRerun` (whose resettable statuses include
   * `failed`) naturally flips it back to `in_progress` on the next schedule tick
   * once the agent is back online.
   *
   * Returns true if the task was reclaimed (transitioned to failed).
   */
  reclaimStuckScheduledTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || task.taskType !== 'scheduled') return false;
    if (task.status !== 'in_progress') return false;
    if (!task.assignedAgentId || this.isAssignedAgentOnline(taskId)) return false;

    task.notes = [...(task.notes ?? []),
      `[${formatLocalTimestamp(new Date())}] 自动回收：本轮由调度器触发但执行智能体 ${task.assignedAgentId} 离线未消费，标记 failed 等待下轮补跑。`];
    if (this.taskRepo) {
      this.taskRepo.update(task.id, { notes: task.notes })
        .catch(err => log.warn('Failed to persist reclaim note', { taskId, error: String(err) }));
    }
    this.updateTaskStatus(taskId, 'failed', undefined, true, true, 'system', 'Scheduled round reclaimed (agent offline, never consumed)');
    log.warn('Reclaimed stuck scheduled task (agent offline, round dropped)', { taskId, title: task.title, agentId: task.assignedAgentId });
    return true;
  }

  setAgentManager(am: AgentManager): void {
    this.agentManager = am;
  }

  setWSBroadcaster(ws: WSBroadcaster): void {
    this.ws = ws;
  }

  // ─── taskboard:delta —— 契约 docs/architecture/taskboard-delta.md ───────────

  /**
   * 当前 org 的板面修订号。`GET /api/taskboard` 把它随响应一起下发，客户端拿它当
   * 本地 seq 的起点（没有它，客户端无法判断收到的 delta 是否接得上）。
   *
   * 首次调用会播种快照（按客户端能拉到的默认板面），保证「先有快照、后有 delta」。
   */
  getBoardRev(orgId: string): TaskBoardRev {
    this.ensureBoardSnapshot(orgId);
    return this.boardDelta.getRev(orgId);
  }

  /** 播种默认板面快照（不发事件）。已有快照时不动 —— reload 由下一次 flush 的 diff 兜住。 */
  private ensureBoardSnapshot(orgId: string): void {
    if (this.boardDelta.hasSnapshot(orgId)) return;
    const { board } = this.getTaskBoard(orgId, { terminalLimit: DEFAULT_BOARD_TERMINAL_LIMIT });
    this.boardDelta.seed(orgId, Object.values(board).flat());
  }

  /**
   * 某个 org 的板面行变了 → 本微任务末 flush 一次。
   *
   * 微任务合并：同一次调用树里的多次改动（如 updateTask 内又 addTaskNote 又状态迁移）
   * 只发**一条** delta。写点只说「脏了」，不拼内容。
   */
  private markBoardDirty(orgId: string): void {
    if (!orgId) return;
    this.boardDirtyOrgs.add(orgId);
    if (this.boardDeltaScheduled) return;
    this.boardDeltaScheduled = true;
    queueMicrotask(() => {
      this.boardDeltaScheduled = false;
      this.flushBoardDeltas();
    });
  }

  /** 把当前脏 org 的默认板面与快照 diff，有变化就发一条 `taskboard:delta`。 */
  flushBoardDeltas(): void {
    const orgs = [...this.boardDirtyOrgs];
    this.boardDirtyOrgs.clear();
    for (const orgId of orgs) {
      const { board, counts } = this.getTaskBoard(orgId, { terminalLimit: DEFAULT_BOARD_TERMINAL_LIMIT });
      const payload = this.boardDelta.commit(orgId, board, counts);
      if (!payload) continue;
      this.ws?.broadcast({ type: 'taskboard:delta', payload, timestamp: new Date().toISOString() });
    }
  }

  setTaskRepo(repo: TaskRepo): void {
    this.taskRepo = repo;
  }

  setTaskLogRepo(repo: TaskLogRepo): void {
    this.taskLogRepo = repo;
  }

  setExecutionStreamRepo(repo: { append(data: { sourceType: string; sourceId: string; agentId: string; seq: number; type: string; content: string; metadata?: unknown; executionRound?: number }): unknown }): void {
    this.executionStreamRepo = repo;
  }

  setHITLService(hitl: HITLService): void {
    this.hitlService = hitl;
  }

  /**
   * Wire the single execution point. Required for approval outcomes to have any
   * effect: the gate callbacks below only *route* a decision, they never move a
   * task themselves.
   */
  setApprovalApplier(applier: ApprovalApplier): void {
    this.approvalApplier = applier;
  }

  // ─── Approval gate port (see approval-apply.ts) ────────────────────────────
  // TaskService owns exactly two gates:
  //   `task`        — 建卡闸, task sits in `pending`
  //   `task_review` — 验收闸, task sits in `review`
  readonly approvalGateSubTypes: readonly ApprovalGateSubType[] = ['task', 'task_review'];

  /** Window guard — read-only. A directly-invoked admin endpoint may already have moved the task. */
  canApplyApproval(subType: string, targetId: string): boolean {
    const task = this.tasks.get(targetId);
    if (!task) return false;
    if (subType === 'task') return task.status === 'pending';
    if (subType === 'task_review') return task.status === 'review';
    return false;
  }

  async applyApprovalDecision(input: {
    subType: string;
    targetId: string;
    intent: ApprovalIntent;
    actorId?: string;
    actorName?: string;
    comment?: string;
  }): Promise<void> {
    if (input.subType === 'task') return this.applyCreationGateDecision(input);
    if (input.subType === 'task_review') return this.applyReviewGateDecision(input);
    log.warn('TaskService received an approval for a gate it does not own', { subType: input.subType });
  }

  /**
   * 建卡闸. Approve/reject keep their exact previous meaning; 打回 performs **zero
   * state transition** — the task stays `pending`, no `approvedVia`, no
   * `Approved` note — and instead lands the reviewer's comment on the task and
   * tells the assignee to revise. The approval entity records the decision
   * (`changes_requested`), so re-initiating it is a separate, explicit act.
   */
  private async applyCreationGateDecision(input: {
    targetId: string;
    intent: ApprovalIntent;
    actorId?: string;
    actorName?: string;
    comment?: string;
  }): Promise<void> {
    const task = this.tasks.get(input.targetId);
    if (!task || task.status !== 'pending') return;

    if (input.intent === 'approve') {
      this.approveTask(task.id, input.actorId);
      return;
    }
    if (input.intent === 'reject') {
      this.rejectTask(task.id, input.actorId);
      return;
    }
    // request_changes | needs_adjustment → 打回
    if (!this.taskCommentRepo) {
      throw new TaskServiceError(
        'TASK_COMMENT_REPO_MISSING',
        'Cannot record a changes-requested decision without a task comment repo',
        { taskId: task.id },
      );
    }
    // Resolve the actor's DISPLAY name — never leak a raw id into the comment.
    // A human reviewer's id (user_…) is not a name; resolve it through the wired
    // user lookup before falling back.
    const authorName =
      input.actorName ?? this.resolveActorName(input.actorId, 'human') ?? input.actorId ?? 'reviewer';
    const reason = input.comment?.trim();
    const content = [
      `**Changes requested by ${authorName}**`,
      '',
      reason ? reason : '_No reason was given._',
      '',
      `Task stays **pending** — revise the task and re-initiate the approval when ready.`,
    ].join('\n');
    await this.postTaskComment(
      task.id,
      input.actorId ?? 'reviewer',
      authorName,
      content,
      task.assignedAgentId ? [task.assignedAgentId] : undefined,
      undefined,
      { authorType: 'human' },
    );
  }

  /**
   * 验收闸. Semantics lifted verbatim from the previous inline promise callback:
   * approve → settle as approved + `completed`; anything else → settle as revision
   * + back to `in_progress` (this gate has no terminal rejection, so `reject`
   * means Request Changes here).
   */
  private async applyReviewGateDecision(input: {
    targetId: string;
    intent: ApprovalIntent;
    actorId?: string;
    actorName?: string;
    comment?: string;
  }): Promise<void> {
    const current = this.tasks.get(input.targetId);
    if (!current || current.status !== 'review') return;
    const reviewerId = input.actorId ?? current.reviewerId;

    if (input.intent === 'approve') {
      this.markReviewSettled(current, 'approved', reviewerId);
      // D5 唯一写者①：验收通过 = 一次交付被接受。
      this.trustService?.recordDeliveryAccepted(current.assignedAgentId);
      this.updateTaskStatus(current.id, 'completed', reviewerId, false, false, 'human', 'Review approved');
      // 反思不在这里触发：由 `updateTaskStatus()` 在 `review → completed` 迁移处统一发。
      return;
    }

    // 打回. Same record contract as the creation gate and the requirement gate:
    // the reviewer's decision lands as a **comment** (a human-attributed,
    // thread-visible record) — not only as an ad-hoc note. Its delivery is owned
    // by the status transition below (the task returns to in_progress and
    // re-executes), so the comment is marked `decision_record`: the comment
    // channel must not fan a SECOND notification out for the same fact.
    const reason = input.comment?.trim();
    const authorName =
      input.actorName ?? this.resolveActorName(reviewerId, 'human') ?? reviewerId ?? 'reviewer';
    const content = [
      `**Changes requested by ${authorName}**`,
      '',
      reason ? reason : '_No reason was given._',
      '',
      'Re-opening **in_progress** — revise the task and re-submit for review when ready.',
    ].join('\n');
    if (!this.taskCommentRepo) {
      throw new TaskServiceError(
        'TASK_COMMENT_REPO_MISSING',
        'Cannot record a changes-requested decision without a task comment repo',
        { taskId: current.id },
      );
    }
    await this.postTaskComment(
      current.id,
      reviewerId,
      authorName,
      content,
      undefined,
      undefined,
      { authorType: 'human', commentKind: 'decision_record' },
    );

    this.markReviewSettled(current, 'revision', reviewerId);
    // D5 唯一写者②：打回 = 一次修订请求（不计入 totalDeliveries，只清零连续通过）。
    this.trustService?.recordRevisionRequested(current.assignedAgentId);
    this.updateTaskStatus(
      current.id, 'in_progress', reviewerId, false, false, 'human',
      // reason 只是状态历史的一行标签；打回正文的唯一载体是上面那条评论。
      'Revision requested',
    );
  }

  /**
   * Hand a resolved decision to the single execution point.
   * Never silent: an unwired applier is a composition-root bug and is reported.
   */
  private routeApprovalDecision(input: ApprovalApplyInput): void {
    if (!this.approvalApplier) {
      log.error('Approval applier not wired — decision was NOT applied', {
        approvalId: input.approvalId,
        subType: input.subType,
        targetId: input.targetId,
        intent: input.intent,
      });
      return;
    }
    void this.approvalApplier
      .apply(input)
      .catch(err => log.error('Approval applier threw unexpectedly', {
        approvalId: input.approvalId,
        targetId: input.targetId,
        error: String(err),
      }));
  }

  setProjectService(ps: ProjectService): void {
    this.projectService = ps;
  }

  setRequirementService(rs: RequirementService): void {
    this.requirementService = rs;
  }

  /** D5：接信任层级。装配点唯一（cli/commands/start.ts），与 TrustService 的持久化端口同一处。 */
  setTrustService(ts: TrustService): void {
    this.trustService = ts;
  }

  setReviewService(rs: ReviewService): void {
    this.reviewService = rs;
  }

  setTaskCommentRepo(repo: TaskCommentRepo): void {
    this.taskCommentRepo = repo;
  }

  setRequirementCommentRepo(repo: RequirementCommentRepo): void {
    this.requirementCommentRepo = repo;
  }

  /** Post a structured comment on a task. Called from both agent tools and HTTP API. */
  async postTaskComment(taskId: string, authorId: string, authorName: string, content: string, mentions?: string[], activityId?: string, opts?: { authorType?: string; attachments?: unknown[]; replyToId?: string; commentKind?: RequirementCommentKind }): Promise<{ id: string; comment: Record<string, unknown>; notifiedAgentIds: string[] }> {
    /** Agents actually woken by THIS comment — the authoritative answer to
     *  "who is now thinking?". The renderer must never re-derive this from the
     *  mention text: it used to guess (mentions matched by *name*, plus the
     *  assignee and creator) and ended up showing the task creator as the one
     *  "thinking" while the agent the human actually mentioned was invisible. */
    const notifiedAgentIds: string[] = [];
    if (!this.taskCommentRepo) throw new Error('Task comment repo not available');
    const comment = await this.taskCommentRepo.add({
      taskId,
      authorId,
      authorName,
      authorType: opts?.authorType ?? 'agent',
      content,
      attachments: opts?.attachments,
      mentions: mentions ?? [],
      activityId,
      replyToId: opts?.replyToId,
    });

    // Compute reply-to context for WS broadcast (denormalized for frontend)
    let replyToAuthor: string | undefined;
    let replyToContent: string | undefined;
    if (opts?.replyToId && this.taskCommentRepo) {
      try {
        const allComments = await this.taskCommentRepo.getByTask(taskId);
        const parent = allComments.find(c => c.id === opts.replyToId);
        if (parent) {
          replyToAuthor = parent.authorName;
          replyToContent = parent.content.slice(0, 120);
        }
      } catch { /* best-effort */ }
    }

    this.ws?.broadcast({
      type: 'task:comment',
      payload: {
        taskId,
        comment: {
          id: comment.id,
          taskId: comment.taskId,
          authorId: comment.authorId,
          authorName: comment.authorName,
          authorType: comment.authorType,
          content: comment.content,
          attachments: comment.attachments,
          mentions: comment.mentions,
          replyTo: comment.replyToId,
          replyToAuthor,
          replyToContent,
          createdAt: comment.createdAt instanceof Date ? comment.createdAt.toISOString() : comment.createdAt,
        },
      },
      timestamp: new Date().toISOString(),
    });
    // ── Attention economy: ONE decision point for "does this comment wake anyone?" ──
    // See docs/architecture/task-attention-economy.md. Before this, plain
    // agent-to-agent comments woke the assignee and creator, were live-injected
    // into the running session, and (on closed cards) started a whole new LLM
    // turn. 60% of those wakes ended in `end_turn`.
    const attentionTask = this.tasks.get(taskId);
    const attention = resolveCommentAttention({
      authorId,
      authorType: opts?.authorType === 'human' ? 'human' : 'agent',
      mentions,
      taskStatus: attentionTask?.status ?? 'unknown',
      assignedAgentId: attentionTask?.assignedAgentId,
      createdBy: attentionTask?.createdBy,
      reviewerId: attentionTask?.reviewerId,
      commentKind: opts?.commentKind,
    });

    // Only human comments enter a running session (see task-attention.ts).
    this.injectCommentIntoRunningTask(taskId, authorName, content, {
      commentId: comment.id,
      authorType: opts?.authorType === 'human' ? 'human' : 'agent',
    });

    // Notify agents about the comment.
    if (this.agentManager && !attention.recordOnly) {
      const task = this.tasks.get(taskId);
      const taskTitle = task?.title ?? taskId;
      const taskStatus = task?.status ?? 'unknown';
      const notified = new Set<string>();

      // Count consecutive agent-only comments for streak awareness
      let agentStreak = 0;
      if (this.taskCommentRepo) {
        try {
          const existingComments = await this.taskCommentRepo.getByTask(taskId);
          for (let i = existingComments.length - 1; i >= 0; i--) {
            if (existingComments[i].authorType === 'agent') agentStreak++;
            else break;
          }
        } catch { /* best-effort */ }
      }

      const buildNotifContent = (reason: string) => {
        const lines = [
          `${reason} on task "${taskTitle}" (ID: ${taskId}, status: ${taskStatus}).`,
          ``,
          `Comment from ${authorName}: ${content}`,
        ];
        if (agentStreak >= 2) {
          lines.push(``);
          lines.push(`Thread activity: ${agentStreak} consecutive agent comments on this task (no human input in between).`);
          lines.push(`Consider whether your reply adds genuinely new information. If the discussion is going in circles, call the end_turn tool and let results speak.`);
        }
        lines.push(``);
        lines.push(`If you do decide a reply IS warranted, gather full context first:`);
        lines.push(`1. Call \`task_get\` with task ID "${taskId}" to see the complete task state, description, and all comments`);
        lines.push(`2. Read ALL previous comments on this task to understand the conversation thread`);
        lines.push(`3. Only THEN formulate your response using \`task_comment\``);
        lines.push(`Do NOT reply based solely on the comment above — you need the full picture.`);
        return lines.join('\n');
      };

      const isHuman = opts?.authorType === 'human';
      const enqueueFor = (agentId: string, type: 'task_comment' | 'mention', reason: string) => {
        if (notified.has(agentId) || agentId === authorId) return;
        notified.add(agentId);
        try {
          const agent = this.agentManager!.getAgent(agentId);
          if (!agent) return;
          agent.enqueueToMailbox(type, {
            summary: `Comment on task "${taskTitle}" from ${authorName}`,
            content: buildNotifContent(reason),
            taskId,
          }, {
            ...(isHuman ? { priority: 0 as const } : {}),
            metadata: { senderName: authorName, senderRole: isHuman ? 'user' : 'agent', taskId },
            // 身份精到**该任务**（不是“当前回合”）：实体是 task，所以用
            // `task_<id>_r<round>`。若接收方正在执行别的任务，这条 ref 自然
            // 匹配不到任何 running 回合 → 老老实实排队，不会被错误注入。
            // 修正前：全库 `mention` 5558 条 / `task_comment` 1733 条 ref 全为 NULL，
            // 于是「有人在评论我正在做的任务」永远不可能在轮内生效。
            workUnitRef: WORK_UNIT_REF.task(taskId, this.tasks.get(taskId)?.executionRound ?? 1),
          });
          notifiedAgentIds.push(agentId);
        } catch { /* agent not found */ }
      };

      // 1. Human @mentions are notified directly (they never travel by mailbox).
      if (mentions) {
        for (const mid of mentions) {
          if (this.isHumanUser(mid)) {
            this.notifyHumanMention(mid, authorName, content, { taskId, taskTitle });
            notified.add(mid);
          }
        }
      }

      // 2. Every agent wake — mention, assignee reply, reviewer verdict — comes
      //    from the single attention decision. (Before, mentions were enqueued
      //    here and then skipped in the decision loop, so the decision could not
      //    say "this mention is already delivered by the inject/post-task path".)
      for (const target of attention.wake) {
        if (this.isHumanUser(target.agentId)) continue;
        enqueueFor(
          target.agentId,
          target.reason === 'mention' ? 'mention' : 'task_comment',
          target.reason === 'mention'
            ? `You were mentioned by ${authorName} in a comment`
            : target.reason === 'review_verdict'
              ? `Reviewer verdict from ${authorName} on the task you are executing`
              : `Comment from ${authorName} on a task you own or execute`,
        );
      }
    }
    const serialized = {
      id: comment.id, taskId: comment.taskId,
      authorId: comment.authorId, authorName: comment.authorName, authorType: comment.authorType,
      content: comment.content, attachments: comment.attachments, mentions: comment.mentions,
      activityId: comment.activityId,
      replyTo: comment.replyToId,
      replyToAuthor,
      replyToContent,
      createdAt: comment.createdAt instanceof Date ? comment.createdAt.toISOString() : comment.createdAt,
    };
    return { id: comment.id, comment: serialized, notifiedAgentIds };
  }

  /** Post a structured comment on a requirement. Called from both agent tools and HTTP API. */
  async postRequirementComment(requirementId: string, authorId: string, authorName: string, content: string, mentions?: string[], activityId?: string, opts?: { authorType?: string; attachments?: unknown[]; replyToId?: string; commentKind?: RequirementCommentKind }): Promise<{ id: string; comment: Record<string, unknown>; notifiedAgentIds: string[] }> {
    /** Agents actually woken by THIS comment (see postTaskComment). */
    const notifiedAgentIds: string[] = [];
    if (!this.requirementCommentRepo) throw new Error('Requirement comment repo not available');
    const comment = await this.requirementCommentRepo.add({
      requirementId,
      authorId,
      authorName,
      authorType: opts?.authorType ?? 'agent',
      content,
      attachments: opts?.attachments,
      mentions: mentions ?? [],
      activityId,
      replyToId: opts?.replyToId,
    });

    // Compute reply-to context for WS broadcast
    let replyToAuthor: string | undefined;
    let replyToContent: string | undefined;
    if (opts?.replyToId && this.requirementCommentRepo) {
      try {
        const allComments = this.requirementCommentRepo.getByRequirement(requirementId);
        const parent = allComments.find(c => c.id === opts.replyToId);
        if (parent) {
          replyToAuthor = parent.authorName;
          replyToContent = parent.content.slice(0, 120);
        }
      } catch { /* best-effort */ }
    }

    this.ws?.broadcast({
      type: 'requirement:comment',
      payload: {
        requirementId,
        comment: {
          id: comment.id,
          requirementId: comment.requirementId,
          authorId: comment.authorId,
          authorName: comment.authorName,
          authorType: comment.authorType,
          content: comment.content,
          attachments: comment.attachments,
          mentions: comment.mentions,
          replyTo: comment.replyToId,
          replyToAuthor,
          replyToContent,
          createdAt: comment.createdAt instanceof Date ? comment.createdAt.toISOString() : comment.createdAt,
        },
      },
      timestamp: new Date().toISOString(),
    });
    // Notify agents about the comment
    if (this.agentManager) {
      const req = this.requirementService?.getRequirement(requirementId);
      const reqTitle = req?.title ?? requirementId;
      const reqStatus = req?.status ?? 'unknown';
      const notified = new Set<string>();

      // Count consecutive agent-only comments for streak awareness
      let agentStreak = 0;
      if (this.requirementCommentRepo) {
        try {
          const existingComments = this.requirementCommentRepo.getByRequirement(requirementId);
          for (let i = existingComments.length - 1; i >= 0; i--) {
            if (existingComments[i].authorType === 'agent') agentStreak++;
            else break;
          }
        } catch { /* best-effort */ }
      }

      const buildNotifContent = (reason: string) => {
        const lines = [
          `${reason} on requirement "${reqTitle}" (ID: ${requirementId}, status: ${reqStatus}).`,
          ``,
          `Comment from ${authorName}: ${content}`,
        ];
        if (agentStreak >= 2) {
          lines.push(``);
          lines.push(`Thread activity: ${agentStreak} consecutive agent comments on this requirement (no human input in between).`);
          lines.push(`Consider whether your reply adds genuinely new information. If the discussion is going in circles, call the end_turn tool and let results speak.`);
        }
        lines.push(``);
        lines.push(`If you decide a reply IS warranted, gather full context first:`);
        lines.push(`1. Call \`requirement_get\` with requirement_id "${requirementId}" to see the full description, linked tasks, and all comments`);
        lines.push(`2. Read ALL previous comments to understand the conversation thread`);
        lines.push(`3. Only THEN formulate your response using \`requirement_comment\``);
        lines.push(`Do NOT reply based solely on the comment above — you need the full picture.`);
        return lines.join('\n');
      };

      const isHumanReq = opts?.authorType === 'human';
      const isDecisionRecord = opts?.commentKind === 'decision_record';
      const enqueueFor = (agentId: string, type: 'requirement_comment' | 'mention', reason: string) => {
        if (notified.has(agentId) || agentId === authorId) return;
        notified.add(agentId);
        try {
          const agent = this.agentManager!.getAgent(agentId);
          if (!agent) return;
          agent.enqueueToMailbox(type, {
            summary: `Comment on requirement "${reqTitle}" from ${authorName}`,
            content: buildNotifContent(reason),
            requirementId,
          }, {
            ...(isHumanReq ? { priority: 0 as const } : {}),
            metadata: { senderName: authorName, senderRole: isHumanReq ? 'user' : 'agent' },
            // C10-0A：需求评论/提及的身份是**需求实体**（与 task_comment 同口径：
            // 精到实体，不挂接收方当前回合，避免错误注入；回合外不再落 NULL）。
            workUnitRef: WORK_UNIT_REF.requirement(requirementId),
          });
          notifiedAgentIds.push(agentId);
        } catch { /* agent not found */ }
      };

      // 1. Notify @mentioned agents/humans as 'mention' type
      if (mentions) {
        for (const mid of mentions) {
          if (this.isHumanUser(mid)) {
            this.notifyHumanMention(mid, authorName, content, { requirementId, requirementTitle: reqTitle });
            notified.add(mid);
          } else {
            enqueueFor(mid, 'mention', `You were mentioned by ${authorName} in a comment`);
          }
        }
      }

      // 2. Notify the requirement creator as 'requirement_comment' — UNLESS this is a
      //    decision record. A 打回 comment is the durable record of a decision that
      //    already reached the creator through its own channel (requirement_update);
      //    re-notifying them about the record would state the same fact twice.
      if (req?.createdBy && !isDecisionRecord) {
        enqueueFor(req.createdBy, 'requirement_comment', `New comment from ${authorName} on a requirement you created`);
      }
    }
    const serialized = {
      id: comment.id, requirementId: comment.requirementId,
      authorId: comment.authorId, authorName: comment.authorName, authorType: comment.authorType,
      content: comment.content, attachments: comment.attachments, mentions: comment.mentions,
      activityId: comment.activityId,
      replyTo: comment.replyToId,
      replyToAuthor,
      replyToContent,
      createdAt: comment.createdAt instanceof Date ? comment.createdAt.toISOString() : comment.createdAt,
    };
    return { id: comment.id, comment: serialized, notifiedAgentIds };
  }

  getRequirementComments(requirementId: string): Array<{ id: string; authorId: string; authorName: string; authorType?: string; content: string; replyToId?: string; replyToAuthor?: string; replyToContent?: string; createdAt: string }> {
    if (!this.requirementCommentRepo) return [];
    return this.requirementCommentRepo.getByRequirement(requirementId).map(c => ({
      id: c.id,
      authorId: c.authorId,
      authorName: c.authorName,
      authorType: c.authorType,
      content: c.content,
      replyToId: c.replyToId,
      replyToAuthor: c.replyToAuthor,
      replyToContent: c.replyToContent,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
    }));
  }

  async getTaskComments(taskId: string): Promise<Array<{ id: string; authorId: string; authorName: string; authorType?: string; content: string; replyToId?: string; replyToAuthor?: string; replyToContent?: string; createdAt: string }>> {
    if (!this.taskCommentRepo) return [];
    const rows = await this.taskCommentRepo.getByTask(taskId);
    return rows.map(c => ({
      id: c.id,
      authorId: c.authorId,
      authorName: c.authorName,
      authorType: c.authorType,
      content: c.content,
      replyToId: c.replyToId,
      replyToAuthor: c.replyToAuthor,
      replyToContent: c.replyToContent,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
    }));
  }

  setAuditService(audit: AuditService): void {
    this.auditService = audit;
  }

  setDeliverableService(ds: DeliverableService): void {
    this.deliverableService = ds;
  }

  setOrgService(os: OrganizationService): void {
    this.orgService = os;
  }

  setStatusTransitionRepo(repo: typeof this.statusTransitionRepo): void {
    this.statusTransitionRepo = repo;
  }

  /**
   * 第七刀 C7-A：接上 WorkUnit 作者。未接线 ⇒ 任务照常，只是不建 WU。
   *
   * 为什么只 import **type**：TaskService 不应在编译期依赖 `WorkUnitService`
   * 的实现（它由 `start.ts` 装配），只依赖形状。
   */
  private workUnitService?: WorkUnitService;
  setWorkUnitService(service: WorkUnitService | undefined): void {
    this.workUnitService = service;
  }

  /**
   * 第九刀 C9-E：facts 端口 —— 两个终态钩子（提交评审 / 打回）在这里**唯一一次**判定。
   *
   * 为什么只在 TaskService 里：它是 agent 工具与 REST 两条入口的**唯一执行点**。
   * 放在工具层会让 REST 调用绕过它（同一个不变量两个执行点 = R2），
   * 而 `architecture-guard` 的 `terminal-hook-single-point` 就是钉这一条的。
   *
   * 未注入 facts 端口时两个钩子完全惰性。
   */
  private factService?: FactService | null;
  setFactService(service: FactService | null | undefined): void {
    this.factService = service ?? null;
  }

  /** facts 层是否真的在管（端口接了）。 */
  private factsActive(): boolean {
    return !!this.factService;
  }

  /**
   * 终态钩子 1（C9-E）：提交评审前必须有 active 的 `task.completion_evidence` 事实。
   *
   * 拒绝文案必须是**可行动的**：告诉模型到底该调什么、填什么字段，而不是只说“缺事实”。
   * 历史事故（自我宣布完成）的根因不是模型不诚实，而是“完成”从来没有被要求留下证据指针。
   *
   * **fail-closed（T5）**：facts 端口未接时不再静默放行，而是拒绝提交并给出可行动指引。
   * 曾经的写法是 `if (!this.factsActive()) return;` —— 端口没接就等于「这道闸永远打开」，
   * 一处装配遗漏（例如 `wireWorkUnits` 被 workUnits 早退挡住）会悄悄把整个证据闸变成摆设。
   * 端口缺失是**部署/装配故障**，不是「这条提交没问题」，所以按故障拒绝，并让运维可修。
   */
  private assertCompletionEvidence(task: Task): void {
    if (!this.factsActive()) {
      throw new Error(
        `Cannot submit for review: the facts layer is not wired in this process, so evidence for task ${task.id} cannot be checked. ` +
        'This is a server misconfiguration, not a submission problem — do NOT retry blindly.\n' +
        'What to do:\n' +
        '  • Operators: ensure `APIServer.setStorage()` ran and the storage bridge exposes `factService` ' +
        '(it is wired in `wireWorkUnits`); that is the ONE place the facts port is assembled.\n' +
        '  • Agents: report this to the operator; once the port is wired the normal evidence check applies.',
      );
    }
    // 闸门问的是「证据行**写了没有**」，不是「被核验了没有」：核验是提交之后
    // 评审方做的下一步，所以 draft 也算「已写」。`queryActive` 的缺省已改为
    // fail-closed（只读 active），此处必须显式要回 draft。
    const facts = this.factService!.queryActive({
      subjectKind: 'task',
      subjectId: task.id,
      predicate: 'task.completion_evidence',
      activeOnly: true,
      states: ['active', 'draft'],
      limit: 1,
    });
    if (facts.length > 0) return;
    throw new Error(
      `Cannot submit for review: task ${task.id} has no active "task.completion_evidence" fact. ` +
      'Submission must point at evidence, not only prose. Assert it first:\n' +
      `  fact_assert({ subject_kind: "task", subject_id: "${task.id}", ` +
      'predicate: "task.completion_evidence", ' +
      'value: { summary: "<what this work proved, 2-5 sentences>", ' +
      'evidence_refs: ["<deliverable/comment/branch id or absolute path>", ...] }, ' +
      'source_refs: ["<the same ids>"] })\n' +
      'If a fact already exists but is out of date, use fact_supersede with a reason instead.',
    );
  }

  /**
   * 终态钩子 2（C9-E）：agent 打回时必须断言 `task.rejection_reason`。
   *
   * 仅对 **agent** 执行者生效：人类从 UI 打回没有回合身份，无法断言事实，
   * 强求它只会阻止决定而不是记录决定（口径写在 facts.md §9）。
   */
  private assertRejectionReason(task: Task, author: string | undefined): void {
    if (!this.factsActive()) return;
    if (!author || !author.startsWith('agt_')) return;
    // 同终态钩子 1：驳回理由行写了就算（核验是之后的动作），故显式要回 draft。
    const facts = this.factService!.queryActive({
      subjectKind: 'task',
      subjectId: task.id,
      predicate: 'task.rejection_reason',
      activeOnly: true,
      states: ['active', 'draft'],
      limit: 1,
    });
    if (facts.length > 0) return;
    throw new Error(
      `Cannot send task ${task.id} back: it has no active "task.rejection_reason" fact. ` +
      'A rejection must say what is wrong in a form the next round can act on, not only in a note. ' +
      'Assert it first:\n' +
      `  fact_assert({ subject_kind: "task", subject_id: "${task.id}", ` +
      'predicate: "task.rejection_reason", ' +
      'value: { reason: "<the specific defect>", blocking_refs: ["<file:line / test name / claim>"] }, ' +
      'source_refs: ["<the comment or evidence you judged>"] })',
    );
  }

  private isHumanUser(userId: string): boolean {
    if (!this.orgService) return false;
    const identity = this.orgService.resolveHumanIdentity(userId);
    return !!identity;
  }

  private notifyHumanMention(
    userId: string,
    authorName: string,
    commentContent: string,
    context: { taskId?: string; taskTitle?: string; requirementId?: string; requirementTitle?: string },
  ): void {
    if (!this.hitlService) return;
    const preview = commentContent.length > 80 ? commentContent.slice(0, 80) + '…' : commentContent;
    const itemTitle = context.taskTitle ?? context.requirementTitle ?? '';
    const isTask = !!context.taskId;
    this.hitlService.notify({
      targetUserId: userId,
      type: isTask ? 'task_review' : 'requirement_created',
      title: `${authorName} mentioned you`,
      body: `${itemTitle}: ${preview}`,
      priority: 'normal',
      actionType: 'navigate',
      actionTarget: isTask
        ? JSON.stringify({ path: `/work?openTask=${context.taskId}` })
        : JSON.stringify({ path: `/work?openRequirement=${context.requirementId}` }),
      metadata: {
        ...(context.taskId ? { taskId: context.taskId } : {}),
        ...(context.requirementId ? { requirementId: context.requirementId } : {}),
        authorName,
        mentionType: 'comment',
        i18n: {
          titleKey: 'notifications.titles.mentionedYou',
          titleParams: { authorName },
          bodyKey: 'notifications.bodies.mentionPreview',
          bodyParams: { itemTitle, preview },
        },
      },
    });
  }

  setSharedDataDir(dir: string): void {
    this.sharedDataDir = dir;
    mkdirSync(join(dir, 'tasks'), { recursive: true });
    mkdirSync(join(dir, 'knowledge'), { recursive: true });
  }

  getSharedDataDir(): string | undefined {
    return this.sharedDataDir;
  }

  onTaskEvent(webhook: TaskWebhook): void {
    this.webhooks.push(webhook);
  }

  startTimeoutChecker(intervalMs = 30_000): void {
    if (this.timeoutCheckInterval) return;
    this.timeoutCheckInterval = setInterval(() => {
      this.checkTimeouts();
      // Safety net: a blocker that stays `failed` long enough to leave the
      // recovery window produces no further transition event of its own, so
      // without this pass its dependents would stay `blocked` forever.
      this.reevaluateBlockedDependents();
    }, intervalMs);
  }

  stopTimeoutChecker(): void {
    if (this.timeoutCheckInterval) {
      clearInterval(this.timeoutCheckInterval);
      this.timeoutCheckInterval = undefined;
    }
  }

  /**
   * Override the dependency recovery window (see `dependencyFailureGraceMs`).
   * Exposed for tests and for operators who need a shorter/longer window than
   * the 30-minute default. `0` means "treat any `failed` blocker as terminal".
   */
  setDependencyFailureGraceMs(ms: number): void {
    this.dependencyFailureGraceMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  }

  /** Current dependency recovery window in ms (read-only helper). */
  getDependencyFailureGraceMs(): number {
    return this.dependencyFailureGraceMs;
  }

  private static readonly MAX_TASK_RETRIES = TASK_MAX_RETRIES;
  private static readonly MAX_IN_PROGRESS_RETRIES = TASK_MAX_NO_SUBMIT_RETRIES;
  private static readonly RETRY_DELAYS_MS = TASK_RETRY_DELAYS_MS;
  /**
   * T2 · 修订轮：**已移除** task 级单飞登记的「陈旧 TTL 自愈」与闸判据里的 `!token.cancelled`。
   *
   * 原因（CTO 修正 1，T1 §8.8 差距 1）：`{cancelled:boolean}` 只能表达「已请求取消」，
   * 结构上无法表达「已实际停止」；`cancelled=true` + TTL 组合会把「仍在 drain 的旧执行」
   * 判为已停并放行新会话 = 第二写入方（缺陷本身）。
   * 孤儿执行（`.finally()` 永不回来）改由 **settle 来源②** 兜底
   * （`recoverLostTaskExecution` / `agent:incomplete` 链），不再用 TTL。
   */

  private static readonly STATUS_ACTION_GUIDANCE: Record<string, string> = {
    blocked:   'Task is paused. Stop any active work on this task.',
    cancelled: 'Task cancelled. Stop any related work and clean up.',
    failed:    'Task failed. Review error details for next steps.',
    completed: 'Task completed and accepted.',
    review:    'Task submitted for review. Await reviewer decision.',
    rejected:  'Task proposal rejected.',
    archived:  'Task archived. No further action needed.',
  };
  private taskRetryErrors = new Map<string, { lastError: string; consecutiveCount: number }>();

  private static isNetworkError(errorContent: string): boolean {
    const lower = errorContent.toLowerCase();
    return lower.includes('econnreset') ||
      lower.includes('econnrefused') ||
      lower.includes('etimedout') ||
      lower.includes('fetch failed') ||
      lower.includes('aborterror') ||
      lower.includes('aborted') ||
      lower.includes('socket hang up') ||
      lower.includes('network');
  }

  private static isNonRetryableError(errorContent: string): boolean {
    const lower = errorContent.toLowerCase();
    return (lower.includes('invalid_request_error') && /\b400\b/.test(errorContent)) ||
      lower.includes('reasoning_content') ||
      lower.includes('invalid api key') ||
      lower.includes('insufficient balance') ||
      (/\b(401|402|403)\b/.test(errorContent) && !lower.includes('rate'));
  }

  private shouldRetryTask(taskId: string, errorContent: string, retryAttempt: number, cancelled: boolean): { shouldRetry: boolean; reason: string } {
    if (cancelled) return { shouldRetry: false, reason: 'cancelled' };

    const currentTask = this.tasks.get(taskId);
    if (!currentTask || currentTask.status !== 'in_progress') {
      return { shouldRetry: retryAttempt < TaskService.MAX_TASK_RETRIES, reason: 'not in_progress' };
    }

    // Hard cap on total retries even for in_progress tasks
    if (retryAttempt >= TaskService.MAX_IN_PROGRESS_RETRIES) {
      return { shouldRetry: false, reason: `exceeded max retries (${TaskService.MAX_IN_PROGRESS_RETRIES})` };
    }

    if (TaskService.isNonRetryableError(errorContent)) {
      return { shouldRetry: false, reason: 'non-retryable error (auth/billing/request)' };
    }

    // Track consecutive identical errors (normalized)
    const normalizedError = errorContent.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '').trim().slice(0, 200);
    const tracker = this.taskRetryErrors.get(taskId);
    if (tracker && tracker.lastError === normalizedError) {
      tracker.consecutiveCount++;
    } else {
      this.taskRetryErrors.set(taskId, { lastError: normalizedError, consecutiveCount: 1 });
    }

    const updated = this.taskRetryErrors.get(taskId)!;
    // Allow more retries for network errors (transient), fewer for other errors
    const maxConsecutive = TaskService.isNetworkError(errorContent) ? 5 : 3;
    if (updated.consecutiveCount > maxConsecutive) {
      return { shouldRetry: false, reason: `same error repeated ${updated.consecutiveCount} times` };
    }

    return { shouldRetry: true, reason: 'transient error' };
  }

  /**
   * Analyze error messages from previous attempts and produce actionable guidance
   * so the agent can avoid repeating the same mistakes.
   */
  private static analyzeErrorPatterns(errors: string[]): string[] {
    const guidance: string[] = [];
    const seen = new Set<string>();
    const addOnce = (key: string, msg: string) => {
      if (!seen.has(key)) { seen.add(key); guidance.push(msg); }
    };

    for (const err of errors) {
      const lower = err.toLowerCase();

      if (lower.includes('unterminated string in json') || lower.includes('unexpected end of json')) {
        addOnce('json_truncation',
          'Previous attempts failed due to JSON truncation (content too long for a single tool call). ' +
          'Break large content into MULTIPLE smaller tool calls instead of one giant call. ' +
          'For file_write, write in sections or use shorter content per call. ' +
          'For code generation, generate one function/section at a time.');
      }
      if (lower.includes('syntaxerror') && lower.includes('json')) {
        addOnce('json_syntax',
          'JSON syntax errors occurred — ensure all strings are properly escaped (especially newlines, quotes, and backslashes within content). ' +
          'Avoid embedding large multi-line code blocks directly in JSON string values.');
      }
      if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('etimedout')) {
        addOnce('timeout',
          'Previous attempts timed out. Reduce the scope of operations — process smaller batches, use pagination, or break the work into simpler steps.');
      }
      if (lower.includes('rate limit') || lower.includes('429') || lower.includes('too many requests')) {
        addOnce('rate_limit',
          'Rate limits were hit. Add delays between API calls and reduce the frequency of requests.');
      }
      if (lower.includes('enoent') || lower.includes('no such file') || lower.includes('not found')) {
        addOnce('file_not_found',
          'File or path not found errors occurred. Verify paths exist before operating on them (use list_directory or file_read to check).');
      }
      if (lower.includes('permission denied') || lower.includes('eacces')) {
        addOnce('permission',
          'Permission denied errors occurred. Check file permissions and ensure you are operating within the allowed workspace.');
      }
      if (lower.includes('out of memory') || lower.includes('heap')) {
        addOnce('oom',
          'Memory errors occurred. Process data in smaller chunks and avoid loading large files entirely into memory.');
      }
    }

    // Generic guidance if no specific pattern matched
    if (guidance.length === 0 && errors.length > 0) {
      guidance.push(
        'The same errors have occurred multiple times. Carefully analyze the error messages above and use a fundamentally different approach — ' +
        'do not simply retry the same steps that already failed.'
      );
    }

    // If multiple runs failed with the same error, emphasize the need for a different strategy
    if (errors.length >= 2) {
      const uniqueErrors = new Set(errors.map(e => e.slice(0, 100)));
      if (uniqueErrors.size === 1) {
        guidance.push(
          'IMPORTANT: The EXACT same error occurred across multiple attempts. Simply retrying will NOT work. ' +
          'You MUST change your approach — e.g., produce smaller outputs, split into multiple steps, or use a different tool/strategy.'
        );
      }
    }

    return guidance;
  }

  /**
   * Format previous execution context for the agent prompt.
   * Groups by execution round and interleaves comments chronologically
   * so the agent sees user feedback exactly where it occurred.
   */
  private formatPreviousExecutionContext(logs: TaskLogRow[], comments: TaskCommentRow[] = [], task?: Task): string {
    if (logs.length === 0 && comments.length === 0) return '';

    type TimelineEntry =
      | { kind: 'log'; entry: TaskLogRow }
      | { kind: 'comment'; entry: TaskCommentRow };

    const timeline: TimelineEntry[] = [
      ...logs.map(entry => ({ kind: 'log' as const, entry })),
      ...comments.map(entry => ({ kind: 'comment' as const, entry })),
    ];
    timeline.sort((a, b) => {
      const ta = a.entry.createdAt instanceof Date ? a.entry.createdAt.getTime() : new Date(a.entry.createdAt as any).getTime();
      const tb = b.entry.createdAt instanceof Date ? b.entry.createdAt.getTime() : new Date(b.entry.createdAt as any).getTime();
      return ta - tb;
    });

    // First pass: collect files and errors across all entries
    const filesRead = new Set<string>();
    const filesWritten = new Set<string>();
    const collectedErrors: string[] = [];
    const seenRounds = new Set<number>();

    for (const item of timeline) {
      if (item.kind !== 'log') continue;
      const entry = item.entry as TaskLogRow;
      if ((entry as any).executionRound) seenRounds.add((entry as any).executionRound);
      if (entry.type === 'tool_start') {
        const meta = entry.metadata as Record<string, unknown> | null;
        const args = meta?.arguments as Record<string, unknown> | undefined;
        if (args) {
          const path = (args['path'] ?? args['file'] ?? args['filePath'] ?? args['filename']) as string | undefined;
          if (path) {
            if (entry.content === 'file_read' || entry.content === 'read_file') filesRead.add(path);
            else if (entry.content === 'file_write' || entry.content === 'write_file') filesWritten.add(path);
          }
        }
      } else if (entry.type === 'error') {
        collectedErrors.push(entry.content);
      }
    }

    const totalRounds = seenRounds.size || 1;

    // Check for revision rejection — extract the latest revision reason from comments
    const revisionComments = comments
      .filter(c => c.content.startsWith('**Revision Requested'))
      .sort((a, b) => {
        const ta = a.createdAt instanceof Date ? a.createdAt.getTime() : new Date(a.createdAt as any).getTime();
        const tb = b.createdAt instanceof Date ? b.createdAt.getTime() : new Date(b.createdAt as any).getTime();
        return tb - ta;
      });
    const latestRevision = revisionComments[0];

    const lines: string[] = [];
    lines.push('## Previous Execution Context');
    lines.push('');

    // Current time context — helps the agent understand temporal relationships
    const now = new Date();
    lines.push(`**Current time:** ${formatLocalTimestamp(now)}`);

    // Current round context
    const currentExecutionRound = task?.executionRound ?? (totalRounds + 1);
    lines.push(`**Current execution round:** #${currentExecutionRound} (starting now)`);
    if (totalRounds > 0) {
      lines.push(`**Previous rounds:** ${totalRounds} round(s) of execution history exist below`);
    }
    lines.push('');

    // Scheduled task context — explain what this task is and why it's running again
    const isScheduledTask = task?.taskType === 'scheduled' && task?.scheduleConfig;
    if (isScheduledTask) {
      const config = task!.scheduleConfig!;
      lines.push('### Scheduled Task Context');
      lines.push('');
      lines.push('This is a **recurring scheduled task** that runs automatically on a schedule.');
      if (config.every) {
        lines.push(`- **Schedule:** Every ${config.every}`);
      } else if (config.cron) {
        lines.push(`- **Schedule:** Cron \`${config.cron}\``);
      }
      if (config.timezone) {
        lines.push(`- **Timezone:** ${config.timezone}`);
      }
      lines.push(`- **Total runs so far:** ${config.currentRuns ?? 0}`);
      if (config.lastRunAt) {
        lines.push(`- **Last run:** ${config.lastRunAt}`);
      }
      if (config.maxRuns !== undefined) {
        lines.push(`- **Max runs:** ${config.maxRuns}`);
      }
      lines.push('');

      // Determine the nature of this new round for scheduled tasks
      // Look at the last round's terminal status to decide context
      const lastRoundLogs = logs.filter(l => (l as any).executionRound === (currentExecutionRound - 1));
      const lastRoundTerminal = lastRoundLogs.find(l =>
        l.type === 'status' && ['completed', 'failed', 'cancelled', 'execution_finished'].includes(l.content)
      );
      const lastRoundStatus = lastRoundTerminal?.content;

      if (lastRoundStatus === 'completed' || lastRoundStatus === 'execution_finished') {
        lines.push('**This is a new scheduled run.** The previous round completed successfully.');
        lines.push('You should execute the task fresh with up-to-date information. Reference previous rounds for continuity but do NOT simply repeat them — produce a new, current result.');
      } else if (lastRoundStatus === 'failed') {
        lines.push('**⚠ The previous round FAILED.** This is a new scheduled run, but you should learn from the previous failure.');
        lines.push('Review the error details from the previous round below and use a different approach to avoid the same failure.');
      } else if (lastRoundStatus === 'cancelled') {
        lines.push('**The previous round was cancelled.** This is a new scheduled run.');
        lines.push('Execute the task fresh. The cancellation may have been intentional.');
      } else {
        lines.push('**This is a new scheduled run.** Execute the task and produce current, up-to-date results.');
      }
      lines.push('');
    }

    if (latestRevision) {
      lines.push('### 🔴 REVISION REQUIRED — Your previous work was REJECTED by the reviewer');
      lines.push('');
      lines.push('**Reviewer feedback:**');
      const rawReason = latestRevision.content.replace(/^\*\*Revision Requested[^*]*\*\*\s*/, '');
      lines.push(`> ${rawReason.replace(/\n/g, '\n> ')}`);
      lines.push('');
      lines.push('**You MUST address the reviewer\'s feedback above before doing anything else.**');
      lines.push('Review the previous execution details below to understand what was done, then fix the issues identified by the reviewer.');
      lines.push('');
    } else if (!isScheduledTask && totalRounds > 1) {
      lines.push(`This task has been through ${totalRounds} execution rounds. Below are the task notes and execution details.`);
    } else if (!isScheduledTask) {
      lines.push('This task was previously worked on. Below is the execution context.');
    }
    lines.push('**CRITICAL: Pay close attention to human comments — they contain instructions, feedback, and accumulated knowledge.**');
    lines.push('');

    // Task notes
    if (task?.notes?.length) {
      const recentNotes = task.notes.slice(-PROMPT_TASK_NOTES_MAX);
      lines.push('### Task Notes (accumulated knowledge)');
      if (task.notes.length > PROMPT_TASK_NOTES_MAX) {
        lines.push(`_(showing most recent ${PROMPT_TASK_NOTES_MAX} of ${task.notes.length} notes)_`);
      }
      for (const note of recentNotes) {
        lines.push(`- ${note.slice(0, PROMPT_TASK_NOTE_CHARS)}`);
      }
      lines.push('');
    }

    // Execution timeline — comments interleaved chronologically
    const MAX_ROUNDS_TO_SHOW = PROMPT_EXECUTION_ROUNDS_MAX;
    const roundsSorted = [...seenRounds].sort((a, b) => a - b);
    const roundsToShow = roundsSorted.length > MAX_ROUNDS_TO_SHOW
      ? roundsSorted.slice(-MAX_ROUNDS_TO_SHOW) : roundsSorted;
    const showFromRound = roundsToShow.length > 0 ? roundsToShow[0]! : 1;

    if (totalRounds > 1 && roundsToShow.length < roundsSorted.length) {
      lines.push(`_(showing last ${roundsToShow.length} of ${totalRounds} execution rounds)_`);
      lines.push('');
    }

    let currentRound = 0;
    let inRound = false;

    for (const item of timeline) {
      // Comments are always shown inline at their chronological position
      if (item.kind === 'comment') {
        const c = item.entry as TaskCommentRow;
        const time = c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt);
        // Only show comments from the rounds we're displaying (or after them)
        if (currentRound >= showFromRound || !inRound) {
          lines.push(`💬 **${c.authorName}** (${time}): ${c.content}`);
          const attachments = (Array.isArray(c.attachments) ? c.attachments : []) as Array<{ type?: string; name?: string; url?: string }>;
          for (const att of attachments) {
            if (att.type === 'image') lines.push(`  [Image: ${att.name ?? 'attachment'}]`);
          }
          lines.push('');
        }
        continue;
      }

      const entry = item.entry as TaskLogRow;
      const entryRound = (entry as any).executionRound ?? 1;

      // Round boundary detection
      if (entry.type === 'status' && (entry.content === 'started' || entry.content === 'resumed')) {
        if (entryRound !== currentRound) {
          if (inRound) lines.push('');
          currentRound = entryRound;
          if (currentRound >= showFromRound) {
            const entryTime = entry.createdAt instanceof Date
              ? entry.createdAt : new Date(entry.createdAt as any);
            const timeStr = formatLocalTimestamp(entryTime);
            if (totalRounds > 1) {
              lines.push(`### Execution Round #${currentRound} (started ${timeStr})`);
            } else {
              lines.push(`### Execution Details (started ${timeStr})`);
            }
          }
        }
        inRound = true;
        if (currentRound >= showFromRound && entry.content === 'resumed') {
          lines.push('[resumed after transient error]');
        }
        continue;
      }

      // Skip entries from older rounds we're not showing
      if (currentRound < showFromRound) continue;

      if (entry.type === 'status') {
        const statusTime = entry.createdAt instanceof Date
          ? entry.createdAt : new Date(entry.createdAt as any);
        const statusTimeStr = formatLocalTimestamp(statusTime);
        if (entry.content === 'execution_finished' || entry.content === 'completed') {
          lines.push(`[execution finished at ${statusTimeStr}]`);
        } else if (entry.content === 'failed' || entry.content === 'cancelled') {
          lines.push(`[${entry.content} at ${statusTimeStr}]`);
        }
        lines.push('');
        continue;
      }

      if (entry.type === 'text') {
        const text = entry.content.length > PROMPT_LOG_ENTRY_CHARS ? entry.content.slice(0, PROMPT_LOG_ENTRY_CHARS) + '…' : entry.content;
        lines.push(text);
        lines.push('');
      } else if (entry.type === 'tool_start') {
        const meta = entry.metadata as Record<string, unknown> | null;
        const args = meta?.arguments as Record<string, unknown> | undefined;
        const argStr = args ? ` (${JSON.stringify(args)})` : '';
        lines.push(`→ Calling: ${entry.content}${argStr}`);
      } else if (entry.type === 'tool_end') {
        const meta = entry.metadata as Record<string, unknown> | null;
        const ok = meta?.success !== false;
        const result = meta?.result ? ` → ${String(meta.result)}` : '';
        lines.push(`  ${ok ? '✓' : '✗'} ${entry.content}${result}`);
      } else if (entry.type === 'error') {
        lines.push(`[ERROR] ${entry.content}`);
        lines.push('');
      }
    }

    // File access summary
    if (filesRead.size > 0 || filesWritten.size > 0) {
      lines.push('### Files Already Accessed');
      if (filesRead.size > 0) {
        lines.push('**Files already read (do NOT re-read these):**');
        for (const f of filesRead) lines.push(`- ${f}`);
        lines.push('');
      }
      if (filesWritten.size > 0) {
        lines.push('**Files already written/created:**');
        for (const f of filesWritten) lines.push(`- ${f}`);
        lines.push('');
      }
    }

    // Error guidance
    const recentErrors = collectedErrors.slice(-PROMPT_RECENT_ERRORS_MAX);
    if (recentErrors.length > 0) {
      const guidance = TaskService.analyzeErrorPatterns(recentErrors);
      if (guidance.length > 0) {
        lines.push('### ⚠ Error Guidance — MUST READ');
        lines.push('Based on the errors shown above, you MUST use a different approach to avoid these failures.');
        lines.push('');
        lines.push('**Specific guidance:**');
        for (const g of guidance) lines.push(`- ${g}`);
        lines.push('');
      }
    }

    lines.push('---');
    lines.push('');
    return lines.join('\n');
  }

  /**
   * Start executing a task with its assigned agent — fire-and-forget.
   * Returns immediately; execution runs concurrently via async.
   * @param _retryAttempt - internal retry counter, do not pass from outside
   */
  /**
   * 恢复「丢失执行」的任务。
   *
   * 当 mailbox 中的任务执行指令（triggerExecution）在 defer/resurface 后丢失了回调闭包
   * （agent 发出 `agent:incomplete` reason=resurfaced-task-execution-lost-closures），
   * **原始派发的执行 Promise 永不 settle**（resurface 后的 `resolveResponse` 落在新造的
   * 空闭包上）→ 该纪元成为**孤儿**，`.finally()` 不会回来。故本方法同时充当
   * **settle 来源②**（T1 §8.3③ / 卡面 item 5）：
   *
   * 1. 若存在在飞执行登记：先入 deferred queue（`recover` 意图），再按**执行身份 CAS**
   *    settle 该纪元（首次生效、同身份后续 no-op）—— 解除单飞闸的悬挂并由 re-arm
   *    再过同一闸重新派发（带完整闭包）；**绝不在活执行旁另起会话**。
   * 2. 若已无在飞执行（`agent:incomplete` 之前 `.finally()` 已收口 / 从未派发）：
   *    直接以 `recover` 意图派发。
   *
   * ⚠ 不使用缺口 4 的 stale 回收（层级不对：执行层 vs 存储/消费层），也不使用 TTL。
   * ⚠ 安全护栏：仅 settle **与本任务当前执行轮次一致**的在飞纪元，避免误伤陈旧/无关纪元。
   *
   * 防重入：任务离开 in_progress 时直接返回（无派发、无写入）。
   */
  async recoverLostTaskExecution(taskId: string): Promise<void> {
    const current = this.tasks.get(taskId);
    if (!current || current.status !== 'in_progress') return;

    const live = this.getLiveExecution(taskId);
    if (live) {
      if (live.round !== (current.executionRound ?? 1)) {
        // 在飞纪元与任务当前轮次不一致 → 不是「本轮指令丢失」，不宣告 settle（避免误伤）。
        log.warn('Skipping lost-task recovery: live execution round differs from task round', {
          taskId, liveSessionId: live.identity, liveRound: live.round, taskRound: current.executionRound ?? 1,
        });
        return;
      }
      this.addTaskNote(taskId,
        '[System] 检测到任务执行指令丢失（mailbox defer/resurface 导致回调闭包丢失），系统已自动重新调度执行。',
        'system'
      );
      log.warn('Settling orphaned execution (settle source②) then re-dispatching lost task execution', {
        taskId, sessionId: live.identity, round: live.round,
      });
      // 入队 → CAS settle → settle 触发 armDeferredDispatch（re-arm 再过同一单飞闸）。
      this.deferTaskDispatch(taskId, 'recover', { round: live.round }, live);
      this.settleTaskExecution(live, 'recover');
      return;
    }

    this.addTaskNote(taskId,
      '[System] 检测到任务执行指令丢失（mailbox defer/resurface 导致回调闭包丢失），系统已自动重新调度执行。',
      'system'
    );
    log.warn('Re-dispatching lost task execution', { taskId });
    await this.runTask(taskId, 0, undefined, 'recover').catch(err =>
      log.warn('Failed to re-dispatch lost task execution', { taskId, error: String(err) })
    );
  }

  // ─── T2：task 级单飞（派发侧实体独占 · 修订轮 settle 语义）─────────────────

  /**
   * T2：登记一个执行纪元（键 = 执行身份 `task_<taskId>_r<round>`）。
   * settle 由 `settleTaskExecution` 收口；闸判定由 `getLiveExecution` 读取。
   */
  private registerTaskExecution(
    taskId: string, round: number, initiatedBy: TaskDispatchIntent, cancelToken: { cancelled: boolean },
  ): TaskExecutionRecord {
    const record: TaskExecutionRecord = {
      identity: WORK_UNIT_REF.task(taskId, round),
      taskId,
      round,
      startedAt: Date.now(),
      initiatedBy,
      cancelToken,
      settled: false,
    };
    this.taskExecutions.set(record.identity, record);
    this.liveExecutionByTask.set(taskId, record.identity);
    return record;
  }

  /**
   * T2：查询该 task 是否有**在飞（未 settle）**的执行纪元 —— 单飞闸的唯一权威判据。
   *
   * 判据只有 `settled`：**不看** `token.cancelled`（只能表达「已请求取消」）、**不看** TTL
   * （陈旧自愈已移除，孤儿由 settle 来源②兜底）。
   */
  private getLiveExecution(taskId: string): TaskExecutionRecord | undefined {
    const identity = this.liveExecutionByTask.get(taskId);
    if (!identity) return undefined;
    const record = this.taskExecutions.get(identity);
    if (!record || record.settled) {
      // 派生索引与权威登记表不一致 → 自愈（索引可重建）
      this.liveExecutionByTask.delete(taskId);
      return undefined;
    }
    return record;
  }

  /**
   * 记录「本次 agent run 干了没干活」：run 边界（started/resumed）重置台账，
   * 动作类日志累加计数；纯 `status` / `text` 不计（缺叙事不是进度，工具动作才是）。
   * round 变化即视为新纪元，重置台账。
   */
  private noteRunProgress(taskId: string, round: number, entry: { type: string; content: string }): void {
    if (entry.type === 'status') {
      if (entry.content === 'started' || entry.content === 'resumed') {
        this.taskRunProgress.set(taskId, { round, actions: 0, submitAttempted: false });
      }
      return;
    }
    if (entry.type === 'text') return;
    const run = this.taskRunProgress.get(taskId);
    if (!run || run.round !== round) {
      this.taskRunProgress.set(taskId, { round, actions: 1, submitAttempted: false });
      return;
    }
    run.actions += 1;
  }

  /**
   * 「这个 run 尝试过收尾」的证据：提审被**前置条件闸门**拒绝（如还有 pending 子任务）。
   * 闸门拒绝不是「忘了提审」——它是可修复的，不得消耗 no-submit 预算。
   */
  private markSubmitAttempted(taskId: string): void {
    const run = this.taskRunProgress.get(taskId);
    if (run) run.submitAttempted = true;
  }

  private takeRunProgress(taskId: string): { round: number; actions: number; submitAttempted: boolean } | undefined {
    const run = this.taskRunProgress.get(taskId);
    this.taskRunProgress.delete(taskId);
    return run;
  }

  /**
   * T2：**settle CAS** —— 执行纪元到达终态的唯一入口（双源统一）。
   *
   * - 来源①：`runTask` / `runTaskFresh` 的 `.finally()`（执行**实际收口**处，含 abort；
   *   调用点位于 token 身份判据**之外**——挂在 token 判据上会因 `cleanupOnLeaveStatus`
   *   先删 token 而恒不触发 → deferred queue 永不 drain = 更隐蔽的静默丢工作）；
   * - 来源②：`recoverLostTaskExecution`（孤儿执行，`.finally()` 永不回来）。
   *
   * CAS 语义：**首次信号生效，同身份后续信号一律 no-op**（依据是记录对象引用，
   * 即使登记表条目已被移除也不会误触发）。漏触发 = 永久悬挂；重叠触发 = 双次重派发
   * = 新的第二写入方。
   *
   * @returns 本次调用是否**首次**完成 settle
   */
  private settleTaskExecution(record: TaskExecutionRecord, source: 'finally' | 'recover'): boolean {
    if (record.settled) return false;
    record.settled = true;
    record.settledAt = Date.now();
    record.settleSource = source;
    if (this.taskExecutions.get(record.identity) === record) this.taskExecutions.delete(record.identity);
    if (this.liveExecutionByTask.get(record.taskId) === record.identity) {
      this.liveExecutionByTask.delete(record.taskId);
    }
    this.emitExecutionSettled(record, source);
    // settle 后 drain deferred queue（re-arm 触发的重派发必须再过同一单飞闸）。
    this.armDeferredDispatch(record.taskId);
    return true;
  }

  /**
   * T2：settle 事件（可观测留痕）。
   * 观测口径：`task-service.ts` 内 settle CAS 事件，**每个执行纪元恰一次**
   * （不取自 `attention.ts`，不以「token 被删」当 settle）。
   */
  private emitExecutionSettled(record: TaskExecutionRecord, source: 'finally' | 'recover'): void {
    const payload = {
      taskId: record.taskId,
      sessionId: record.identity,
      round: record.round,
      source,
      settledAt: record.settledAt,
      hasDeferred: this.deferredDispatches.has(record.taskId),
    };
    log.info('Task execution settled (CAS)', { event: 'task.execution_settled', ...payload });
    this.ws?.broadcast({
      type: 'task:execution:settled',
      payload,
      timestamp: new Date(record.settledAt ?? Date.now()).toISOString(),
    });
  }

  /**
   * T2：合法重派发**延后重放** —— 入 deferred queue（N→1 coalesce，latest-wins）。
   *
   * 硬约束（卡面 item 2）：合法 fire-once 重派发在旧执行 drain 期**不得被拦**
   * （拦 = 静默丢工作）→ 挂起，待旧执行**实际 settle** 后由 `armDeferredDispatch` 取出。
   */
  private deferTaskDispatch(
    taskId: string,
    intent: TaskDispatchIntent,
    opts: { fresh?: boolean; round?: number; retryAttempt?: number; retryReason?: TaskRetryReason },
    live: TaskExecutionRecord,
  ): void {
    const now = Date.now();
    const existing = this.deferredDispatches.get(taskId);
    if (existing) {
      // coalesce = run-once（N→1）：latest-wins 覆盖请求方上下文，执行数有界且 ≥1。
      existing.intent = intent;
      existing.fresh = opts.fresh ?? false;
      existing.round = opts.round ?? existing.round;
      existing.retryAttempt = opts.retryAttempt ?? 0;
      existing.retryReason = opts.retryReason;
      existing.requestedBy = intent;
      existing.lastRequestedAt = now;
      existing.coalescedCount += 1;
      const payload = {
        taskId,
        intent,
        coalescedCount: existing.coalescedCount,
        pendingRound: existing.round,
        existingSessionId: live.identity,
      };
      log.info('Task dispatch deferred — coalesced into existing pending (N→1)', {
        event: 'task.dispatch_deferred_coalesced', ...payload,
      });
      this.ws?.broadcast({ type: 'task:dispatch:deferred-coalesced', payload, timestamp: new Date(now).toISOString() });
      return;
    }

    const entry: DeferredDispatch = {
      taskId,
      intent,
      fresh: opts.fresh ?? false,
      round: opts.round ?? live.round,
      retryAttempt: opts.retryAttempt ?? 0,
      retryReason: opts.retryReason,
      requestedBy: intent,
      firstRequestedAt: now,
      lastRequestedAt: now,
      coalescedCount: 1,
    };
    this.deferredDispatches.set(taskId, entry);
    const payload = {
      taskId,
      intent,
      pendingRound: entry.round,
      existingSessionId: live.identity,
      existingStartedAt: live.startedAt,
      existingInitiatedBy: live.initiatedBy,
    };
    log.info('Task dispatch deferred — will replay after the live execution actually settles', {
      event: 'task.dispatch_deferred', ...payload,
    });
    this.ws?.broadcast({ type: 'task:dispatch:deferred', payload, timestamp: new Date(now).toISOString() });
  }

  /**
   * T2：settle 后 **re-arm** —— 取出 deferred queue 的一次重派发并**再过同一单飞闸**。
   *
   * 硬约束（卡面 item 2）：re-arm 触发的重派发必须再过同一闸，否则 re-arm 自身即第二写入方。
   * 故这里只是「重新发起一次普通派发」：若此刻又有新的在飞纪元（例如刚被重试启动），
   * 闸会把本次请求重新 defer 回队列（coalesce），不会溢出为并发执行。
   */
  private armDeferredDispatch(taskId: string): void {
    const pending = this.deferredDispatches.get(taskId);
    if (!pending) return;
    this.deferredDispatches.delete(taskId);
    const payload = {
      taskId,
      intent: pending.intent,
      pendingRound: pending.round,
      coalescedCount: pending.coalescedCount,
      waitedMs: Date.now() - pending.firstRequestedAt,
      requestedBy: pending.requestedBy,
    };
    log.info('Deferred task dispatch re-armed after settle', { event: 'task.dispatch_rearmed', ...payload });
    this.ws?.broadcast({ type: 'task:dispatch:rearmed', payload, timestamp: new Date().toISOString() });
    // setImmediate：脱离 settle 调用栈，避免与 settle 同步路径重入；随后再过同一单飞闸。
    setImmediate(() => {
      const run = pending.fresh
        ? this.runTaskFresh(taskId, 'retry-fresh')
        : this.runTask(taskId, pending.retryAttempt, pending.retryReason, pending.intent);
      run.catch(err =>
        log.warn('Re-armed task dispatch failed', { taskId, intent: pending.intent, error: String(err) })
      );
    });
  }

  /** T2：非调度意图（`dispatch`）在飞期内被拦截时留痕（结构化日志 + WS 广播：谁/何时/原会话）。 */
  private logDuplicateDispatchRejected(
    taskId: string,
    agentId: string | undefined,
    live: TaskExecutionRecord,
    requester: string,
  ): void {
    log.warn('Duplicate task dispatch rejected — task already has a live execution', {
      event: 'task.dispatch_rejected_duplicate',
      taskId,
      agentId,
      existingSessionId: live.identity,
      existingStartedAt: live.startedAt,
      existingInitiatedBy: live.initiatedBy,
      requester,
    });
    this.ws?.broadcast({
      type: 'task:dispatch:duplicate-rejected',
      payload: {
        taskId,
        agentId,
        existingSessionId: live.identity,
        existingStartedAt: live.startedAt,
        existingInitiatedBy: live.initiatedBy,
        requester,
      },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * @param intent 派发意图（T1 §8.4 路径归属表）。默认 `dispatch`（非调度意图）：
   *   任务已在跑即已满足本次意图 → **拒绝**并留痕；调度意图（auto-start/preempted/
   *   retry/no_submit/resume/recover/retry-fresh）在旧执行 drain 期**延后重放**。
   */
  async runTask(
    taskId: string,
    _retryAttempt = 0,
    _retryReason?: TaskRetryReason,
    intent: TaskDispatchIntent = 'dispatch',
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.assignedAgentId) throw new Error(`Task ${taskId} has no assigned agent`);
    if (!this.agentManager) throw new Error('AgentManager not set');

    // Precondition: all callers (auto-start, preempt re-queue, retry,
    // resumeInProgressTasks) guarantee the task is already in_progress.
    // A stale setImmediate/setTimeout callback may arrive after the task
    // has moved on (e.g. to review) — silently skip.
    if (task.status !== 'in_progress') {
      log.warn('runTask called but task not in in_progress state, skipping', {
        taskId, currentStatus: task.status,
      });
      return;
    }

    // ── T2 派发侧实体独占（单飞 · 修订轮 settle 语义）─────────────────────────
    // 唯一判据 = 在飞登记表「存在且未 settle」的执行纪元（`!token.cancelled` + TTL 已作废，
    // 见 taskCancelTokens 注释）。同一 task 任一时刻仅一个执行纪元，避免两个会话并发写同一
    // worktree（现场缺陷）。被拦时的语义按派发意图分流（T1 §8.4 路径归属表）：
    //   · 非调度意图 `dispatch` → 拒绝（第一条在跑，无工作丢失）+ 留痕；
    //   · 调度意图 → **延后重放**（拒绝 = 静默丢工作），待旧执行**实际 settle**后 re-arm。
    const liveOwner = this.getLiveExecution(taskId);
    if (liveOwner) {
      if (DEFERRABLE_DISPATCH_INTENTS.has(intent)) {
        this.deferTaskDispatch(taskId, intent, {
          round: task.executionRound ?? 1,
          retryAttempt: _retryAttempt,
          retryReason: _retryReason,
        }, liveOwner);
        return;
      }
      this.logDuplicateDispatchRejected(taskId, task.assignedAgentId, liveOwner, intent);
      return;
    }

    // Clean up any stale submitted-for-review flag from a previous execution round.
    // This is safe because a new execution is starting — any prior submission is
    // irrelevant; the agent must call submitForReview again in this new round.
    this.tasksSubmittedForReview.delete(taskId);

    // A *fresh* dispatch (not an internal retry) starts with a clean no-submit
    // budget: the human/reviewer/platform deliberately asked for another round.
    // Internal retries keep the accumulated strikes (`_retryAttempt > 0`).
    if (_retryAttempt === 0) {
      this.taskNoSubmitStrikes.delete(taskId);
    }

    const agent = this.agentManager.getAgent(task.assignedAgentId);

    // Cancel any currently running execution for this task before starting a new one
    //（仅在闸放行、即无在飞纪元时才可能走到这里；此处为取消信号通道的兜底清理）
    const existing = this.taskCancelTokens.get(taskId);
    // 被新的执行轮次取代 —— 旧纪元作废，不是"外部取消"，不得产生用户可见注记。
    if (existing) cancelExecutionToken(existing, 'superseded');

    const cancelToken = { cancelled: false };
    this.taskCancelTokens.set(taskId, cancelToken);
    // T2：登记在飞执行纪元（**键 = 执行身份** `task_<taskId>_r<round>`）。
    // 此后同一 task 的重复派发由 getLiveExecution 判定（拒绝 / 延后重放）。
    const executionRecord = this.registerTaskExecution(
      taskId, task.executionRound ?? 1, intent, cancelToken,
    );

    // Load previous execution history + comments so the agent can resume
    let prevContext = '';
    let prevComments: TaskCommentRow[] = [];
    if (this.taskLogRepo) {
      try {
        const prevLogs = await this.taskLogRepo.getByTask(taskId);
        if (this.taskCommentRepo) {
          try { prevComments = await this.taskCommentRepo.getByTask(taskId); } catch { /* ignore */ }
        }
        prevContext = this.formatPreviousExecutionContext(prevLogs, prevComments, task);
      } catch (err) {
        log.warn('Failed to load previous task logs for context', { taskId, error: String(err) });
      }
    }

    // Build dependency context: include notes/deliverables from tasks this one depends on
    let dependencyContext = '';
    if (task.blockedBy?.length) {
      const depSections: string[] = [];
      for (const depId of task.blockedBy) {
        const depTask = this.tasks.get(depId);
        if (!depTask) continue;
        const lines: string[] = [`### Dependency: ${depTask.title} (ID: ${depId}, status: ${depTask.status})`];
        if (depTask.description) {
          lines.push(`**Description:** ${depTask.description.slice(0, PROMPT_DEP_DESC_CHARS)}`);
        }
        if (depTask.notes?.length) {
          lines.push('**Notes (most recent first):**');
          for (const note of depTask.notes.slice(-PROMPT_DEP_NOTES_MAX).reverse()) {
            lines.push(`- ${note.slice(0, PROMPT_DEP_NOTE_CHARS)}`);
          }
        }
        if (depTask.completionSummary) {
          lines.push(`**Completion Summary:** ${depTask.completionSummary}`);
        }
        if (depTask.deliverables?.length) {
          const files = depTask.deliverables.filter(d => d.type !== 'branch' && d.reference);
          if (files.length > 0) {
            lines.push('**Deliverables (review these for background context):**');
            for (const d of files) {
              const refInfo = d.type === 'file' ? ` — File: \`${d.reference}\` (use \`file_read\` to inspect)` :
                              d.reference ? ` — ref: \`${d.reference}\`` : '';
              lines.push(`- ${d.summary ?? '(no summary)'}${refInfo}`);
            }
          }
        }
        depSections.push(lines.join('\n'));
      }
      if (depSections.length > 0) {
        dependencyContext = [
          '## ⚠ Dependency Tasks — READ THESE FIRST',
          '',
          '**This task depends on the output of the following tasks.** Before you begin any work:',
          '1. Read through each dependency task\'s notes and deliverables below carefully.',
          '2. If deliverables include file paths, use `file_read` to review their full content — these artifacts provide essential background knowledge and context for your current task.',
          '3. Use `task_get` with each dependency task ID to check for any additional details or recent updates not shown here.',
          '4. Only after you have reviewed all dependency outputs should you start working on your own task.',
          '',
          ...depSections,
          '',
          '---',
          '',
        ].join('\n');
      }
    }

    // Build goal ancestry context: show the requirement and project that spawned this task
    let goalContext = '';
    if (task.requirementId && this.requirementService) {
      const req = this.requirementService.getRequirement(task.requirementId);
      if (req) {
        const goalLines: string[] = ['## Goal Context'];
        if (task.projectId && this.projectService) {
          const project = this.projectService.getProject(task.projectId);
          if (project) {
            goalLines.push(`**Project:** ${project.name} — ${project.description.slice(0, PROMPT_PROJECT_DESC_CHARS)}`);
          }
        }
        goalLines.push(`**Requirement:** ${req.title}`);
        if (req.description) {
          goalLines.push(`**Requirement Description:** ${req.description.slice(0, PROMPT_REQUIREMENT_DESC_CHARS)}`);
        }
        goalLines.push('');
        goalLines.push('Keep this goal context in mind. Your task should directly advance this requirement.');
        goalLines.push('', '---', '');
        goalContext = goalLines.join('\n');
      }
    }

    // Include task notes even when there's no previous execution context
    let notesSection = '';
    if (!prevContext && task.notes?.length) {
      const recentNotes = task.notes.slice(-PROMPT_TASK_NOTES_MAX);
      const noteLines: string[] = ['## Task Notes'];
      if (task.notes.length > PROMPT_TASK_NOTES_MAX) {
        noteLines.push(`_(showing most recent ${PROMPT_TASK_NOTES_MAX} of ${task.notes.length} notes)_`);
      }
      noteLines.push(...recentNotes.map(n => `- ${n.slice(0, PROMPT_TASK_NOTE_CHARS)}`), '', '---', '');
      notesSection = noteLines.join('\n');
    }

    // For first-run scheduled tasks (no prevContext), include schedule awareness
    let scheduleSection = '';
    if (!prevContext && task.taskType === 'scheduled' && task.scheduleConfig) {
      const config = task.scheduleConfig;
      const schedLines: string[] = [
        '## Scheduled Task Info',
        '',
        `**Current time:** ${formatLocalTimestamp(new Date())}`,
        `**Execution round:** #${task.executionRound ?? 1}`,
      ];
      if (config.every) schedLines.push(`**Schedule:** Every ${config.every}`);
      else if (config.cron) schedLines.push(`**Schedule:** Cron \`${config.cron}\``);
      if (config.timezone) schedLines.push(`**Timezone:** ${config.timezone}`);
      schedLines.push(`**Run #:** ${config.currentRuns ?? 1}`);
      schedLines.push('', 'This task runs on a recurring schedule. Produce fresh, up-to-date results for each run.', '', '---', '');
      scheduleSection = schedLines.join('\n');
    }

    // Add explicit retry notice so agent knows to continue, not restart
    let retryNotice = '';
    if (_retryAttempt > 0 && prevContext) {
      if (_retryReason === 'continue') {
        // 上一段 run 有产出、但没有提交 —— 这是**继续**，不是重试、更不是忘记。
        // 旧实现把这种情况也写成「YOU FORGOT TO CALL task_submit_review」并附上
        // 「strikes 2/8」，模型于是花费回合去焦虑预算（T8 日志：“I'm at 2/8 strikes.
        // I haven't implemented anything yet.”），干活的带宽被平台自造的噪声吃掉。
        retryNotice = [
          '## CONTINUE — YOU HAVE NOT SUBMITTED YET',
          '',
          `**Current time:** ${formatLocalTimestamp(new Date())}`,
          `**Continuation:** ${_retryAttempt + 1}`,
          '',
          'Your previous run ended without calling `task_submit_review`, but that run did work.',
          'This is a **continuation**, not a restart, and it did NOT consume a submit strike.',
          'The task is still in_progress. Finish the remaining work, then call `task_submit_review` as your last step.',
          '',
          'Do NOT redo completed work.',
          '',
          '---',
          '',
        ].join('\n');
      } else if (_retryReason === 'no_submit') {
        // 这次重启的原因是「上一轮正常收尾但没提交」——提示词必须**精确**说这件事，
        // 并且把「为什么提交会被拒」提前讲清楚（例如还有 pending 子任务），
        // 否则模型会把「提交被拒」误读为「活还没干完」，继续埋头执行。
        const noSubmitStrikes = this.taskNoSubmitStrikes.get(taskId) ?? 0;
        const pendingSubs = (task.subtasks ?? []).filter(s => s.status === 'pending');
        retryNotice = [
          '## ⚠ CRITICAL — YOU FORGOT TO CALL `task_submit_review`',
          '',
          `**Current time:** ${formatLocalTimestamp(new Date())}`,
          `**Retry attempt:** ${_retryAttempt + 1}`,
          `**No-submit strikes:** ${noSubmitStrikes}/${TaskService.MAX_IN_PROGRESS_RETRIES}`,
          '',
          'Your previous execution finished WITHOUT calling `task_submit_review`. This is MANDATORY to complete a task.',
          'The task is still in_progress and will NOT enter review until you call `task_submit_review`.',
          ...(pendingSubs.length > 0
            ? [
                '',
                `**REJECTION RISK — ${pendingSubs.length} subtask(s) are still pending; submit will be rejected until each is completed or cancelled:**`,
                ...pendingSubs.map(s => `- ${s.id} — ${s.title}`),
              ]
            : []),
          '',
          '**ACTION REQUIRED — Call `task_submit_review` NOW with:**',
          '- `summary`: A concise description of what you accomplished',
          '- `deliverables`: The human-facing deliverables (reports/docs/products/data — usually 1–3). Do NOT list each code/config file separately; put code file paths inside one markdown deliverable doc instead',
          '',
          'If you were unable to complete the task, call `task_update` with status "blocked" or "failed" and a note explaining why.',
          '',
          'Review the execution details below for context on what you already did, then IMMEDIATELY call `task_submit_review`.',
          'Do NOT redo any work — just submit.',
          '',
          '---',
          '',
        ].join('\n');
      } else {
        retryNotice = [
          '## ⚠ RETRY — CONTINUE FROM WHERE YOU LEFT OFF',
          '',
          `**Current time:** ${formatLocalTimestamp(new Date())}`,
          `**Retry attempt:** ${_retryAttempt + 1}`,
          '',
          'Your previous attempt was interrupted by a transient error (network issue, timeout, etc.).',
          '**You MUST NOT start over.** Review the execution details below and continue from where you stopped.',
          '- Do NOT re-read files you already read in the previous attempt',
          '- Do NOT redo work that was already completed',
          '- Pick up exactly where the previous attempt was interrupted',
          '',
          '---',
          '',
        ].join('\n');
      }
    }

    // Include existing subtasks so the agent knows what was already decomposed
    let subtaskSection = '';
    if (task.subtasks.length > 0) {
      const done = task.subtasks.filter(s => s.status === 'completed').length;
      const subLines: string[] = [
        '## Subtasks',
        `Progress: ${done}/${task.subtasks.length} completed`,
        '',
      ];
      for (const sub of task.subtasks) {
        const check = sub.status === 'completed' ? '✓' : sub.status === 'cancelled' ? '✗' : '☐';
        subLines.push(`- ${check} **${sub.title}** (subtask_id: \`${sub.id}\`, status: ${sub.status})`);
      }
      subLines.push('', 'Use `subtask_complete` with `task_id` + `subtask_id` to mark pending subtasks done. Do NOT use `task_update` for subtasks.', '', '---', '');
      subtaskSection = subLines.join('\n');
    }

    const taskDescription = prevContext
      ? `${retryNotice}${prevContext}${goalContext}${dependencyContext}${subtaskSection}${task.title}\n\n${task.description}`
      : `${scheduleSection}${notesSection}${goalContext}${dependencyContext}${subtaskSection}${task.title}\n\n${task.description}`;

    // Pass project context so the agent knows which repos exist and can
    // create worktrees in its own workspace (workspace/worktrees/task-<id>/<repo>/).
    let taskProjectContext: TaskProjectContext | undefined;
    if (task.projectId) {
      const project = this.projectService?.getProject(task.projectId);
      const repos = project?.repositories?.filter(r => r.localPath) ?? [];
      if (repos.length > 0 && project) {
        taskProjectContext = {
          project: {
            id: project.id,
            name: project.name,
            description: project.description,
            status: project.status,
          },
          repositories: repos.map(r => ({
            localPath: r.localPath,
            ...(r.defaultBranch ? { defaultBranch: r.defaultBranch } : {}),
            role: r.role,
          })),
        };
      }
    }

    const agentId = task.assignedAgentId;
    const taskLogRepo = this.taskLogRepo;
    const ws = this.ws;
    // 定义性缺省（从未执行过 = 第 1 轮）：`task.executionRound` 是库里的 SSOT，
    // **只有派发侧**（本处，即构造 task_execution mailbox item 的地方）可以补这个缺省。
    // core 侧与其它消费者不设默认：看不到权威轮次时不得代替它表态。
    const executionRound = task.executionRound ?? 1;
    const isRetry = _retryAttempt > 0;

    // Ensure the task row exists in DB before writing any child rows (task_logs).
    // createTask() fire-and-forgets the DB insert which can silently fail (e.g. FK
    // on assignedAgentId), leaving logs unable to reference the task.
    if (this.taskRepo) {
      try {
        await this.taskRepo.ensureExists({
          id: task.id,
          orgId: task.orgId,
          title: task.title,
          description: task.description,
          priority: task.priority,
          status: task.status,
          assignedAgentId: task.assignedAgentId,
          reviewerId: task.reviewerId,
          executionRound: task.executionRound,
          requirementId: task.requirementId,
          projectId: task.projectId,
          createdBy: task.createdBy,
          blockedBy: task.blockedBy,
          dueAt: task.dueAt ? new Date(task.dueAt) : undefined,
          taskType: task.taskType,
          scheduleConfig: task.scheduleConfig as Record<string, unknown> | undefined,
          subtasks: task.subtasks,
        });
      } catch (err) {
        log.warn('Failed to ensure task exists in DB before execution', { taskId, error: String(err) });
      }
    }

    // Continuous seq: load max seq from existing logs to avoid collisions across retries
    let seq = 0;
    if (this.executionStreamRepo) {
      try {
        const maxSeq = (this.executionStreamRepo as any).getMaxSeq('task', taskId);
        if (typeof maxSeq === 'number' && maxSeq >= 0) seq = maxSeq + 1;
      } catch { /* fall through */ }
    }
    if (seq === 0 && taskLogRepo) {
      try {
        const maxSeq = await taskLogRepo.getMaxSeq(taskId);
        seq = maxSeq + 1;
      } catch { /* start from 0 on error */ }
    }

    // On retry, the agent session already has the full taskPrompt (which includes
    // prevContext with comments). Only a short "continue" message is appended, so
    // NEW comments posted between attempts would be missed. Inject them here.
    // On fresh execution, comments are already in prevContext — skip to avoid duplication.
    if (isRetry && prevComments.length > 0) {
      const humanComments = prevComments.filter(c =>
        c.authorType === 'human' || c.authorType === 'owner'
      );
      if (humanComments.length > 0) {
        // 会话 id 就是执行身份，只有一个建造者。
        const sessionId = WORK_UNIT_REF.task(taskId, executionRound);
        const recentFeedback = humanComments.slice(-PROMPT_HUMAN_COMMENTS_MAX);
        const feedbackLines = recentFeedback.map(c => {
          const ts = c.createdAt instanceof Date
            ? c.createdAt.toISOString().slice(0, 19).replace('T', ' ')
            : String(c.createdAt);
          return `**${c.authorName}** (${ts}):\n${c.content}`;
        });
        agent.injectUserMessage(sessionId, [
          '⚠ **USER FEEDBACK — YOU MUST ADDRESS THIS BEFORE CONTINUING:**',
          '',
          ...feedbackLines,
          '',
          'Read the feedback above carefully. Adjust your approach and work based on this feedback.',
        ].join('\n'), taskId);
      }
    }

    // C10-0B §3.1：身份在**入队前**确定（先建实体、再建引用）。
    // 与 A2A 投递同一个纪律（agent-delivery.ts）：顺序反过来就只能“先入队、
    // 事后补 DB 列”，而补写不碰内存 —— 台账（读内存）与库分成两套真相。
    const executionWorkUnitRef = this.ensureExecutionEpoch(taskId, executionRound);

    // Fire and forget — routed through agent mailbox for single-threaded attention
    void agent
      .sendTaskExecution(
        taskId,
        taskDescription,
        async entry => {
          // On retry, rewrite 'started' to 'resumed' so UI doesn't create new round
          if (isRetry && entry.type === 'status' && entry.content === 'started') {
            entry = { ...entry, content: 'resumed' };
          }
          // Broadcast real-time delta via WS (not persisted)
          if (!entry.persist) {
            const ts = new Date().toISOString();
            ws?.broadcast({
              type: 'execution:log:delta',
              payload: { sourceType: 'task', sourceId: taskId, agentId, text: entry.content },
              timestamp: ts,
            });
            ws?.broadcast({
              type: 'task:log:delta',
              payload: { taskId, agentId, text: entry.content },
              timestamp: ts,
            });
            return;
          }

          // Persist structured log entries to DB
          const currentSeq = seq++;
          const createdAt = new Date().toISOString();
          const logEntry = {
            taskId,
            agentId,
            seq: currentSeq,
            type: entry.type as TaskLogType,
            content: entry.content,
            metadata: entry.metadata,
            executionRound,
          };

          let savedId: string | undefined;
          if (taskLogRepo) {
            try {
              const row = await taskLogRepo.append({ ...logEntry, workUnitRef: WORK_UNIT_REF.task(taskId, executionRound) });
              savedId = row.id;
            } catch (err) {
              log.warn('Failed to persist task log', { taskId, error: String(err) });
            }
          }
          if (this.executionStreamRepo) {
            try {
              this.executionStreamRepo.append({ sourceType: 'task', sourceId: taskId, agentId, seq: currentSeq, type: entry.type, content: entry.content, metadata: entry.metadata, executionRound, workUnitRef: WORK_UNIT_REF.task(taskId, executionRound) });
            } catch (err) {
              log.warn('Failed to persist execution stream log', { taskId, error: String(err) });
            }
          }

          // Broadcast unified execution:log event
          ws?.broadcast({
            type: 'execution:log',
            payload: {
              id: savedId, sourceType: 'task', sourceId: taskId,
              agentId, seq: currentSeq, type: entry.type,
              content: entry.content, metadata: entry.metadata,
              executionRound, createdAt,
            },
            timestamp: createdAt,
          });
          // Legacy event for backward compat
          ws?.broadcast({
            type: 'task:log',
            payload: {
              taskId, agentId, id: savedId, seq: currentSeq,
              logType: entry.type, content: entry.content,
              metadata: entry.metadata, executionRound, createdAt,
            },
            timestamp: createdAt,
          });

          this.noteRunProgress(taskId, executionRound, entry);

          // Handle task completion/failure from log events
          if (entry.type === 'status') {
            if (entry.content === 'completed' || entry.content === 'execution_finished') {
              const currentTask = this.tasks.get(taskId);
              const alreadyTerminal = currentTask && ['review', 'completed', 'failed', 'cancelled', 'archived', 'blocked'].includes(currentTask.status);
              const didSubmit = this.tasksSubmittedForReview.has(taskId);
              if (didSubmit) {
                this.tasksSubmittedForReview.delete(taskId);
                log.info('Task execution finished after submitForReview — skipping no-submit retry (reviewer may have transitioned status back)', { taskId });
              }
              // If execution finished but agent didn't submit, auto-retry so the agent
              // gets another chance to call task_submit_review.
              //
              // ── 重试调度归属表（「要不要立刻重试」只有一个写者 = TaskService）──────
              // 一个 run 结束到下一个 run 开始，只有下面 3 条路径可能参与重派：
              //
              //  ① no-submit 续派 / 退避定时器（本函数下方的 setTimeout）
              //       · 有产出 run → RETRY_DELAYS_MS[0]；零产出 run → strike 预算档位
              //       · **唯一的「决定重试」写者**：delay 到点前不会起下一个 run
              //  ② attention「Abnormal completion → requeue mailbox item」
              //       · 已收口（tsk_133c17e14181541c0898fc98）：任务执行项
              //         （intent=trigger_execution）的空 reply 是契约、不是异常 ——
              //         detectAbnormalCompletion 对它返回 undefined（core attention.ts），
              //         item 直接 completed，不再被重排
              //       · 旧实现 = 第二调度器：~50ms 同一条 item 立刻重跑，退避形同虚设
              //  ③ settle CAS → armDeferredDispatch（deferred queue 重放）
              //       · 只重放「已经到点、但撞上在飞执行被单飞闸拦下」的那一次派发；
              //         它不新造重试决定，重放时刻晚于该次派发被请求的时刻
              //       · 单飞闸（runTask 开头 getLiveExecution）保证在飞期间不并发第二个会话
              //
              // 判据：8 个 no-submit strikes 必须被 RETRY_DELAYS_MS 的退避拉开
              // （事故：旧实现 8 strikes 全落在 2.5 分钟内）。
              // Skip retry if submitForReview was actually called (task may be back in
              // in_progress due to a fast reviewer calling requestRevision) or if the
              // task is in a terminal/blocked state.
              // 预算只由「零产出的 run」消耗：`execution_finished` 是**一个 agent run** 的结束，
              // 不是执行纪元结束。见 taskRunProgress 注释（T8 实证：8 个 run 边界在 6 分钟内
              // 耗尽预算把一个仍在干活的执行判死）。
              const runEndedWithoutSubmit =
                !alreadyTerminal && !didSubmit && !!currentTask && currentTask.status === 'in_progress';
              const run = runEndedWithoutSubmit ? this.takeRunProgress(taskId) : undefined;
              const workedRun = !!run && (run.actions > 0 || run.submitAttempted);
              if (runEndedWithoutSubmit && workedRun) {
                const nextAttempt = _retryAttempt + 1;
                // 有产出的 run = 在推进，不是「失败一次」：不扣预算、不发「你忘了提审」的告警，
                // 直接续派发。连续空转计数清零（它数的是**连续**零产出）。
                this.taskNoSubmitStrikes.delete(taskId);
                const delayMs = withJitter(TaskService.RETRY_DELAYS_MS[0] ?? 30_000);
                const what = run.submitAttempted
                  ? 'a submit attempt (rejected by a precondition)'
                  : `${run.actions} action log entries`;
                log.info('Task run ended without submit but produced work — continuing without consuming the no-submit budget', {
                  taskId, detail: what,
                });
                this.addTaskNote(taskId,
                  `[System] This run ended without \`task_submit_review\` but it did work (${what}). Continuing (attempt ${nextAttempt}) — no strike consumed.`,
                  'system'
                );
                setTimeout(() => {
                  const current = this.tasks.get(taskId);
                  if (!current || current.status !== 'in_progress') return;
                  this.runTask(taskId, nextAttempt, 'continue', 'no_submit').catch((e: unknown) =>
                    log.error('Progress continuation invocation failed', { taskId, error: String(e) })
                  );
                }, delayMs);
              } else if (runEndedWithoutSubmit) {
                const nextAttempt = _retryAttempt + 1;
                // ── no-submit 预算：只数「agent 正常收尾却没提交」这件事 ──
                // 旧实现把这份计数与「provider 瞬时错误 / 执行报错」共用同一个
                // _retryAttempt：一次网络抖动就等于吃掉一次提交机会，8 次之后
                // 任务被判 failed —— 计数器把两种不同事实混成一个度量。
                const budget = nextNoSubmitBudget(
                  this.taskNoSubmitStrikes.get(taskId) ?? 0,
                  TaskService.MAX_IN_PROGRESS_RETRIES,
                );
                const strikes = budget.strikes;
                if (!budget.exhausted) {
                  this.taskNoSubmitStrikes.set(taskId, strikes);
                  const delayMs = withJitter(TaskService.RETRY_DELAYS_MS[Math.min(budget.delayIndex, TaskService.RETRY_DELAYS_MS.length - 1)] ?? 300_000);
                  log.warn(`Task execution finished without task_submit_review — auto-retrying in ${delayMs / 1000}s (attempt ${nextAttempt}, no-submit strike ${strikes}/${TaskService.MAX_IN_PROGRESS_RETRIES})`, { taskId });
                  this.addTaskNote(taskId,
                    `[System] Execution finished but agent did not call task_submit_review. Auto-retrying (attempt ${nextAttempt}, strike ${strikes}/${TaskService.MAX_IN_PROGRESS_RETRIES}).`,
                    'system'
                  );
                  setTimeout(() => {
                    const current = this.tasks.get(taskId);
                    if (!current || current.status !== 'in_progress') return;
                    this.runTask(taskId, nextAttempt, 'no_submit', 'no_submit').catch(e =>
                      log.error('No-submit retry invocation failed', { taskId, error: String(e) })
                    );
                  }, delayMs);
                } else {
                  const pendingSubtasks = (currentTask.subtasks ?? []).filter(s => s.status === 'pending');
                  log.error(`Task execution finished without task_submit_review after ${strikes} no-submit strikes — marking failed`, { taskId });
                  this.addTaskNote(taskId,
                    [
                      `[System] Execution finished without task_submit_review after ${strikes} attempts. Task marked as failed.`,
                      pendingSubtasks.length > 0
                        ? `Pending subtasks (${pendingSubtasks.length}) must be completed or cancelled before any submit can succeed: ${pendingSubtasks.map(s => `${s.id} "${s.title}"`).join(', ')}.`
                        : '',
                      'Workspace changes (commits / files) are preserved, but a retry starts a NEW execution round (`runTaskFresh`) — the previous conversation context is NOT resumed.',
                    ].filter(Boolean).join('\n'),
                    'system'
                  );
                  this.taskRetryErrors.delete(taskId);
                  this.taskNoSubmitStrikes.delete(taskId);
                  this.updateTaskStatus(taskId, 'failed', undefined, false, false, 'system', 'No submit_review after max attempts');
                }
              }
              const agentState = agent.getState();
              ws?.broadcast({
                type: 'agent:update',
                payload: {
                  agentId,
                  status: agentState.status,
                  activeTaskCount: agentState.activeTaskCount,
                },
                timestamp: new Date().toISOString(),
              });
            } else if (entry.content === 'started' || entry.content === 'resumed') {
              const agentState = agent.getState();
              ws?.broadcast({
                type: 'agent:update',
                payload: {
                  agentId,
                  status: agentState.status,
                  activeTaskCount: agentState.activeTaskCount,
                },
                timestamp: new Date().toISOString(),
              });
            } else if (entry.content === 'preempted' || entry.content === 'cancelled') {
              // 被停的**唯一**处置入口：原因只读事件 metadata 的 `stopReason`
              // （agent 从 cancelToken 原样透传，唯一写入者是 cancelExecutionToken），
              // 不从日志文本、也不从任务状态反推。抢占与真外部取消共用同一套
              // 「写什么注记 / 要不要重放」逻辑，杜绝两条内联分支各说各话。
              const stopMeta = (entry.metadata ?? {}) as Record<string, unknown>;
              const isPreempt = entry.content === 'preempted';
              const stopReason = (stopMeta['stopReason'] as ExecutionStopReason | undefined)
                ?? (isPreempt ? 'preempted' : 'unknown');
              this.handleExecutionStopped({
                taskId,
                stopReason,
                detail: isPreempt ? `抢占者 ${String(stopMeta['preemptedBy'] ?? 'unknown')}` : undefined,
                retryDelayMs: PREEMPT_REQUEUE_DELAY_MS,
                replay: () => {
                  // 旧执行可能仍在 drain → 交由单飞闸决定「立即启动 / 延后重放」。
                  // 不再用 `!token.cancelled` 本地判据直接丢弃（旧式丢弃 = 静默丢工作）。
                  this.runTask(taskId, 0, undefined, isPreempt ? 'preempted' : 'recover').catch(err =>
                    log.warn('Failed to re-queue interrupted task', { taskId, stopReason, error: String(err) })
                  );
                },
              });
            }
          } else if (entry.type === 'error') {
            const nextAttempt = _retryAttempt + 1;
            const retryDecision = this.shouldRetryTask(taskId, entry.content, _retryAttempt, cancelToken.cancelled);
            if (retryDecision.shouldRetry) {
              const delayMs = withJitter(TaskService.RETRY_DELAYS_MS[Math.min(_retryAttempt, TaskService.RETRY_DELAYS_MS.length - 1)] ?? 300_000);
              const retryMsg = `Attempt ${nextAttempt} failed. Retrying in ${Math.round(delayMs / 1000)}s… (${retryDecision.reason})`;
              log.warn(retryMsg, { taskId, attempt: nextAttempt, error: entry.content });
              const noticeSeq = seq++;
              const noticeEntry = {
                taskId,
                agentId,
                seq: noticeSeq,
                type: 'error' as TaskLogType,
                content: retryMsg,
                executionRound,
              };
              taskLogRepo?.append(noticeEntry).catch(() => {});
              if (this.executionStreamRepo) {
                try { this.executionStreamRepo.append({ sourceType: 'task', sourceId: taskId, agentId, seq: noticeSeq, type: 'error', content: retryMsg, executionRound, workUnitRef: WORK_UNIT_REF.task(taskId, executionRound) }); } catch { /* best effort */ }
              }
              ws?.broadcast({
                type: 'task:log',
                payload: {
                  taskId,
                  agentId,
                  logType: 'error',
                  content: retryMsg,
                  executionRound,
                  createdAt: new Date().toISOString(),
                },
                timestamp: new Date().toISOString(),
              });
              setTimeout(() => {
                const current = this.tasks.get(taskId);
                if (!current || current.status !== 'in_progress') return;
                // 调度意图 retry：旧执行 drain 期不得被拦（拦 = 静默丢工作）→ 闸决定延后重放。
                this.runTask(taskId, nextAttempt, 'error', 'retry').catch(e =>
                  log.error('Retry invocation failed', { taskId, error: String(e) })
                );
              }, delayMs);
            } else if (!cancelToken.cancelled) {
              const failMsg = `Task failed after ${nextAttempt} attempts: ${retryDecision.reason}`;
              log.error(failMsg, { taskId });
              this.taskRetryErrors.delete(taskId);
              this.updateTaskStatus(taskId, 'failed', undefined, false, false, 'system', failMsg);
            }
            const agentState = agent.getState();
            ws?.broadcast({
              type: 'agent:update',
              payload: {
                agentId,
                status: agentState.status,
                activeTaskCount: agentState.activeTaskCount,
              },
              timestamp: new Date().toISOString(),
            });
          }
        },
        cancelToken,
        taskProjectContext,
        executionRound,
        task.title,
        task.requirementId,
        retryNotice,
        // C10-0B §3.1：本纪元的身份（已 ensure 到 running），由 mailbox 在入队时写进
        // 内存 item 与 DB 行 —— 同一个值、同一个时刻、同一个写者。
        executionWorkUnitRef,
      )
      .catch(err => {
        log.error('Task execution promise rejected', { taskId, error: String(err) });
        if (!cancelToken.cancelled) {
          const retryDecision = this.shouldRetryTask(taskId, String(err), _retryAttempt, false);
          if (retryDecision.shouldRetry) {
            const delayMs = withJitter(TaskService.RETRY_DELAYS_MS[Math.min(_retryAttempt, TaskService.RETRY_DELAYS_MS.length - 1)] ?? 300_000);
            const nextAttempt = _retryAttempt + 1;
            log.warn(`Retrying task in ${Math.round(delayMs / 1000)}s (attempt ${nextAttempt}, ${retryDecision.reason})`, { taskId });
            setTimeout(() => {
              const current = this.tasks.get(taskId);
              if (!current || current.status !== 'in_progress') return;
              this.runTask(taskId, nextAttempt, 'error', 'retry').catch(e =>
                log.error('Retry invocation failed', { taskId, error: String(e) })
              );
            }, delayMs);
          } else {
            const failMsg = `Task failed permanently: ${retryDecision.reason}`;
            log.error(failMsg, { taskId });
            this.taskRetryErrors.delete(taskId);
            this.updateTaskStatus(taskId, 'failed', undefined, false, false, 'system', failMsg);
          }
        }
      })
      .finally(() => {
        // Clean up cancel token after execution ends
        if (this.taskCancelTokens.get(taskId) === cancelToken) {
          this.taskCancelTokens.delete(taskId);
        }
        // T2 · settle 信号（来源①）：执行**实际收口**处**无条件**发信号 —— 调用点位于上面
        // token 身份判据**之外**（挂在 token 判据上会因 cleanupOnLeaveStatus 先无条件 delete
        // token 而身份匹配恒 false → settle 永不触发 → deferred queue 永不 drain =
        // 更隐蔽的静默丢工作）。含 abort / 取消路径：执行已停止即应收口。
        // CAS：首次生效、同身份后续信号 no-op；随后 drain deferred queue（re-arm）。
        this.settleTaskExecution(executionRecord, 'finally');
      });
  }

  /** Load tasks from DB into in-memory map (call once on startup) */
  async loadFromDB(orgId: string): Promise<void> {
    if (!this.taskRepo) return;
    try {
      const rows = await this.taskRepo.listByOrg(orgId);
      for (const row of rows) {
        const toIso = (v: unknown): string | undefined => {
          if (!v) return undefined;
          return v instanceof Date ? v.toISOString() : String(v);
        };
        const rawBlockedBy = (row as any).blockedBy;
        const blockedBy = Array.isArray(rawBlockedBy) && rawBlockedBy.length > 0
          ? rawBlockedBy as string[]
          : undefined;
        const rawSubtasks = (row as any).subtasks;
        const subtasks: SubTask[] = Array.isArray(rawSubtasks) ? rawSubtasks as SubTask[] : [];
        const migrateStatus = (s: string): TaskStatus => {
          const map: Record<string, TaskStatus> = {
            pending_approval: 'pending',
            assigned: 'in_progress',
            revision: 'in_progress',
            accepted: 'completed',
          };
          return (map[s] ?? s) as TaskStatus;
        };
        const migrated = migrateStatus(row.status);
        const needsMigration = migrated !== row.status;
        const task: Task = {
          id: row.id,
          orgId: row.orgId,
          title: row.title,
          description: row.description ?? '',
          status: migrated,
          priority: (row.priority ?? 'medium') as TaskPriority,
          executionMode: (row.executionMode as Task['executionMode']) ?? undefined,
          assignedAgentId: row.assignedAgentId ?? (row as any).assigned_agent_id ?? '',
          reviewerId: (row as any).reviewerId ?? (row as any).reviewer_agent_id ?? '',
          reviewerType: ((row as any).reviewerType ?? (row as any).reviewer_type ?? 'agent') as 'agent' | 'human',
          executionRound: (row as any).executionRound ?? (row as any).execution_round ?? 1,
          requirementId: (row as any).requirementId ?? undefined,
          subtasks,
          blockedBy,
          // blockedReason 是 blocked 的子缘由（deps/hold/workflow）。此处漏了它，
          // 重启后内存任务就没有该字段，列表/详情接口随之丢失，前端退回通用「已阻塞」
          // （updateTaskStatus 写入时是有值的，DB 也有——只有重启装载这条链路丢了）。
          blockedReason: (((row as any).blockedReason ?? (row as any).blocked_reason) ?? null) as Task['blockedReason'],
          result: (row.result as Task['result']) ?? undefined,
          deliverables: Array.isArray((row as any).deliverables) ? ((row as any).deliverables as Task['deliverables']) : undefined,
          completionSummary: (row as any).completionSummary ?? undefined,
          notes: Array.isArray(row.notes) ? (row.notes as string[]) : undefined,
          createdAt:
            row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
          updatedAt:
            row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
          statusChangedAt: toIso((row as any).statusChangedAt ?? (row as any).status_changed_at),
          projectId: row.projectId ?? undefined,
          createdBy: (row as any).createdBy ?? undefined,
          updatedBy: (row as any).updatedBy ?? undefined,
          startedAt: toIso((row as any).startedAt),
          completedAt: toIso((row as any).completedAt),
          dueAt: toIso(row.dueAt),
          taskType: ((row as any).taskType ?? (row as any).task_type ?? 'standard') as Task['taskType'],
          scheduleConfig: ((row as any).scheduleConfig ?? (row as any).schedule_config ?? undefined) as Task['scheduleConfig'],
        };
        this.tasks.set(task.id, task);
        if (needsMigration && this.taskRepo) {
          this.taskRepo.updateStatus(task.id, migrated)
            .catch(err => log.warn('Failed to persist migrated status', { taskId: task.id, from: row.status, to: migrated, error: String(err) }));
        }
      }

      // Dependency reconciliation: a task persisted as 'blocked' may have had its
      // dependencies complete before a restart / crash, with the unblock event
      // never delivered. Repair those states so a 'blocked' task whose blockers
      // are all satisfied does not remain stuck forever (and cascade-cancel
      // dependents of cancelled tasks, matching live cascadeCancelDependents).
      this.reconcileBlockedTaskStatuses();

      // 播种 delta 快照要在启动期修复（reconcile）之后：第一条 delta 必须相对「客户端
      // 真能拉到的板面」有差异，而不是相对原始行。已有快照（reload）时不覆盖。
      this.ensureBoardSnapshot(orgId);

      log.info(`Loaded ${rows.length} tasks from DB for org ${orgId}`);
    } catch (err) {
      log.warn('Failed to load tasks from DB', { error: String(err) });
    }
  }

  /**
   * One-time migration: extract branch deliverable summaries into task.completionSummary
   * and remove branch items from task.deliverables JSON.
   */
  async migrateBranchToCompletionSummary(): Promise<void> {
    let migrated = 0;
    for (const [taskId, task] of this.tasks) {
      if (task.completionSummary) continue;
      if (!task.deliverables?.length) continue;

      const branchItem = task.deliverables.find(d => d.type === 'branch');
      if (!branchItem) continue;

      task.completionSummary = branchItem.summary;
      task.deliverables = task.deliverables.filter(d => d.type !== 'branch');
      task.updatedAt = new Date().toISOString();

      if (this.taskRepo) {
        this.taskRepo.updateCompletionSummary(taskId, task.completionSummary)
          .catch(err => log.warn('Failed to persist completionSummary migration', { taskId, error: String(err) }));
        this.taskRepo.updateDeliverables(taskId, task.deliverables)
          .catch(err => log.warn('Failed to persist deliverables cleanup', { taskId, error: String(err) }));
      }
      migrated++;
    }
    if (migrated > 0) {
      for (const task of this.tasks.values()) this.markBoardDirty(task.orgId);
      log.info(`Migrated branch->completionSummary for ${migrated} tasks`);
    }
  }

  private static readonly PRIORITY_ORDER: Record<string, number> = {
    urgent: 0, high: 1, medium: 2, low: 3,
  };

  /**
   * Resume execution for all tasks that are currently in_progress.
   * Call this after agents have been loaded and started (on server startup).
   * Tasks are resumed in priority order (urgent first) so the most important
   * work enters the attention queue earliest.
   */
  async resumeInProgressTasks(): Promise<void> {
    const inProgressTasks = [...this.tasks.values()]
      .filter(t => t.status === 'in_progress')
      .sort((a, b) =>
        (TaskService.PRIORITY_ORDER[a.priority] ?? 2) -
        (TaskService.PRIORITY_ORDER[b.priority] ?? 2)
      );
    if (inProgressTasks.length === 0) return;

    log.info(`Resuming ${inProgressTasks.length} in_progress task(s) after restart`);

    for (const task of inProgressTasks) {
      try {
        await this.runTask(task.id, 0, undefined, 'resume');
        log.info(`Resumed task execution after restart`, { taskId: task.id, title: task.title, priority: task.priority });
      } catch (err) {
        log.warn(`Failed to resume task on startup`, {
          taskId: task.id,
          title: task.title,
          error: String(err),
        });
        this.updateTaskStatus(
          task.id, 'failed', undefined, false, false, 'system',
          `Resume after restart failed: ${String(err)}`,
        );
      }
    }
  }

  /**
   * C7 尾巴（2026-11-14）：一个执行纪元 = 一个 WorkUnit，**实体先于引用**。
   *
   * 缺陷：`createTask()` 只给 round 1 建实体，而两个执行入口无条件写
   * `task_<id>_r<round>` 引用。`mailbox_items.work_unit_ref` 是纯 TEXT 列（无 FK），
   * 所以 round ≥2（打回返工 / fresh retry）的 mailbox 行指向不存在的实体也没人报错 ——
   * `resolve(ref)` 返 null → 锁键退化、该回合发起的委派 `parent_id` 落 NULL。
   *
   * 规则只在这里实现一次：**先 ensure 实体，再交出引用**。两个调用点共用它，
   * 不各补一次（同一事实两个执行点 = 必然漂移）。
   *
   * C10-0B §3.1：本方法只**回答**「这一纪元的身份是什么」，不再碰 mailbox 行。
   * 旧实现末尾会再调一次“只写 DB 列”的补写方法 —— 内存里的 item 仍是 null，
   * 而决策台账读的是内存。现在 ref 由调用方在
   * `sendTaskExecution` **之前**拿到并作为必填参数传入，入队即带身份（内存 + DB 同源）。
   */
  private ensureExecutionEpoch(taskId: string, round: number): string {
    const ref = WORK_UNIT_REF.task(taskId, round);
    const units = this.workUnitService;
    // 没装配 WU 服务 = 本实例不记账，但**身份本身仍然存在**（它是任务的执行纪元，
    // 不是台账的产物）。返回它，让 mailbox 行照常带身份（观测设施不能成为业务故障点）。
    if (!units) return ref;
    // 取不到 assignee 时传空串：`ensure()` 会把它记成结构化的 ensure_failed 事件，
    // 而不是静默跳过 —— 静默跳过就是下一个“引用悬空”。
    const agentId = this.tasks.get(taskId)?.assignedAgentId ?? '';
    const row = units.ensure({ ref, agentId, taskId, status: 'running', contextRef: ref });
    // C10-0A：通知可能已在入队时把这条 WU 预建为 idle（ensure 是 insert-or-nothing）。
    // 执行开始必须把它迁移到 running —— 否则回合跑在一条 idle WU 上。
    if (row && row.status !== 'running') {
      units.transition(ref, 'running', { changedByType: 'system', reason: 'execution_started' });
    }
    return ref;
  }

  createTask(request: CreateTaskRequest): Task {
    // ── Validate assignedAgentId / reviewerId exist ──
    if (!request.assignedAgentId) {
      throw new Error('Task creation failed: assignedAgentId is required');
    }
    if (!request.reviewerId) {
      throw new Error('Task creation failed: reviewerId is required');
    }
    if (this.agentManager) {
      if (!this.agentManager.hasAgent(request.assignedAgentId)) {
        throw new Error(`Task creation failed: assigned agent not found: ${request.assignedAgentId}`);
      }
      // Only validate reviewer as agent if reviewerType is not 'human'
      if (request.reviewerType !== 'human' && !this.agentManager.hasAgent(request.reviewerId)) {
        throw new Error(`Task creation failed: reviewer agent not found: ${request.reviewerId}`);
      }
    }

    // ── Governance: check task limits ──
    const limitCheck = this.checkTaskLimits(request);
    if (!limitCheck.allowed) {
      throw new Error(`Task creation blocked by governance: ${limitCheck.reason}`);
    }

    // ── Governance: enforce requirement linkage for top-level tasks ──
    if (this.governancePolicy?.requireRequirement) {
      if (!request.requirementId) {
        throw new Error(
          'Task creation blocked: top-level tasks must reference an approved requirement (requirementId). ' +
          'Use requirement_propose to suggest work, then create tasks after user approval.'
        );
      }
    }

    // ── Validate + auto-inherit from the linked requirement ──
    // BUG-4 (2026-10-18): a typo'd requirementId (one extra character) wrote a
    // card into invisibility — it disappears from the requirement view and from
    // requirement.taskIds, keeps occupying the assignee's quota, and no
    // agent-facing tool can repair it. Validate at the single write point
    // instead of trusting the caller.
    if (request.requirementId && this.requirementService) {
      const req = this.requirementService.getRequirement(request.requirementId);
      if (!req) {
        throw new Error(
          `Task creation failed: requirement "${request.requirementId}" does not exist. ` +
            `A task hung on a non-existent requirement becomes an orphan — invisible in every requirement view. ` +
            `Confirm the exact ID with requirement_list / requirement_get and retry.`
        );
      }
      if (!request.projectId && req.projectId) {
        request.projectId = req.projectId;
      }
    }

    // A project reference is validated at creation, ONCE, after inheritance has resolved it —
    // this covers both an explicit projectId and one inherited from the requirement. Two
    // separate checks (one per branch) would be two execution points for one invariant.
    // Inheriting a bogus id is how the 129 historical project orphans entered; refusing forces
    // the requirement's projectId to be fixed at the source instead of fanning it out to every
    // card created under it.
    if (request.projectId) this.assertValidProjectReference(request.projectId);

    const scheduleConfig = request.scheduleConfig
      ? { ...request.scheduleConfig, currentRuns: 0, nextRunAt: computeInitialNextRun(request.scheduleConfig) }
      : undefined;

    // D5 闸口（唯一一行）：政策档位 × 该 agent 的信任层级。
    // probation ⇒ human（必人批）；trusted/senior ⇒ human 降为 manager / manager 降为 auto。
    // 人建卡与人预批的计划卡不经过信任层级（它们已有具名负责人）。
    const policyTier = this.determineApprovalTier(
      request,
      (request.creatorRole as 'worker' | 'manager') ?? 'worker',
    );
    const approvalTier =
      this.trustService && request.creatorRole !== 'human'
        ? this.trustService.adjustApprovalTier(policyTier, request.assignedAgentId)
        : policyTier;

    // ── Validate blockedBy references and detect cycles at creation time ──
    // Mirrors the updateTask guard: a task must never reference blockers that
    // don't exist (perma-blocked forever) or create a dependency cycle.
    if (request.blockedBy?.length) {
      for (const blockerId of request.blockedBy) {
        if (!this.tasks.has(blockerId)) {
          throw new Error(
            `Task creation failed: blockedBy references unknown task: ${blockerId}`
          );
        }
      }
      const cycle = this.detectDependencyCycle(request.blockedBy);
      if (cycle) {
        throw new Error(
          `Circular dependency detected: ${cycle.join(' → ')}. ` +
          `Cannot create task — this would create a deadlock.`
        );
      }
    }

    const hasUnresolvedBlockers = request.blockedBy && request.blockedBy.length > 0 && !request.blockedBy.every(blockerId => {
      const blocker = this.tasks.get(blockerId);
      // Mirror of areBlockersSatisfied: completed/archived blockers are satisfied;
      // cancelled dependents are handled by cascadeCancelDependents.
      return blocker && (blocker.status === 'completed' || blocker.status === 'archived');
    });

    // Human-created tasks ALWAYS start as 'pending' — the human explicitly starts
    // execution (via the "start execution" button, which goes through
    // approveTask) later. They must NOT start as 'blocked' even when dependencies
    // are unresolved: doing so would (a) bypass the start/approval gate entirely,
    // and (b) auto-start the task the moment its dependencies complete without
    // the human ever starting it. Starting while deps are unresolved is handled
    // by approveTask, which re-checks dependencies at approval time and lands in
    // 'blocked' only when blockers are actually unresolved.
    // Auto-tier agent tasks are already approved by policy, so they may start
    // directly ('in_progress') or wait on unresolved blockers ('blocked').
    // D5：`manager` 与 `auto` 一样直接进入执行 —— 差别只在「谁在验收时负责」：
    // manager 档的验收责任写在卡的 reviewerId 上（见 approveTask 的 actor 解析），
    // 而不是多一道人类批准。`human` 档仍然停在 pending。
    const autoStart = approvalTier === 'auto' || approvalTier === 'manager';
    const initialStatus: TaskStatus =
      request.creatorRole === 'human'
        ? 'pending'
        : autoStart
          ? (hasUnresolvedBlockers ? 'blocked' : 'in_progress')
          : 'pending';

    const task: Task = {
      id: taskId(),
      orgId: request.orgId,
      title: request.title,
      description: request.description,
      status: initialStatus,
      priority: request.priority ?? 'medium',
      assignedAgentId: request.assignedAgentId,
      reviewerId: request.reviewerId,
      reviewerType: request.reviewerType ?? 'agent',
      executionRound: 1,
      requirementId: request.requirementId,
      subtasks: [],
      blockedBy: request.blockedBy,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      statusChangedAt: new Date().toISOString(),
      dueAt: request.dueAt,
      timeoutMs: request.timeoutMs,
      projectId: request.projectId,
      createdBy: request.createdBy,
      approvedVia: request.approvedVia,
      approvalTier,
      planReportId: request.planReportId,
      taskType: request.taskType ?? 'standard',
      scheduleConfig,
      workflowRunId: request.workflowRunId,
      workflowStepId: request.workflowStepId,
    };

    this.tasks.set(task.id, task);
    this.markBoardDirty(task.orgId);

    // ── 第七刀 C7-A：一个执行纪元 = 一个 WorkUnit ──────────────────────────
    // `ref` 复用既有身份 `task_<id>_r<round>`（执行会话 id、在飞登记表用的是
    // 同一个字符串）：不新造第二套命名，否则同一个纪元会有两张身份证。
    //
    // 状态只表达「现在在不在跑」：`pending` 还没开始执行 → `idle`。
    // **本卡不做 task.status → WU.status 的镜像**：WU 有自己的状态机，镜像会制造
    // 第二个执行点（R2）。真正驱动它的是执行本身，那是 C7-B 的事。
    if (this.workUnitService) {
      this.workUnitService.ensure({
        ref: WORK_UNIT_REF.task(task.id, task.executionRound),
        agentId: task.assignedAgentId,
        taskId: task.id,
        status: task.status === 'in_progress' ? 'running' : 'idle',
        contextRef: WORK_UNIT_REF.task(task.id, task.executionRound),
      });
    }

    if (this.taskRepo) {
      this.taskRepo
        .create({
          id: task.id,
          orgId: task.orgId,
          title: task.title,
          description: task.description,
          priority: task.priority,
          status: task.status,
          assignedAgentId: task.assignedAgentId,
          reviewerId: task.reviewerId,
          executionRound: task.executionRound,
          requirementId: task.requirementId,
          projectId: task.projectId,
          createdBy: task.createdBy,
          blockedBy: task.blockedBy,
          dueAt: task.dueAt ? new Date(task.dueAt) : undefined,
          taskType: task.taskType,
          scheduleConfig: task.scheduleConfig as Record<string, unknown> | undefined,
          workflowRunId: task.workflowRunId,
          workflowStepId: task.workflowStepId,
          approvalTier: task.approvalTier,
        })
        .catch(err => log.warn('Failed to persist task to DB', { error: String(err) }));
    }

    // ── Link task to its requirement (auto-transitions approved → in_progress) ──
    if (task.requirementId && this.requirementService) {
      this.requirementService.linkTask(task.requirementId, task.id);
    }

    this.ws?.broadcastTaskCreate(task.id, task.title, { assignedAgentId: task.assignedAgentId });
    this.emitTaskEvent({
      type: 'created',
      taskId: task.id,
      taskTitle: task.title,
      orgId: task.orgId,
      status: task.status,
      agentId: task.assignedAgentId,
      timestamp: task.createdAt,
    });
    // ── One creation fact ⇒ one announcement ────────────────────────────────
    // An agent-created task that lands in `pending` is announced by the creation
    // gate's `approval_request` (`openCreationGateApproval`), which already
    // carries the title, the creator and the priority. Emitting the generic
    // `task_created` bell on top of it announces the same fact twice, so the two
    // are made **complementary**: the decision is derived once here and drives
    // BOTH emissions, so a future edit to one branch cannot silently bring the
    // duplicate back (the two predicates used to be written out separately).
    const opensCreationGateApproval =
      !!this.hitlService && request.creatorRole !== 'human' && task.status === 'pending';

    if (
      this.hitlService &&
      request.createdBy &&
      request.creatorRole !== 'human' &&
      !opensCreationGateApproval
    ) {
      this.hitlService.notify({
        targetUserId: 'all',
        type: 'task_created',
        title: `Task created: ${task.title}`,
        body: `Agent created task "${task.title}"`,
        actionType: 'navigate',
        actionTarget: JSON.stringify({ path: `/work?openTask=${task.id}` }),
        metadata: {
          taskId: task.id,
          agentId: task.assignedAgentId,
          i18n: {
            titleKey: 'notifications.titles.taskCreated',
            titleParams: { title: task.title },
            bodyKey: 'notifications.bodies.agentCreatedTask',
            bodyParams: { title: task.title },
          },
        },
      });
    }
    log.info(`Task created: ${task.title}`, {
      id: task.id,
      status: task.status,
      assignedTo: task.assignedAgentId,
      reviewer: task.reviewerId,
    });

    // Auto-start execution for tasks born in in_progress (e.g. workflow-created auto-approved tasks)
    if (task.status === 'in_progress' && task.assignedAgentId && this.agentManager) {
      log.info('Auto-starting newly created task', { taskId: task.id });
      setImmediate(() => {
        this.runTask(task.id, 0, undefined, 'auto-start').catch(err =>
          log.warn('Auto-start runTask failed for new task', { taskId: task.id, error: String(err) }),
        );
      });
    }

    // Request HITL approval (only for agent-created tasks that need approval).
    // The initiation lives in exactly one place so `createTask` and
    // `requestTaskApproval` can never drift (see `openCreationGateApproval`),
    // and it is gated by the same derived flag as the `task_created` bell above
    // so the two announcements stay complementary.
    if (opensCreationGateApproval) {
      this.openCreationGateApproval(task);
    }

    return task;
  }

  /**
   * The **single implementation** of "open the 建卡闸 approval for a pending task
   * and route the resulting decision".
   *
   * Called from exactly two places — `createTask` (first submission) and
   * {@link requestTaskApproval} (re-submission after a 打回). Duplicating this
   * closure is what would let a second copy of the approval-发起逻辑 drift out of
   * sync with the single execution point, so there is only one.
   *
   * The decision is only *routed* (`routeApprovalDecision`); nothing here moves
   * the task, so a 打回 cannot land a terminal state.
   */
  private openCreationGateApproval(task: Task): void {
    if (!this.hitlService) return;
    const creatorId = task.createdBy ?? 'system';
    const creatorName = this.resolveActorName(creatorId, 'agent') ?? creatorId;
    this.hitlService.requestApprovalAndWait({
      agentId: creatorId,
      agentName: creatorName,
      type: 'custom',
      title: task.title,
      description: `Agent "${creatorName}" wants to create task "${task.title}" (priority: ${task.priority}).`,
      // The sentence as structure, so the chat app renders it in the reader's
      // language instead of showing the English literal above.
      i18n: {
        bodyKey: 'notifications.approvalDesc.taskCreate',
        bodyParams: { agentName: creatorName, title: task.title, priority: task.priority },
      },
      details: { taskId: task.id, taskTitle: task.title, priority: task.priority, subType: 'task' },
    }).then(result => {
      const current = this.tasks.get(task.id);
      if (!current || current.status !== 'pending') return;
      // Route only — never transition inline: 打回 must not land a terminal state.
      this.routeApprovalDecision({
        approvalId: result.approvalId,
        subType: 'task',
        targetId: task.id,
        intent: result.intent,
        actorId: result.respondedBy,
        actorName: this.resolveActorName(result.respondedBy, 'human') ?? result.respondedBy,
        comment: result.comment,
      });
    }).catch(err => {
      log.error('HITL approval flow error, auto-rejecting task', { taskId: task.id, error: String(err) });
      const current = this.tasks.get(task.id);
      if (current?.status !== 'pending') return;
      // Intent-aware: only a missing/undeliverable decision may fall back to
      // rejection. If this request already produced a recorded decision (e.g. a
      // 打回 whose apply path failed), rejecting here would silently turn it into
      // a terminal rejection.
      const alreadyRecorded = this.hitlService
        ?.listApprovals()
        .some(a => (a.details as Record<string, unknown> | undefined)?.['taskId'] === task.id && a.status !== 'pending');
      if (alreadyRecorded) {
        log.warn('Approval decision already recorded — skipping auto-reject', { taskId: task.id });
        return;
      }
      this.rejectTask(task.id, 'system');
    });
  }

  /**
   * Re-initiate the 建卡闸 approval for a task whose previous approval came back
   * as **打回 (changes requested)** — the third segment of the 打回 loop:
   *
   *   ① 打回 does zero state transition (task stays `pending`)
   *   ② the reviewer's comment lands on the task
   *   ③ the assignee revises the title/description and calls this to re-open the gate
   *
   * Without ③ the task becomes an **orphan**: its approval is no longer `pending`,
   * so it never shows up in `listApprovals('pending')`, yet nothing put it into a
   * terminal state — the only exit left would be the admin approve endpoint, which
   * bypasses the gate entirely.
   *
   * Idempotent by construction: refuses (with an actionable error, never a silent
   * no-op) when the task is not `pending`, when its creator is not a live agent, or
   * when an approval for it is already active.
   */
  requestTaskApproval(taskId: string, actorId?: string): { taskId: string; approvalId: string } {
    const task = this.tasks.get(taskId);
    if (!task) throw new TaskServiceError('TASK_NOT_FOUND', `Task not found: ${taskId}`, { taskId });
    if (task.status !== 'pending') {
      throw new TaskServiceError(
        'TASK_NOT_PENDING',
        `Task ${taskId} is in '${task.status}' — only a pending task's creation approval can be (re-)initiated.`,
        { taskId, status: task.status },
      );
    }
    if (!this.hitlService) {
      throw new TaskServiceError('HITL_UNAVAILABLE', 'Approval service is unavailable', { taskId });
    }
    if (task.createdBy && this.agentManager && !this.agentManager.hasAgent(task.createdBy)) {
      throw new TaskServiceError(
        'TASK_CREATOR_NOT_AGENT',
        `Task ${taskId} was not created by a live agent — there is no creation gate to re-open.`,
        { taskId, createdBy: task.createdBy },
      );
    }
    const hasTaskDetails = (a: { details?: unknown }) =>
      (a.details as Record<string, unknown> | undefined)?.['taskId'] === taskId;
    const active = this.hitlService.listApprovals('pending').find(hasTaskDetails);
    if (active) {
      throw new TaskServiceError(
        'APPROVAL_ALREADY_ACTIVE',
        `Task ${taskId} already has an active approval (${active.id}) — answer that one instead of re-initiating.`,
        { taskId, approvalId: active.id },
      );
    }
    const previousIds = new Set(this.hitlService.listApprovals().filter(hasTaskDetails).map(a => a.id));
    this.openCreationGateApproval(task);
    const created = this.hitlService.listApprovals().find(a => hasTaskDetails(a) && !previousIds.has(a.id));
    log.info('Creation-gate approval re-initiated', { taskId, approvalId: created?.id, actorId });
    return { taskId, approvalId: created?.id ?? '' };
  }

  /** Approve a pending task and transition it to normal flow.
   * Uses the task's current assignedAgentId (the human reviewer may have changed it).
   * Optionally resolves the associated HITL promise to prevent double-fire.
   *
   * For scheduled tasks, `runNow` controls first-execution behaviour:
   *   - true  → immediate execution (same as standard tasks)
   *   - false → transition to completed and wait for the next cron/interval trigger
   */
  approveTask(taskIdStr: string, userId?: string, runNow?: boolean): Task {
    const task = this.tasks.get(taskIdStr);
    if (!task) throw new Error(`Task not found: ${taskIdStr}`);
    if (task.status !== 'pending') {
      throw new Error(`Task ${taskIdStr} is in ${task.status} status, cannot approve`);
    }

    if (this.hitlService) {
      const pending = this.hitlService.listApprovals('pending');
      const hitl = pending.find(a => (a.details as Record<string, unknown>)?.['taskId'] === taskIdStr);
      if (hitl) this.hitlService.respondToApproval(hitl.id, true, userId ?? 'direct');
    }

    // D5：manager 档的「唯一写者」是该卡的 reviewer —— 台账记的是「谁有权批」，
    // 不是「谁点了按钮」；审批档位属于已做出的决定（createTask 落下），不在审批时重算。
    const approverId = task.approvalTier === 'manager' ? task.reviewerId : userId;
    task.approvedVia = task.approvalTier === 'manager' ? 'manager' : 'human';

    // Scheduled tasks: wait for cron trigger unless user explicitly chose "run now"
    if (task.taskType === 'scheduled' && !runNow) {
      if (task.scheduleConfig && !task.scheduleConfig.nextRunAt) {
        task.scheduleConfig.nextRunAt = computeNextRunFromConfig(task.scheduleConfig);
      }
      task.notes = task.notes ?? [];
      const nextLabel = task.scheduleConfig?.nextRunAt
        ? new Date(task.scheduleConfig.nextRunAt).toLocaleString()
        : 'N/A';
      task.notes.push(
        `[${formatLocalTimestamp(new Date())}] Approved — scheduled, waiting for next trigger (${nextLabel})`,
      );
      return this.updateTaskStatus(taskIdStr, 'completed', approverId, true, true, 'human', 'Approved (scheduled, awaiting trigger)');
    }

    const hasBlockers = task.blockedBy && task.blockedBy.length > 0 && !this.areBlockersSatisfied(task);
    const targetStatus: TaskStatus = hasBlockers ? 'blocked' : 'in_progress';
    return this.updateTaskStatus(taskIdStr, targetStatus, approverId, true, false, 'human', 'Approved', hasBlockers ? 'deps' : null);
  }

  /**
   * Approve every approvable task under a requirement — **as a loop over the
   * single writer** (`approveTask`), never as a second approval path.
   *
   * Consequences that matter:
   *   - each task still passes the `pending` guard, the HITL settlement and the
   *     gate-aware apply, so bulk cannot bypass a gate or "force" a status;
   *   - ineligible tasks are *skipped with a reason* instead of silently ignored;
   *   - per-task failures are reported per task (a partial run must never look
   *     like a clean one);
   *   - `dryRun` returns exactly what would happen, with no side effects — the
   *     confirmation dialog shows real numbers, not client-side guesses;
   *   - **no `runNow` knob**: bulk approval uses `approveTask`'s default — a
   *     standard task starts now, a **scheduled** task waits for its `nextRunAt`.
   *     "Run this one now" is a deliberate per-task choice (single approve modal /
   *     run-now button), never a side effect of a batch. Each approved item
   *     carries `timing` so the dialog can say which is which.
   */
  approveRequirementTasks(
    requirementId: string,
    opts: { dryRun?: boolean; actorId?: string } = {},
  ): {
    approved: Array<BulkApproveItem>;
    skipped: Array<{ id: string; title: string; reason: string }>;
    failed: Array<{ id: string; title: string; error: string }>;
  } {
    const requirement = this.requirementService?.getRequirement(requirementId);
    if (!requirement) throw new Error(`Requirement not found: ${requirementId}`);

    const approved: Array<BulkApproveItem> = [];
    const skipped: Array<{ id: string; title: string; reason: string }> = [];
    const failed: Array<{ id: string; title: string; error: string }> = [];

    for (const taskId of requirement.taskIds ?? []) {
      const task = this.tasks.get(taskId);
      if (!task) {
        skipped.push({ id: taskId, title: '', reason: 'task not found' });
        continue;
      }
      if (task.status !== 'pending') {
        skipped.push({ id: task.id, title: task.title, reason: `status is ${task.status}` });
        continue;
      }
      const timing = describeApprovalTiming(task);
      if (opts.dryRun) {
        approved.push({ id: task.id, title: task.title, ...timing });
        continue;
      }
      try {
        // 第 3 参（runNow）留空 = 与单条批准请求体不含 runNow 完全同义。
        this.approveTask(task.id, opts.actorId);
        approved.push({ id: task.id, title: task.title, ...timing });
      } catch (err) {
        failed.push({ id: task.id, title: task.title, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return { approved, skipped, failed };
  }

  rejectTask(taskIdStr: string, userId?: string): Task {
    const task = this.tasks.get(taskIdStr);
    if (!task) throw new Error(`Task not found: ${taskIdStr}`);
    if (task.status !== 'pending') {
      throw new Error(`Task ${taskIdStr} is in ${task.status} status, cannot reject`);
    }

    if (this.hitlService) {
      const pending = this.hitlService.listApprovals('pending');
      const hitl = pending.find(a => (a.details as Record<string, unknown>)?.['taskId'] === taskIdStr);
      if (hitl) this.hitlService.respondToApproval(hitl.id, false, userId ?? 'direct');
    }

    // D5 唯一写者⑤：拒绝建卡（pending → rejected）= 一次交付被拒（记 rejected）。
    this.trustService?.recordDeliveryRejected(task.assignedAgentId);
    return this.updateTaskStatus(taskIdStr, 'rejected', userId, true, false, 'human', 'Rejected');
  }

  /** Pause an in-progress task (transition to blocked). */
  pauseTask(id: string, updatedBy?: string, updatedByType?: 'human' | 'agent' | 'system'): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (task.status !== 'in_progress') {
      throw new Error(`Cannot pause task in ${task.status} status`);
    }
    return this.updateTaskStatus(id, 'blocked', updatedBy, false, false, updatedByType, undefined, 'hold');
  }

  /** Resume a blocked task to in_progress (auto-start runs via side effects). */
  resumeTask(id: string, updatedBy?: string, updatedByType?: 'human' | 'agent' | 'system'): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (task.status !== 'blocked') {
      throw new TaskServiceError('TASK_NOT_BLOCKED', `Cannot resume task in ${task.status} status`, { status: task.status });
    }
    // Re-check dependencies before resuming — if a blocker (or a newly added
    // upstream dependency) is still unfinished, the task genuinely can't run yet.
    if (task.blockedBy?.length && !this.areBlockersSatisfied(task)) {
      const unresolved = (task.blockedBy ?? []).filter(blockerId => {
        const blocker = this.tasks.get(blockerId);
        return !blocker || (blocker.status !== 'completed' && blocker.status !== 'archived');
      });
      const names = unresolved.map(blockerId => {
        const b = this.tasks.get(blockerId);
        return b ? `"${b.title}"` : blockerId;
      });
      throw new TaskServiceError(
        'TASK_BLOCKED',
        `Task is blocked by unfinished dependencies: ${names.join(', ')}. Complete these dependencies first.`,
        { dependencies: unresolved, dependencyTitles: unresolved.map(d => this.tasks.get(d)?.title).filter(Boolean) },
      );
    }
    return this.updateTaskStatus(id, 'in_progress', updatedBy, false, false, updatedByType);
  }

  getTask(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  /**
   * THE single entry point for all task status transitions.
   *
   * Structured as two phases:
   *   Phase 1 — validate the transition against the FSM matrix and mutate state (pure logic).
   *   Phase 2 — execute ordered side effects (cleanup, persist, auto-start, notify, broadcast).
   *
   * @param _internal - bypass the pending guard (used by approve/reject)
   * @param _skipAutoStart - suppress auto-start when entering in_progress
   *                         (used by retryTaskFresh which starts runTaskFresh instead)
   */
  private static readonly VALID_STATUSES: ReadonlySet<string> = new Set([
    'pending', 'in_progress', 'blocked', 'review', 'completed', 'failed', 'rejected', 'cancelled', 'archived',
  ]);

  updateTaskStatus(
    id: string, status: TaskStatus, updatedBy?: string,
    _internal = false, _skipAutoStart = false,
    updatedByType?: 'human' | 'agent' | 'system',
    reason?: string,
    blockedReason?: BlockedReason | null,
    /** 调用方已经自己开过新一轮（如 retryTaskFresh）→ 迁移时不要再自增。 */
    _skipRoundBump = false,
  ): Task {
    const byType = updatedByType ?? (updatedBy ? 'agent' : 'system');

    // Phase 1: Validate + Mutate
    const result = this.validateAndApplyTransition(id, status, updatedBy, _internal, byType, _skipRoundBump);
    if (!result) return this.tasks.get(id)!; // no-op (same status)

    // 「为什么被 blocked」在**唯一的状态写入点**定下来：
    //   · 显式传了 `deps`（依赖引擎派生）就是 deps；
    //   · 其余进入 blocked 的路径一律是 hold —— 它们是「有人主动声明暂停」
    //     （pauseTask、agent 的 task_update、人工挂起）。
    // 非 blocked 状态清空，避免残留的缘由被下一次挂起沿用。
    const resolvedBlockedReason: BlockedReason | null =
      status === 'blocked' ? (blockedReason ?? 'hold') : null;
    result.task.blockedReason = resolvedBlockedReason;

    // Record transition history（blockedReason 随行记录：历史时间线要回答
    // 「那一次为什么 blocked」，实体列只保存当前值）。
    this.recordTaskTransition(id, result.prevStatus, status, updatedBy, byType, reason, resolvedBlockedReason);

    // Phase 2: Side effects
    this.handleTransitionSideEffects(
      result.task, result.prevStatus, status, updatedBy, _skipAutoStart, resolvedBlockedReason,
    );

    // 任务后反思的**唯一触发点**：`review → completed`（不区分谁签的字）。
    //
    // 【为什么下沉到这里，而不是各收口入口各接一次】“任务收口”至少有三个写者：
    //   ① 评审 accept 接口（`acceptTask`）
    //   ② 审批闸门 approve（`applyReviewGateDecision`，人类在 UI 点“通过”）
    //   ③ **评审 agent 直接用 `task_update` 工具把状态写成 completed** ← 生产里最常见
    // 前两处各接一次 = 同一契约两处实现（必漂），第三处根本没人接 —— 实测近 14 天
    // 28 个完成任务只产生 2 条反思（Owner 2026-11-18 连续两次追问的就是这件事）。
    // 落在唯一状态写入点后，新增收口入口不需要有人“记得接”，迁移本身即判据。
    if (status === 'completed' && result.prevStatus === 'review' && result.task.assignedAgentId) {
      this.triggerPostTaskReflection(result.task);
    }

    log.info(`Task status updated: ${result.task.title}`, { id, status, prevStatus: result.prevStatus });
    this.markBoardDirty(result.task.orgId);
    return result.task;
  }

  /**
   * Fallback actor-type resolution for the terminal-revert guard, used only
   * when the caller did not pass an explicit `updatedByType`. FAIL CLOSED: an
   * id that is not a known human user is treated as an agent.
   *
   * History (T25, 2026-10-17): this used to default *unknown* ids to 'human',
   * while the agent tool surface never passed an explicit type — so every agent
   * revert of a completed card was a bet on whether the optional `agentManager`
   * collaborator happened to be wired. It wasn't, and the guard silently passed.
   */
  private resolveActorTypeForGuard(updatedBy?: string): 'human' | 'agent' | 'system' {
    // 解析不出身份时按 agent 处理（拒绝），不按 system 放行。
    // 真正的系统路径本来就显式传 actorType='system'，走不到这里；
    // 而「没传 updatedBy」是调用方漏传，不是系统特权的证据 —— 让它默认拿到
    // 最高权限，等于把守卫的最后一道门留成 fail-open。
    if (!updatedBy) return 'agent';
    if (this.agentManager?.hasAgent(updatedBy)) return 'agent';
    if (this.userNameLookup) {
      try {
        if (this.userNameLookup(updatedBy)) return 'human';
      } catch { /* ignore */ }
    }
    return 'agent';
  }

  private resolveActorName(actorId?: string, actorType?: string): string | null {    if (!actorId) return null;
    if (actorType === 'system') return 'System';
    if (actorType === 'agent' && this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(actorId);
        if (agent) return (agent as any).config?.name ?? (agent as any).name ?? actorId;
      } catch { /* ignore */ }
    }
    if (actorType === 'human' && this.userNameLookup) {
      try {
        return this.userNameLookup(actorId) ?? actorId;
      } catch { /* ignore */ }
    }
    // Fallback: try both lookups when type-specific lookup didn't match
    if (this.userNameLookup) {
      try {
        const name = this.userNameLookup(actorId);
        if (name) return name;
      } catch { /* ignore */ }
    }
    if (this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(actorId);
        if (agent) return (agent as any).config?.name ?? (agent as any).name ?? null;
      } catch { /* ignore */ }
    }
    return actorId;
  }

  private recordTaskTransition(
    taskId: string, from: string, to: string,
    changedById?: string, changedByType: 'human' | 'agent' | 'system' = 'system',
    reason?: string,
    blockedReason?: string | null,
  ): void {
    if (!this.statusTransitionRepo) return;
    try {
      this.statusTransitionRepo.record({
        entityType: 'task',
        entityId: taskId,
        fromStatus: from,
        toStatus: to,
        changedById: changedById ?? null,
        changedByType,
        changedByName: this.resolveActorName(changedById, changedByType),
        reason: reason ?? null,
        blockedReason: blockedReason ?? null,
      });
    } catch (e) {
      log.warn('Failed to record task status transition', { taskId, from, to, error: String(e) });
    }
  }

  getTaskStatusHistory(taskId: string, limit = 50): unknown[] {
    if (!this.statusTransitionRepo) return [];
    const rows = this.statusTransitionRepo.getByEntity('task', taskId, limit);
    for (const row of rows) {
      const r = row as Record<string, unknown>;
      if (r.changedById && (!r.changedByName || r.changedByName === r.changedById)) {
        const resolved = this.resolveActorName(r.changedById as string, r.changedByType as string);
        if (resolved && resolved !== r.changedById) r.changedByName = resolved;
      }
    }
    // 旧行（新列之前写入）没有 blockedReason：读取期按退出原因推断，
    // 历史时间线才能对每个 blocked 节点给出「等待依赖 / 已挂起 / 流程暂停」。
    const task = this.tasks.get(taskId);
    backfillLegacyBlockedReason(rows as StatusHistoryRowLike[], task?.status, task?.blockedReason);
    return rows;
  }

  // ─── Phase 1: Pure validation + state mutation ───────────────────────────────

  private validateAndApplyTransition(
    id: string, status: TaskStatus, updatedBy?: string, _internal = false,
    actorType?: 'human' | 'agent' | 'system',
    _skipRoundBump = false,
  ): { task: Task; prevStatus: TaskStatus } | null {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);

    if (!TaskService.VALID_STATUSES.has(status)) {
      throw new Error(`Invalid task status "${status}". Valid values: ${[...TaskService.VALID_STATUSES].join(', ')}`);
    }

    const prevStatus = task.status;
    if (prevStatus === status) return null;

    // FSM matrix guard — single source of truth for legal transitions
    if (!isValidTaskTransition(prevStatus, status)) {
      log.warn('Rejected illegal task state transition', { taskId: id, from: prevStatus, to: status, updatedBy });
      throw new Error(
        `Illegal task state transition: ${prevStatus} → ${status} (task "${task.title}", id: ${id})`,
      );
    }

    // Terminal-state revert guard (T25 incident, 2026-10-15): a stray
    // `task_update` from an agent flipped a completed card back to
    // in_progress 94s after reviewer approval, silently un-blocking... rather,
    // silently *blocking* its downstream dependents (blockedBy gating reads
    // status === 'completed'). Structural fix — make the harmful transition
    // inexpressible instead of relying on reviewers to re-approve:
    //   • completed → in_progress is only allowed for `human` (owner/reviewer
    //     explicit reopen) or `system` (dependency engine / scheduler recovery).
    //   • Agents have no revert authority over a closed card: pre-closure
    //     rework flows through requestRevision() (review → in_progress, an
    //     FSM-legal agent path); after closure, re-submission is the only way
    //     back (assignee task_submit_review → reviewer approve).
    if (prevStatus === 'completed' && status === 'in_progress') {
      const resolvedType = actorType ?? this.resolveActorTypeForGuard(updatedBy);
      if (resolvedType === 'agent') {
        log.warn('Rejected agent attempt to revert a completed task', { taskId: id, from: prevStatus, to: status, updatedBy });
        throw new Error(
          `Terminal state guard: task "${task.title}" (id: ${id}) is completed and cannot be reverted to in_progress by an agent.`
          + ` Reopening requires a human owner action or a system recovery path.`
          + ` If the submitted work needs changes, the reviewer should use request_revision while the task is in review.`,
        );
      }
    }

    // Semantic guards
    if (!_internal && prevStatus === 'pending' && status !== 'pending') {
      throw new Error(`Task ${id} is pending approval. Use the approve or reject endpoint.`);
    }
    if (status === 'in_progress' && prevStatus === 'blocked') {
      if (!this.areBlockersSatisfied(task)) {
        throw new Error(`Task ${id} is blocked by unfinished dependencies`);
      }
    }

    // Mutate
    const now = new Date().toISOString();
    task.status = status;
    task.updatedAt = now;
    // 「何时进入当前状态」与 status 是同一时刻、同一次写入。它只回答「等了多久」，
    // 所以只在这里推进 —— 同状态的重复调用在 `prevStatus === status` 处已经返回了。
    task.statusChangedAt = now;
    if (updatedBy) task.updatedBy = updatedBy;
    if (status === 'in_progress' && !task.startedAt) task.startedAt = now;
    if (TERMINAL_STATUSES.has(status) && !task.completedAt) task.completedAt = now;

    // 重新打开（terminal → in_progress）= **新的一轮**，不是在上一轮里接着跑。
    //
    // 轮次不是显示号：它决定执行日志的分组（`getLogs(taskId, round)`）与执行会话 id
    // （`task_<taskId>_r<round>`）。不 bump 的后果：重开后的新执行会写回旧轮次，
    // 与上一轮混在一起，也给不出一个干净的上下文。
    //
    // 这里的判据是「从 terminal 回到 in_progress」：
    //  · requestRevision 走 review → in_progress，review 不是 terminal → 不会重复自增；
    //  · blocked → in_progress（依赖解除）也不是 terminal → 不会自增。
    if (status === 'in_progress' && TERMINAL_STATUSES.has(prevStatus) && !_skipRoundBump) {
      task.executionRound = (task.executionRound ?? 1) + 1;
      task.result = undefined;
      task.startedAt = now;
      task.completedAt = undefined;
      if (this.taskRepo) {
        (this.taskRepo as any).updateExecutionRound?.(task.id, task.executionRound)
          ?.catch?.((err: Error) => log.warn('Failed to persist execution round', { taskId: task.id, error: String(err) }));
      }
      log.info('Reopened from a terminal state — starting a new execution round', {
        taskId: task.id, from: prevStatus, round: task.executionRound,
      });
    }

    return { task, prevStatus };
  }

  // ─── Phase 2: Ordered side-effect pipeline ───────────────────────────────────

  private handleTransitionSideEffects(
    task: Task, from: TaskStatus, to: TaskStatus,
    updatedBy?: string, skipAutoStart = false,
    blockedReason?: BlockedReason | null,
  ): void {
    const id = task.id;

    // Stage 1: Execution lifecycle cleanup
    this.cleanupOnLeaveStatus(id, from, to);

    // Stage 2: Persistence
    this.persistStatusChange(id, to, updatedBy, blockedReason);

    // Stage 3: Execution trigger (returns whether auto-start was scheduled)
    const executionTriggered = this.maybeAutoStartExecution(task, from, to, skipAutoStart);

    // Stage 4: Agent notifications
    // P1：先登记本轮评审幂等键（reviewer 缺失时也登记，保证 round 语义一致），再投递。
    this.recordReviewEntry(task, from, to);
    this.maybeNotifyReviewer(task, from, to);
    this.maybeNotifyAssignee(task, from, to, executionTriggered, updatedBy);

    // Stage 5: Downstream propagation
    this.maybeCheckDependents(task, to);

    // Stage 6: External broadcast
    this.broadcastStatusChange(task, from, to);

    // Stage 7: Scheduled task — ensure nextRunAt is computed on completion
    this.maybeEnsureScheduledNextRun(task, from, to);
  }

  // ─── Stage 1: Cleanup on leaving a status ────────────────────────────────────

  /**
   * 执行被停的**唯一**处置点（preempted / cancelled / 任何将来的停止原因都走这里）。
   *
   * ── 为什么必须是唯一处置点（2026-10-24 根因修复）─────────────────────────
   * 旧实现里 `preempted` 与 `cancelled` 各有一个内联分支，都从**日志条目的文本**
   * 出发写一条"Will auto-resume"的注记，再各写一份 `setTimeout` 重放。而"这个
   * 取消到底是外部中断还是平台自己的正常收尾"从来没有被表示为数据 —— agent 侧的
   * 原因是一句写死的文案，task-service 侧只能猜。
   *
   * 后果：agent 正常 `task_submit_review` → 状态离开 in_progress → 平台置位
   * 取消 token（`lifecycle`）→ agent emit `status:'cancelled'` → 这里无条件写成
   * 「…cancelled externally … Will auto-resume…」——**在已完成的任务
   * 上留下一条幽灵提示，并且承诺了一件不会发生的事**（重放回调里 `status !==
   * 'in_progress'` 直接丢弃）。
   *
   * 现在：分派依据只有一个 —— `stopReason`（由取消发起方用
   * `cancelExecutionToken` 写在 token 上，经 agent 的事件透传到这里）。
   *   · `lifecycle` / `superseded` / `unknown` → 平台自身语义或无法归因：
   *      不写用户可见注记、不重放（任务生命周期已由状态迁移本身驱动）。
   *   · 真外部中断（preempted / user_stop / user_cancel / disconnect / timeout）→
   *      仅在任务**仍**在执行中时写注记并重放；否则注记如实说明"本轮不再恢复"，
   *      绝不写一句无法兑现的承诺。
   */
  private handleExecutionStopped(args: {
    taskId: string;
    stopReason: ExecutionStopReason | undefined;
    /** 附加细节（如抢占者任务 ID），写进用户可见注记 */
    detail?: string;
    retryDelayMs: number;
    replay: () => void;
  }): void {
    const { taskId, stopReason, detail, retryDelayMs, replay } = args;
    const task = this.tasks.get(taskId);

    const policy = stopPolicy(stopReason);
    if (!policy.notifyUser) {
      log.info('Stop reason is silent by policy — no note, no replay', {
        event: 'task.execution_stopped', taskId,
        stopReason: stopReason ?? 'unknown', taskStatus: task?.status,
      });
      return;
    }

    const label = stopReasonLabel(stopReason);
    const suffix = detail ? `（${detail}）` : '';
    // 能否重放由**停止原因的策略**决定，不由调用点猜测。
    // `user_stop` 的 resumable 为 false：用户按了停止，不能替他恢复。
    const willReplay = policy.resumable && task?.status === 'in_progress';

    this.addTaskNote(
      taskId,
      willReplay
        ? `[System] ${label}${suffix}，${retryDelayMs > 0 ? `${Math.round(retryDelayMs / 1000)} 秒后` : '即将'}自动恢复执行。`
        : `[System] ${label}${suffix}。任务当前状态为 ${task?.status ?? 'unknown'}，本轮不再恢复。`,
      'system',
    );

    if (!willReplay) return;

    setTimeout(() => {
      const current = this.tasks.get(taskId);
      if (!current || current.status !== 'in_progress') return;
      log.info('Recovering interrupted task execution', { taskId, stopReason });
      replay();
    }, retryDelayMs);
  }

  private cleanupOnLeaveStatus(taskId: string, from: TaskStatus, to: TaskStatus): void {
    if (from === 'in_progress' && to !== 'in_progress') {
      this.taskRetryErrors.delete(taskId);
      const token = this.taskCancelTokens.get(taskId);
      if (token) {
        // 状态迁移导致收尾 —— 这是**平台自身的正常语义**，不是"外部取消"。
        // 原因写在 token 上，下游（agent 事件 → task-service 日志订阅）据此
        // 判断"要不要写用户可见注记 / 要不要重放"，不再靠猜状态或猜日志文本。
        cancelExecutionToken(token, 'lifecycle');
        this.taskCancelTokens.delete(taskId);
        log.info(`Cancelled running execution for task ${taskId} (status → ${to})`, { stopReason: 'lifecycle' });
      }
      // T2 · 修订轮：任务离开 in_progress → 挂起的重派发已无意义（任务不再需要运行）→ 丢弃，
      // 避免陈旧 pending 在后续无关 settle 上产生一次多余执行。
      // ⚠ 注意：这里**只丢 queue**，**不得**顺手 settle 在飞纪元（删 token ≠ 已停；
      // 拿它当 settle 会在旧执行仍在 drain 时放行新会话 = 复刻本卡缺陷）。
      if (this.deferredDispatches.delete(taskId)) {
        log.info('Dropped deferred task dispatch — task left in_progress', {
          event: 'task.dispatch_deferred_dropped', taskId, from, to,
        });
      }
    }
    if (from === 'review' && to !== 'review') {
      // P1：键已轮次化为 `${taskId}:r${round}`，需按前缀清理（否则下一轮评审被误抑制）。
      this.clearActiveReviews(taskId);
    }
    // NOTE: tasksSubmittedForReview is deliberately NOT cleaned here.
    // Cleaning it on terminal status transitions causes a race condition:
    // a fast reviewer can approve (status→completed) before execution_finished
    // arrives, clearing the flag. The execution_finished handler then sees
    // !didSubmit and triggers a phantom retry. Cleanup happens ONLY in the
    // execution_finished handler and at the start of a new runTask execution.
    if (TERMINAL_STATUSES.has(to) && this.hitlService) {
      const cancelled = this.hitlService.cancelApprovalsByDetail(
        'taskId', taskId, 'system', `Task ${to}`,
      );
      if (cancelled > 0) {
        log.info(`Cancelled ${cancelled} pending approval(s) for task ${taskId} (status → ${to})`);
      }
    }
  }

  // ─── Stage 2: DB persistence ─────────────────────────────────────────────────

  private persistStatusChange(
    id: string, status: TaskStatus, updatedBy?: string, blockedReason?: BlockedReason | null,
  ): void {
    if (this.taskRepo) {
      this.taskRepo
        .updateStatus(id, status, updatedBy, status === 'blocked' ? (blockedReason ?? 'hold') : null)
        .catch(err => log.warn('Failed to persist task status to DB', { error: String(err) }));
    }
  }

  // ─── Stage 3: Auto-start execution ───────────────────────────────────────────

  private maybeAutoStartExecution(
    task: Task, from: TaskStatus, to: TaskStatus, skipAutoStart: boolean,
  ): boolean {
    if (skipAutoStart || to !== 'in_progress' || from === 'in_progress') return false;
    if (!task.assignedAgentId || !this.agentManager) return false;

    // 注：此处不再用 `!token.cancelled` 本地判据（token 已降级为派生缓存）。
    // 若有在飞执行，闸会把本次**调度意图**改为「延后重放」，不会静默丢工作。
    log.info('Auto-starting task execution', { taskId: task.id });
    setImmediate(() => {
      this.runTask(task.id, 0, undefined, 'auto-start').catch(err =>
        log.warn('Auto-start runTask failed', { taskId: task.id, error: String(err) }),
      );
    });
    return true;
  }

  // ─── Stage 4a: Reviewer notification ─────────────────────────────────────────

  private maybeNotifyReviewer(task: Task, from: TaskStatus, to: TaskStatus): void {
    if (to === 'review' && from !== 'review' && task.reviewerId) {
      if (task.reviewerType === 'human') {
        this.notifyHumanReviewer(task);
      } else {
        this.notifyReviewer(task, task.reviewerId);
      }
    }
  }

  /**
   * When the reviewer is a human user, send a HITL approval request
   * so the user can approve/reject via the notification bell.
   */
  private notifyHumanReviewer(task: Task): void {
    if (!this.hitlService) return;
    const deliverablesSummary = (task.deliverables ?? [])
      .map(d => `- ${d.type}: ${d.summary ?? d.reference}`)
      .join('\n');
    const description = [
      `Task "${task.title}" has been submitted for your review.`,
      '',
      task.description,
      deliverablesSummary ? `\nDeliverables:\n${deliverablesSummary}` : '',
    ].filter(Boolean).join('\n');

    const assigneeName = this.resolveActorName(task.assignedAgentId, 'agent') ?? task.assignedAgentId;
    this.hitlService.requestApprovalAndWait({
      agentId: task.assignedAgentId,
      agentName: assigneeName,
      type: 'custom',
      title: task.title,
      description,
      i18n: {
        bodyKey: 'notifications.approvalDesc.taskReview',
        // The first line is the platform's sentence; everything from the first line
        // break on is the task's own content (its description, its deliverables) —
        // content, never translated, just carried through the template.
        bodyParams: {
          title: task.title,
          tail: description.slice(
            description.indexOf('\n') === -1 ? description.length : description.indexOf('\n'),
          ),
        },
      },
      details: { taskId: task.id, taskTitle: task.title, subType: 'task_review' },
      targetUserId: task.reviewerId,
      options: [
        // `direction` is the meaning; the label is only a fallback. The review
        // gate's second choice carries the legacy id `reject` but *means*
        // request-changes (the FSM has no `review → rejected` edge), so resolving
        // it by id alone would render the destructive word "Reject" over a button
        // that actually asks for a revision.
        { id: 'approve', label: 'Approve', direction: 'approve' },
        // 打回 is a *comment plus resubmit* loop, not a state: without the reason
        // the assignee gets the work back with nothing to act on. Any surface that
        // cannot capture free text must therefore not offer it.
        { id: 'reject', label: 'Request Changes', direction: 'request_changes', requiresComment: true },
      ],
      allowFreeform: true,
    }).then(result => {
      const current = this.tasks.get(task.id);
      if (!current || current.status !== 'review') return;

      // Both verdicts route through the single execution point; the review gate's
      // own semantics (settlement + note + status) live in the gate port and are
      // unchanged, including "the promise was lost" — the API fallback reaches
      // the same port method.
      this.routeApprovalDecision({
        approvalId: result.approvalId,
        subType: 'task_review',
        targetId: task.id,
        intent: result.intent,
        actorId: task.reviewerId ?? result.respondedBy,
        actorName: this.resolveActorName(task.reviewerId ?? result.respondedBy, 'human') ?? task.reviewerId,
        comment: result.comment,
      });
    }).catch(err => {
      log.warn('Human reviewer approval failed', { taskId: task.id, error: String(err) });
    });
  }

  // ─── Stage 4b: Assignee mailbox notification ─────────────────────────────────

  // System-managed transitions where the cancel token or auto-start already
  // handles the real work — an informational notification is pure noise.
  private static readonly SILENT_TRANSITIONS = new Set([
    'blocked->in_progress',
    'in_progress->blocked',
  ]);

  /**
   * Transitions that **overturn the premise** of a running turn.
   *
   * `turn-delta` already knows how to react to a contradiction (drop the work
   * and stop early instead of burning the rest of the turn), but until now no
   * producer ever set `invalidatesPremise` — the classifier's contradiction
   * branch was structurally unreachable in production. These are the four
   * transitions where "keep going" is provably wrong: the task this turn is
   * executing no longer exists, has already been finished, or has failed.
   *
   * Deliberately absent: `rejected` (the reviewer wants a redo — the premise
   * still stands) and `review` (the assignee itself submitted it).
   */
  private static readonly PREMISE_INVALIDATING: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
    'cancelled', 'failed', 'completed', 'archived',
  ]);

  private maybeNotifyAssignee(
    task: Task, from: TaskStatus, to: TaskStatus,
    executionTriggered: boolean, updatedBy?: string,
  ): void {
    // 前提已终结（取消 / 失败）⇒ 它派出的后台活在回来时不该再唤醒任何人。
    // 第一性原理：回调是一个答案，前提没了，答案就没有读者。
    // 丢弃登记即可；后台进程本身照旧跑完，只是不再唤醒回合。
    if (to === 'cancelled' || to === 'failed') {
      try {
        const dropped = pendingCallbackRegistry.discardByCorrelation(task.id, `task_${to}`);
        if (dropped > 0) {
          log.info('Terminal task discarded its pending callbacks', { taskId: task.id, status: to, dropped });
        }
      } catch { /* registry not wired — 不影响任务状态推进 */ }
    }
    // Skip when auto-start fires — runTask sends its own execution-mode item.
    if (executionTriggered) return;
    // Skip self-initiated review submission — assignee already knows.
    if (from === 'in_progress' && to === 'review') return;
    // Skip system-managed transitions (cancel token / auto-start does the work).
    if (TaskService.SILENT_TRANSITIONS.has(`${from}->${to}`)) return;

    // R13-T4（评审稿 §6.2「三个噪音产物」）：纯通知不进队列 —— 状态变更的事实
    // 已经在卡面上（statusHistory / timeline / notes），record 类不过 LLM 就
    // auto-complete，却仍在 mailbox_items / agent_decisions / agent_activities
    // 三张表各写一行（§0.2「三表三答案」）。仍投递的只有**前提终结类**迁移
    // （cancelled / failed / completed / archived）：它们携带 invalidatesPremise +
    // workUnitRef，是 turn-delta 矛盾分支的唯一生产者（2026-11-14 实测修复）。
    // 另两个非噪音生产者不受影响：trigger_execution（agent.ts sendTaskExecution，
    // 过回合）与 gateway 回执（gateway-task-receipt.ts，C2 身份契约）。
    if (!TaskService.PREMISE_INVALIDATING.has(to)) return;

    if (!task.assignedAgentId || !this.agentManager) return;
    try {
      const agent = this.agentManager.getAgent(task.assignedAgentId);
      if (agent) {
        const guidance = TaskService.STATUS_ACTION_GUIDANCE[to] ?? '';
        agent.enqueueToMailbox('task_status_update', {
          summary: `Task "${task.title}" status: ${from} → ${to}`,
          content: [
            `[TASK STATUS UPDATE] Task "${task.title}" (ID: ${task.id})`,
            `Status changed: ${from} → ${to}`,
            updatedBy ? `Updated by: ${updatedBy}` : '',
            guidance ? `\nAction: ${guidance}` : '',
          ].filter(Boolean).join('\n'),
          taskId: task.id,
        }, {
          metadata: { taskId: task.id },
          // 投递必须带**任务级身份**：`turn-delta` 按 ref 匹配「正在执行的那一回合」，
          // 没有 ref 的事实永远匹配不到 —— 矛盾分支就永远不可达。
          // 2026-11-14 真机实测：取消投递行 `work_unit_ref = NULL`，而触发执行那行是
          // `task_<id>_r1`，于是「取消在当轮生效」只靠协作式 cancel token（stopReason
          // = lifecycle）实现，delta 通道形同虚设。
          workUnitRef: WORK_UNIT_REF.task(task.id, task.executionRound ?? 1),
          // The single place that turns "this task is over" into a fact the
          // running turn can act on. Without it the turn keeps spending tokens
          // on work whose premise just vanished.
          ...(TaskService.PREMISE_INVALIDATING.has(to) ? { invalidatesPremise: true } : {}),
        });
      }
    } catch { /* agent not found — skip */ }
  }

  // ─── Stage 5: Downstream propagation ─────────────────────────────────────────

  private maybeCheckDependents(task: Task, to: TaskStatus): void {
    if (to !== 'completed' && to !== 'failed' && to !== 'cancelled' && to !== 'archived') return;

    this.checkDependentTasks(task);

    if (task.requirementId && this.requirementService) {
      const taskStatuses = new Map<string, string>();
      for (const [tid, t] of this.tasks) {
        taskStatuses.set(tid, t.status);
      }
      this.requirementService.checkCompletion(task.requirementId, taskStatuses);
    }
  }

  // ─── Stage 6: External broadcast ─────────────────────────────────────────────

  private broadcastStatusChange(task: Task, from: TaskStatus, to: TaskStatus): void {
    this.ws?.broadcastTaskUpdate(task.id, to, { title: task.title });

    const eventType: TaskEventType =
      to === 'completed' ? 'completed' : to === 'failed' ? 'failed' : 'status_changed';
    this.emitTaskEvent({
      type: eventType,
      taskId: task.id,
      taskTitle: task.title,
      orgId: task.orgId,
      status: to,
      previousStatus: from,
      agentId: task.assignedAgentId,
      timestamp: task.updatedAt,
    });

    if (this.hitlService && (to === 'review' || to === 'completed' || to === 'failed')) {
      const notifType = to === 'completed' ? 'task_completed' as const
        : to === 'review' ? 'task_review' as const
        : 'task_failed' as const;
      const priority = to === 'failed' ? 'high' as const : 'normal' as const;
      this.hitlService.notify({
        targetUserId: 'all',
        type: notifType,
        title: to === 'review' ? `Task ready for review: ${task.title}` :
               to === 'completed' ? `Task completed: ${task.title}` :
               `Task failed: ${task.title}`,
        body: `Task "${task.title}" status changed to ${to}`,
        priority,
        actionType: 'navigate',
        actionTarget: JSON.stringify({ path: `/work?openTask=${task.id}` }),
        metadata: {
          taskId: task.id,
          status: to,
          agentId: task.assignedAgentId,
          i18n: {
            titleKey: to === 'review' ? 'notifications.titles.taskReadyForReview'
              : to === 'completed' ? 'notifications.titles.taskCompleted'
              : 'notifications.titles.taskFailed',
            titleParams: { title: task.title },
            bodyKey: 'notifications.bodies.taskStatusChanged',
            bodyParams: { title: task.title, status: to },
          },
        },
      });
    }
  }

  // ─── Stage 7: Scheduled task nextRunAt safety net ──────────────────────────

  /**
   * Ensure that a scheduled task's nextRunAt is always properly computed
   * when transitioning to `completed`. This is a safety net for edge cases
   * where the normal `advanceScheduleConfig` call in `fireScheduledTask`
   * was skipped (e.g., task was executed manually, or a phantom retry loop
   * prevented the scheduled runner from managing the lifecycle).
   *
   * Does NOT increment currentRuns — only fills in a missing or stale nextRunAt.
   */
  private maybeEnsureScheduledNextRun(task: Task, from: TaskStatus, to: TaskStatus): void {
    if (to !== 'completed') return;
    if (task.taskType !== 'scheduled') return;
    if (!task.scheduleConfig) return;

    const config = task.scheduleConfig;

    // One-shot tasks with runAt don't need a next run
    if (config.runAt) return;

    // If maxRuns is reached, don't schedule more
    if (config.maxRuns !== undefined && (config.currentRuns ?? 0) >= config.maxRuns) return;

    // Check if nextRunAt is missing or in the past
    const nextRun = config.nextRunAt ? new Date(config.nextRunAt).getTime() : 0;
    const now = new Date();
    if (nextRun > now.getTime()) return; // already has a valid future nextRunAt

    // Recalculate nextRunAt from now, using the original schedule config.
    // We use (config.currentRuns ?? 0) + 1 as the next run number so it's
    // consistent with what advanceScheduleConfig would produce.
    const computed = computeNextRunFromConfig(config, now);
    if (computed) {
      config.nextRunAt = computed;
      log.info('Scheduled task nextRunAt recalculated on completion', {
        taskId: task.id, from, nextRunAt: computed,
      });
    } else {
      // No more runs (expired cron) — clear nextRunAt so tick() won't pick it up
      config.nextRunAt = undefined;
      log.info('Scheduled task has no more runs — cleared nextRunAt', {
        taskId: task.id, from,
      });
    }

    // Persist the updated scheduleConfig
    this.updateScheduleConfig(task.id, config).catch(err =>
      log.error('Failed to persist recalculated scheduleConfig', { taskId: task.id, error: String(err) })
    );
  }

  cancelTask(id: string, cascade: boolean, updatedBy?: string, updatedByType?: 'human' | 'agent' | 'system'): Task {
    // _internal=true: cancel is an explicit endpoint (like reject), so pending→cancelled
    // must bypass the "use approve/reject" guard that blocks generic status updates.
    const task = this.updateTaskStatus(id, 'cancelled', updatedBy, true, false, updatedByType);
    if (task.taskType === 'scheduled' && task.scheduleConfig && !task.scheduleConfig.paused) {
      task.scheduleConfig.paused = true;
      this.updateScheduleConfig(id, task.scheduleConfig)
        .catch(err => log.warn('Failed to pause schedule on cancel', { taskId: id, error: String(err) }));
    }
    if (cascade) {
      this.cascadeCancelDependents(task);
    }
    return task;
  }

  getDependentTaskCount(id: string): number {
    let count = 0;
    const visited = new Set<string>();
    const queue = [id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const [, task] of this.tasks) {
        if (task.status !== 'blocked' || !task.blockedBy?.includes(current)) continue;
        if (visited.has(task.id)) continue;
        visited.add(task.id);
        count++;
        queue.push(task.id);
      }
    }
    return count;
  }

  assignTask(id: string, agentId: string, updatedBy?: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    task.assignedAgentId = agentId;
    task.updatedAt = new Date().toISOString();
    if (updatedBy) task.updatedBy = updatedBy;

    if (this.taskRepo) {
      this.taskRepo.assign(id, agentId, updatedBy)
        .catch(err => log.warn('Failed to persist task assignment to DB', { error: String(err) }));
    }

    this.ws?.broadcastTaskUpdate(id, task.status, { title: task.title, assignedAgentId: agentId });
    this.markBoardDirty(task.orgId);
    log.info(`Task assigned`, { taskId: id, agentId });
    return task;
  }

  addTaskNote(id: string, note: string, author?: string): void {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    const now = new Date();
    if (!task.notes) task.notes = [];
    const authorTag = author ? ` by ${author}` : '';
    task.notes.push(`[${formatLocalTimestamp(now)}${authorTag}] ${note}`);
    task.updatedAt = now.toISOString();

    if (this.taskRepo) {
      this.taskRepo
        .update(id, { notes: task.notes })
        .catch(err => log.warn('Failed to persist task note to DB', { error: String(err) }));
    }

    log.info(`Task note added`, { taskId: id, author, note: note.slice(0, 80) });
    this.markBoardDirty(task.orgId);
  }

  listTasks(filters?: {
    orgId?: string;
    status?: TaskStatus;
    assignedAgentId?: string;
    priority?: TaskPriority;
    projectId?: string;
    requirementId?: string;
  }): Task[] {
    let result = [...this.tasks.values()];
    if (filters?.orgId) result = result.filter(t => t.orgId === filters.orgId);
    if (filters?.status) result = result.filter(t => t.status === filters.status);
    if (filters?.assignedAgentId)
      result = result.filter(t => t.assignedAgentId === filters.assignedAgentId);
    if (filters?.priority) result = result.filter(t => t.priority === filters.priority);
    if (filters?.projectId) result = result.filter(t => t.projectId === filters.projectId);
    if (filters?.requirementId) result = result.filter(t => t.requirementId === filters.requirementId);
    return result;
  }

  queryTasks(opts?: TaskQueryOptions): TaskQueryResult {
    let result = [...this.tasks.values()];

    // ── Filters ──
    if (opts?.orgId) result = result.filter(t => t.orgId === opts.orgId);
    if (opts?.status) result = result.filter(t => t.status === opts.status);
    if (opts?.assignedAgentId) result = result.filter(t => t.assignedAgentId === opts.assignedAgentId);
    if (opts?.priority) result = result.filter(t => t.priority === opts.priority);
    if (opts?.projectId) result = result.filter(t => t.projectId === opts.projectId);
    if (opts?.requirementId) result = result.filter(t => t.requirementId === opts.requirementId);

    // ── Search (keyword OR-match on title + description; not whole-phrase-only) ──
    if (opts?.search) {
      const tokens = tokenizeSearchQuery(opts.search);
      const full = opts.search.trim().toLowerCase();
      if (tokens.length > 0) {
        const scored = result
          .map((t) => ({
            t,
            score: scoreKeywordHaystack(
              `${t.title ?? ''} ${t.description ?? ''}`,
              tokens,
              full,
            ),
          }))
          .filter((s) => s.score > 0)
          .sort((a, b) => b.score - a.score);
        result = scored.map((s) => s.t);
      }
    }

    const total = result.length;

    // ── Sort ──
    const sortBy: TaskSortField = opts?.sortBy ?? 'updatedAt';
    const sortOrder = opts?.sortOrder ?? 'desc';
    const priorityRank: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
    const statusRank: Record<string, number> = {
      in_progress: 0, blocked: 1, review: 2, pending: 3,
      completed: 4, failed: 5, rejected: 6, cancelled: 7, archived: 8,
    };

    result.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'priority':
          cmp = (priorityRank[a.priority] ?? 99) - (priorityRank[b.priority] ?? 99);
          break;
        case 'status':
          cmp = (statusRank[a.status] ?? 99) - (statusRank[b.status] ?? 99);
          break;
        case 'title':
          cmp = a.title.localeCompare(b.title);
          break;
        case 'createdAt':
          cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          break;
        case 'updatedAt':
        default:
          cmp = new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime();
          break;
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    // ── Pagination ──
    // Small default page: the first paint should not ship the whole board.
    // Callers that need more scroll explicitly (page/pageSize) or load more.
    const pageSize = Math.min(Math.max(opts?.pageSize ?? 10, 1), TASK_LIST_PAGE_MAX);
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const page = Math.min(Math.max(opts?.page ?? 1, 1), totalPages);
    const start = (page - 1) * pageSize;
    const paged = result.slice(start, start + pageSize);

    return { tasks: paged, total, page, pageSize, totalPages };
  }

  getTasksByAgent(agentId: string): Task[] {
    return [...this.tasks.values()].filter(t => t.assignedAgentId === agentId);
  }

  getTaskBoard(orgId: string, filters?: { projectId?: string; terminalLimit?: number }): {
    /** Per-status task lists. Terminal buckets may be capped (see `terminalLimit`). */
    board: Record<TaskStatus, Task[]>;
    /** True per-status totals, regardless of any bucket cap — the authoritative counts. */
    counts: Record<TaskStatus, number>;
  } {
    const board: Record<TaskStatus, Task[]> = {
      pending: [],
      in_progress: [],
      blocked: [],
      review: [],
      completed: [],
      failed: [],
      rejected: [],
      cancelled: [],
      archived: [],
    };
    const counts: Record<TaskStatus, number> = {
      pending: 0,
      in_progress: 0,
      blocked: 0,
      review: 0,
      completed: 0,
      failed: 0,
      rejected: 0,
      cancelled: 0,
      archived: 0,
    };

    for (const task of this.tasks.values()) {
      if (task.orgId !== orgId) continue;
      if (filters?.projectId && task.projectId !== filters.projectId) continue;
      const status: TaskStatus = board[task.status] ? task.status : 'pending';
      counts[status] += 1;
      board[status].push(task);
    }

    // Terminal buckets grow unbounded over an org's lifetime (archived alone can be
    // tens of MB). Cap them to the most-recent N when a limit is given; active
    // buckets stay complete. `counts` still reports the true totals.
    const limit = filters?.terminalLimit ?? 0;
    if (limit > 0) {
      for (const status of TERMINAL_BOARD_STATUSES) {
        const bucket = board[status];
        if (bucket.length > limit) {
          bucket.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
          board[status] = bucket.slice(0, limit);
        }
      }
    }

    return { board, counts };
  }

  getDashboard(orgId?: string): {
    statusCounts: Record<TaskStatus, number>;
    totalTasks: number;
    stuckBlockedCount: number;
    agentWorkload: Array<{
      agentId: string;
      agentName?: string;
      activeTasks: number;
      completedTasks: number;
    }>;
    recentActivity: Array<{ taskId: string; title: string; status: TaskStatus; updatedAt: string }>;
    averageCompletionTimeMs: number | null;
  } {
    const tasks = orgId
      ? [...this.tasks.values()].filter(t => t.orgId === orgId)
      : [...this.tasks.values()];

    const statusCounts: Record<TaskStatus, number> = {
      pending: 0,
      in_progress: 0,
      blocked: 0,
      review: 0,
      completed: 0,
      failed: 0,
      rejected: 0,
      cancelled: 0,
      archived: 0,
    };
    for (const t of tasks) statusCounts[t.status]++;

    // Stuck blocked = blocked but all dependencies satisfied (or no dependencies at all).
    // Normal blocked tasks (waiting on unfinished deps) are expected in DAG workflows.
    const stuckBlockedCount = tasks.filter(
      t => t.status === 'blocked' && this.areBlockersSatisfied(t)
    ).length;

    const agentMap = new Map<string, { active: number; completed: number }>();
    for (const t of tasks) {
      if (!t.assignedAgentId) continue;
      const entry = agentMap.get(t.assignedAgentId) ?? { active: 0, completed: 0 };
      if (t.status === 'in_progress') entry.active++;
      if (t.status === 'completed') entry.completed++;
      agentMap.set(t.assignedAgentId, entry);
    }

    const agentWorkload = [...agentMap.entries()].map(([agentId, counts]) => {
      let agentName: string | undefined;
      try {
        const agents = this.agentManager?.listAgents() ?? [];
        agentName = agents.find(a => a.id === agentId)?.name;
      } catch {
        /* ignore */
      }
      return { agentId, agentName, activeTasks: counts.active, completedTasks: counts.completed };
    });

    const recentActivity = [...tasks]
      .filter(t => t.status !== 'archived')
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, 20)
      .map(t => ({ taskId: t.id, title: t.title, status: t.status, updatedAt: t.updatedAt }));

    const completedTasks = tasks.filter(
      t => t.status === 'completed' && t.updatedAt && t.createdAt
    );
    let averageCompletionTimeMs: number | null = null;
    if (completedTasks.length > 0) {
      const totalMs = completedTasks.reduce((sum, t) => {
        return sum + (new Date(t.updatedAt).getTime() - new Date(t.createdAt).getTime());
      }, 0);
      averageCompletionTimeMs = Math.round(totalMs / completedTasks.length);
    }

    return {
      statusCounts,
      totalTasks: tasks.length,
      stuckBlockedCount,
      agentWorkload,
      recentActivity,
      averageCompletionTimeMs,
    };
  }

  private autoAssignAgent(requiredSkills?: string[]): string | undefined {
    if (!this.agentManager) return undefined;

    const agents = this.agentManager.listAgents();
    const idleAgents = agents.filter(a => a.status === 'idle');

    if (idleAgents.length === 0) return undefined;

    if (!requiredSkills?.length) {
      return idleAgents[0]?.id;
    }

    // Score agents by skill match
    let bestId: string | undefined;
    let bestScore = 0;

    for (const a of idleAgents) {
      const agent = this.agentManager.getAgent(a.id);
      const agentSkills = agent.config.skills ?? [];
      const score = requiredSkills.reduce(
        (acc, skill) => acc + (agentSkills.includes(skill) ? 1 : 0),
        0
      );

      if (score > bestScore) {
        bestScore = score;
        bestId = a.id;
      }
    }

    return bestId ?? idleAgents[0]?.id;
  }

  updateTask(
    id: string,
    data: { title?: string; description?: string; priority?: TaskPriority; projectId?: string | null; requirementId?: string | null; blockedBy?: string[]; reviewerId?: string; reviewerType?: 'agent' | 'human' },
    updatedBy?: string
  ): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (data.title !== undefined) task.title = data.title;
    if (data.description !== undefined) task.description = data.description;
    if (data.priority !== undefined) task.priority = data.priority;
    if (data.projectId !== undefined) {
      // Validate the explicit write too: locking only the re-link path would leave
      // PUT /api/tasks/:id minting project orphans tomorrow.
      if (data.projectId) this.assertValidProjectReference(data.projectId);
      task.projectId = data.projectId ?? undefined;
    }
    if (data.requirementId !== undefined) {
      const req = this.assertRebindableRequirement(data.requirementId);
      // projectId is DERIVED from the requirement, so it is recomputed HERE at the write
      // point instead of being left as a stale cache. A re-link used to swap only the
      // requirement while the project stayed behind — the same orphan as a bad requirement
      // id, one field over. Validate before mutating: a throw must leave the task untouched.
      const cascadedProjectId = req.projectId || undefined;
      if (cascadedProjectId) this.assertValidProjectReference(cascadedProjectId);
      const previousRequirementId = task.requirementId;
      const previousProjectId = task.projectId;
      task.requirementId = data.requirementId ?? undefined;
      task.projectId = cascadedProjectId;
      if (previousRequirementId !== task.requirementId) {
        // Cross-requirement moves change a card's governance chain — keep an
        // auditable line on the card itself (BUG-1, 2026-10-18).
        const from = previousRequirementId ?? '(none)';
        const to = task.requirementId ?? '(none)';
        const projectNote =
          previousProjectId !== task.projectId
            ? ` (project: ${previousProjectId ?? '(none)'} → ${task.projectId ?? '(none)'})`
            : '';
        this.addTaskNote(id, `Requirement re-linked: ${from} → ${to}${projectNote}`, updatedBy);
      }
    }
    if (data.reviewerId !== undefined) task.reviewerId = data.reviewerId;
    if (data.reviewerType !== undefined) task.reviewerType = data.reviewerType;

    if (data.blockedBy !== undefined) {
      if (data.blockedBy.length > 0) {
        for (const blockerId of data.blockedBy) {
          if (!this.tasks.has(blockerId)) {
            throw new Error(`Cannot set blocked_by — references unknown task: ${blockerId}`);
          }
        }
        const cycle = this.detectBlockedByCycle(id, data.blockedBy);
        if (cycle) {
          throw new Error(
            `Circular dependency detected: ${cycle.join(' → ')}. ` +
            `Cannot set blocked_by — this would create a deadlock.`
          );
        }
      }
      task.blockedBy = data.blockedBy;
      if (this.taskRepo && 'updateBlockedBy' in this.taskRepo) {
        (this.taskRepo as any).updateBlockedBy(id, data.blockedBy)
          .catch((err: unknown) => log.warn('Failed to persist blockedBy to DB', { error: String(err) }));
      }
      this.reevaluateBlockedStatus(task);
    }

    task.updatedAt = new Date().toISOString();
    if (updatedBy) task.updatedBy = updatedBy;

    if (this.taskRepo) {
      const { blockedBy: _bb, ...rest } = data;
      const persistData = updatedBy ? { ...rest, updatedBy } : rest;
      if (Object.keys(persistData).length > 0) {
        this.taskRepo
          .update(id, persistData)
          .catch(err => log.warn('Failed to persist task update to DB', { error: String(err) }));
      }
    }

    this.ws?.broadcastTaskUpdate(id, task.status, { title: task.title });
    this.markBoardDirty(task.orgId);

    return task;
  }

  /**
   * Guard for re-linking a task to another requirement (BUG-4, 2026-10-18).
   *
   * Two failure modes this closes:
   *  - a typo'd / non-existent requirement id writes a card into invisibility
   *    (orphan: gone from the requirement view, still pending, still eating the
   *    assignee's quota, unrepairable from any agent-facing tool);
   *  - hanging live work on an unapproved requirement (pending / rejected /
   *    cancelled) silently detaches it from the governance chain.
   */
  /**
   * Statuses a card may be re-linked INTO — an ALLOWLIST on purpose. The requirement status
   * domain also contains `pending`, `failed`, `rejected`, `cancelled` and `archived`; a denylist
   * silently permits every status introduced later, and "re-link onto the archived requirement"
   * is a fresh way to mint an invisible card — the exact failure this guard exists to stop.
   */
  private static readonly REBINDABLE_REQUIREMENT_STATUSES: ReadonlySet<string> = new Set([
    'in_progress',
    'blocked',
    'review',
    'completed',
  ]);

  private assertRebindableRequirement(
    requirementId: string | null
  ): NonNullable<ReturnType<RequirementService['getRequirement']>> {
    if (requirementId === null) {
      throw new Error(
        'Cannot detach a task from its requirement — a task with no requirement becomes an orphan ' +
          '(invisible in every requirement view). Re-link it to a valid requirement, or cancel/archive the task instead.'
      );
    }
    // Fail CLOSED when requirement lookup is unavailable: "cannot verify the target" must
    // never mean "write it anyway" — an unvalidated reference is precisely the orphan this
    // guard exists to prevent.
    if (!this.requirementService) {
      throw new Error(
        'Cannot re-link a task: requirement lookup is unavailable in this process, so the target ' +
          'cannot be verified. Refusing rather than writing an unvalidated requirement reference.'
      );
    }
    const req = this.requirementService.getRequirement(requirementId);
    if (!req) {
      throw new Error(
        `Requirement "${requirementId}" does not exist — a task hung on a non-existent requirement becomes ` +
          `an orphan (invisible in every requirement view). Confirm the exact ID with requirement_list / ` +
          `requirement_get before re-linking.`
      );
    }
    if (!TaskService.REBINDABLE_REQUIREMENT_STATUSES.has(req.status)) {
      throw new Error(
        `Cannot re-link a task to requirement "${req.title}" (${req.id}) — its status is "${req.status}", ` +
          `not an approved/active requirement. Get the requirement approved first, or pick the active requirement.`
      );
    }
    return req;
  }

  /**
   * A project id is a REFERENCE, not free text. Writing one that is not in the project table
   * is how "project orphans" were minted (129 archived rows point at `n/a` / `proj_default` /
   * hand-typed ids). Same invariant as the requirement guard: a reference we cannot verify
   * must be refused, never written.
   */
  private assertValidProjectReference(projectId: string): void {
    // Shared with RequirementService — one owner for the rule (see project-reference.ts).
    assertValidProjectReference(this.projectService, projectId, 'task');
  }

  private reevaluateBlockedStatus(task: Task): void {    const shouldBeBlocked = task.blockedBy?.length && !this.areBlockersSatisfied(task);
    if (task.status === 'blocked' && !shouldBeBlocked) {
      this.updateTaskStatus(task.id, 'in_progress', undefined, true);
    } else if (task.status === 'in_progress' && shouldBeBlocked) {
      this.updateTaskStatus(task.id, 'blocked', undefined, true, false, 'system', undefined, 'deps');
    }
  }

  /** Tasks cannot be deleted — use cancel instead to preserve audit trail. */

  // ── Subtask operations (embedded within a task) ─────────────────────────────

  private subtaskId(): string {
    return `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  addSubtask(taskId: string, title: string): SubTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const sub: SubTask = {
      id: this.subtaskId(),
      title,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    task.subtasks.push(sub);
    task.updatedAt = new Date().toISOString();
    this.persistSubtasks(task);
    this.ws?.broadcastTaskUpdate(taskId, task.status, { title: task.title });
    this.markBoardDirty(task.orgId);
    return sub;
  }

  completeSubtask(taskId: string, subtaskId: string): SubTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const sub = task.subtasks.find(s => s.id === subtaskId);
    if (!sub) throw new Error(`Subtask not found: ${subtaskId}`);
    sub.status = 'completed';
    sub.completedAt = new Date().toISOString();
    task.updatedAt = new Date().toISOString();
    this.persistSubtasks(task);
    this.ws?.broadcastTaskUpdate(taskId, task.status, { title: task.title });
    this.markBoardDirty(task.orgId);
    return sub;
  }

  cancelSubtask(taskId: string, subtaskId: string): SubTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const sub = task.subtasks.find(s => s.id === subtaskId);
    if (!sub) throw new Error(`Subtask not found: ${subtaskId}`);
    sub.status = 'cancelled';
    sub.completedAt = new Date().toISOString();
    task.updatedAt = new Date().toISOString();
    this.persistSubtasks(task);
    this.ws?.broadcastTaskUpdate(taskId, task.status, { title: task.title });
    this.markBoardDirty(task.orgId);
    return sub;
  }

  deleteSubtask(taskId: string, subtaskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    task.subtasks = task.subtasks.filter(s => s.id !== subtaskId);
    task.updatedAt = new Date().toISOString();
    this.persistSubtasks(task);
    this.ws?.broadcastTaskUpdate(taskId, task.status, { title: task.title });
    this.markBoardDirty(task.orgId);
  }

  private persistSubtasks(task: Task): void {
    if (this.taskRepo) {
      (this.taskRepo as any).updateSubtasks?.(task.id, task.subtasks)
        ?.catch?.((err: Error) => log.warn('Failed to persist subtasks to DB', { taskId: task.id, error: String(err) }));
    }
  }

  /**
   * Dependency-engine entry point. Called whenever a task reaches a terminal
   * state (completed / failed / cancelled / archived), and recursively as
   * propagation changes other tasks' statuses.
   *
   * Every dependent is re-evaluated against its blockers' **current** state —
   * the engine keeps no verdict cache, so an earlier conclusion can never be
   * replayed later.
   *
   *   - all blockers satisfied (completed / archived)      → unblock → in_progress
   *   - a blocker is terminally unsatisfiable              → auto-fail (non-empty reason)
   *   - a blocker merely `failed` (still recoverable) or
   *     still pending/in_progress/review/blocked           → stay `blocked`, no status change
   *   - the dependent was auto-failed earlier by the engine
   *     and its blockers are satisfiable again             → auto-recover → in_progress
   *   - blocker cancelled                                  → handled by cancel propagation
   *
   * Invariants enforced here (regression anchors):
   *   (1) auto-fail applies ONLY to `blocked` dependents — a dependent in
   *       `in_progress` / `review` is never touched by dependency propagation;
   *   (2) a blocker that is `completed` at evaluation time can never trigger an
   *       auto-fail, no matter which event caused the evaluation;
   *   (3) re-evaluation is idempotent — repeating it produces no extra status
   *       transition and no duplicate note (blocker failed↔completed flapping
   *       must not make the dependent flap).
   */
  private checkDependentTasks(cause: Task): void {
    const dependents = [...this.tasks.values()]
      .filter(t => t.id !== cause.id && (t.blockedBy ?? []).includes(cause.id));

    for (const candidate of dependents) {
      // Re-read: an earlier iteration in this loop (recursive propagation) may
      // already have transitioned this dependent.
      const task = this.tasks.get(candidate.id);
      if (!task) continue;
      if (task.status === 'blocked') {
        this.evaluateBlockedDependent(task);
      } else if (task.status === 'failed' && this.isDependencyAutoFailed(task)) {
        this.recoverAutoFailedDependent(task);
      }
    }
  }

  /**
   * Re-evaluate every `blocked` task against its blockers' current state.
   * Periodic safety net (see `startTimeoutChecker`) + restart reconciliation
   * share this single code path so live and recovery semantics cannot drift.
   */
  reevaluateBlockedDependents(): void {
    const blocked = [...this.tasks.values()]
      .filter(t => t.status === 'blocked' && t.blockedBy?.length);
    for (const candidate of blocked) {
      const task = this.tasks.get(candidate.id);
      if (!task || task.status !== 'blocked') continue;
      this.evaluateBlockedDependent(task);
    }
  }

  /**
   * Decide what a single `blocked` dependent should do, from its blockers'
   * **current** states. This is the only place that may unblock or auto-fail a
   * dependent, which is what keeps the three invariants in `checkDependentTasks`
   * enforceable by construction.
   */
  private evaluateBlockedDependent(task: Task): void {
    if (!task.blockedBy?.length) return;

    // 人类/显式暂停不是依赖问题，依赖安全网无权越过它。
    //
    // 事故（2026-12-11 18:45，Owner 实测）：在 UI 上点「暂停」，卡片约 3 秒后自己
    // 回到 in_progress。原因就是这个函数只看 blocker 状态：`reevaluateBlockedDependents`
    // 每轮扫描把「blocked 且 blockedBy 非空」的任务全部重判，blocker 已满足就
    // unblock —— 而 `updateTaskStatus` 把无缘由的挂起一律写成 `blockedReason='hold'`
    // （task-service.ts:3526），于是 `hold` 从来没被任何一处读过。
    //
    // 判据：`deps` 才是依赖引擎的产物，可以自动解除；`hold` / `workflow` 是人或
    // 流程主动声明的停顿，只有它们自己的解除路径能动。
    if (task.blockedReason === 'hold') {
      log.debug('Blocked task has an explicit hold — dependency engine stays out', {
        taskId: task.id, blockedReason: task.blockedReason,
      });
      return;
    }

    const verdicts = task.blockedBy.map(id => this.blockerVerdict(id));

    // 0 · A cancelled blocker is terminally unsatisfiable → cancel the dependent
    //     (mirrors the explicit cascade on `cancelTask`; keeps the whole engine
    //     on one evaluation path so cancellation cannot be missed).
    const dead = verdicts.find(v => v.kind === 'dead');
    if (dead) {
      this.cancelDependent(task, dead);
      return;
    }

    // 1 · Every blocker met → unblock (auto-start handles the rest).
    if (verdicts.every(v => v.kind === 'satisfied')) {
      const basis = verdicts
        .map(v => `${v.blockerId}='${v.blockerStatus}'`)
        .join(', ');
      log.info(`Unblocking task ${task.id} — all blockers satisfied`, { blockers: basis });
      this.appendDependencyNote(
        task,
        `Dependency satisfied: all blockers resolved (${basis}).`,
      );
      this.updateTaskStatus(
        task.id, 'in_progress', undefined, true, false, 'system',
        `Dependency satisfied: all blockers resolved (${basis}); evaluated at ${new Date().toISOString()}`,
      );
      return;
    }

    // 2 · A blocker that can never satisfy → auto-fail, with a traceable reason.
    //     Note this fires even when other blockers are still running: the
    //     conjunction can never be met, so waiting would deadlock the dependent.
    const terminal = verdicts.find(v => v.kind === 'failed-terminal');
    if (terminal) {
      this.autoFailBlockedDependent(task, terminal);
      return;
    }

    // 3 · Otherwise the dependency is merely not-met-yet (or the blocker is a
    //     recoverable failure). Stay `blocked`; change nothing. This is the
    //     fix for the original defect — a transient blocker failure no longer
    //     kills the dependent, and it auto-recovers when the blocker completes.
  }

  /**
   * Single source of truth for "can this blocker ever satisfy a dependency?".
   *
   * Pure function of the live task map + the configured recovery window, so it
   * is directly unit-testable and can never return a cached/stale conclusion.
   * `failed` is recoverable unless it has outlived the recovery window — there
   * is no other heuristic anywhere in the engine.
   */
  private blockerVerdict(blockerId: string, now = Date.now()): BlockerVerdict {
    const blocker = this.tasks.get(blockerId);
    if (!blocker) {
      return {
        blockerId,
        blockerTitle: blockerId,
        blockerStatus: 'missing',
        kind: 'waiting',
        recoverable: true,
        basis: `blocker ${blockerId} is not in the task map — treated as not-yet-decidable, never as permanently unsatisfiable`,
      };
    }

    const status = blocker.status;
    const base = { blockerId, blockerTitle: blocker.title, blockerStatus: status };

    if (status === 'completed' || status === 'archived') {
      return { ...base, kind: 'satisfied', recoverable: true, basis: `blocker is '${status}'` };
    }
    if (status === 'cancelled') {
      return {
        ...base, kind: 'dead', recoverable: false,
        basis: `blocker is 'cancelled' — a terminal, non-recoverable outcome`,
      };
    }
    if (status !== 'failed') {
      return {
        ...base, kind: 'waiting', recoverable: true,
        basis: `blocker is '${status}' — dependency not decided yet`,
      };
    }

    const graceMs = this.dependencyFailureGraceMs;
    const failedSinceIso = blocker.updatedAt ?? blocker.completedAt ?? new Date(now).toISOString();
    const failedSince = new Date(failedSinceIso).getTime();
    const failedForMs = Number.isFinite(failedSince) ? Math.max(0, now - failedSince) : graceMs;

    if (failedForMs < graceMs) {
      return {
        ...base, kind: 'failed-recoverable', recoverable: true, failedForMs,
        basis: `blocker 'failed' ${Math.round(failedForMs / 1000)}s ago and is still inside the `
          + `${Math.round(graceMs / 1000)}s recovery window — it may still be retried or resumed`,
      };
    }
    return {
      ...base, kind: 'failed-terminal', recoverable: false, failedForMs,
      basis: `blocker 'failed' ${Math.round(failedForMs / 1000)}s ago and has stayed failed past the `
        + `${Math.round(graceMs / 1000)}s recovery window — no satisfiable path remains`,
    };
  }

  /**
   * Auto-fail a `blocked` dependent whose blocker is permanently unsatisfiable.
   * Writes a **non-empty, traceable** reason (trigger source + judgement basis +
   * evaluation time) into both the status history and the task notes, so the
   * causality can be reconstructed from the record alone.
   */
  private autoFailBlockedDependent(task: Task, verdict: BlockerVerdict): void {
    const evaluatedAt = new Date().toISOString();
    const reason = `Dependency auto-fail: blocker "${verdict.blockerTitle}" (${verdict.blockerId}) `
      + `is '${verdict.blockerStatus}' — ${verdict.basis}. Evaluated against the blocker's current `
      + `state at ${evaluatedAt}; dependent is 'blocked' so it cannot proceed `
      + `(recoverable=${verdict.recoverable}).`;

    log.warn(`Auto-failing blocked task ${task.id} (dependency ${verdict.blockerId} unsatisfiable)`, {
      taskId: task.id, blockerId: verdict.blockerId, verdict: verdict.kind, basis: verdict.basis,
    });
    this.appendDependencyNote(task, `${reason} ${DEPENDENCY_AUTO_FAIL_MARK}`);

    // Guard (invariant 1): re-read right before the write — only a `blocked`
    // dependent may be auto-failed, and only while its blocker is still
    // unsatisfiable. Prevents a stale judgement from landing on a task that
    // moved on in the meantime.
    const current = this.tasks.get(task.id);
    if (!current || current.status !== 'blocked') {
      log.info(`Skipped dependency auto-fail for ${task.id} — status changed to '${current?.status}'`, {
        taskId: task.id,
      });
      return;
    }
    if (this.blockerVerdict(verdict.blockerId).kind !== 'failed-terminal') {
      log.info(`Skipped dependency auto-fail for ${task.id} — blocker ${verdict.blockerId} is no longer terminal`, {
        taskId: task.id, blockerId: verdict.blockerId,
      });
      return;
    }

    this.updateTaskStatus(task.id, 'failed', undefined, true, false, 'system', reason);
  }

  /**
   * Self-healing path: a dependent the dependency engine auto-failed may become
   * runnable again once its blocker recovers (retry / resume / manual restart).
   * Only tasks failed by the engine itself are eligible — a task that failed for
   * its own reasons is never resurrected here.
   */
  private recoverAutoFailedDependent(task: Task): void {
    if (!this.isDependencyAutoFailed(task)) return;
    if (!task.blockedBy?.length) return;

    const verdicts = task.blockedBy.map(id => this.blockerVerdict(id));
    // Still unsatisfiable (or a dead blocker) → nothing to recover yet.
    if (verdicts.some(v => v.kind === 'failed-terminal')) return;
    if (verdicts.some(v => v.kind === 'dead')) return;
    if (!verdicts.every(v => v.kind === 'satisfied')) {
      log.info(`Dependency no longer terminal for ${task.id} but not yet satisfied — leaving failed`, {
        taskId: task.id,
        blockers: verdicts.map(v => `${v.blockerId}='${v.blockerStatus}'`).join(', '),
      });
      return;
    }

    const evaluatedAt = new Date().toISOString();
    const basis = verdicts.map(v => `${v.blockerId}='${v.blockerStatus}'`).join(', ');
    const reason = `Dependency recovered: all blockers resolved (${basis}) after this task was `
      + `auto-failed by the dependency engine; restoring to in_progress. Evaluated at ${evaluatedAt}.`;

    log.info(`Auto-recovering dependency-failed task ${task.id}`, { taskId: task.id, blockers: basis });
    this.appendDependencyNote(task, `${reason} ${DEPENDENCY_AUTO_RECOVER_MARK}`);

    const current = this.tasks.get(task.id);
    if (!current || current.status !== 'failed') return;
    this.updateTaskStatus(task.id, 'in_progress', undefined, true, false, 'system', reason);
  }

  /**
   * True when the most recent dependency-engine verdict recorded on this task is
   * an auto-fail (i.e. it has not been auto-recovered since). Ordering matters:
   * a task auto-failed, recovered and later failed again must not be treated as
   * "dependency auto-failed".
   */
  private isDependencyAutoFailed(task: Task): boolean {
    let lastFail = -1;
    let lastRecover = -1;
    (task.notes ?? []).forEach((note, index) => {
      if (note.includes(DEPENDENCY_AUTO_FAIL_MARK)) lastFail = index;
      if (note.includes(DEPENDENCY_AUTO_RECOVER_MARK)) lastRecover = index;
    });
    return lastFail >= 0 && lastFail > lastRecover;
  }

  /** Append a dependency note (idempotent: identical consecutive text is not re-added). */
  private appendDependencyNote(task: Task, note: string): void {
    const notes = task.notes ?? [];
    if (notes.includes(note)) return;
    task.notes = [...notes, note];
    if (this.taskRepo) {
      this.taskRepo.update(task.id, { notes: task.notes })
        .catch(err => log.warn('Failed to persist dependency note', { taskId: task.id, error: String(err) }));
    }
    this.markBoardDirty(task.orgId);
  }

  /**
   * Repair stuck 'blocked' tasks after loading from DB (restart / crash recovery).
   * Delegates to the very same evaluation the live path uses, so recovery
   * semantics cannot drift from live semantics — including the rule that a
   * merely-`failed` (recoverable) blocker must NOT auto-fail its dependents.
   * Also self-heals dependents the engine auto-failed before the restart.
   */
  private reconcileBlockedTaskStatuses(): void {
    for (const candidate of [...this.tasks.values()].filter(t => t.status === 'blocked')) {
      const task = this.tasks.get(candidate.id);
      if (!task || task.status !== 'blocked' || !task.blockedBy?.length) continue;

      const dead = task.blockedBy
        .map(id => this.blockerVerdict(id))
        .find(v => v.kind === 'dead');
      if (dead) {
        log.info(`Reconciling stuck blocked task ${task.id} — dependency was cancelled, cascade-cancelling`);
        this.cancelDependent(task, dead);
        continue;
      }
      log.info(`Reconciling 'blocked' task ${task.id} against current blocker states`);
      this.evaluateBlockedDependent(task);
    }

    // Self-heal: dependents the engine auto-failed may have satisfied blockers
    // by now (e.g. the blocker was retried and completed while we were down).
    for (const candidate of [...this.tasks.values()].filter(t => t.status === 'failed')) {
      const task = this.tasks.get(candidate.id);
      if (task && this.isDependencyAutoFailed(task)) this.recoverAutoFailedDependent(task);
    }
  }

  /** Cancel a `blocked` dependent whose blocker was cancelled (with a traceable reason). */
  private cancelDependent(task: Task, verdict: BlockerVerdict): void {
    const evaluatedAt = new Date().toISOString();
    const reason = `Dependency cancelled: blocker "${verdict.blockerTitle}" (${verdict.blockerId}) `
      + `is '${verdict.blockerStatus}' — ${verdict.basis}. Evaluated at ${evaluatedAt}.`;
    log.info(`Cascade-cancelling task ${task.id} (dependency ${verdict.blockerId} was cancelled)`);
    this.appendDependencyNote(task, `${reason} ${DEPENDENCY_AUTO_FAIL_MARK}`);
    this.updateTaskStatus(task.id, 'cancelled', undefined, true, false, 'system', reason);
  }

  /**
   * Cascade-cancel all blocked dependents of a cancelled task, recursively.
   */
  /**
   * Cascade-cancel all blocked dependents of a cancelled task.
   *
   * Delegates to the shared evaluation so cancellation and failure propagation
   * cannot drift: a `cancelled` blocker makes the dependency terminally
   * unsatisfiable, which `evaluateBlockedDependent` turns into a cancellation of
   * the dependent (recursively, via the normal transition pipeline).
   */
  private cascadeCancelDependents(cancelledTask: Task): void {
    this.checkDependentTasks(cancelledTask);
  }

  /**
   * Detect cycles in blocked_by dependencies using BFS.
   * Returns the cycle path if found, or null if no cycle exists.
   */
  private detectBlockedByCycle(taskId: string, proposedBlockers: string[]): string[] | null {
    return this.detectDependencyCycle(proposedBlockers, taskId);
  }

  /**
   * BFS cycle detection over the existing blocked_by graph, starting from
   * `entries`. If `originTaskId` is provided, a path that returns to it is a
   * cycle. Without an origin (creation-time validation), we only need to know
   * whether any of the referenced blockers already form a cycle among
   * themselves — but since a cycle requires a back-edge to a node that is
   * already on the path, scanning from every entry with full visited tracking
   * detects any cycle reachable from them.
   */
  private detectDependencyCycle(entries: string[], originTaskId?: string): string[] | null {
    for (const entry of entries) {
      const visited = new Set<string>();
      const queue: { id: string; path: string[] }[] = [{ id: entry, path: [entry] }];
      while (queue.length > 0) {
        const { id: current, path } = queue.shift()!;
        if (originTaskId && current === originTaskId) return path;
        if (visited.has(current)) continue;
        visited.add(current);
        const blockerTask = this.tasks.get(current);
        if (blockerTask?.blockedBy) {
          for (const nextId of blockerTask.blockedBy) {
            // Creation-time guard: a referenced blocker that points back to
            // itself (self-loop) is also a deadlock.
            if (!originTaskId && nextId === entry) return [...path, nextId];
            queue.push({ id: nextId, path: [...path, nextId] });
          }
        }
      }
    }
    return null;
  }

  private areBlockersSatisfied(task: Task): boolean {
    if (!task.blockedBy?.length) return true;
    // Only 'completed' and 'archived' (a finished task that was later archived)
    // unblock dependents. Cancelled tasks do NOT satisfy blockers —
    // cascadeCancelDependents handles cancelled propagation separately.
    return task.blockedBy.every(blockerId => {
      const blocker = this.tasks.get(blockerId);
      return blocker && (blocker.status === 'completed' || blocker.status === 'archived');
    });
  }

  private checkTimeouts(): void {
    const now = Date.now();
    for (const [, task] of this.tasks) {
      if (task.status !== 'in_progress') continue;
      if (!task.timeoutMs || !task.startedAt) continue;

      const elapsed = now - new Date(task.startedAt).getTime();
      if (elapsed > task.timeoutMs) {
        log.warn(`Task ${task.id} timed out after ${elapsed}ms (limit: ${task.timeoutMs}ms)`);
        this.updateTaskStatus(
          task.id, 'failed', undefined, false, false, 'system',
          `Task timed out after ${elapsed}ms (limit: ${task.timeoutMs}ms)`,
        );
        this.emitTaskEvent({
          type: 'timeout',
          taskId: task.id,
          taskTitle: task.title,
          orgId: task.orgId,
          status: 'failed',
          previousStatus: 'in_progress',
          agentId: task.assignedAgentId,
          timestamp: new Date().toISOString(),
          metadata: { reason: 'timeout', elapsedMs: elapsed, timeoutMs: task.timeoutMs },
        });
      }
    }
  }

  private emitTaskEvent(event: TaskEvent): void {
    for (const webhook of this.webhooks) {
      try {
        const result = webhook(event);
        if (result instanceof Promise) {
          result.catch(err => log.warn('Task webhook error', { error: String(err) }));
        }
      } catch (err) {
        log.warn('Task webhook error (sync)', { error: String(err) });
      }
    }
  }

  // ─── Governance: Task Approval ─────────────────────────────────────────────

  private governancePolicy: TaskGovernancePolicy = {
    enabled: true,
    defaultTier: 'human',
    maxPendingTasksPerAgent: 20,
    requireApprovalForPriority: ['critical', 'high'],
    requireRequirement: true,
    rules: [],
  };

  setGovernancePolicy(policy: TaskGovernancePolicy): void {
    this.governancePolicy = policy;
    log.info('Governance policy updated', {
      enabled: policy.enabled,
      defaultTier: policy.defaultTier,
    });
  }

  getGovernancePolicy(): TaskGovernancePolicy {
    return this.governancePolicy;
  }

  determineApprovalTier(
    request: CreateTaskRequest,
    creatorRole?: 'worker' | 'manager'
  ): ApprovalTier {
    const policy = this.governancePolicy;

    // Human-created tasks and pre-approved plan tasks always skip governance
    if (request.creatorRole === 'human') return 'auto';
    if (request.approvedVia === 'plan_approval' || request.approvedVia === 'workflow') return 'auto';

    // Safe default when no policy is configured: agent-created tasks require human approval
    if (!policy?.enabled) {
      if (request.creatorRole === 'worker' || request.creatorRole === 'manager') {
        return 'human';
      }
      return 'auto';
    }

    if (request.priority && policy.requireApprovalForPriority.includes(request.priority)) {
      return 'human';
    }

    for (const rule of policy.rules) {
      const cond = rule.condition;
      if (cond.creatorRole && cond.creatorRole !== creatorRole) continue;
      if (cond.priority && request.priority && !cond.priority.includes(request.priority)) continue;
      if (cond.titlePattern) {
        try {
          if (!new RegExp(cond.titlePattern, 'i').test(request.title)) continue;
        } catch {
          continue;
        }
      }
      return rule.tier;
    }

    return policy.defaultTier;
  }

  checkTaskLimits(request: CreateTaskRequest): { allowed: boolean; reason?: string } {
    const policy = this.governancePolicy;
    if (!policy?.enabled) return { allowed: true };

    // 组织级「活跃任务总数」上限已删除（Owner 2026-11-27）：它默认就是 0（不限制），
    // 从来没有任何 UI 能打开它，也就不存在任何一个组织被它拦过 —— 一个永远不触发
    // 的闸门只是让读者以为有保护。真正在防叠任务的是下面的每 agent 上限。
    // Per-agent task cap. Two-level precedence, no extra fallback layer:
    //   1) the value configured in 智能体设置 → 任务上限
    //      (`AgentManager.maxPendingTasksPerAgent`, persisted to markus.json
    //      `agent.maxPendingTasksPerAgent` via POST /api/settings/agent)
    //   2) else the governance-policy default (now 20).
    // Single source of truth: the configured cap is only ever WRITTEN through
    // POST /api/settings/agent; this method only READS it, so there is exactly
    // one writer and one reader for the same value.
    const effectiveAgentCap =
      this.agentManager?.maxPendingTasksPerAgent ?? policy.maxPendingTasksPerAgent;
    if (request.assignedAgentId && effectiveAgentCap > 0) {
      const agentTasks = [...this.tasks.values()].filter(
        t =>
          t.assignedAgentId === request.assignedAgentId &&
          !['completed', 'failed', 'cancelled', 'archived'].includes(t.status)
      );
      if (agentTasks.length >= effectiveAgentCap) {
        return {
          allowed: false,
          reason: `Agent task cap reached (${effectiveAgentCap})`,
        };
      }
    }

    return { allowed: true };
  }

  // ─── Governance: Submit for Review ─────────────────────────────────────────

  async submitForReview(taskId: string, deliverables: TaskDeliverable[], reviewerId?: string, completionSummary?: string): Promise<Task> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status !== 'in_progress') {
      throw new Error(`Task ${taskId} is in ${task.status} status, cannot submit for review`);
    }

    const pendingSubtasks = task.subtasks.filter(s => s.status === 'pending');
    if (pendingSubtasks.length > 0) {
      // 闸门拒绝 = 可修复的「还没清算完」，不是「忘记提审」：记录为进度，不扣预算。
      this.markSubmitAttempted(taskId);
      const list = pendingSubtasks.map(s => `"${s.title}" (${s.id})`).join(', ');
      throw new Error(
        `Cannot submit for review: ${pendingSubtasks.length} subtask(s) still pending. ` +
        `Complete them with subtask_complete, or cancel inapplicable ones with subtask_cancel. ` +
        `Pending: ${list}`
      );
    }

    // 第九刀 C9-E · 终态钩子 1：提交评审必须有**结构化的完成证据**（C9-A 的
    // `task.completion_evidence` 事实）。判据不在工具层而在本方法：REST 与 agent 两条入口
    // 都经过这里，否则同一个不变量就有两个执行点（R2）。
    this.assertCompletionEvidence(task);

    // Run automated review checks if ReviewService is available
    let reviewReport: ReviewReport | undefined;
    if (this.reviewService) {
      try {
        let repoPath: string | undefined;
        let baseBranch: string | undefined;
        if (task.projectId) {
          const project = this.projectService?.getProject(task.projectId);
          const repo = project?.repositories?.find(r => r.role === 'primary' && r.localPath) ?? project?.repositories?.find(r => r.localPath);
          if (repo?.localPath) {
            repoPath = repo.localPath;
            baseBranch = repo.defaultBranch;
          }
        }

        reviewReport = await this.reviewService.runReview({
          taskId: task.id,
          agentId: task.assignedAgentId,
          description: deliverables.map(d => d.summary ?? '').join('\n'),
          workingDirectory: repoPath,  // ReviewContext field
          baseBranch,
        });

        log.info('Automated review completed for task submission', {
          taskId, overallStatus: reviewReport.overallStatus, summary: reviewReport.summary,
        });
      } catch (err) {
        log.warn('Automated review failed, proceeding with submission', { taskId, error: String(err) });
      }
    }

    if (task.taskType === 'scheduled' && task.deliverables?.length) {
      const runLabel = `Run #${task.scheduleConfig?.currentRuns ?? '?'} @ ${new Date().toISOString()}`;
      const tagged = deliverables.map(d => ({
        ...d,
        summary: `[${runLabel}] ${d.summary ?? ''}`,
      }));
      task.deliverables = [...tagged, ...task.deliverables];
    } else {
      task.deliverables = deliverables;
    }
    task.updatedAt = new Date().toISOString();

    if (reviewerId) {
      task.reviewerId = reviewerId;
    }

    // Persist completionSummary to the task
    if (completionSummary) {
      task.completionSummary = completionSummary;
    }

    // Persist deliverables (and reviewerId/completionSummary if changed) to DB
    if (this.taskRepo) {
      this.taskRepo.updateDeliverables(task.id, task.deliverables)
        .catch(err => log.warn('Failed to persist deliverables to DB', { taskId: task.id, error: String(err) }));
      if (completionSummary) {
        this.taskRepo.updateCompletionSummary(task.id, completionSummary)
          .catch(err => log.warn('Failed to persist completionSummary to DB', { taskId: task.id, error: String(err) }));
      }
      if (reviewerId) {
        this.taskRepo.update(task.id, { reviewerId })
          .catch(err => log.warn('Failed to persist reviewer change to DB', { taskId: task.id, error: String(err) }));
      }
    }

    // Persist each task deliverable as a standalone Deliverable entity
    if (this.deliverableService && deliverables.length > 0) {
      const builderMode = this.detectBuilderMode(task.assignedAgentId);

      for (const d of deliverables) {
        if (d.type === 'branch') continue;

        let artifactType: BuilderArtifactType | undefined;
        let artifactData: Record<string, unknown> | undefined;
        let reference = d.reference;

        if (builderMode && d.reference) {
          // Builder agents write files directly via file_write — check the artifact directory
          const dirMap = { agent: 'agents', team: 'teams', skill: 'skills' } as const;
          const artBase = join(homedir(), '.markus', 'builder-artifacts', dirMap[builderMode]);
          const ref = d.reference;
          if (ref.startsWith(artBase) && existsSync(ref)) {
            const mfPath = join(ref, manifestFilename(builderMode as PackageType));
            if (existsSync(mfPath)) {
              artifactType = builderMode;
              try { artifactData = JSON.parse(readFileSync(mfPath, 'utf-8')); } catch { /* ignore */ }
              reference = ref;
            }
          }
        }

        this.deliverableService.create({
          type: d.type === 'directory' ? 'directory' : 'file',
          title: d.summary.slice(0, DELIVERABLE_TITLE_CHARS) || d.reference,
          summary: d.summary,
          reference,
          taskId: task.id,
          agentId: task.assignedAgentId,
          projectId: task.projectId,
          requirementId: task.requirementId,
          artifactType,
          artifactData,
          diffStats: d.diffStats,
          testResults: d.testResults,
        }).catch(err => log.warn('Failed to create deliverable entity', { taskId: task.id, error: String(err) }));
      }
    }

    // Publish deliverables to shared workspace so reviewers and other agents can access them
    if (this.sharedDataDir) {
      this.publishDeliverablestoShared(task, deliverables);
    }

    // Reviewer access to workspace is handled by the agent — the reviewer agent
    // reads deliverables and code via its own tools, not via workspace grants.

    if (reviewReport) {
      task.notes = task.notes ?? [];
      task.notes.push(`[${formatLocalTimestamp()} by System] Automated review: ${reviewReport.overallStatus} — ${reviewReport.summary}`);
    }

    this.auditService?.record({
      orgId: task.orgId,
      agentId: task.assignedAgentId,
      type: 'task_submitted_for_review',
      action: 'submit_for_review',
      detail: `Task "${task.title}" submitted for review`,
      taskId: task.id,
      projectId: task.projectId,
      success: true,
      metadata: { deliverableCount: deliverables.length, reviewReportStatus: reviewReport?.overallStatus },
    });

    this.tasksSubmittedForReview.add(task.id);

    // Transition to review — updateTaskStatus handles persistence, WS broadcast,
    // event emission, and reviewer notification
    this.updateTaskStatus(task.id, 'review', task.assignedAgentId, false, false, 'agent', 'Submitted for review');

    log.info(`Task submitted for review: ${task.title}`, { id: task.id });
    return task;
  }

  /**
   * Send a review notification to the specified reviewer agent with full task context.
   */
  private notifyReviewer(task: Task, reviewerId: string): void {
    if (!this.agentManager || !this.agentManager.hasAgent(reviewerId)) {
      log.warn('Reviewer agent not found, cannot notify', { taskId: task.id, reviewerId });
      return;
    }
    if (reviewerId === task.assignedAgentId) {
      log.warn('Reviewer is the same as assignee, skipping notification', { taskId: task.id, reviewerId });
      return;
    }

    // P1 · 根因 #1：评审通知去重键**轮次化**为 `${taskId}:r${round}`。
    // 旧实现 key 只有 taskId，且发送成功后立即删除 → 只能挡住「发送中」的并发重复，
    // 重启 / 跨进程即失效，也会把新一轮通知误抑制。轮次化 + 成功不删（仅失败删）
    // 后：同轮重复投递被抑制、新轮次自然放行。
    const reviewRound = task.executionRound ?? 1;
    const reviewKey = `${task.id}:r${reviewRound}`;
    if (this.activeReviews.has(reviewKey)) {
      log.info('Duplicate review notification suppressed for this round', {
        event: 'review_request_suppressed',
        taskId: task.id, round: reviewRound, reviewerId, reviewKey, count: 1,
      });
      return;
    }
    this.activeReviews.add(reviewKey);

    try {
      const assigneeName = task.assignedAgentId
        ? (this.agentManager.hasAgent(task.assignedAgentId)
          ? this.agentManager.getAgent(task.assignedAgentId).config.name
          : task.assignedAgentId)
        : 'unknown';

      // ── Review brief ──────────────────────────────────────────────────────────────
      // STABLE INSTRUCTION PREFIX FIRST, task facts at the tail. Three properties matter,
      // and all were violated before 2026-11-12:
      //
      //  1. A review is a DECISION, not an execution. The old brief bound "Approve" to
      //     `git merge` / `gh pr merge`, so a card that must not ship code (evidence
      //     archival, verification rulings) had no legal approve path — a conscientious
      //     reviewer could only stall in place.
      //  2. What a review turn may DO is decided by the task's own context, never by this
      //     prompt. Tasks are abstract: many are not code at all, and Markus serves many
      //     users with different mandates. So the brief never hard-codes an action policy
      //     ("never merge", "never publish"); it states the authority rule instead — judge
      //     by the card, ask when unclear, and never act without permission.
      //  3. The prefix must be identical for every review (prompt-cache friendliness).
      //     Variables live at the tail; no structural branch depends on task content.
      //
      // The full description was dropped as well: it made the message read like an
      // execution spec (7,143 chars in the 2026-11-11 incident) and the reviewer re-read
      // it on every retry. `task_get` is one call away.
      const parts: string[] = [];
      parts.push('[REVIEW REQUEST — DECISION REQUIRED]');
      parts.push('This is a review turn: your job is to decide, not to execute. Read what you need with `task_get`, then make exactly ONE call on this card:');
      parts.push('- **Approve** → `task_update` with status "completed" plus a review note stating what you verified.');
      parts.push('- **Request revision** → `task_update` with status "in_progress" plus a note stating exactly what must change.');
      parts.push('Approving does not authorise extra work. If a decision genuinely needs an additional action, do only what this task\'s own context authorises; if that is unclear, or the action goes beyond what the card authorises, ask the assignee, your supervisor, or a human — and until you have that answer, just review. Never act without permission.');
      parts.push('Ending the turn without one of those two calls leaves the review unresolved; it is escalated instead of retried indefinitely.');
      parts.push('');
      parts.push('---');
      parts.push(`Task: "${task.title}"`);
      parts.push(`Task ID: ${task.id}`);
      parts.push(`Review round: ${reviewRound}`);
      parts.push(`Submitted by: ${assigneeName}`);

      parts.push(`Completion summary: ${task.completionSummary ? task.completionSummary : '(none provided)'}`);

      const files = (task.deliverables ?? []).filter(d => d.type !== 'branch' && d.reference);
      if (files.length > 0) {
        parts.push('Deliverables:');
        for (const d of files.slice(0, REVIEWER_FILE_LIST_MAX)) {
          parts.push(`- [${d.type}] ${d.reference}${d.summary ? ` — ${d.summary}` : ''}`);
        }
        if (files.length > REVIEWER_FILE_LIST_MAX) {
          parts.push(`- … and ${files.length - REVIEWER_FILE_LIST_MAX} more (see task_get)`);
        }
      }

      // Include subtask status if any
      if (task.subtasks.length > 0) {
        const done = task.subtasks.filter(s => s.status === 'completed').length;
        parts.push('');
        parts.push(`**Subtasks:** ${done}/${task.subtasks.length} completed`);
        for (const sub of task.subtasks) {
          const check = sub.status === 'completed' ? '✓' : sub.status === 'cancelled' ? '✗' : '☐';
          parts.push(`- ${check} ${sub.title} (subtask_id: \`${sub.id}\`, status: ${sub.status})`);
        }
      }

      // Read-only code context so a code review can see the diff target. No write hint:
      // merging/releasing is the Owner's decision, never a review step.
      if (task.projectId && this.projectService) {
        const project = this.projectService.getProject(task.projectId);
        const repo = project?.repositories?.find(r => r.role === 'primary' && r.localPath) ?? project?.repositories?.find(r => r.localPath);
        if (repo?.localPath) {
          const branchName = `task/${task.id}`;
          parts.push('');
          parts.push('**Git Context:**');
          parts.push(`- Repository: \`${repo.localPath}\``);
          parts.push(`- Task branch: \`${branchName}\``);
          if (repo.defaultBranch) {
            parts.push(`- Base branch: \`${repo.defaultBranch}\``);
            parts.push(`- To see changes: \`cd ${repo.localPath} && git diff ${repo.defaultBranch}...${branchName}\``);
          }
        }
      }

      parts.push('');
      // The decision options are stated ONCE, in the stable prefix above. Repeating them
      // here is exactly how the old text contradicted itself: a second, merge-bound
      // definition of "Approve" appeared after the decision-only one, and a reviewer
      // facing a zero-code card had no legal path forward.
      parts.push('');
      parts.push(`CRITICAL: You MUST ONLY review this specific task (ID: ${task.id}). Do NOT change the status of any other task.`);

      const reviewMessage = parts.join('\n');
      const reviewerAgent = this.agentManager.getAgent(reviewerId);
      // P1：透传 `round` → mailbox 据此计算**跨进程幂等键**
      // `(agent_id, review_request, taskId, round)` 并做单播路由（只唤醒一个 waiter）。
      reviewerAgent.sendMessage(
        reviewMessage,
        task.assignedAgentId ?? 'system',
        { name: assigneeName, role: 'worker' },
        {
          sourceType: 'review_request',
          // 评审回合的形状由信号类型决定（mailboxScenario('review_request') = 'review'）。
          scenario: 'review',
          taskId: task.id,
          round: reviewRound,
          workUnitRef: WORK_UNIT_REF.task(task.id, reviewRound),
        },
      ).then(() => {
        // 成功：**保留**去重键（本轮重复 / 迟到投递应继续被抑制）；
        // 键在任务离开 review 时统一清理（见 cleanupOnLeaveStatus）。
      }).catch(err => {
        // 仅失败时移除，允许后续重试（否则一次投递失败会让本轮永久静默）。
        this.activeReviews.delete(reviewKey);
        log.warn('Failed to notify reviewer about review', { taskId: task.id, reviewerId, error: String(err) });
      });
      log.info('Notified reviewer about review', {
        event: 'review_request_dispatched',
        taskId: task.id, reviewerId, round: reviewRound, reviewKey,
        dedupKey: `review_request:${task.id}:${reviewRound}`,
        channel: 'mailbox-unicast',
      });
    } catch (err) {
      this.activeReviews.delete(reviewKey);
      log.warn('Failed to notify reviewer about review', { taskId: task.id, reviewerId, error: String(err) });
    }
  }

  // Workspace path derivation removed — agents manage their own workspaces.
  // The review service receives repo path and branch info directly.

  private detectBuilderMode(agentId?: string): BuilderArtifactType | undefined {
    if (!agentId || !this.agentManager) return undefined;
    try {
      const agents = this.agentManager.listAgents();
      const info = agents.find(a => a.id === agentId);
      if (!info) return undefined;
      const r = info.role.toLowerCase();
      if (r === 'agent father' || r === 'agent-father') return 'agent';
      if (r === 'team factory' || r === 'team-factory') return 'team';
      if (r === 'skill architect' || r === 'skill-architect') return 'skill';
      // Also detect via building skills (any agent with a building skill can produce artifacts)
      const agent = this.agentManager.getAgent(agentId);
      const skills = agent.config.skills;
      if (skills.includes('agent-building')) return 'agent';
      if (skills.includes('team-building')) return 'team';
      if (skills.includes('skill-building')) return 'skill';
    } catch { /* ignore */ }
    return undefined;
  }


  /**
   * Copy deliverable files/summaries to the shared workspace so reviewers
   * and other agents can access them without needing the worker's workspace.
   */
  private publishDeliverablestoShared(task: Task, deliverables: TaskDeliverable[]): void {
    if (!this.sharedDataDir) return;
    const taskSharedDir = join(this.sharedDataDir, 'tasks', task.id);
    mkdirSync(taskSharedDir, { recursive: true });

    // Write a manifest with task metadata and deliverable summaries
    const manifest = {
      taskId: task.id,
      title: task.title,
      assignedAgentId: task.assignedAgentId,
      projectId: task.projectId,
      publishedAt: new Date().toISOString(),
      deliverables: deliverables.map(d => ({
        type: d.type,
        reference: d.reference,
        summary: d.summary,
        diffStats: d.diffStats,
        testResults: d.testResults,
      })),
    };
    writeFileSync(join(taskSharedDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    // For file-type deliverables, try to copy the file to shared space
    for (const d of deliverables) {
      let src: string | undefined;
      if (d.type === 'file' && d.reference) {
        src = resolve(d.reference);
        if (existsSync(src)) {
          try {
            const destName = src.split('/').pop() ?? 'deliverable';
            cpSync(src, join(taskSharedDir, destName), { recursive: true });
          } catch (err) {
            log.warn('Failed to copy deliverable to shared space', { taskId: task.id, ref: d.reference, error: String(err) });
          }
        }
      }
      // For file types without a physical path, write the summary as a file
      if (d.type === 'file' && d.summary && src && !existsSync(src)) {
        const baseName = d.reference.split('/').pop() ?? 'deliverable';
        const safeName = baseName.replace(/[^a-zA-Z0-9_\u4e00-\u9fff.-]/g, '_').slice(0, 80);
        writeFileSync(join(taskSharedDir, `${safeName}.md`), d.summary);
      }
    }

    log.info('Deliverables published to shared workspace', { taskId: task.id, dir: taskSharedDir });
  }

  /**
   * A reviewer is allowed to review a task when:
   *  1. They are the reviewer explicitly recorded on the task (task.reviewerId) — the
   *     task's governance contract, validated at creation and changeable only via
   *     updateTask (audited). Without this, a reviewer assigned from outside the
   *     assignee's team (cross-team specialist, or an agent with no team membership)
   *     could never accept/reject the very task they were assigned to review.
   *  2. They created the task.
   *  3. They manage the team the assignee belongs to.
   * Human reviewers (agents not tracked in agentManager) are unrestricted.
   */
  private isReviewerAllowedForTask(reviewerId: string, task: Task): boolean {
    if (!this.agentManager || !this.orgService) return true;
    if (!this.agentManager.hasAgent(reviewerId)) return true;

    // The reviewer explicitly recorded on the task is always trusted.
    if (task.reviewerId === reviewerId) return true;

    if (task.createdBy === reviewerId) return true;

    if (!task.assignedAgentId) return true;

    const teams = this.orgService.listTeams(task.orgId);
    for (const team of teams) {
      if (team.managerId === reviewerId && team.memberAgentIds.includes(task.assignedAgentId)) {
        return true;
      }
    }

    return false;
  }

  private assertReviewerAllowed(reviewerId: string, task: Task): void {
    if (!this.isReviewerAllowedForTask(reviewerId, task)) {
      const reviewerName = this.agentManager?.hasAgent(reviewerId)
        ? this.agentManager.getAgent(reviewerId).config.name
        : reviewerId;
      throw new Error(
        `Agent "${reviewerName}" (${reviewerId}) is not allowed to review task "${task.title}". ` +
        `Reviewers must be the task's recorded reviewer, the task creator, or the assignee's team manager.`
      );
    }
  }

  // ─── P1 · 评审收口幂等（根因 #1）────────────────────────────────────────

  /** 评审收口记录上限（FIFO 淘汰最旧），避免长期运行内存无界增长。 */
  private static readonly REVIEW_SETTLEMENTS_MAX = 1000;

  /**
   * 进入 review 时登记本轮评审的幂等键（P1 · 根因 #1）。
   * 无论评审人是 agent 还是 human 都登记，保证收口幂等判定的 round 语义一致。
   */
  private recordReviewEntry(task: Task, from: TaskStatus, to: TaskStatus): void {
    if (to !== 'review' || from === 'review') return;
    this.reviewSettlements.set(task.id, {
      round: task.executionRound ?? 1,
      verdict: 'pending',
      at: new Date().toISOString(),
    });
    this.pruneReviewSettlements();
  }

  /**
   * 登记某轮评审已收口（P1 · 根因 #1）。
   *
   * 必须在 `requestRevision` 自增 executionRound **之前**调用 —— 记录的 round
   * 是「被评审的轮次」。
   */
  private markReviewSettled(task: Task, verdict: 'approved' | 'revision', by?: string): void {
    this.reviewSettlements.set(task.id, {
      round: task.executionRound ?? 1,
      verdict,
      at: new Date().toISOString(),
      by,
    });
    this.pruneReviewSettlements();
  }

  private pruneReviewSettlements(): void {
    if (this.reviewSettlements.size <= TaskService.REVIEW_SETTLEMENTS_MAX) return;
    const entries = [...this.reviewSettlements.entries()]
      .sort((a, b) => a[1].at.localeCompare(b[1].at));
    const excess = this.reviewSettlements.size - TaskService.REVIEW_SETTLEMENTS_MAX;
    for (let i = 0; i < excess; i++) this.reviewSettlements.delete(entries[i]![0]);
  }

  /**
   * 判断本次收口请求是否为**已收口轮次的重复 / 迟到**调用。
   *
   * 返回 `undefined` = 不适用幂等短路 → 交给原有校验（抛错）处理，保持既有语义不变。
   * 三条同时满足才判定为重复/迟到：
   *   1. 任务当前**不在 review**（否则是正常评审路径）
   *   2. 存在该任务的收口记录且 verdict 已定（approved / revision）
   *   3. 记录轮次 <= 当前 executionRound（否则记录陈旧，不适用）
   */
  private resolveSettledReview(
    taskId: string, currentStatus: TaskStatus,
  ): { round: number; verdict: 'approved' | 'revision' } | undefined {
    if (currentStatus === 'review') return undefined;
    const s = this.reviewSettlements.get(taskId);
    if (!s || s.verdict === 'pending') return undefined;
    const currentRound = this.tasks.get(taskId)?.executionRound ?? 1;
    if (s.round > currentRound) return undefined;
    return { round: s.round, verdict: s.verdict };
  }

  /** 清理某任务的全部评审通知去重键（`${taskId}:r{n}`）。 */
  private clearActiveReviews(taskId: string): void {
    const prefix = `${taskId}:r`;
    for (const key of [...this.activeReviews]) {
      if (key === taskId || key.startsWith(prefix)) this.activeReviews.delete(key);
    }
  }

  acceptTask(taskId: string, reviewerId?: string, notes?: string): Task {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    // 授权校验**先于**幂等短路：非评审人不得因「已收口」而得到成功语义的返回。
    if (reviewerId && task.assignedAgentId && reviewerId === task.assignedAgentId) {
      throw new Error(`Agent ${reviewerId} cannot accept their own task.`);
    }
    if (reviewerId) {
      this.assertReviewerAllowed(reviewerId, task);
    }

    // P1 幂等（根因 #1）：重复 / 迟到的 approve —— 该 (taskId, round) 已收口 →
    // 返回当前状态，**不产生第二次状态转移**（也不重复记 audit / 触发 reflection）。
    const settled = this.resolveSettledReview(task.id, task.status);
    if (settled) {
      log.info('Duplicate/late review approval ignored — returning current state', {
        event: 'review_settlement_idempotent', taskId: task.id, round: settled.round,
        settledVerdict: settled.verdict, currentStatus: task.status, reviewerId, count: 1,
      });
      return task;
    }

    if (task.status !== 'review') {
      throw new Error(`Task ${taskId} is in ${task.status} status, cannot accept`);
    }

    // approved_with_notes: persist notes, still complete (STATE-MACHINES Spec)
    if (notes?.trim()) {
      task.notes = task.notes ?? [];
      const stamp = new Date().toISOString();
      task.notes.push(`[${stamp}] approved_with_notes: ${notes.trim()}`);
      (task as { reviewVerdict?: string }).reviewVerdict = 'approved_with_notes';
      if (this.taskRepo) {
        this.taskRepo.update(task.id, { notes: task.notes })
          .catch(err => log.warn('Failed to persist approved_with_notes', { error: String(err) }));
      }
    } else {
      (task as { reviewVerdict?: string }).reviewVerdict = 'approved';
    }

    // P1：先登记「本轮已按 approve 收口」再转移状态 —— 后续同 (taskId, round)
    // 的重复 / 迟到 approve·revision 将被幂等短路（返回当前状态，不再转移）。
    this.markReviewSettled(task, 'approved', reviewerId);

    // Transition to completed — updateTaskStatus handles all side effects
    this.updateTaskStatus(
      task.id,
      'completed',
      reviewerId,
      false,
      false,
      'agent',
      notes?.trim() ? `Review accepted with notes: ${notes.trim().slice(0, 200)}` : 'Review accepted',
    );

    this.auditService?.record({
      orgId: task.orgId,
      agentId: reviewerId,
      type: 'task_review_accepted',
      action: notes?.trim() ? 'accept_task_with_notes' : 'accept_task',
      detail: notes?.trim()
        ? `Task "${task.title}" accepted with notes`
        : `Task "${task.title}" accepted and completed`,
      taskId: task.id,
      projectId: task.projectId,
      success: true,
      metadata: { workerAgentId: task.assignedAgentId, notes: notes?.trim() },
    });

    // 反思不在这里触发：由 `updateTaskStatus()` 在 `review → completed` 迁移处统一发
    // （含“评审 agent 用 task_update 工具直接写 completed”这条主路径）。

    log.info(`Task accepted and completed: ${task.title}`, { id: task.id, withNotes: !!notes?.trim() });
    return task;
  }

  private reflectionCountByAgent = new Map<string, { date: string; count: number }>();

  private isReflectionRateLimited(agentId: string): boolean {
    const today = new Date().toISOString().slice(0, 10);
    const entry = this.reflectionCountByAgent.get(agentId);
    if (!entry || entry.date !== today) {
      this.reflectionCountByAgent.set(agentId, { date: today, count: 1 });
      return false;
    }
    if (entry.count >= 5) return true;
    entry.count++;
    return false;
  }

  private triggerPostTaskReflection(task: Task): void {
    // 【为什么必须 try/catch】`getAgent()` 对**未加载**的 agent 是 throw（`Agent not found`），
    // 而不是返回 undefined。调用点在 `acceptTask()` 的收尾，没有 catch —— 于是 worker 被
    // 停掉的卡一旦被验收，反思既不发生、也没有任何日志（“反思最近没触发”的头号假象）。
    // 反思是可选的增值动作：拿不到 agent 就跳过并留一条可查的日志，绝不把验收搞挂。
    const agent = (() => {
      try {
        return this.agentManager ? this.agentManager.getAgent(task.assignedAgentId) : null;
      } catch {
        log.info('Skipping post-task reflection — worker agent is not loaded', {
          taskId: task.id, agentId: task.assignedAgentId,
        });
        return null;
      }
    })();
    if (!agent) return;

    if (this.isReflectionRateLimited(task.assignedAgentId)) {
      log.debug('Skipping reflection — daily limit reached', { agentId: task.assignedAgentId });
      return;
    }

    const hadRevisions = (task.executionRound ?? 1) > 1;
    // LEARNING-LOOP §2: known count < 5 without other predicates skips;
    // missing telemetry is transitional — still distill (cannot force-fire on known-zero).
    const rawToolCount = (task as { toolCallCount?: number }).toolCallCount;
    const hasKnownToolCount = typeof rawToolCount === 'number' && Number.isFinite(rawToolCount);
    const toolCallCount = hasKnownToolCount ? rawToolCount : 0;
    // Accept path leaves task.status === 'completed'. Never distill on failed.
    const shouldDistill = (
      shouldDistillTask({
        toolCallCount,
        hadRejection: hadRevisions,
        similarTaskCount: 0,
        status: 'completed',
      }) || !hasKnownToolCount
    );
    if (!shouldDistill) {
      log.debug('Skipping distillation — predicates not met', { taskId: task.id, toolCallCount });
      return;
    }

    // Build execution trace summary from available task data
    const traceParts: string[] = [];
    traceParts.push(`- Execution rounds: ${task.executionRound ?? 1}`);
    if (task.startedAt && task.completedAt) {
      const durationMin = Math.round(
        (new Date(task.completedAt).getTime() - new Date(task.startedAt).getTime()) / 60_000
      );
      traceParts.push(`- Duration: ~${durationMin} min`);
    }
    if (task.result?.summary) {
      traceParts.push(`- Result summary: ${task.result.summary.slice(0, 300)}`);
    }

    const recentNotes = (task.notes ?? []).slice(-8);
    if (recentNotes.length > 0) {
      traceParts.push('- Recent notes (oldest→newest):');
      for (const note of recentNotes) {
        traceParts.push(`  • ${note.slice(0, 200)}`);
      }
    }
    const traceSection = traceParts.join('\n');

    // Distillation only on completed (caller is accept path). Failed waits for completion.
    const prompt = buildDistillationPrompt({
      taskId: task.id,
      title: task.title,
      kind: hadRevisions ? 'revision' : 'success',
      executionRound: task.executionRound,
      traceSection,
    });

    const isManager = agent.config?.agentRole === 'manager';
    void agent.sendMessage(prompt, undefined, undefined, {
      sourceType: 'system_event',
      sessionId: `sys_${agent.id}_${Date.now()}`,
      scenario: 'distillation',
      // 【归属必须由生产者给】这条反思「关于哪个任务」在发起的这一刻就是结构事实
      // （`task.id`），所以直接交给 `options.taskId` → `payload.taskId`。
      // 之前不传，工作记录的路由器只能把它当成「无实体」→ 落进「历史记录」，
      // 而标题里明明写着 `Task "…" (ID: tsk_…)`。从正文里再抠 id 是 in-band 推断，
      // 一旦抠错没人发现 —— 结构只能由生产者给。
      taskId: task.id,
      allowedTools: getDistillationAllowlist(isManager),
    }).catch(err => {
      log.warn('Post-task reflection failed', { taskId: task.id, error: String(err) });
    });
  }

  async requestRevision(taskId: string, reason: string, author?: string): Promise<Task> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    // 授权校验**先于**幂等短路（非评审人仍被拒，不因已收口而获得成功语义）。
    if (author) {
      this.assertReviewerAllowed(author, task);
    }

    // P1 幂等（根因 #1）：重复 / 迟到的 revision —— 该 (taskId, round) 已收口 →
    // 返回当前状态。**关键：不得再次自增 executionRound**（否则一条迟到的
    // revision 会凭空多开一轮执行，正是实测中「逐轮空转」的来源）。
    const settled = this.resolveSettledReview(task.id, task.status);
    if (settled) {
      log.info('Duplicate/late revision request ignored — returning current state', {
        event: 'review_settlement_idempotent', taskId: task.id, round: settled.round,
        settledVerdict: settled.verdict, currentStatus: task.status, author, count: 1,
      });
      return task;
    }

    if (task.status !== 'review') {
      throw new Error(`Task ${taskId} is in ${task.status} status, cannot request revision`);
    }

    // 第九刀 C9-E · 终态钩子 2：agent 打回必须有结构化的 `task.rejection_reason`。
    this.assertRejectionReason(task, author);

    // ── 身份：`author` 是**动作发起者的 id**，不是显示名 ──────────────────────
    // 历史 bug（2026-10-24）：这个参数被直接当名字写进 notes（`by ${author}`），
    // 而 agent 路径传的是 agentId → 界面上出现「by agt_41fba4fa…」这种裸 ID；
    // 同一次打回在评论里又被硬编码成 'Review System'，真名反而丢了。
    // 现在 id / 类型 / 显示名三者独立，显示名**只从 resolver 取**。
    const actorId = author ?? 'system';
    const actorType: 'human' | 'agent' | 'system' = author
      ? this.resolveActorTypeForGuard(author)
      : 'system';
    const actorName = author ? (this.resolveActorName(actorId, actorType) ?? actorId) : 'System';

    // P1：登记收口**必须在自增 executionRound 之前**（round = 被评审轮次）。
    this.markReviewSettled(task, 'revision', actorId);
    task.executionRound = (task.executionRound ?? 1) + 1;

    if (this.taskRepo) {
      (this.taskRepo as any).updateExecutionRound?.(task.id, task.executionRound)
        ?.catch?.((err: Error) => log.warn('Failed to persist execution round', { taskId: task.id, error: String(err) }));
    }

    // ── 单一事实源：打回正文只写进**评论**（带真实评审人身份）────────────────
    // 旧实现把同一段正文写三份：task.notes 全文、评论全文、statusHistory.reason
    // 再塞 200 字。前端 Work 时间线把 notes 与 comments 合并渲染 → 同一段打回
    // 出现两条一模一样的记录（其中 notes 那条还把 agentId 当名字显示）。
    // 现在：评论是唯一载体；notes 不再写副本；状态历史的 reason 只放短标签。
    // 下轮执行的上下文从评论读取（runTask 的 prevComments），信息一点不丢。
    if (this.taskCommentRepo) {
      try {
        await this.postTaskComment(
          task.id,
          actorId,
          actorName,
          `**打回（第 ${task.executionRound} 轮）**\n\n${reason}`,
          // 不 @ 任何人：交付/唤醒由随后的状态迁移负责，评论通道不得为同一
          // 事实再扇出一次通知（否则每次打回都多一轮 agent 唤醒）。
          undefined,
          undefined,
          {
            authorType: actorType,
            // 交付由随后的状态迁移负责 → 评论通道不得为同一事实再扇出一次通知。
            commentKind: 'decision_record',
          },
        );
      } catch (err) {
        log.warn('Failed to persist revision comment', { taskId: task.id, error: String(err) });
      }
    }

    const reviewerActor = author ?? task.reviewerId;
    this.auditService?.record({
      orgId: task.orgId,
      agentId: reviewerActor ?? task.assignedAgentId,
      type: 'task_review_revision_requested',
      action: 'request_revision',
      detail: `Revision requested for task "${task.title}" (round ${task.executionRound}): ${reason.slice(0, REVISION_REASON_CHARS)}`,
      taskId: task.id,
      projectId: task.projectId,
      success: true,
      metadata: { reason, executionRound: task.executionRound, workerAgentId: task.assignedAgentId },
    });

    // Transition directly to in_progress (auto re-execute).
    // reason 只是状态历史的一行标签 —— 正文在评论里，不在这里重复。
    this.updateTaskStatus(
      task.id, 'in_progress', author, false, false, actorType,
      `Revision requested (round ${task.executionRound})`,
    );
    log.info(`Revision requested, auto-restarting task: ${task.title}`, { id: task.id, reason, round: task.executionRound, actorId, actorType });
    return task;
  }

  archiveTask(taskId: string, archivedBy?: string, archivedByType?: 'human' | 'agent' | 'system'): Task {
    const task = this.updateTaskStatus(taskId, 'archived', archivedBy, false, false, archivedByType ?? 'system', 'Archived');
    if (task.taskType === 'scheduled' && task.scheduleConfig && !task.scheduleConfig.paused) {
      task.scheduleConfig.paused = true;
      this.updateScheduleConfig(taskId, task.scheduleConfig)
        .catch(err => log.warn('Failed to pause schedule on archive', { taskId, error: String(err) }));
    }
    return task;
  }

  // ─── Duplicate Detection & Board Health ───────────────────────────────────

  private normalizeTitle(title: string): string {
    return title.toLowerCase().trim().replace(/\s+/g, ' ');
  }

  private titlesAreSimilar(a: string, b: string): boolean {
    const na = this.normalizeTitle(a);
    const nb = this.normalizeTitle(b);
    if (na === nb) return true;

    // Containment: one title fully contains the other (meaningful overlap)
    const shorter = na.length <= nb.length ? na : nb;
    const longer = na.length <= nb.length ? nb : na;
    if (shorter.length >= 10 && longer.includes(shorter)) return true;

    // Levenshtein distance ratio — require > 0.85 similarity and minimum length
    const maxLen = Math.max(na.length, nb.length);
    if (maxLen < 10) return na === nb;
    const dist = this.levenshteinDistance(na, nb);
    return 1 - dist / maxLen > 0.85;
  }

  private levenshteinDistance(a: string, b: string): number {
    const m = a.length;
    const n = b.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
    return dp[m][n];
  }

  /**
   * Find groups of suspected duplicate tasks among pending/assigned tasks.
   * Groups tasks by (requirementId, assignedAgentId) then compares titles.
   */
  findDuplicateTasks(orgId: string): Array<{
    group: string;
    tasks: Array<{ id: string; title: string; status: string; createdAt: string }>;
  }> {
    const candidates = [...this.tasks.values()].filter(
      t => t.orgId === orgId && ['pending', 'blocked', 'in_progress'].includes(t.status)
    );

    // Group by (requirementId || 'none', assignedAgentId || 'unassigned')
    const groups = new Map<string, Task[]>();
    for (const task of candidates) {
      const key = `${task.requirementId ?? 'none'}:${task.assignedAgentId ?? 'unassigned'}`;
      const arr = groups.get(key) ?? [];
      arr.push(task);
      groups.set(key, arr);
    }

    const duplicateGroups: Array<{
      group: string;
      tasks: Array<{ id: string; title: string; status: string; createdAt: string }>;
    }> = [];

    for (const [groupKey, tasksInGroup] of groups) {
      if (tasksInGroup.length < 2) continue;

      // Find clusters of similar titles within this group
      const visited = new Set<string>();
      for (let i = 0; i < tasksInGroup.length; i++) {
        if (visited.has(tasksInGroup[i].id)) continue;
        const cluster: Task[] = [tasksInGroup[i]];
        visited.add(tasksInGroup[i].id);

        for (let j = i + 1; j < tasksInGroup.length; j++) {
          if (visited.has(tasksInGroup[j].id)) continue;
          if (this.titlesAreSimilar(tasksInGroup[i].title, tasksInGroup[j].title)) {
            cluster.push(tasksInGroup[j]);
            visited.add(tasksInGroup[j].id);
          }
        }

        if (cluster.length >= 2) {
          duplicateGroups.push({
            group: groupKey,
            tasks: cluster.map(t => ({
              id: t.id,
              title: t.title,
              status: t.status,
              createdAt: t.createdAt,
            })),
          });
        }
      }
    }

    return duplicateGroups;
  }

  /**
   * Auto-cancel duplicate pending/assigned tasks.
   * Keeps the oldest task in each duplicate group and cancels the rest.
   */
  cleanupDuplicateTasks(orgId: string): { cancelledIds: string[]; count: number } {
    const groups = this.findDuplicateTasks(orgId);
    const cancelledIds: string[] = [];

    for (const group of groups) {
      // Sort by createdAt ascending — keep the oldest
      const sorted = [...group.tasks].sort(
        (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
      const keeper = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        const dup = sorted[i];
        try {
          this.addTaskNote(dup.id, `Auto-cancelled: duplicate of task ${keeper.id} ("${keeper.title}")`, 'System');
          this.updateTaskStatus(dup.id, 'cancelled');
          cancelledIds.push(dup.id);
          log.info(`Auto-cancelled duplicate task`, { cancelledId: dup.id, keeperId: keeper.id });
        } catch (err) {
          log.warn('Failed to cancel duplicate task', { taskId: dup.id, error: String(err) });
        }
      }
    }

    return { cancelledIds, count: cancelledIds.length };
  }

  /**
   * Get a health summary of the task board for manager review.
   */
  getTaskBoardHealth(orgId: string): Record<string, unknown> {
    const allTasks = [...this.tasks.values()].filter(t => t.orgId === orgId);
    const now = Date.now();

    const statusCounts: Record<string, number> = {};
    for (const t of allTasks) {
      statusCounts[t.status] = (statusCounts[t.status] ?? 0) + 1;
    }

    // Duplicates
    const duplicateGroups = this.findDuplicateTasks(orgId);

    // Stale blocked tasks (blocked > 24h)
    const staleBlocked = allTasks
      .filter(t => {
        if (t.status !== 'blocked') return false;
        const age = now - new Date(t.updatedAt).getTime();
        return age > 24 * 60 * 60 * 1000;
      })
      .map(t => ({ id: t.id, title: t.title, blockedSinceHours: Math.round((now - new Date(t.updatedAt).getTime()) / 3600000) }));

    // Stale pending tasks (waiting > 48h)
    const staleAssigned = allTasks
      .filter(t => {
        if (t.status !== 'pending') return false;
        const age = now - new Date(t.updatedAt).getTime();
        return age > 48 * 60 * 60 * 1000;
      })
      .map(t => ({ id: t.id, title: t.title, assignedAgentId: t.assignedAgentId, assignedSinceHours: Math.round((now - new Date(t.updatedAt).getTime()) / 3600000) }));

    // Agent workload
    const agentLoad = new Map<string, { active: number; total: number }>();
    for (const t of allTasks) {
      if (!t.assignedAgentId) continue;
      const entry = agentLoad.get(t.assignedAgentId) ?? { active: 0, total: 0 };
      entry.total++;
      if (['in_progress', 'blocked', 'review'].includes(t.status)) entry.active++;
      agentLoad.set(t.assignedAgentId, entry);
    }

    return {
      totalTasks: allTasks.length,
      statusCounts,
      duplicateGroups: duplicateGroups.length,
      duplicateDetails: duplicateGroups,
      staleBlocked,
      staleAssigned,
      agentWorkload: Object.fromEntries(agentLoad),
    };
  }

  // ── Scheduled Task Support ──

  listScheduledTasks(): Task[] {
    return Array.from(this.tasks.values()).filter(t => t.taskType === 'scheduled');
  }

  async updateScheduleConfig(taskIdStr: string, config: ScheduleConfig): Promise<void> {
    const task = this.tasks.get(taskIdStr);
    if (!task) return;
    task.scheduleConfig = config;
    task.updatedAt = new Date().toISOString();
    if (this.taskRepo) {
      await this.taskRepo.update(taskIdStr, { scheduleConfig: config as unknown as Record<string, unknown> });
    }
    this.ws?.broadcastTaskUpdate(taskIdStr, task.status, { title: task.title });
    this.markBoardDirty(task.orgId);
  }

  /**
   * Update user-editable schedule fields (every, cron, maxRuns, timezone)
   * and recompute nextRunAt. Does NOT touch runtime fields like currentRuns/lastRunAt/paused.
   */
  async updateScheduleFields(taskIdStr: string, fields: { every?: string; cron?: string; maxRuns?: number; timezone?: string }): Promise<Task> {
    const task = this.tasks.get(taskIdStr);
    if (!task) throw new Error(`Task not found: ${taskIdStr}`);
    if (task.taskType !== 'scheduled' || !task.scheduleConfig) {
      throw new Error('Task is not a scheduled task');
    }
    const updated: ScheduleConfig = { ...task.scheduleConfig };
    if (fields.every !== undefined) { updated.every = fields.every; updated.cron = undefined; updated.runAt = undefined; }
    if (fields.cron !== undefined) { updated.cron = fields.cron; updated.every = undefined; updated.runAt = undefined; }
    if (fields.maxRuns !== undefined) updated.maxRuns = fields.maxRuns > 0 ? fields.maxRuns : undefined;
    if (fields.timezone !== undefined) updated.timezone = fields.timezone;
    updated.nextRunAt = computeNextRunFromConfig(updated);
    await this.updateScheduleConfig(taskIdStr, updated);
    return task;
  }

  /**
   * Advance the schedule config for a task run (increment currentRuns,
   * set lastRunAt, compute nextRunAt). Used by both ScheduledTaskRunner
   * and the run-now API endpoint to keep schedule state consistent.
   */
  async advanceScheduleConfig(taskIdStr: string): Promise<void> {
    const task = this.tasks.get(taskIdStr);
    if (!task?.scheduleConfig) return;
    const config = task.scheduleConfig;
    const now = new Date();
    const updatedConfig: ScheduleConfig = {
      ...config,
      currentRuns: (config.currentRuns ?? 0) + 1,
      lastRunAt: now.toISOString(),
      nextRunAt: computeNextRunFromConfig(config, now),
    };
    await this.updateScheduleConfig(taskIdStr, updatedConfig);
  }

  /**
   * Retry a task with a completely fresh start — new execution round, new session,
   * NO previous execution context. Used when the user explicitly wants to discard
   * the previous attempt and start clean.
   */
  async retryTaskFresh(taskIdStr: string): Promise<Task> {
    const task = this.tasks.get(taskIdStr);
    if (!task) throw new Error(`Task not found: ${taskIdStr}`);
    if (!['in_progress', 'failed', 'blocked', 'review'].includes(task.status)) {
      throw new TaskServiceError('TASK_NOT_RETRYABLE', `Cannot retry task in ${task.status} status`, { status: task.status });
    }
    // A retry must not bypass unfinished dependencies — the task would start
    // without the outputs it needs. Surface a friendly, localizable error.
    if (task.blockedBy?.length && !this.areBlockersSatisfied(task)) {
      const unresolved = (task.blockedBy ?? []).filter(blockerId => {
        const blocker = this.tasks.get(blockerId);
        return !blocker || (blocker.status !== 'completed' && blocker.status !== 'archived');
      });
      const names = unresolved.map(blockerId => {
        const b = this.tasks.get(blockerId);
        return b ? `"${b.title}"` : blockerId;
      });
      throw new TaskServiceError(
        'TASK_BLOCKED',
        `Task is blocked by unfinished dependencies: ${names.join(', ')}. Complete these dependencies first.`,
        { dependencies: unresolved, dependencyTitles: unresolved.map(d => this.tasks.get(d)?.title).filter(Boolean) },
      );
    }

    // ── 修订轮（§8.4 #9）：**terminate-then-start**（取代 cancel-and-replace）───────
    // 旧实现：先 `existing.cancelled = true` → 立即 `runTaskFresh`，而闸的判据正是
    // `!token.cancelled` → 闸被**自身取消旁路** → 旧执行 drain 期照起新会话 =
    // 第二个 worktree 写入方（CTO 裁定「仍保留 cancel-and-replace」的唯一存活路径）。
    // 现有：仅**请求**协作式终止（token 只作取消信号，不再参与闸判定），随后以
    // retry-fresh 意图走统一派发入口 —— 旧纪元未**实际 settle**则延后重放，
    // settle（CAS）后由 re-arm 再过同一单飞闸触发，峰值并发恒为 1。
    const liveExec = this.getLiveExecution(taskIdStr);
    if (liveExec) cancelExecutionToken(liveExec.cancelToken, 'superseded');

    // Purge queued informational status updates for this task before the fresh start
    if (task.assignedAgentId && this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(task.assignedAgentId);
        agent.dropStaleStatusUpdates(taskIdStr);
      } catch { /* agent not found — skip */ }
    }

    task.executionRound = (task.executionRound ?? 1) + 1;
    task.result = undefined;
    task.startedAt = undefined;
    task.completedAt = undefined;
    task.notes = task.notes ?? [];
    task.notes.push(`[${formatLocalTimestamp(new Date())}] Fresh retry requested (round ${task.executionRound}) — starting without previous execution context`);

    if (this.taskRepo) {
      (this.taskRepo as any).clearForRerun?.(task.id, task.executionRound)
        ?.catch?.((err: Error) => log.warn('Failed to persist fresh retry reset', { taskId: task.id, error: String(err) }));
      this.taskRepo.update(task.id, { notes: task.notes })
        .catch(err => log.warn('Failed to persist retry notes', { error: String(err) }));
    }

    // Transition via updateTaskStatus (skip auto-start; the fresh start is requested below)
    this.updateTaskStatus(taskIdStr, 'in_progress', undefined, true, true, 'system', 'Retry (fresh start)', undefined, true);
    // `updateTaskStatus` 在 status 未变时是 no-op（例如 in_progress 上重试）——但 round/notes
    // 已经改过，行确实变了。显式标脏，别把「不算迁移」误当「没有改动」。
    this.markBoardDirty(task.orgId);

    // Start execution WITHOUT previous context —— terminate-then-start：旧执行实际 settle 后才起。
    if (this.agentManager) {
      setImmediate(() => {
        this.runTaskFresh(task.id, 'retry-fresh').catch(err =>
          log.warn('Failed to start fresh retry', { taskId: task.id, error: String(err) })
        );
      });
    }
    return task;
  }

  /**
   * Run a task without loading any previous execution context.
   * Only the task's own description, notes, and dependency context are included.
   */
  private async runTaskFresh(taskId: string, intent: TaskDispatchIntent = 'retry-fresh'): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (!task.assignedAgentId) throw new Error(`Task ${taskId} has no assigned agent`);
    if (!this.agentManager) throw new Error('AgentManager not set');

    if (task.status !== 'in_progress') {
      log.warn('runTaskFresh called but task not in in_progress state, skipping', {
        taskId, currentStatus: task.status,
      });
      return;
    }

    // T2 · 派发侧实体独占（与 runTask 共用同一「在飞登记表」→ 跨入口生效；settle 语义同前）。
    const liveOwnerFresh = this.getLiveExecution(taskId);
    if (liveOwnerFresh) {
      if (DEFERRABLE_DISPATCH_INTENTS.has(intent)) {
        // 调度意图：旧执行 drain 期不得被拦 → 延后重放（fresh → re-arm 时走 runTaskFresh）。
        this.deferTaskDispatch(taskId, intent, {
          fresh: true, round: task.executionRound ?? 1,
        }, liveOwnerFresh);
        return;
      }
      this.logDuplicateDispatchRejected(taskId, task.assignedAgentId, liveOwnerFresh, intent);
      return;
    }

    const agent = this.agentManager.getAgent(task.assignedAgentId);
    // 定义性缺省（从未执行过 = 第 1 轮）：同 `runTask` —— 派发侧是唯一合法缺省点。
    const executionRound = task.executionRound ?? 1;

    const cancelToken = { cancelled: false };
    this.taskCancelTokens.set(taskId, cancelToken);
    const executionRecordFresh = this.registerTaskExecution(taskId, executionRound, intent, cancelToken);

    // Build dependency context (same as runTask)
    let dependencyContext = '';
    if (task.blockedBy?.length) {
      const depSections: string[] = [];
      for (const depId of task.blockedBy) {
        const depTask = this.tasks.get(depId);
        if (!depTask) continue;
        const lines: string[] = [`### Dependency: ${depTask.title} (ID: ${depId}, status: ${depTask.status})`];
        if (depTask.description) lines.push(`**Description:** ${depTask.description.slice(0, PROMPT_DEP_DESC_CHARS)}`);
        if (depTask.notes?.length) {
          lines.push('**Notes (most recent first):**');
          for (const note of depTask.notes.slice(-PROMPT_DEP_NOTES_MAX).reverse()) lines.push(`- ${note.slice(0, PROMPT_DEP_NOTE_CHARS)}`);
        }
        if (depTask.completionSummary) {
          lines.push(`**Completion Summary:** ${depTask.completionSummary}`);
        }
        if (depTask.deliverables?.length) {
          const files = depTask.deliverables.filter(d => d.type !== 'branch' && d.reference);
          if (files.length > 0) {
            lines.push('**Deliverables (review these for background context):**');
            for (const d of files) {
              const refInfo = d.type === 'file' ? ` — File: \`${d.reference}\` (use \`file_read\` to inspect)` :
                              d.reference ? ` — ref: \`${d.reference}\`` : '';
              lines.push(`- ${d.summary ?? '(no summary)'}${refInfo}`);
            }
          }
        }
        depSections.push(lines.join('\n'));
      }
      if (depSections.length > 0) {
        dependencyContext = [
          '## ⚠ Dependency Tasks — READ THESE FIRST', '',
          ...depSections, '', '---', '',
        ].join('\n');
      }
    }

    // Build goal ancestry context (same as runTask)
    let goalContext = '';
    if (task.requirementId && this.requirementService) {
      const req = this.requirementService.getRequirement(task.requirementId);
      if (req) {
        const goalLines: string[] = ['## Goal Context'];
        if (task.projectId && this.projectService) {
          const project = this.projectService.getProject(task.projectId);
          if (project) {
            goalLines.push(`**Project:** ${project.name} — ${project.description.slice(0, PROMPT_PROJECT_DESC_CHARS)}`);
          }
        }
        goalLines.push(`**Requirement:** ${req.title}`);
        if (req.description) {
          goalLines.push(`**Requirement Description:** ${req.description.slice(0, PROMPT_REQUIREMENT_DESC_CHARS)}`);
        }
        goalLines.push('');
        goalLines.push('Keep this goal context in mind. Your task should directly advance this requirement.');
        goalLines.push('', '---', '');
        goalContext = goalLines.join('\n');
      }
    }

    // Notes section only (no previous execution context)
    let notesSection = '';
    if (task.notes?.length) {
      const recentNotes = task.notes.slice(-PROMPT_TASK_NOTES_MAX);
      const noteLines: string[] = ['## Task Notes'];
      noteLines.push(...recentNotes.map(n => `- ${n.slice(0, PROMPT_TASK_NOTE_CHARS)}`), '', '---', '');
      notesSection = noteLines.join('\n');
    }

    // Include existing subtasks so the agent knows what was already decomposed
    let subtaskSection = '';
    if (task.subtasks.length > 0) {
      const done = task.subtasks.filter(s => s.status === 'completed').length;
      const subLines: string[] = [
        '## Subtasks',
        `Progress: ${done}/${task.subtasks.length} completed`,
        '',
      ];
      for (const sub of task.subtasks) {
        const check = sub.status === 'completed' ? '✓' : sub.status === 'cancelled' ? '✗' : '☐';
        subLines.push(`- ${check} **${sub.title}** (subtask_id: \`${sub.id}\`, status: ${sub.status})`);
      }
      subLines.push('', 'Use `subtask_complete` with `task_id` + `subtask_id` to mark pending subtasks done. Do NOT use `task_update` for subtasks.', '', '---', '');
      subtaskSection = subLines.join('\n');
    }

    const freshRetryHeader = [
      '## Fresh Retry',
      '',
      `**Current time:** ${formatLocalTimestamp(new Date())}`,
      `**Execution round:** #${executionRound}`,
      '',
      'This is a fresh retry — previous execution context has been discarded.',
      'Start the task from scratch using only the description, notes, and dependency context below.',
      '',
      '---',
      '',
    ].join('\n');

    const taskDescription = `${freshRetryHeader}${notesSection}${goalContext}${dependencyContext}${subtaskSection}${task.title}\n\n${task.description}`;

    // Ensure task row exists in DB before writing child rows (task_logs)
    if (this.taskRepo) {
      try {
        await this.taskRepo.ensureExists({
          id: task.id,
          orgId: task.orgId,
          title: task.title,
          description: task.description,
          priority: task.priority,
          status: task.status,
          assignedAgentId: task.assignedAgentId,
          reviewerId: task.reviewerId,
          executionRound: task.executionRound,
          requirementId: task.requirementId,
          projectId: task.projectId,
          createdBy: task.createdBy,
          blockedBy: task.blockedBy,
          dueAt: task.dueAt ? new Date(task.dueAt) : undefined,
          taskType: task.taskType,
          scheduleConfig: task.scheduleConfig as Record<string, unknown> | undefined,
          subtasks: task.subtasks,
        });
      } catch (err) {
        log.warn('Failed to ensure task exists in DB before fresh retry', { taskId, error: String(err) });
      }
    }

    const taskLogRepo = this.taskLogRepo;
    const ws = this.ws;
    let seq = 0;
    if (this.executionStreamRepo) {
      try {
        const maxSeq = (this.executionStreamRepo as any).getMaxSeq('task', taskId);
        if (typeof maxSeq === 'number' && maxSeq >= 0) seq = maxSeq + 1;
      } catch { /* fall through */ }
    }
    if (seq === 0 && taskLogRepo) {
      try {
        const maxSeq = await taskLogRepo.getMaxSeq(taskId);
        seq = maxSeq + 1;
      } catch { /* start from 0 */ }
    }

    // C10-0B §3.1：fresh retry 是**新纪元**，身份同样在入队前确定（自己那条实体）。
    const freshRetryWorkUnitRef = this.ensureExecutionEpoch(taskId, executionRound);

    void agent
      .sendTaskExecution(
        taskId,
        taskDescription,
        async entry => {
          if (!entry.persist) {
            const ts = new Date().toISOString();
            ws?.broadcast({ type: 'execution:log:delta', payload: { sourceType: 'task', sourceId: taskId, agentId: task.assignedAgentId, text: entry.content }, timestamp: ts });
            ws?.broadcast({ type: 'task:log:delta', payload: { taskId, agentId: task.assignedAgentId, text: entry.content }, timestamp: ts });
            return;
          }
          const currentSeq = seq++;
          const createdAt = new Date().toISOString();
          let savedId: string | undefined;
          if (taskLogRepo) {
            try {
              const saved = await taskLogRepo.append({ taskId, agentId: task.assignedAgentId, seq: currentSeq, type: entry.type as TaskLogType, content: entry.content, metadata: entry.metadata, executionRound, workUnitRef: WORK_UNIT_REF.task(taskId, executionRound) });
              savedId = saved.id;
            } catch (err) { log.warn('Failed to persist task log', { taskId, error: String(err) }); }
          }
          if (this.executionStreamRepo) {
            try {
              this.executionStreamRepo.append({ sourceType: 'task', sourceId: taskId, agentId: task.assignedAgentId, seq: currentSeq, type: entry.type, content: entry.content, metadata: entry.metadata, executionRound, workUnitRef: WORK_UNIT_REF.task(taskId, executionRound) });
            } catch (err) { log.warn('Failed to persist execution stream log', { taskId, error: String(err) }); }
          }
          if (ws) {
            ws.broadcast({ type: 'execution:log', payload: { id: savedId, sourceType: 'task', sourceId: taskId, agentId: task.assignedAgentId, seq: currentSeq, type: entry.type, content: entry.content, metadata: entry.metadata, executionRound, createdAt }, timestamp: createdAt });
            ws.broadcast({ type: 'task:log', payload: { taskId, agentId: task.assignedAgentId, logId: savedId, logType: entry.type, content: entry.content, metadata: entry.metadata, executionRound, createdAt }, timestamp: createdAt });
          }
          if (entry.type === 'status' && (entry.content === 'execution_finished' || entry.content === 'completed')) {
            const currentTask = this.tasks.get(taskId);
            const alreadyTerminal = currentTask && ['review', 'completed', 'failed', 'cancelled', 'archived', 'blocked'].includes(currentTask.status);
            const didSubmit = this.tasksSubmittedForReview.has(taskId);
            if (didSubmit) {
              this.tasksSubmittedForReview.delete(taskId);
              log.info('Fresh retry finished after submitForReview — skipping no-submit retry', { taskId });
            }
            if (!alreadyTerminal && !didSubmit && currentTask && currentTask.status === 'in_progress') {
              // _retryAttempt not available in this closure — always uses first delay
              // since runTask is called with attempt=1 on the next line
              const delayMs = withJitter(TaskService.RETRY_DELAYS_MS[0] ?? 60_000);
              log.warn(`Fresh retry finished without task_submit_review — auto-retrying in ${Math.round(delayMs / 1000)}s`, { taskId });
              this.addTaskNote(taskId,
                `[System] Fresh retry finished without task_submit_review. Auto-retrying.`,
                'system'
              );
              setTimeout(() => {
                const current = this.tasks.get(taskId);
                if (!current || current.status !== 'in_progress') return;
                this.runTask(taskId, 1, 'no_submit', 'no_submit').catch(e =>
                  log.error('Fresh no-submit retry invocation failed', { taskId, error: String(e) })
                );
              }, delayMs);
            }
          } else if (entry.type === 'status' && (entry.content === 'preempted' || entry.content === 'cancelled')) {
            // 与主执行路径同一个处置点（唯一），原因同样只读 metadata.stopReason。
            const stopMeta = (entry.metadata ?? {}) as Record<string, unknown>;
            const isPreempt = entry.content === 'preempted';
            const stopReason = (stopMeta['stopReason'] as ExecutionStopReason | undefined)
              ?? (isPreempt ? 'preempted' : 'unknown');
            this.handleExecutionStopped({
              taskId,
              stopReason,
              detail: isPreempt ? `抢占者 ${String(stopMeta['preemptedBy'] ?? 'unknown')}` : undefined,
              retryDelayMs: 0,
              replay: () => {
                this.runTask(taskId, 0, undefined, isPreempt ? 'preempted' : 'recover').catch(err =>
                  log.warn('Failed to re-queue interrupted task (fresh)', { taskId, stopReason, error: String(err) })
                );
              },
            });
          } else if (entry.type === 'error') {
            const retryDecision = this.shouldRetryTask(taskId, entry.content, 0, cancelToken.cancelled);
            if (!retryDecision.shouldRetry && !cancelToken.cancelled) {
              this.taskRetryErrors.delete(taskId);
              this.updateTaskStatus(
                taskId, 'failed', undefined, false, false, 'system',
                `Execution failed: ${entry.content}`,
              );
            }
          }
        },
        cancelToken,
        undefined,
        executionRound,
        task.title,
        task.requirementId,
        undefined,
        // C10-0B §3.1：同主执行路径 —— 身份在入队前确定，入队即带身份。
        freshRetryWorkUnitRef,
      )
      .catch(err => {
        log.error('Fresh retry execution rejected', { taskId, error: String(err) });
        if (!cancelToken.cancelled) {
          this.taskRetryErrors.delete(taskId);
          this.updateTaskStatus(
            taskId, 'failed', undefined, false, false, 'system',
            `Execution rejected: ${String(err)}`,
          );
        }
      })
      .finally(() => {
        // T2 · settle 信号（来源①，fresh 路径；规则同 runTask.finally：无条件、token 判据之外）
        this.settleTaskExecution(executionRecordFresh, 'finally');
      });
  }

  /**
   * Deliver a comment into a running agent's session — HUMAN AUTHORS ONLY.
   *
   * An agent's comment does NOT enter another agent's context while that agent
   * is working. It stays in the thread and, when it names someone or is a state
   * change, wakes that agent through the mailbox instead. A human speaking is
   * the one interruption worth taking mid-task.
   *
   * On a closed card, only a human comment starts a post-task turn.
   */
  injectCommentIntoRunningTask(
    taskId: string,
    authorName: string,
    content: string,
    opts?: { commentId?: string; authorType?: CommentAuthorType },
  ): void {
    const task = this.tasks.get(taskId);
    if (!task) return;

    if (!shouldInjectIntoSession(opts?.authorType ?? 'agent')) return;

    if (isTerminalTaskStatus(task.status)) {
      void this.handlePostTaskComment(taskId, task, authorName, content);
      return;
    }

    if (task.status !== 'in_progress') return;
    if (!task.assignedAgentId || !this.agentManager) return;

    try {
      const agent = this.agentManager.getAgent(task.assignedAgentId);
      const round = task.executionRound ?? 1;
      const sessionId = WORK_UNIT_REF.task(taskId, round);
      const injectedMessage = [
        `**${authorName} (human) commented on this task while you are working:**`,
        '',
        content,
        '',
        'A person is speaking to you directly — take it into account in what you are doing. If it changes the task, follow it; if it is only an observation, note it and continue.',
      ].join('\n');
      agent.injectUserMessage(sessionId, injectedMessage, taskId);
      log.info('Injected human comment into agent session', { taskId, sessionId, authorName });
    } catch (err) {
      log.warn('Failed to inject comment into agent session', { taskId, error: String(err) });
    }
  }

  /**
   * Handle a user comment on a completed task by continuing the agent's
   * original task session with full streaming visibility. The agent has
   * full execution context and all tools — the process is logged as
   * execution entries identical to normal task runs.
   */
  private async handlePostTaskComment(
    taskId: string,
    task: Task,
    authorName: string,
    content: string,
  ): Promise<void> {
    if (!task.assignedAgentId || !this.agentManager) {
      log.debug('Cannot handle post-task comment — no agent assigned or agent manager unavailable', { taskId });
      return;
    }

    let agent;
    try {
      agent = this.agentManager.getAgent(task.assignedAgentId);
    } catch {
      log.debug('Cannot handle post-task comment — agent not found', { taskId, agentId: task.assignedAgentId });
      return;
    }

    const agentId = task.assignedAgentId;
    const round = task.executionRound ?? 1;
    const taskSessionId = WORK_UNIT_REF.task(taskId, round);
    const taskLogRepo = this.taskLogRepo;
    const ws = this.ws;

    let seq = 0;
    if (taskLogRepo) {
      try {
        const maxSeq = await taskLogRepo.getMaxSeq(taskId);
        seq = maxSeq + 1;
      } catch { /* start from current */ }
    }

    const prompt = [
      `[POST-TASK COMMENT from ${authorName}]`,
      '',
      content,
      '',
      `(This task "${task.title}" is already ${task.status}. You have full context from your execution above.`,
      'Your text response will be posted as a reply in the task comment thread automatically.',
      'Do NOT use the `task_comment` tool — your text output IS the reply visible to the commenter.',
      'If the feedback contains something worth remembering, save it to memory.',
      'You have all your tools available for taking action if appropriate.)',
    ].join('\n');

    try {
      log.info('Triggering post-task agent reply', { taskId, taskSessionId, agentId, authorName });

      const reply = await agent.sendSessionReply(taskSessionId, prompt, entry => {
        if (!entry.persist) {
          const ts = new Date().toISOString();
          ws?.broadcast({ type: 'execution:log:delta', payload: { sourceType: 'task', sourceId: taskId, agentId, text: entry.content }, timestamp: ts });
          ws?.broadcast({ type: 'task:log:delta', payload: { taskId, agentId, text: entry.content }, timestamp: ts });
          return;
        }

        const currentSeq = seq++;
        const createdAt = new Date().toISOString();
        let savedId: string | undefined;

        taskLogRepo?.append({ taskId, agentId, seq: currentSeq, type: entry.type as TaskLogType, content: entry.content, metadata: entry.metadata, executionRound: round }).catch(err =>
          log.warn('Failed to persist post-task log', { taskId, error: String(err) })
        );
        if (this.executionStreamRepo) {
          try {
            this.executionStreamRepo.append({ sourceType: 'task', sourceId: taskId, agentId, seq: currentSeq, type: entry.type, content: entry.content, metadata: entry.metadata, executionRound: round, workUnitRef: WORK_UNIT_REF.task(taskId, round) });
          } catch { /* best effort */ }
        }

        ws?.broadcast({ type: 'execution:log', payload: { id: savedId ?? `tmp_${taskId}_${currentSeq}`, sourceType: 'task', sourceId: taskId, agentId, seq: currentSeq, type: entry.type, content: entry.content, metadata: entry.metadata, executionRound: round, createdAt }, timestamp: createdAt });
        ws?.broadcast({ type: 'task:log', payload: { taskId, agentId, log: { taskId, agentId, seq: currentSeq, type: entry.type, content: entry.content, metadata: entry.metadata, executionRound: round, id: savedId ?? `tmp_${taskId}_${currentSeq}`, createdAt } }, timestamp: createdAt });
      });

      const cleanReply = reply.trim();
      if (!cleanReply) {
        log.warn('Agent returned empty reply for post-task comment', { taskId });
        return;
      }

      if (this.taskCommentRepo) {
        const agentComment = await this.taskCommentRepo.add({
          taskId,
          authorId: agentId,
          authorName: agent.config.name ?? agentId,
          authorType: 'agent',
          content: cleanReply,
        });

        ws?.broadcast({
          type: 'task:comment',
          payload: {
            taskId,
            comment: {
              id: agentComment.id,
              taskId: agentComment.taskId,
              authorId: agentComment.authorId,
              authorName: agentComment.authorName,
              authorType: agentComment.authorType,
              content: agentComment.content,
              attachments: agentComment.attachments,
              createdAt: agentComment.createdAt instanceof Date
                ? agentComment.createdAt.toISOString()
                : agentComment.createdAt,
            },
          },
          timestamp: new Date().toISOString(),
        });
      }

      log.info('Post-task agent reply saved', { taskId, replyLength: cleanReply.length });
    } catch (err) {
      log.warn('Post-task comment reply failed', { taskId, error: String(err) });
    }
  }

  async resetTaskForRerun(taskIdStr: string): Promise<void> {
    const task = this.tasks.get(taskIdStr);
    if (!task) return;

    // Purge queued informational status updates before rerun
    if (task.assignedAgentId && this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(task.assignedAgentId);
        agent.dropStaleStatusUpdates(taskIdStr);
      } catch { /* agent not found — skip */ }
    }

    task.executionRound = (task.executionRound ?? 1) + 1;
    task.result = undefined;
    task.startedAt = undefined;
    task.completedAt = undefined;

    if (this.taskRepo) {
      (this.taskRepo as any).clearForRerun?.(task.id, task.executionRound)
        ?.catch?.((err: Error) => log.warn('Failed to persist rerun reset', { taskId: task.id, error: String(err) }));
    }

    // Transition to in_progress — auto-start is handled by updateTaskStatus
    this.updateTaskStatus(taskIdStr, 'in_progress', undefined, true, false, 'system', 'Scheduled rerun');
    // Same as retryTaskFresh: round/result were reset even when the status did not move.
    this.markBoardDirty(task.orgId);
    log.info('Scheduled task reset for rerun', { taskId: task.id, title: task.title, round: task.executionRound });
  }
}

/** 批量批准预检/结果里的一条：`timing` 说明批准后会发生什么。 */
export interface BulkApproveItem {
  id: string;
  title: string;
  /** `now` = 批准即开始执行；`scheduled` = 定时任务，等待原定 nextRunAt 触发 */
  timing: 'now' | 'scheduled';
  /** 仅 `timing === 'scheduled'` 有值：批准后将等待的触发时刻（缺失时按计划现算） */
  nextRunAt?: string;
}

/**
 * 批准一条 pending 任务之后会怎样 —— 与 `approveTask` 的计时规则同源：
 * 标准任务 → 立即开始（`now`）；定时任务 → 等 `nextRunAt`（`scheduled`）。
 */
function describeApprovalTiming(task: Task): Pick<BulkApproveItem, 'timing' | 'nextRunAt'> {
  if (task.taskType !== 'scheduled') return { timing: 'now' };
  const nextRunAt =
    task.scheduleConfig?.nextRunAt ??
    (task.scheduleConfig ? computeNextRunFromConfig(task.scheduleConfig) : undefined);
  return nextRunAt ? { timing: 'scheduled', nextRunAt } : { timing: 'scheduled' };
}

function computeInitialNextRun(config: ScheduleConfig): string | undefined {
  if (config.runAt) return config.runAt;
  return computeNextRunFromConfig(config);
}

const INTERVAL_MULTIPLIERS: Record<string, number> = {
  ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000,
};

function parseInterval(shorthand: string): number {
  const match = shorthand.match(/^(\d+)(ms|s|m|h|d|w)$/);
  if (!match) return 0;
  return parseInt(match[1]!, 10) * (INTERVAL_MULTIPLIERS[match[2]!] ?? 0);
}

/**
 * Compute the next run timestamp from a schedule config.
 * Uses cron-parser for accurate next-occurrence calculation (handles
 * multi-value fields like "0 9,15,21 * * *" and timezone/DST correctly).
 * Returns undefined for one-shot (`runAt`) or unrecognised configs.
 */
/**
 * no-submit strike 预算（纯函数，唯一判定点）。
 *
 * 「该提交却没提交」这件事单独计数：`_retryAttempt` 数的是**执行轮次**（含 provider
 * 瞬时错误、执行报错、抢占恢复），拿它当提交预算会让一次网络抖动吃掉一次提交机会。
 *
 * @param currentStrikes 已累计的 no-submit 次数（0 起）
 * @param maxStrikes     上限（TASK_MAX_NO_SUBMIT_RETRIES）
 */
export function nextNoSubmitBudget(currentStrikes: number, maxStrikes: number): {
  strikes: number;
  exhausted: boolean;
  /** 退避档位下标（0 起）；耗尽的档位不进退避表 */
  delayIndex: number;
} {
  const strikes = Math.max(0, Math.floor(currentStrikes)) + 1;
  return {
    strikes,
    exhausted: maxStrikes > 0 && strikes >= maxStrikes,
    delayIndex: Math.max(0, strikes - 1),
  };
}

export function computeNextRunFromConfig(config: ScheduleConfig, from?: Date): string | undefined {
  if (config.runAt) return undefined;

  const baseDate = from ?? new Date();

  if (config.every) {
    const ms = parseInterval(config.every);
    if (ms > 0) return new Date(baseDate.getTime() + ms).toISOString();
  }

  if (config.cron) {
    try {
      const interval = CronExpressionParser.parse(config.cron, {
        currentDate: baseDate,
        tz: config.timezone || undefined,
      });
      return interval.next().toISOString() ?? undefined;
    } catch (e) {
      log.warn('Failed to parse cron expression, falling back to 1h interval', {
        cron: config.cron, error: String(e),
      });
      return new Date(baseDate.getTime() + 3_600_000).toISOString();
    }
  }

  return undefined;
}
