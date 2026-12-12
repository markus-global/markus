import type { ApprovalTier, TaskDeliverable } from './governance.js';

export type ItemStatus =
  | 'pending'
  | 'in_progress'
  | 'blocked'
  | 'review'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'cancelled'
  | 'archived';

export type TaskStatus = ItemStatus;

/**
 * Declarative task state transition matrix — single source of truth.
 * Must match docs/architecture/state-machines.md §2.
 *
 * Maps each status to the set of statuses it may legally transition TO.
 * `updateTaskStatus()` rejects any transition not present here.
 */
export const TASK_TRANSITIONS: Readonly<Record<ItemStatus, ReadonlySet<ItemStatus>>> = {
  pending:     new Set<ItemStatus>(['in_progress', 'blocked', 'rejected', 'cancelled', 'completed']),
  in_progress: new Set<ItemStatus>(['review', 'blocked', 'failed', 'cancelled']),
  blocked:     new Set<ItemStatus>(['in_progress', 'cancelled', 'failed']),
  review:      new Set<ItemStatus>(['completed', 'in_progress', 'cancelled']),
  completed:   new Set<ItemStatus>(['archived', 'in_progress']),
  failed:      new Set<ItemStatus>(['in_progress', 'archived']),
  rejected:    new Set<ItemStatus>(['archived']),
  cancelled:   new Set<ItemStatus>(['archived', 'in_progress']),
  archived:    new Set<ItemStatus>([]),
};

export const TERMINAL_STATUSES: ReadonlySet<ItemStatus> =
  new Set<ItemStatus>(['completed', 'failed', 'rejected', 'cancelled', 'archived']);

/** Check whether a task status transition is structurally valid per the FSM. */
export function isValidTaskTransition(from: ItemStatus, to: ItemStatus): boolean {
  return TASK_TRANSITIONS[from]?.has(to) ?? false;
}

/** @deprecated Use ItemStatus. Kept for backward compat during migration. */
export type LegacyTaskStatus = 'pending_approval' | TaskStatus;
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type TaskExecutionMode = 'cli' | 'api' | 'mcp' | 'gui' | 'hybrid';
export type TaskType = 'standard' | 'scheduled';

/**
 * 为什么这张卡是 `blocked` 的 —— **唯一判别位**。
 *
 * `blocked` 一直扛着两件不同的事，界面上没有任何可读的区分：
 *  · `deps` —— 上游依赖未完成。这是**派生事实**，引擎自己会恢复，没有人需要动手。
 *  · `hold` —— 人（或 agent）主动声明暂停。这是**需要决定**的，等着人。
 * 两者曾经都渲染成红色「阻塞」，于是概览要求用户决定一件他无从下手的事。
 *
 * `null` / 缺省 = 旧数据（本字段引入前写入的行）。读取方必须回退到按 `blockedBy` 推断，
 * 这与引入该字段之前的行为完全一致，所以不需要数据迁移。
 */
export type BlockedReason = 'deps' | 'hold' | 'workflow';

export interface ScheduleConfig {
  /** Cron expression, e.g. "0 9 * * 1-5" */
  cron?: string;
  /** Interval shorthand, e.g. "4h", "30m", "1d" */
  every?: string;
  /** IANA timezone, default UTC */
  timezone?: string;
  /** ISO timestamp for one-shot execution */
  runAt?: string;
  /** Max number of runs (undefined = unlimited) */
  maxRuns?: number;
  /** How many times the schedule has fired */
  currentRuns?: number;
  /** ISO timestamp of last execution */
  lastRunAt?: string;
  /** ISO timestamp of next planned execution */
  nextRunAt?: string;
  /** Whether the schedule is paused (task won't be auto-fired) */
  paused?: boolean;
}

export type SubTaskStatus = 'pending' | 'completed' | 'cancelled';

export interface SubTask {
  id: string;
  title: string;
  status: SubTaskStatus;
  createdAt: string;
  completedAt?: string;
}

export interface Task {
  id: string;
  orgId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  executionMode?: TaskExecutionMode;
  assignedAgentId: string;
  subtasks: SubTask[];
  /** Current execution round (increments on revision rejection, reopen, scheduled rerun) */
  executionRound: number;
  /** Task IDs that must be completed before this task can start */
  blockedBy?: string[];
  /**
   * 为什么被 blocked（`deps` 等依赖 / `hold` 等人决定）。
   * `null` = 本字段引入前写入的旧行，读取方按 `blockedBy` 回退推断。
   */
  blockedReason?: BlockedReason | null;
  result?: TaskResult;
  /** Timestamped progress notes added by agents or users */
  notes?: string[];
  createdAt: string;
  updatedAt: string;
  /**
   * When the card entered its **current** status; NULL only for rows older than
   * the column (backfilled from updated_at).
   *
   * Distinct from `updatedAt` on purpose: `updatedAt` is refreshed by any edit
   * (title, notes, deliverable), so it cannot answer "how long has this been
   * waiting for me". Only a real status transition moves this one.
   */
  statusChangedAt?: string;
  dueAt?: string;
  /** Timeout in ms from when the task starts (transitions to in_progress) */
  timeoutMs?: number;
  /** Timestamp when the task started executing */
  startedAt?: string;
  /** Timestamp when the task was completed/failed/cancelled */
  completedAt?: string;

  // ── Governance fields ──
  /** Requirement that authorized this task */
  requirementId?: string;
  /**
   * Workflow identity — structural, not derived.
   *
   * A task created by a workflow run belongs to exactly one `(run, step)`. These
   * two columns are that identity. Before them the relationship was reconstructed
   * from a `step: <id>` marker inside `notes` and, failing that, from a title
   * suffix — i.e. structure inferred from payload, which breaks the moment a
   * human edits a title.
   */
  workflowRunId?: string;
  workflowStepId?: string;
  projectId?: string;
  repositoryPath?: string;
  /** Agent or user who created this task */
  createdBy?: string;
  /** Agent or user who last updated this task */
  updatedBy?: string;
  /** How this task was approved ('auto', 'manager', 'human', 'plan_approval') */
  approvedVia?: string;
  /**
   * D5: 建卡时由「治理政策 × 该 agent 的信任层级」解析出的审批档位。
   * `auto`/`manager` 都直接进入执行（`manager` 的验收责任已写在 `reviewerId` 上），
   * 只有 `human` 停在 `pending` 等人类批准。它是**已经做出的决定**，写入点唯一
   * （createTask），读取点唯一（approveTask 判定「谁有权批」）。本列引入前的历史卡
   * 为 undefined。
   */
  approvalTier?: ApprovalTier;
  /** Report ID if created from an approved plan */
  planReportId?: string;
  /** Agent or human assigned to review deliverables (required at creation) */
  reviewerId: string;
  /** Whether the reviewer is an agent or a human user (default: 'agent') */
  reviewerType?: 'agent' | 'human';
  deliverables?: TaskDeliverable[];
  /** Agent's completion summary (set on task_submit_review) */
  completionSummary?: string;

  // ── Scheduling fields ──
  /** 'standard' (default) or 'scheduled' for cron/recurring tasks */
  taskType?: TaskType;
  /** Schedule configuration for scheduled tasks */
  scheduleConfig?: ScheduleConfig;
}

// ─── Status Transition History ─────────────────────────────────────────────

export type StatusActorType = 'human' | 'agent' | 'system';

export interface StatusTransition {
  id: number;
  /** `signal` 由 C3 扩入；`work_unit` 由 C7-A 扩入（只加一个值，无 DDL）。 */
  entityType: 'task' | 'requirement' | 'signal' | 'work_unit';
  entityId: string;
  fromStatus: string;
  toStatus: string;
  changedById: string | null;
  changedByType: StatusActorType;
  changedByName: string | null;
  reason: string | null;
  createdAt: string;
}

export type TaskSortField = 'createdAt' | 'updatedAt' | 'priority' | 'status' | 'title';
export type SortOrder = 'asc' | 'desc';

export interface TaskQueryOptions {
  orgId?: string;
  status?: TaskStatus;
  assignedAgentId?: string;
  priority?: TaskPriority;
  projectId?: string;
  requirementId?: string;
  /** Full-text search across title and description */
  search?: string;
  sortBy?: TaskSortField;
  sortOrder?: SortOrder;
  /** 1-based page number (default: 1) */
  page?: number;
  /** Items per page (default: 20, max: 100) */
  pageSize?: number;
}

export interface TaskQueryResult {
  tasks: Task[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface TaskResult {
  success: boolean;
  summary: string;
  artifacts?: TaskArtifact[];
  error?: string;
  durationMs: number;
  tokensUsed: number;
}

export interface TaskArtifact {
  type: 'file' | 'url' | 'text' | 'image';
  name: string;
  content: string;
}
