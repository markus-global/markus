import {
  createLogger,
  WORK_UNIT_REF,
  requirementId as genRequirementId,
  isValidRequirementTransition,
  type Requirement,
  type RequirementStatus,
  type RequirementSource,
  type TaskPriority,
  type BlockedReason,
} from '@markus/shared';
import type { AgentManager } from '@markus/core';
import type { WSBroadcaster } from './ws-server.js';
import { assertValidProjectReference, type ProjectLookupBridge } from './project-reference.js';
import { backfillLegacyBlockedReason, type StatusHistoryRowLike } from './status-history-reason.js';
import type { HITLService, ApprovalIntent } from './hitl-service.js';
import type { AuditService } from './audit-service.js';
import type {
  ApprovalApplier,
  ApprovalApplyInput,
  ApprovalGateSubType,
  ApprovalTargetPort,
} from './approval-apply.js';

const log = createLogger('requirement-service');

export interface CreateRequirementRequest {
  orgId: string;
  title: string;
  description: string;
  priority?: TaskPriority;
  projectId?: string;
  /** Milestone (里程碑) of `projectId` to attach this requirement to; omit for unassigned. */
  milestoneId?: string;
  source: RequirementSource;
  createdBy: string;
  tags?: string[];
  /** D2: 完成判据（**创建时必填**）。 */
  completionCriteria?: string;
  /** D2: 受理人（人/agent，须 ≠ createdBy）。缺省由组织 manager 兜底。 */
  acceptor?: string;
}

/**
 * Why a requirement comment exists. A `discussion` comment is a person talking to
 * the thread — the creator should be told about it. A `decision_record` is a comment
 * the platform emits **on behalf of a decision** (打回): it is the durable record of
 * a decision that already reached the creator through its own channel, so re-firing
 * the comment fan-out would state the same fact twice (one fact, two writers).
 */
export type RequirementCommentKind = 'discussion' | 'decision_record';

/**
 * The platform's **existing** requirement-comment channel (owned by
 * `TaskService`). Injected as a narrow function so this service never imports the
 * task layer, and so the side effect can be asserted on directly.
 */
export type RequirementCommentPoster = (
  requirementId: string,
  authorId: string,
  authorName: string,
  content: string,
  mentions?: string[],
  opts?: { authorType?: 'human' | 'agent'; commentKind?: RequirementCommentKind },
) => Promise<{ id: string }>;

export class RequirementService implements ApprovalTargetPort {
  private requirements = new Map<string, Requirement>();
  private requirementRepo?: any;
  /** Project lookup — a requirement's projectId is a reference, validated on write. */
  private projectService?: ProjectLookupBridge;
  /**
   * Milestone lookup — `milestoneId` is a reference too, and a stronger one: it must resolve
   * to a milestone of THIS requirement's project. Function rather than service object so the
   * dependency is one-way (MilestoneService depends on requirements, not the reverse).
   */
  private milestoneLookup?: (milestoneId: string) => { id: string; projectId: string; name: string } | null | undefined;
  private statusTransitionRepo?: { record(data: { entityType: 'task' | 'requirement'; entityId: string; fromStatus: string; toStatus: string; changedById?: string | null; changedByType: 'human' | 'agent' | 'system'; changedByName?: string | null; reason?: string | null; blockedReason?: string | null }): void; getByEntity(entityType: 'task' | 'requirement', entityId: string, limit?: number): unknown[] };
  private userNameLookup?: (userId: string) => string | null;
  private ws?: WSBroadcaster;
  private agentManager?: AgentManager;
  private hitlService?: HITLService;
  /** The platform-wide single execution point for approval outcomes. */
  private approvalApplier?: ApprovalApplier;
  /** Existing requirement-comment channel — see {@link RequirementCommentPoster}. */
  private requirementCommentPoster?: RequirementCommentPoster;
  /**
   * 取消留痕的写入点（`requirement_cancelled`）。同 `TaskService.setAuditService` 的模式：
   * 取消的归因属于服务层语义，必须跟随唯一写者 `cancelRequirement`，而不是散在每个 HTTP 端点。
   */
  private auditService?: AuditService;

  private static readonly VALID_STATUSES: ReadonlySet<string> = new Set([
    'pending', 'in_progress', 'blocked', 'review', 'completed', 'failed', 'rejected', 'cancelled', 'archived',
  ]);

  setProjectService(projectService: ProjectLookupBridge): void {
    this.projectService = projectService;
  }

  setMilestoneLookup(fn: (milestoneId: string) => { id: string; projectId: string; name: string } | null | undefined): void {
    this.milestoneLookup = fn;
  }

  /**
   * The ONE enforcement point for "a requirement's milestone belongs to its own project".
   *
   * Called by both create and update, before any mutation, and fails closed:
   * - an unwired lookup refuses rather than writing an unverifiable reference;
   * - a missing milestone refuses;
   * - a milestone of another project refuses with an actionable message (the caller must pass
   *   a milestone of the new project, or `null` to detach). Silently clearing it would be data
   *   loss the caller never asked for.
   *
   * `undefined` = "not touching the field"; `null` = "detach", which is always allowed.
   */
  private assertMilestoneBelongsToProject(
    milestoneId: string | null | undefined,
    projectId: string | undefined
  ): void {
    if (milestoneId === undefined || milestoneId === null) return;
    if (!this.milestoneLookup) {
      throw new Error(
        'Cannot set milestoneId on a requirement: milestone lookup is unavailable in this ' +
          'process, so the target cannot be verified. Refusing rather than writing an ' +
          'unvalidated milestone reference.'
      );
    }
    const milestone = this.milestoneLookup(milestoneId);
    if (!milestone) {
      throw new Error(
        `Milestone "${milestoneId}" does not exist. Create it first (milestone_create) or pass an existing milestone id.`
      );
    }
    if (!projectId) {
      throw new Error(
        `Cannot attach milestone "${milestone.name}" (${milestoneId}): a requirement must belong to a project, ` +
          'and a milestone is only meaningful inside the requirement\'s own project. Set projectId first.'
      );
    }
    if (milestone.projectId !== projectId) {
      throw new Error(
        `Milestone "${milestone.name}" (${milestoneId}) belongs to project ${milestone.projectId}, ` +
          `but this requirement is in project ${projectId}. Pass a milestone of project ${projectId}, ` +
          'or milestoneId: null to leave the requirement unassigned.'
      );
    }
  }

  setRequirementRepo(repo: any): void {
    this.requirementRepo = repo;
  }

  setStatusTransitionRepo(repo: typeof this.statusTransitionRepo): void {
    this.statusTransitionRepo = repo;
  }

  setUserNameLookup(fn: (userId: string) => string | null): void {
    this.userNameLookup = fn;
  }

  private resolveActorName(actorId?: string | null, actorType?: string): string | null {
    if (!actorId) return null;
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

  // `reason` is free-text only (e.g. a human's rejection note). Never pass a canned
  // system annotation ('Approved'/'Cancelled'/...): the fromStatus→toStatus transition
  // plus actor already convey the action, and a hardcoded English string leaks into the
  // localized status history (Owner 2026-11-19). System actions leave reason null.
  private recordTransition(
    reqId: string, from: string, to: string,
    changedById?: string | null, changedByType: 'human' | 'agent' | 'system' = 'system',
    reason?: string | null,
    blockedReason?: string | null,
  ): void {
    if (!this.statusTransitionRepo) return;
    try {
      this.statusTransitionRepo.record({
        entityType: 'requirement',
        entityId: reqId,
        fromStatus: from,
        toStatus: to,
        changedById: changedById ?? null,
        changedByType,
        changedByName: this.resolveActorName(changedById, changedByType),
        reason: reason ?? null,
        blockedReason: blockedReason ?? null,
      });
    } catch (e) {
      log.warn('Failed to record requirement status transition', { reqId, from, to, error: String(e) });
    }
  }

  getRequirementStatusHistory(reqId: string, limit = 50): unknown[] {
    if (!this.statusTransitionRepo) return [];
    const rows = this.statusTransitionRepo.getByEntity('requirement', reqId, limit);
    for (const row of rows) {
      const r = row as Record<string, unknown>;
      if (r.changedById && (!r.changedByName || r.changedByName === r.changedById)) {
        const resolved = this.resolveActorName(r.changedById as string, r.changedByType as string);
        if (resolved && resolved !== r.changedById) r.changedByName = resolved;
      }
    }
    // 旧行回退推断，与 task-service.getTaskStatusHistory 同一口径。
    const req = this.requirements.get(reqId);
    backfillLegacyBlockedReason(rows as StatusHistoryRowLike[], req?.status, req?.blockedReason);
    return rows;
  }

  setWSBroadcaster(ws: WSBroadcaster): void {
    this.ws = ws;
  }

  setAgentManager(am: AgentManager): void {
    this.agentManager = am;
  }

  setHITLService(svc: HITLService): void {
    this.hitlService = svc;
  }

  setAuditService(audit: AuditService): void {
    this.auditService = audit;
  }

  /**
   * Wire the existing requirement-comment channel. A 打回 is only observable
   * through it (plus the creator notification), so a missing wiring is an error
   * rather than a silent no-op.
   */
  setRequirementCommentPoster(poster: RequirementCommentPoster): void {
    this.requirementCommentPoster = poster;
  }

  /** Wire the single execution point (see approval-apply.ts). */
  setApprovalApplier(applier: ApprovalApplier): void {
    this.approvalApplier = applier;
  }

  // ─── Approval gate port (see approval-apply.ts) ────────────────────────────
  // RequirementService owns both requirement gates (initial proposal and
  // resubmission); in both the target sits in `pending`.
  readonly approvalGateSubTypes: readonly ApprovalGateSubType[] = ['requirement', 'requirement_resubmit'];

  canApplyApproval(subType: string, targetId: string): boolean {
    if (subType !== 'requirement' && subType !== 'requirement_resubmit') return false;
    const req = this.requirements.get(targetId);
    return !!req && req.status === 'pending';
  }

  async applyApprovalDecision(input: {
    subType: string;
    targetId: string;
    intent: ApprovalIntent;
    actorId?: string;
    actorName?: string;
    comment?: string;
  }): Promise<void> {
    if (input.subType !== 'requirement' && input.subType !== 'requirement_resubmit') return;
    const req = this.requirements.get(input.targetId);
    if (!req || req.status !== 'pending') return;
    const actor = input.actorId ?? 'hitl';

    if (input.intent === 'approve') {
      this.approveRequirement(req.id, actor);
      return;
    }
    if (input.intent === 'reject') {
      this.rejectRequirement(req.id, actor, input.comment || 'Rejected via approval');
      return;
    }
    // request_changes | needs_adjustment → 打回
    await this.markChangesRequested(req, actor, input.comment, input.actorName);
  }

  /** Route a resolved decision to the single execution point. Never silent. */
  private routeApprovalDecision(input: ApprovalApplyInput): void {
    if (!this.approvalApplier) {
      log.error('Approval applier not wired — requirement decision was NOT applied', {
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

  /**
   * The **single implementation** of "open a requirement approval gate and route
   * its decision". Used by `createRequirement` (subType `requirement`),
   * `resubmitRequirement` (subType `requirement_resubmit`) and
   * {@link requestRequirementApproval} (re-opening after a 打回). One copy, so a
   * 打回 can never drift into a terminal `rejected` in one gate but not another.
   */
  private openRequirementApprovalGate(
    req: Requirement,
    subType: 'requirement' | 'requirement_resubmit',
    description: string,
  ): void {
    if (!this.hitlService) return;
    const creatorName = this.resolveAgentName(req.createdBy);
    this.hitlService.requestApprovalAndWait({
      agentId: req.createdBy,
      agentName: creatorName,
      type: 'custom',
      title: req.title,
      description,
      i18n: {
        bodyKey: subType === 'requirement'
          ? 'notifications.approvalDesc.requirementProposed'
          : 'notifications.approvalDesc.requirementResubmitted',
        bodyParams: { agentName: creatorName, title: req.title, priority: req.priority },
      },
      details: { requirementId: req.id, priority: req.priority, subType },
      targetUserId: 'all',
    }).then(result => {
      const current = this.requirements.get(req.id);
      if (!current || current.status !== 'pending') return;
      // Route only — never transition inline: the decision is f(subType, selectedOption),
      // and 打回 must not land a terminal `rejected`.
      this.routeApprovalDecision({
        approvalId: result.approvalId,
        subType,
        targetId: req.id,
        intent: result.intent,
        actorId: result.respondedBy ?? 'hitl',
        // The DECISION-maker, not the creator: a 打回 comment must be attributed to
        // whoever responded in the UI, resolved to a display name (a human's id is
        // not a name). Previously this leaked `creatorName`.
        actorName: this.resolveActorName(result.respondedBy, 'human') ?? result.respondedBy,
        comment: result.comment,
      });
    }).catch(err => {
      log.error('HITL approval flow error for requirement', { requirementId: req.id, error: String(err) });
    });
  }

  /**
   * Re-open a requirement's approval gate after a 打回 (changes requested) — the
   * requirement-side counterpart of `TaskService.requestTaskApproval`.
   *
   * A 打回 keeps the requirement `pending` (zero transition), so without this the
   * proposal would have no live approval and no way back into review. Only valid
   * while the requirement is still `pending` and has no active approval; anything
   * else is an actionable error, not a silent no-op.
   */
  requestRequirementApproval(reqId: string, actorId?: string): { requirementId: string; approvalId: string } {
    const req = this.requirements.get(reqId);
    if (!req) throw new Error(`Requirement ${reqId} not found`);
    if (req.status !== 'pending') {
      throw new Error(`Requirement ${reqId} is in status '${req.status}' — only a pending proposal can re-open its approval.`);
    }
    if (!this.hitlService) throw new Error('Approval service is unavailable');
    const hasReqDetails = (a: { details?: unknown }) =>
      (a.details as Record<string, unknown> | undefined)?.['requirementId'] === reqId;
    const active = this.hitlService.listApprovals('pending').find(hasReqDetails);
    if (active) {
      throw new Error(`Requirement ${reqId} already has an active approval (${active.id}) — answer that one instead of re-initiating.`);
    }
    const previousIds = new Set(this.hitlService.listApprovals().filter(hasReqDetails).map(a => a.id));
    const creatorName = this.resolveAgentName(req.createdBy);
    this.openRequirementApprovalGate(
      req,
      'requirement',
      `Agent "${creatorName}" re-initiated approval for requirement "${req.title}" (priority: ${req.priority}).`,
    );
    const created = this.hitlService.listApprovals().find(a => hasReqDetails(a) && !previousIds.has(a.id));
    log.info('Requirement approval re-initiated', { requirementId: reqId, approvalId: created?.id, actorId });
    return { requirementId: reqId, approvalId: created?.id ?? '' };
  }

  /**
   * Create a requirement from a user — auto-approved.
   */
  createRequirement(request: CreateRequirementRequest): Requirement {
    if (!request.title?.trim()) {
      throw new Error('Requirement title is required and cannot be empty.');
    }
    if (!request.description?.trim()) {
      throw new Error('Requirement description is required and cannot be empty.');
    }
    if (!request.createdBy?.trim()) {
      throw new Error('Requirement creator (createdBy) is required.');
    }
    if (!request.projectId) {
      throw new Error('Requirement must be linked to a project (projectId is required).');
    }
    const validPriorities = ['low', 'medium', 'high', 'urgent'];
    if (request.priority && !validPriorities.includes(request.priority)) {
      throw new Error(`Invalid priority "${request.priority}". Must be one of: ${validPriorities.join(', ')}.`);
    }
    // Validate the (project, milestone) PAIR before anything is minted: an orphan milestone
    // reference is exactly the failure mode this guard exists to prevent.
    this.assertMilestoneBelongsToProject(request.milestoneId, request.projectId);
    // D2：判据必填 + 受理人 ≠ 创建者。两条都在**唯一创建点**校验，不靠调用方纪律。
    const completionCriteria = request.completionCriteria?.trim();
    if (!completionCriteria) {
      throw new Error(
        'Requirement creation failed: completion_criteria is required. "Done" is the acceptor\'s judgment over ' +
          'criteria — a requirement without criteria has nothing to be judged against. Pass completion_criteria ' +
          '(one sentence: what observable state means finished).',
      );
    }
    const acceptor = request.acceptor?.trim() || this.resolveDefaultAcceptor(request.orgId);
    if (acceptor && acceptor === request.createdBy) {
      throw new Error(
        `Requirement creation failed: acceptor must differ from the creator (${request.createdBy}). ` +
          'The executor cannot judge its own completion — same rule as task reviewer ≠ worker.',
      );
    }
    const isAutoApproved = request.source === 'user' || request.source === 'workflow';
    const now = new Date().toISOString();

    const req: Requirement = {
      id: genRequirementId(),
      orgId: request.orgId,
      projectId: request.projectId,
      milestoneId: request.milestoneId,
      title: request.title,
      description: request.description,
      status: isAutoApproved ? 'in_progress' : 'pending',
      priority: request.priority ?? 'medium',
      source: request.source,
      createdBy: request.createdBy,
      completionCriteria,
      acceptor,
      approvedBy: isAutoApproved ? request.createdBy : undefined,
      approvedAt: isAutoApproved ? now : undefined,
      taskIds: [],
      tags: request.tags,
      createdAt: now,
      updatedAt: now,
    };

    this.requirements.set(req.id, req);

    if (this.requirementRepo) {
      this.requirementRepo
        .create({
          id: req.id,
          orgId: req.orgId,
          title: req.title,
          description: req.description,
          status: req.status,
          priority: req.priority,
          source: req.source,
          createdBy: req.createdBy,
          projectId: req.projectId,
          milestoneId: req.milestoneId,
          approvedBy: req.approvedBy ?? undefined,
          approvedAt: req.approvedAt ? new Date(req.approvedAt) : undefined,
          tags: req.tags,
          completionCriteria: req.completionCriteria,
          acceptor: req.acceptor,
        })
        .catch((e: unknown) =>
          log.error('Failed to persist requirement', { id: req.id, error: String(e) })
        );
    }

    this.broadcast('requirement:created', req);
    if (this.hitlService && req.source === 'agent') {
      const creatorName = this.resolveAgentName(req.createdBy);
      this.openRequirementApprovalGate(
        req,
        'requirement',
        `Agent "${creatorName}" proposed requirement "${req.title}" (priority: ${req.priority}).`,
      );
    }
    log.info('Requirement created', {
      id: req.id,
      source: req.source,
      status: req.status,
      title: req.title,
    });

    return req;
  }

  /**
   * 待审提案上限的**默认值**（可被 `POST /api/settings/agent` 覆盖）。
   *
   * 原值 3 是硬编码的 private static：一个 agent 同时攒到 3 条待审提案就再也提不了，
   * 而且用户既看不见这个限制、也无处改（2026-11-27 Owner 实遇）。现在：默认 10，
   * 设置页「智能体配置 → 待审需求提案上限」可改，超限时报错会指路。
   */
  static readonly DEFAULT_MAX_PENDING_PROPOSALS_PER_AGENT = 10;

  /** 当前生效的上限：显式配置优先，否则用默认值。 */
  private maxPendingProposalsPerAgent(): number {
    return this.agentManager?.maxPendingRequirementProposals
      ?? RequirementService.DEFAULT_MAX_PENDING_PROPOSALS_PER_AGENT;
  }

  /**
   * Agent proposes a requirement — needs user approval.
   * Each agent can have at most `maxPendingProposalsPerAgent()` pending proposals at a time
   * (default 10, configurable in Settings → Execution).
   */
  proposeRequirement(request: CreateRequirementRequest): Requirement {
    const pendingCount = [...this.requirements.values()].filter(
      r =>
        r.source === 'agent' &&
        r.createdBy === request.createdBy &&
        r.status === 'pending'
    ).length;

    const cap = this.maxPendingProposalsPerAgent();
    if (pendingCount >= cap) {
      throw new Error(
        `Agent ${request.createdBy} already has ${pendingCount} pending requirement proposals (limit ${cap}). ` +
        `Waiting for review is one option; the limit itself is configurable — ` +
        `Settings → Execution → "Pending requirement proposals per agent" (POST /api/settings/agent, field maxPendingRequirementProposals).`
      );
    }

    return this.createRequirement({ ...request, source: 'agent' });
  }

  /**
   * User approves an agent-proposed requirement.
   */
  approveRequirement(id: string, userId: string): Requirement {
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);
    if (req.status !== 'pending') {
      throw new Error(`Requirement ${id} is in status '${req.status}' and cannot be approved`);
    }

    if (this.hitlService) {
      const pending = this.hitlService.listApprovals('pending');
      const hitl = pending.find(a => (a.details as Record<string, unknown>)?.['requirementId'] === id);
      if (hitl) this.hitlService.respondToApproval(hitl.id, true, userId);
    }

    const now = new Date().toISOString();
    const oldStatus = req.status;
    req.status = 'in_progress';
    req.approvedBy = userId;
    req.approvedAt = now;
    req.updatedAt = now;

    if (this.requirementRepo) {
      this.requirementRepo
        .approve(id, userId)
        .catch((e: unknown) =>
          log.error('Failed to persist requirement approval', { id, error: String(e) })
        );
    }

    this.recordTransition(id, oldStatus, 'in_progress', userId, 'human');
    this.broadcast('requirement:approved', req);
    log.info('Requirement approved', { id, approvedBy: userId });

    this.notifyCreatorOnDecision(req, 'approved', userId);

    return req;
  }

  /**
   * User rejects an agent-proposed requirement.
   */
  rejectRequirement(id: string, userId: string, reason: string): Requirement {
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);
    if (req.status !== 'pending') {
      throw new Error(`Requirement ${id} is in status '${req.status}' and cannot be rejected`);
    }

    if (this.hitlService) {
      const pending = this.hitlService.listApprovals('pending');
      const hitl = pending.find(a => (a.details as Record<string, unknown>)?.['requirementId'] === id);
      if (hitl) this.hitlService.respondToApproval(hitl.id, false, userId, reason);
    }

    const now = new Date().toISOString();
    const oldStatus = req.status;
    req.status = 'rejected';
    req.rejectedReason = reason;
    req.rejectedBy = userId;
    req.updatedAt = now;

    if (this.requirementRepo) {
      this.requirementRepo
        .reject(id, reason, userId)
        .catch((e: unknown) =>
          log.error('Failed to persist requirement rejection', { id, error: String(e) })
        );
    }

    this.recordTransition(id, oldStatus, 'rejected', userId, 'human', reason);
    this.broadcast('requirement:rejected', req);
    log.info('Requirement rejected', { id, reason });

    this.notifyCreatorOnDecision(req, 'rejected', userId, reason);

    return req;
  }

  /**
   * 需求闸打回 — "changes requested" without terminating.
   *
   * The requirement stays `pending`: it was never approved, and rejecting it would
   * claim a terminal decision nobody made. The decision is carried by the two
   * observable side effects the contract freezes — ① a requirement comment holding
   * the reviewer's own words, and ② a creator notification with the new
   * `changes_requested` decision value. Deliberately **no new field**: the identity
   * of "a reviewer asked for changes" lives in those two signals, not in a status
   * marker.
   */
  async markChangesRequested(req: Requirement, actorId: string, feedback?: string, actorName?: string): Promise<Requirement> {
    const now = new Date().toISOString();
    req.updatedAt = now;

    if (!this.requirementCommentPoster) {
      throw new Error(
        `Requirement comment channel is not wired — the changes-requested decision on ${req.id} would be invisible`,
      );
    }

    // Resolve a DISPLAY name for the reviewer — a human's raw id (user_…) is not
    // a name. `input.actorName` (already resolved by the caller) wins; otherwise
    // resolve through the shared actor-name resolver, which covers humans too.
    const authorName =
      actorName ?? this.resolveActorName(actorId, 'human') ?? this.resolveActorName(actorId, 'agent') ?? actorId;
    const reason = feedback?.trim();
    const content = [
      `**Changes requested by ${authorName}**`,
      '',
      reason ?? '_No reason was given._',
      '',
      'Requirement stays **pending** — address the feedback (`requirement_update`), then ask for approval again.',
    ].join('\n');

    try {
      // The comment is the durable record; the mailbox is the actionable channel.
      // Two guards keep the ONE fact (「打回」) from being told twice: ① no auto-mention
      // of the creator (the mention would fire a second notification), and
      // ② commentKind='decision_record' — the comment channel itself must not fan the
      // creator out again, since notifyCreatorOnDecision() already delivers the decision.
      await this.requirementCommentPoster(
        req.id,
        actorId,
        authorName,
        content,
        undefined,
        { authorType: 'human', commentKind: 'decision_record' },
      );
    } catch (e) {
      log.error('Failed to record the requirement changes-requested comment', { id: req.id, error: String(e) });
      throw e;
    }

    this.broadcast('requirement:changes_requested', req);
    log.info('Requirement changes requested (stays pending)', { id: req.id, actorId });
    this.notifyCreatorOnDecision(req, 'changes_requested', actorId, feedback);

    return req;
  }

  /**
   * Resubmit a rejected requirement for review, optionally updating its fields.
   * Transitions rejected → pending so the human can re-evaluate.
   */
  resubmitRequirement(
    id: string,
    updates?: { title?: string; description?: string; priority?: TaskPriority; tags?: string[] },
  ): Requirement {
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);
    if (req.status !== 'rejected') {
      throw new Error(`Requirement ${id} is in status '${req.status}' — only rejected requirements can be resubmitted`);
    }

    const now = new Date().toISOString();
    const oldStatus = req.status;
    if (updates?.title !== undefined) req.title = updates.title;
    if (updates?.description !== undefined) req.description = updates.description;
    if (updates?.priority !== undefined) req.priority = updates.priority;
    if (updates?.tags !== undefined) req.tags = updates.tags;

    req.status = 'pending';
    req.rejectedReason = undefined;
    req.rejectedBy = undefined;
    req.approvedBy = undefined;
    req.approvedAt = undefined;
    req.updatedAt = now;

    this.recordTransition(id, oldStatus, 'pending', req.createdBy, 'agent');

    if (this.requirementRepo) {
      const persistErr = (e: unknown) =>
        log.error('Failed to persist requirement resubmission', { id, error: String(e) });
      this.requirementRepo.updateStatus(id, 'pending').catch(persistErr);
      this.requirementRepo.clearRejectionMetadata(id).catch(persistErr);
      if (updates) {
        this.requirementRepo.update(id, updates).catch(persistErr);
      }
    }

    this.broadcast('requirement:resubmitted', req);
    log.info('Requirement resubmitted for review', { id, hasUpdates: !!updates });

    if (this.hitlService && req.source === 'agent') {
      const creatorName = this.resolveAgentName(req.createdBy);
      this.openRequirementApprovalGate(
        req,
        'requirement_resubmit',
        `Agent "${creatorName}" resubmitted requirement "${req.title}" (priority: ${req.priority}).`,
      );
    }

    return req;
  }

  /**
   * Update requirement status via drag-and-drop or manual action.
   * Handles side-effects (clearing rejection, setting approval, etc.)
   */
  updateRequirementStatus(
    id: string,
    newStatus: RequirementStatus,
    userId?: string,
    actorType?: 'human' | 'agent' | 'system',
    blockedReason?: BlockedReason | null,
    /** Free-text reason for this change (e.g. a human's cancel note). Only `→ cancelled` records it today. */
    reason?: string | null,
  ): Requirement {
    if (!RequirementService.VALID_STATUSES.has(newStatus)) {
      throw new Error(`Invalid requirement status "${newStatus}". Valid values: ${[...RequirementService.VALID_STATUSES].join(', ')}`);
    }
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);
    if (req.status === newStatus) return req;
    // One matrix, one execute point: refuse an illegal transition instead of applying it.
    if (!isValidRequirementTransition(req.status, newStatus)) {
      throw new Error(`Illegal requirement state transition ${req.status} -> ${newStatus}`);
    }
    // One writer for `→ cancelled`: funnel every path through cancelRequirement (actor +
    // reason + audit_logs are recorded there, nowhere else). 保持矩阵校验先于委派。
    if (newStatus === 'cancelled') {
      return this.cancelRequirement(
        id,
        userId ?? null,
        actorType ?? (userId ? 'human' : 'system'),
        reason ?? null,
      );
    }
    // D2 的唯一执行点：谁能把需求判成 completed。在任何变更之前拦。
    if (newStatus === 'completed') {
      this.assertCanCompleteRequirement(req, userId, actorType ?? (userId ? 'human' : 'system'));
    }

    const now = new Date().toISOString();
    const oldStatus = req.status;
    req.status = newStatus;
    // `blocked` carries a reason; every other state clears it. 缘由同时记进迁移行
    // （历史时间线要回答「那一次为什么 blocked」，实体列只保存当前值）。
    const resolvedBlockedReason = newStatus === 'blocked' ? (blockedReason ?? 'hold') : null;
    req.blockedReason = resolvedBlockedReason ?? undefined;
    req.updatedAt = now;

    if (newStatus === 'in_progress' && oldStatus === 'pending') {
      req.approvedBy = userId ?? req.approvedBy ?? 'unknown';
      req.approvedAt = now;
      req.rejectedReason = undefined;
      req.rejectedBy = undefined;
    } else if (newStatus === 'rejected') {
      if (!req.rejectedReason) req.rejectedReason = 'Moved to closed';
      req.rejectedBy = userId ?? req.rejectedBy;
    } else if (newStatus === 'pending') {
      req.rejectedReason = undefined;
      req.rejectedBy = undefined;
    }

    if (this.requirementRepo) {
      const persistErr = (e: unknown) =>
        log.error('Failed to persist requirement status update', { id, error: String(e) });

      if (newStatus === 'in_progress' && oldStatus === 'pending') {
        this.requirementRepo.approve(id, req.approvedBy ?? 'unknown').catch(persistErr);
      } else if (newStatus === 'rejected') {
        this.requirementRepo.reject(id, req.rejectedReason ?? '', userId).catch(persistErr);
      } else {
        this.requirementRepo.updateStatus(id, newStatus, req.blockedReason ?? null).catch(persistErr);
      }
    }

    this.notifyCreatorOnStatusChange(req, oldStatus, newStatus, userId);

    const resolvedActorType = actorType ?? (userId ? 'human' : 'system');
    this.recordTransition(id, oldStatus, newStatus, userId, resolvedActorType, null, resolvedBlockedReason);
    this.broadcast('requirement:updated', req);
    log.info('Requirement status updated', { id, from: oldStatus, to: newStatus });

    return req;
  }

  /**
   * Notify the creator agent that someone **else** changed its requirement's status —
   * and never notify an actor about its own write.
   *
   * 真实事故（2026-11-14）：agent 把自己需求的状态改错（in_progress → completed），
   * 平台又把这件事当成一条 `requirement_update` 事件投回给同一个 agent → 它再
   * 起来处理一个自己造成的事件。那一次它在一个回合里对同一条需求发了 27 条评论。
   *
   * 这条不变量平台本来就有：`state-machines.md` §2 第 10 条写明 task 创建
   * “no self-notification”。同一个判据在 requirement 状态变更上没有执行点 →
   * 同一事实两个执行点（R2）。现在补上：**actor 就是收件人时不发**。
   *
   * 两个写路径（updateRequirementStatus 与 cancelRequirement）共用这一段：取消在
   * 委派给唯一写者后曾丢掉这条通知（评审 round 1 打回 #2），所以只有一处实现。
   */
  private notifyCreatorOnStatusChange(
    req: Requirement,
    from: string,
    to: string,
    actorId: string | null | undefined,
  ): void {
    if (!req.createdBy || !this.agentManager || actorId === req.createdBy) return;
    try {
      const agent = this.agentManager.getAgent(req.createdBy);
      if (agent) {
        agent.enqueueToMailbox('requirement_update', {
          summary: `Requirement "${req.title}" status: ${from} → ${to}`,
          content: [
            `[REQUIREMENT STATUS UPDATE] "${req.title}" (ID: ${req.id})`,
            `Status changed: ${from} → ${to}`,
            actorId ? `Updated by: ${actorId}` : '',
          ].filter(Boolean).join('\n'),
          requirementId: req.id,
        }, {
          metadata: { senderName: 'System', senderRole: 'manager' },
          // C10-0A：身份永不为 NULL —— 有回合挂回合（矛盾事实当轮生效，C8-B），
          // 没回合挂**需求实体**（人 UI 审批/驳回时 agent 无回合；旧 ?? null 在此
          // 落 NULL → 守卫拒掉合法操作，Owner 2026-11-19 前端报错）。实体 ref 由
          // 唯一构造器建造，存在性由 mailbox 装配点 ensure 保证。
          workUnitRef: agent.turnWorkUnitRef?.() ?? WORK_UNIT_REF.requirement(req.id),
        });
      }
    } catch { /* agent not found — skip */ }
  }

  /**
   * Update a requirement's fields (title, description, priority, etc.)
   */
  updateRequirement(
    id: string,
    data: {
      title?: string;
      description?: string;
      priority?: TaskPriority;
      tags?: string[];
      projectId?: string | null;
      /** `null` detaches from the current milestone; `undefined` leaves it untouched. */
      milestoneId?: string | null;
    }
  ): Requirement {
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);

    // Resolve the EFFECTIVE (project, milestone) pair and validate it BEFORE any mutation —
    // a rejected call must leave the requirement exactly as it was. Moving a requirement
    // while keeping a foreign milestone is refused, not silently cleared (data loss the
    // caller never asked for).
    const effectiveProjectId = data.projectId !== undefined ? (data.projectId ?? undefined) : req.projectId;
    const effectiveMilestoneId = data.milestoneId !== undefined ? (data.milestoneId ?? undefined) : req.milestoneId;
    if (data.projectId) assertValidProjectReference(this.projectService, data.projectId, 'requirement');
    if (data.milestoneId !== undefined || data.projectId !== undefined) {
      this.assertMilestoneBelongsToProject(effectiveMilestoneId, effectiveProjectId);
    }

    if (data.title !== undefined) req.title = data.title;
    if (data.description !== undefined) req.description = data.description;
    if (data.priority !== undefined) req.priority = data.priority;
    if (data.tags !== undefined) req.tags = data.tags;
    if (data.projectId !== undefined) req.projectId = data.projectId ?? undefined;
    if (data.milestoneId !== undefined) req.milestoneId = data.milestoneId ?? undefined;
    req.updatedAt = new Date().toISOString();

    if (this.requirementRepo) {
      this.requirementRepo
        .update(id, data)
        .catch((e: unknown) =>
          log.error('Failed to persist requirement update', { id, error: String(e) })
        );
    }

    this.broadcast('requirement:updated', req);
    return req;
  }

  /**
   * All requirements in memory — read side used by MilestoneService.listWithProgress to score
   * every milestone in ONE pass instead of re-scanning the corpus per milestone.
   */
  listAll(): Requirement[] {
    return [...this.requirements.values()];
  }

  /**
   * Requirements currently attached to a milestone — read side of the milestone bridge.
   * `MilestoneService.progressOf` derives completion from exactly this list.
   */
  listByMilestone(milestoneId: string): Requirement[] {
    return [...this.requirements.values()].filter(r => r.milestoneId === milestoneId);
  }

  /**
   * Detach every requirement from a milestone (called when the milestone is deleted).
   *
   * This lives here because `requirements.milestone_id` has exactly ONE writer: the
   * requirement service. MilestoneService asks; it never writes the column itself.
   * Returns how many requirements were detached so the caller can report it.
   */
  detachMilestone(milestoneId: string): number {
    const affected = [...this.requirements.values()].filter(r => r.milestoneId === milestoneId);
    for (const req of affected) {
      req.milestoneId = undefined;
      req.updatedAt = new Date().toISOString();
      if (this.requirementRepo) {
        this.requirementRepo
          .update(req.id, { milestoneId: null })
          .catch((e: unknown) => log.error('Failed to detach requirement from milestone', { id: req.id, error: String(e) }));
      }
      this.broadcast('requirement:updated', req);
    }
    if (affected.length > 0) {
      log.info('Requirements detached from milestone', { milestoneId, count: affected.length });
    }
    return affected.length;
  }

  /**
   * Link a task to a requirement.
   */
  linkTask(requirementId: string, taskId: string): void {
    const req = this.requirements.get(requirementId);
    if (!req) return;
    if (!req.taskIds.includes(taskId)) {
      req.taskIds.push(taskId);
      req.updatedAt = new Date().toISOString();
    }
  }

  /**
   * Unlink a task from a requirement (e.g. on task deletion).
   */
  unlinkTask(requirementId: string, taskId: string): void {
    const req = this.requirements.get(requirementId);
    if (!req) return;
    req.taskIds = req.taskIds.filter(id => id !== taskId);
    req.updatedAt = new Date().toISOString();
  }

  /**
   * Check if all tasks for a requirement are done. Instead of auto-completing,
   * notify the creator agent so they can review results and decide whether to
   * complete the requirement or create additional tasks.
   */
  checkCompletion(requirementId: string, taskStatuses: Map<string, string>): boolean {
    const req = this.requirements.get(requirementId);
    if (!req || req.status === 'completed' || req.status === 'cancelled') return false;
    if (req.taskIds.length === 0) return false;

    const allDone = req.taskIds.every(tid => {
      const status = taskStatuses.get(tid);
      return status === 'completed' || status === 'cancelled' || status === 'archived';
    });

    if (allDone && req.createdBy && this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(req.createdBy);
        if (agent) {
          agent.enqueueToMailbox('requirement_update', {
            summary: `All tasks for requirement "${req.title}" are done — review needed`,
            content: [
              `[REQUIREMENT REVIEW NEEDED] All linked tasks for "${req.title}" (ID: ${requirementId}) have reached terminal state.`,
              '',
              'Please review the results and decide:',
              `1. If the requirement is fully satisfied, complete it: requirement_update_status(requirement_id="${requirementId}", status="completed")`,
              `2. If more work is needed, create additional tasks with task_create(requirement_id="${requirementId}", ...)`,
            ].join('\n'),
            requirementId,
          }, {
            priority: 2,
            // C10-0A：有回合挂回合，没回合挂需求实体（永不为 NULL；见状态变更处同注）。
            workUnitRef: agent.turnWorkUnitRef?.() ?? WORK_UNIT_REF.requirement(requirementId),
            // 第六刀 C2：意图是结构字段（不再写 payload.extra.actionRequired）。
            intent: 'action_required',
            metadata: { senderName: 'System', senderRole: 'manager' },
          });
        }
      } catch { /* agent not found */ }
      return true;
    }
    return false;
  }

  /**
   * Cancel a requirement and all its associations.
   *
   * **这是 `→ cancelled` 的唯一写者**（state-machines.md §8 的取消动作都是
   * `cancelRequirement()`）。每个入口（HTTP cancel / DELETE、status 端点、agent 工具桥）
   * 都汇聚到这里，归因也只在这里记录一次：
   *
   * - `cancelledByType` 必须显式给出；**省略不再默认 `'system'`**——2026-12-24 的
   *   `in_progress → cancelled`（`req_971408ba33399b0d9fa5c256`，status_transitions
   *   id 12656，`changed_by_id` 空 / `changed_by_type=system`）就是端点漏传 actor
   *   被默认值吞成 system，事后无法判断是谁点的。
   * - `human` / `agent` 必须给出非空 actor id；只有显式 `'system'` 可以不带 id
   *   （系统内部路径，HTTP 面永不可达——HTTP 一律带认证用户 + `'human'`）。
   * - `reason` 有就记 free-text，没有就 null（不写死英文注解，见 recordTransition 注释）。
   */
  cancelRequirement(
    id: string,
    cancelledBy: string | null | undefined,
    cancelledByType: 'human' | 'agent' | 'system',
    reason?: string | null,
  ): Requirement {
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);

    if (!cancelledByType) {
      throw new Error(
        `Requirement ${id}: cancel must state the actor type ('human' | 'agent' | 'system'). ` +
          `An omitted actor is NOT defaulted to 'system' — that is how a human cancel was misattributed.`,
      );
    }
    const actorId = typeof cancelledBy === 'string' && cancelledBy.trim() ? cancelledBy.trim() : null;
    if (cancelledByType !== 'system' && !actorId) {
      throw new Error(
        `Requirement ${id}: a ${cancelledByType} cancel must name the actor (userId / agentId).`,
      );
    }
    const normalizedReason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;

    // 矩阵是 SSOT（shared/types/requirement.ts REQ_TRANSITIONS），cancelled 也是状态机的一格。
    // 唯一写者自己守门：/cancel、DELETE 与 agent 工具桥都直达这里、不经过
    // updateRequirementStatus，不能指望上层代做校验（评审 round 1 打回 #1）。
    // 已 cancelled 再取消 = no-op：不写第二条 transition / audit，也不重新广播。
    if (req.status === 'cancelled') return req;
    if (!isValidRequirementTransition(req.status, 'cancelled')) {
      throw new Error(`Illegal requirement state transition ${req.status} -> cancelled`);
    }

    if (this.hitlService) {
      this.hitlService.cancelApprovalsByDetail(
        'requirementId', id, actorId ?? 'system', normalizedReason ?? 'Requirement cancelled',
      );
    }

    const oldStatus = req.status;
    req.status = 'cancelled';
    req.updatedAt = new Date().toISOString();

    if (this.requirementRepo) {
      this.requirementRepo.updateStatus(id, 'cancelled').catch((e: unknown) =>
        log.error('Failed to persist requirement cancellation', { id, error: String(e) })
      );
    }

    this.recordTransition(id, oldStatus, 'cancelled', actorId, cancelledByType, normalizedReason);
    this.auditService?.record({
      orgId: req.orgId,
      type: 'requirement_cancelled',
      action: 'cancel_requirement',
      detail: `Requirement "${req.title}" cancelled`,
      userId: cancelledByType === 'human' ? (actorId ?? undefined) : undefined,
      agentId: cancelledByType === 'agent' ? (actorId ?? undefined) : undefined,
      success: true,
      metadata: {
        requirementId: id,
        projectId: req.projectId,
        fromStatus: oldStatus,
        actorId,
        actorType: cancelledByType,
        reason: normalizedReason,
      },
    });
    this.broadcast('requirement:cancelled', req);
    // 委派路径曾丢掉 updateRequirementStatus 原本的 creator 通知（评审 round 1 打回 #2）——
    // 现在与状态变更同一段实现、同一口径（actor ≠ creator 才发）。
    this.notifyCreatorOnStatusChange(req, oldStatus, 'cancelled', actorId);
    log.info('Requirement cancelled', {
      id,
      from: oldStatus,
      actorId,
      actorType: cancelledByType,
      reason: normalizedReason,
    });

    return req;
  }

  /**
   * D2：受理人兜底 —— 组织 manager。
   *
   * 只从显式 `agentRole === 'manager'` 的成员里选，并按 id 排序取第一个：同一个问题
   * 必须有**同一个答案**，否则「谁灭了单」会变成 Map 迭代顺序的结果（不可复核）。
   * 找不到 = undefined：完成路径 fail-closed 要求显式受理人，而不是退回「创建者自己关单」。
   */
  private resolveDefaultAcceptor(orgId: string): string | undefined {
    const agents = this.agentManager?.listAgents?.() ?? [];
    return agents
      .filter(a => a.agentRole === 'manager')
      .map(a => a.id)
      .sort()[0];
  }

  /**
   * D2 的唯一执行点：谁能把需求判成 `completed`。
   *
   * 判据一句话：**裁决者 ≠ 执行者**（与卡层 reviewer ≠ worker 同一条）。
   * - 人（actorType='human'）：允许（平台最高审批档；与看板 UI 现状一致）；
   * - system（无 actorId）：允许（工作流/维护路径，不冒充裁决）；
   * - agent：不得等于 createdBy；且必须是该需求的 acceptor（或能解析出的组织 manager）。
   */
  private assertCanCompleteRequirement(
    req: Requirement,
    actorId: string | undefined,
    actorType: 'human' | 'agent' | 'system',
  ): void {
    if (actorType === 'human' || !actorId) return;
    if (actorId === req.createdBy) {
      throw new Error(
        `Requirement ${req.id}: the creator cannot complete its own requirement — "done" is the acceptor's ` +
          `judgment over completion_criteria, not the executor's. Call propose_completion ` +
          `(in_progress → review) and let the acceptor (${req.acceptor ?? this.resolveDefaultAcceptor(req.orgId) ?? 'organization manager'}) decide.`,
      );
    }
    const acceptor = req.acceptor ?? this.resolveDefaultAcceptor(req.orgId);
    if (!acceptor) {
      throw new Error(
        `Requirement ${req.id}: no acceptor resolves (no explicit acceptor, no organization manager), so no one can ` +
          `judge completion. Assign an acceptor to the requirement first.`,
      );
    }
    if (actorId !== acceptor) {
      throw new Error(
        `Requirement ${req.id}: only the acceptor (${acceptor}) or a human may complete this requirement; ` +
          `actor ${actorId} is neither.`,
      );
    }
  }

  /**
   * D2：creator 只能 `propose_completion`。
   *
   * 「我干完了」是一个**待裁决的提案**（in_progress/blocked → review），不是一次自我关单。
   * 提案落成后由 acceptor（或缺省组织 manager）判定 completed —— 两个动作、两个写者。
   */
  proposeCompletion(id: string, actorId: string, reason?: string): Requirement {
    const req = this.requirements.get(id);
    if (!req) throw new Error(`Requirement ${id} not found`);
    if (req.status !== 'in_progress' && req.status !== 'blocked') {
      throw new Error(
        `Requirement ${id} is in status '${req.status}' — completion can only be proposed from 'in_progress' or 'blocked'.`,
      );
    }
    const updated = this.updateRequirementStatus(id, 'review', actorId, 'agent', null);

    // 提案必须有具名收件人：没人收到提案 = 这条需求永远不会被裁。
    const acceptorId = req.acceptor ?? this.resolveDefaultAcceptor(req.orgId);
    if (acceptorId && acceptorId !== actorId && this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(acceptorId);
        if (agent) {
          agent.enqueueToMailbox(
            'requirement_update',
            {
              summary: `Completion proposed for requirement "${req.title}" — your judgment is needed`,
              content: [
                `[REQUIREMENT COMPLETION PROPOSED] "${req.title}" (ID: ${id}) is now in review.`,
                '',
                'Criteria:',
                req.completionCriteria ?? '(none recorded)',
                '',
                `Proposed by: ${actorId}${reason ? ` — ${reason}` : ''}`,
                `Accept: requirement_update_status(requirement_id="${id}", status="completed", reason="...")`,
                `Reject: requirement_update_status(requirement_id="${id}", status="in_progress", reason="...")`,
              ].join('\n'),
              requirementId: id,
            },
            {
              priority: 2,
              workUnitRef: agent.turnWorkUnitRef?.() ?? WORK_UNIT_REF.requirement(id),
              intent: 'action_required',
              metadata: { senderName: 'System', senderRole: 'manager' },
            },
          );
        }
      } catch { /* acceptor 不是 agent（人）——审批在 UI 里做，不硬造一条信箱投递 */ }
    }
    return updated;
  }

  getRequirement(id: string): Requirement | undefined {
    return this.requirements.get(id);
  }

  /**
   * Check if a requirement is approved and valid for task creation.
   */
  isApproved(id: string): boolean {
    const req = this.requirements.get(id);
    return req !== undefined && req.status === 'in_progress';
  }

  listRequirements(filters?: {
    orgId?: string;
    projectId?: string;
    milestoneId?: string;
    status?: RequirementStatus;
    source?: RequirementSource;
    createdBy?: string;
  }): Requirement[] {
    let result = [...this.requirements.values()];

    if (filters?.orgId) result = result.filter(r => r.orgId === filters.orgId);
    if (filters?.projectId) result = result.filter(r => r.projectId === filters.projectId);
    if (filters?.milestoneId) result = result.filter(r => r.milestoneId === filters.milestoneId);
    if (filters?.status) result = result.filter(r => r.status === filters.status);
    if (filters?.source) result = result.filter(r => r.source === filters.source);
    if (filters?.createdBy) result = result.filter(r => r.createdBy === filters.createdBy);

    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Load requirements from DB into memory on startup.
   */
  async loadFromStorage(orgId: string): Promise<void> {
    if (!this.requirementRepo) return;
    try {
      const rows = await this.requirementRepo.listByOrg(orgId);
      for (const row of rows) {
        const req: Requirement = {
          id: row.id,
          orgId: row.orgId,
          projectId: row.projectId ?? undefined,
          milestoneId: (row as { milestoneId?: string | null }).milestoneId ?? undefined,
          title: row.title,
          description: row.description,
          status: row.status as RequirementStatus,
          priority: row.priority as TaskPriority,
          source: row.source as RequirementSource,
          createdBy: row.createdBy,
          approvedBy: row.approvedBy ?? undefined,
          approvedAt: row.approvedAt ? new Date(row.approvedAt as any).toISOString() : undefined,
          rejectedReason: row.rejectedReason ?? undefined,
          rejectedBy: row.rejectedBy ?? undefined,
          taskIds: [],
          tags: (row.tags as string[]) ?? [],
          goalConfig: (row as any).goalConfig ?? undefined,
          createdAt: new Date(row.createdAt as any).toISOString(),
          updatedAt: new Date(row.updatedAt as any).toISOString(),
        };
        this.requirements.set(req.id, req);
      }
      log.info('Loaded requirements from storage', { orgId, count: rows.length });
    } catch (e) {
      log.error('Failed to load requirements from storage', { orgId, error: String(e) });
    }
  }

  /**
   * Rebuild in-memory taskIds linkage from loaded tasks.
   * Must be called after both requirements and tasks are loaded from DB,
   * since taskIds are not persisted in the requirements table.
   *
   * 返回「任务指向了一个不存在的需求」的 id 列表。**这是数据丢失的唯一早期信号**：
   * 2026-11 那次 requirements 表被清空后，355 个需求 id 仍被任务引用，而这里只是
   * 静默跳过 —— 孤儿从没被报出来过。现在它必须被调用方看见。
   */
  rebuildTaskLinks(tasks: Iterable<{ id: string; requirementId?: string }>): string[] {
    for (const req of this.requirements.values()) {
      req.taskIds = [];
    }
    const orphanRequirementIds = new Set<string>();
    for (const task of tasks) {
      if (task.requirementId) {
        const req = this.requirements.get(task.requirementId);
        if (req && !req.taskIds.includes(task.id)) {
          req.taskIds.push(task.id);
        } else if (!req) {
          orphanRequirementIds.add(task.requirementId);
        }
      }
    }
    const linked = [...this.requirements.values()].filter(r => r.taskIds.length > 0).length;
    if (linked > 0) {
      log.info('Rebuilt requirement-task links', { linkedRequirements: linked });
    }
    if (orphanRequirementIds.size > 0) {
      const ids = [...orphanRequirementIds];
      log.error('Tasks reference requirements that do not exist — requirement data was lost', {
        orphanRequirementCount: ids.length,
        sample: ids.slice(0, 5),
      });
    }
    return [...orphanRequirementIds];
  }

  /**
   * 硬删除已移除（2026-12-11）：它没有调用点，而且它是仓库里唯一一条
   * `DELETE FROM requirements` —— 需求的「删除」在平台语义里是
   * `cancelRequirement()`（status='cancelled'，可追溯、不破坏任务链）。
   */

  /**
   * Notify the proposing agent when a requirement decision is made.
   * For approved: agent should create tasks to fulfill the requirement.
   * For rejected: agent should review feedback and either propose a refined
   * requirement or abandon the idea.
   */
  private notifyCreatorOnDecision(
    req: Requirement,
    decision: 'approved' | 'rejected' | 'changes_requested',
    decidedBy: string,
    reason?: string,
  ): void {
    if (req.source !== 'agent') return;

    const creatorId = req.createdBy;

    // Notify the proposing agent via handleMessage
    if (this.agentManager && this.agentManager.hasAgent(creatorId)) {
      const parts: string[] = [];

      if (decision === 'approved') {
        parts.push(`[REQUIREMENT APPROVED] Your proposed requirement "${req.title}" (ID: ${req.id}) has been approved.`);
        parts.push('');
        parts.push(`The requirement is now **in progress**. You should create tasks to fulfill it.`);
        parts.push('');
        parts.push(`**Title:** ${req.title}`);
        parts.push(`**Description:** ${req.description}`);
        if (req.projectId) parts.push(`**Project:** ${req.projectId}`);
        parts.push('');
        parts.push(`Please use \`task_create\` to create tasks for this requirement, setting requirement_id to "${req.id}".`);
      } else if (decision === 'changes_requested') {
        parts.push(`[REQUIREMENT NEEDS CHANGES] Your proposed requirement "${req.title}" (ID: ${req.id}) needs changes before it can be approved.`);
        parts.push('');
        parts.push('It has **not** been rejected and is still awaiting approval.');
        parts.push('');
        if (reason) parts.push(`**Feedback:** ${reason}`);
        parts.push('');
        parts.push(`**Title:** ${req.title}`);
        parts.push(`**Description:** ${req.description}`);
        parts.push('');
        parts.push('Please address the feedback (`requirement_update`), then ask for approval again.');
      } else {
        parts.push(`[REQUIREMENT REJECTED] Your proposed requirement "${req.title}" (ID: ${req.id}) has been rejected.`);
        parts.push('');
        if (reason) parts.push(`**Reason:** ${reason}`);
        parts.push('');
        parts.push(`**Title:** ${req.title}`);
        parts.push(`**Description:** ${req.description}`);
        parts.push('');
        parts.push('You may:');
        parts.push(`1. Update and resubmit this requirement using \`requirement_resubmit\` with requirement_id "${req.id}" — you can include updated title, description, or other fields that address the feedback`);
        parts.push('2. Abandon this requirement if the feedback indicates it is not needed');
      }

      const agent = this.agentManager.getAgent(creatorId);
      agent.enqueueToMailbox('requirement_update', {
        summary: `Requirement "${req.title}" ${decision === 'changes_requested' ? 'needs changes' : decision}`,
        content: parts.join('\n'),
        requirementId: req.id,
      }, {
        priority: 1,
        // 第六刀 C2：意图是结构字段（不再写 payload.extra.actionRequired）。
        intent: 'action_required',
        // 身份 + 「前提失效」：「要求返工」推翻了执行方正在做的那件事的前提，
        // 必须能在**当前回合**内生效，而不是等回合结束。
        // C10-0A：回合外不再落 NULL —— 挂需求实体，入队照常（见状态变更处同注）。
        workUnitRef: agent.turnWorkUnitRef?.() ?? WORK_UNIT_REF.requirement(req.id),
        ...(decision === 'changes_requested' ? { invalidatesPremise: true } : {}),
        metadata: { senderName: 'System', senderRole: 'manager' },
      });

      log.info('Notified creator agent about requirement decision', {
        requirementId: req.id, creatorId, decision,
      });
    }

    // Create HITL notification for UI bell
    if (this.hitlService) {
      const title = decision === 'approved'
        ? `Requirement approved: ${req.title}`
        : decision === 'rejected'
          ? `Requirement rejected: ${req.title}`
          : `Requirement changes requested: ${req.title}`;
      const body = decision === 'approved'
        ? `Requirement "${req.title}" has been approved and is now in progress.`
        : decision === 'rejected'
          ? `Requirement "${req.title}" has been rejected.${reason ? ` Reason: ${reason}` : ''}`
          : `Requirement "${req.title}" needs changes before approval — it is still pending.${reason ? ` Feedback: ${reason}` : ''}`;

      this.hitlService.notify({
        targetUserId: 'all',
        type: 'requirement_decision',
        title,
        body,
        actionType: 'navigate',
        actionTarget: JSON.stringify({ path: `/work?openRequirement=${req.id}` }),
        // Don't ring the bell for the person who just made the decision.
        excludeUserIds: decidedBy ? [decidedBy] : undefined,
        metadata: {
          requirementId: req.id,
          decision,
          createdBy: creatorId,
          // All three outcomes carry real string-table entries now, so the bell
          // and the card render the same localized text (no English fallback).
          i18n: {
            titleKey: decision === 'approved'
              ? 'notifications.titles.requirementApproved'
              : decision === 'rejected'
                ? 'notifications.titles.requirementRejected'
                : 'notifications.titles.requirementChangesRequested',
            titleParams: { title: req.title },
            bodyKey: decision === 'approved'
              ? 'notifications.bodies.requirementApprovedBody'
              : decision === 'rejected'
                ? 'notifications.bodies.requirementRejectedBody'
                : 'notifications.bodies.requirementChangesRequestedBody',
            bodyParams: { title: req.title, reason: reason ?? '' },
          },
        },
      });
    }
  }

  private resolveAgentName(agentId: string): string {
    if (this.agentManager) {
      try {
        const agent = this.agentManager.getAgent(agentId);
        if (agent) return (agent as any).config?.name ?? (agent as any).name ?? agentId;
      } catch { /* ignore */ }
    }
    return agentId;
  }

  async enableGoalLoop(reqId: string, config: {
    completionCriteria: string;
    maxIterations?: number;
    autoResume?: boolean;
  }): Promise<void> {
    const req = this.requirements.get(reqId);
    if (!req) throw new Error(`Requirement not found: ${reqId}`);
    const goalConfig = {
      loopEnabled: true,
      completionCriteria: config.completionCriteria,
      maxIterations: config.maxIterations ?? 10,
      currentIteration: req.goalConfig?.currentIteration ?? 0,
      lastCheckedAt: new Date().toISOString(),
      autoResume: config.autoResume ?? true,
    };
    req.goalConfig = goalConfig;
    if (this.requirementRepo) {
      await this.requirementRepo.updateGoalConfig(reqId, goalConfig);
    }
    this.broadcast('requirement:update', { requirement: req });
  }

  async disableGoalLoop(reqId: string): Promise<void> {
    const req = this.requirements.get(reqId);
    if (!req) throw new Error(`Requirement not found: ${reqId}`);
    if (req.goalConfig) {
      req.goalConfig.loopEnabled = false;
    }
    if (this.requirementRepo) {
      await this.requirementRepo.updateGoalConfig(reqId, req.goalConfig ?? null);
    }
    this.broadcast('requirement:update', { requirement: req });
  }

  getActiveGoals(orgId: string): Array<Requirement> {
    const goals: Requirement[] = [];
    for (const req of this.requirements.values()) {
      if (req.orgId === orgId && req.goalConfig?.loopEnabled && !['done', 'cancelled', 'rejected', 'completed'].includes(req.status)) {
        goals.push(req);
      }
    }
    return goals;
  }

  async incrementGoalIteration(reqId: string): Promise<void> {
    const req = this.requirements.get(reqId);
    if (!req?.goalConfig) return;
    req.goalConfig.currentIteration += 1;
    req.goalConfig.lastCheckedAt = new Date().toISOString();
    if (this.requirementRepo) {
      await this.requirementRepo.updateGoalConfig(reqId, req.goalConfig);
    }
  }

  private broadcast(type: string, data: unknown): void {
    if (this.ws) {
      this.ws.broadcast({
        type,
        payload: data,
        timestamp: new Date().toISOString(),
      });
    }
  }
}
