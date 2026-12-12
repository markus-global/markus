import type { TaskPriority, ItemStatus, BlockedReason } from './task.js';

export type RequirementStatus = ItemStatus;

/**
 * Declarative requirement state-transition matrix — single source of truth.
 *
 * Requirements share `ItemStatus` with tasks but have their own flow: they do not
 * go through a task `review` hand-off in normal operation, but (like a task) they
 * MAY be `blocked` — with a reason (`deps` | `hold` | `workflow`) — and they may be
 * reopened. Before this matrix existed, `requirement-service` only checked enum
 * membership and then did `req.status = newStatus`, so ANY status could become ANY
 * other (e.g. `completed → pending`), i.e. it was a loop wearing enum names.
 *
 * Maps each status to the statuses it may legally transition TO.
 */
export const REQ_TRANSITIONS: Readonly<Record<RequirementStatus, ReadonlySet<RequirementStatus>>> = {
  pending:     new Set<RequirementStatus>(['in_progress', 'blocked', 'rejected', 'cancelled']),
  // D2（2026-12-10）：`in_progress → review` 是「propose_completion」的唯一转移 ——
  // 执行者只能把“我干完了”变成待裁决的提案，不能自己关单。
  in_progress: new Set<RequirementStatus>(['review', 'completed', 'blocked', 'rejected', 'cancelled']),
  blocked:     new Set<RequirementStatus>(['review', 'in_progress', 'rejected', 'cancelled']),
  review:      new Set<RequirementStatus>(['completed', 'in_progress', 'cancelled']),
  completed:   new Set<RequirementStatus>(['archived', 'in_progress']),
  failed:      new Set<RequirementStatus>(['in_progress', 'archived', 'pending']),
  rejected:    new Set<RequirementStatus>(['in_progress', 'archived', 'pending']),
  cancelled:   new Set<RequirementStatus>(['in_progress', 'archived', 'pending']),
  archived:    new Set<RequirementStatus>([]),
};

/** Check whether a requirement status transition is structurally valid per the FSM. */
export function isValidRequirementTransition(from: RequirementStatus, to: RequirementStatus): boolean {
  return REQ_TRANSITIONS[from]?.has(to) ?? false;
}

/** @deprecated Use ItemStatus. Kept for backward compat during migration. */
export type LegacyRequirementStatus = 'pending_review' | 'approved' | RequirementStatus;

export type RequirementSource = 'user' | 'agent' | 'workflow';

export interface GoalConfig {
  loopEnabled: boolean;
  completionCriteria: string;
  maxIterations: number;
  currentIteration: number;
  lastCheckedAt: string;
  autoResume: boolean;
}

export interface Requirement {
  id: string;
  orgId: string;
  projectId?: string;
  /**
   * Milestone (里程碑) this requirement belongs to, or undefined = unassigned.
   *
   * The milestone MUST belong to this requirement's own `projectId` — enforced fail-closed
   * by `RequirementService` (one write path, one validation point). A requirement belongs to
   * at most one milestone; it may be moved between milestones, never held by two.
   */
  milestoneId?: string;
  title: string;
  description: string;
  status: RequirementStatus;
  /** Why this requirement is `blocked` — same discriminant as a task's. */
  blockedReason?: BlockedReason | null;
  priority: TaskPriority;
  source: RequirementSource;
  /** User ID or agent ID who created this requirement */
  createdBy: string;
  /** User who approved this requirement */
  approvedBy?: string;
  approvedAt?: string;
  /**
   * D2: 完成判据 —— 「完成」不是状态，是**受理人对判据的裁决**，没有判据就没有可
   * 裁决的对象。服务层在创建时强制必填；本字段在旧数据上为 undefined（历史需求
   * 没有写下判据，不回填 —— 给旧需求编一条判据等于伪造事实）。
   */
  completionCriteria?: string;
  /**
   * D2: 受理人（人 user id 或 agent id）。必须 ≠ `createdBy`：一个人不能同时是
   * 执行者与验收者（与卡层的 reviewer ≠ worker 同一条判据）。缺失时由服务层解析
   * 组织 manager 兜底；解析不到则完成路径 fail-closed 拒绝。
   */
  acceptor?: string;
  rejectedReason?: string;
  /** User or actor who rejected this requirement */
  rejectedBy?: string;
  /** IDs of tasks created to fulfill this requirement */
  taskIds: string[];
  tags?: string[];
  /** Goal loop configuration — when set, the requirement acts as a persistent goal */
  goalConfig?: GoalConfig;
  createdAt: string;
  updatedAt: string;
}
