import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  createLogger,
  orgId,
  generateId,
  userId,
  HEARTBEAT_STARTUP_JITTER_MS,
  markusPath,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  type Organization,
  type Team,
  type TeamInfo,
  type TeamMemberInfo,
  type RoleTemplate,
  type HumanUser,
  type HumanRole,
  isSecretaryLikeAgent, pickOrgSecretary, secretaryDisplayName, resolveHostLocale,
  type CrossOrgPolicy,
  type ExternalIngressPolicy,
} from '@markus/shared';
import { RoleLoader, type AgentManager, type CreateAgentRequest, type SkillRegistry, discoverSkillsInDir, WELL_KNOWN_SKILL_DIRS, getAgentSkillWarnings } from '@markus/core';
import type { StorageBridge } from './storage-bridge.js';
import type { DeliverableService } from './deliverable-service.ts';
import type { DeletionJobService, DeletionPlan } from './deletion-job-service.js';

const log = createLogger('org-service');

export class OrganizationService {
  private orgs = new Map<string, Organization>();
  private teams = new Map<string, Team>();
  private humans = new Map<string, HumanUser>();
  private agentManager: AgentManager;
  private pendingAgentStartIds: Array<{ id: string; disabled: boolean }> = [];
  private roleLoader: RoleLoader;
  private storage?: StorageBridge;
  private deliverableService?: DeliverableService;
  private deletionJobs?: DeletionJobService;

  constructor(agentManager: AgentManager, roleLoader?: RoleLoader, storage?: StorageBridge) {
    this.agentManager = agentManager;
    this.roleLoader = roleLoader ?? new RoleLoader();
    this.storage = storage;
  }

  setDeliverableService(svc: DeliverableService): void {
    this.deliverableService = svc;
  }

  /**
   * The deletion job service is the **only** place that removes files for a team /
   * agent / skill deletion. Wiring it here (not in a start script) mirrors
   * `setDeliverableService`: every boot path that wants async deletion must wire it,
   * and a missing wiring is visible (deletion falls back to inline, never silent).
   */
  setDeletionJobService(svc: DeletionJobService): void {
    this.deletionJobs = svc;
  }

  // ─── Human User Management ───

  addHumanUser(
    orgId: string,
    name: string,
    role: HumanRole,
    opts?: { id?: string; email?: string }
  ): HumanUser {
    const org = this.orgs.get(orgId);
    if (!org) throw new Error(`Organization not found: ${orgId}`);

    const user: HumanUser = {
      id: opts?.id ?? userId(),
      name,
      email: opts?.email,
      role,
      orgId,
      createdAt: new Date().toISOString(),
    };
    this.humans.set(user.id, user);
    this.refreshIdentityContextsForOrg(orgId);

    // Only persist users with an email address to DB — emailless users are synthetic
    // in-memory sentinels (e.g. the default 'Owner') and must not pollute auth user count.
    if (this.storage && opts?.email) {
      this.storage.userRepo
        .upsert({ id: user.id, orgId, name, email: opts.email, role })
        .catch((error: unknown) => {
          log.warn('Failed to persist user to DB', { error: String(error) });
        });
    }

    log.info(`Human user added: ${name} (${role})`, { orgId, userId: user.id });
    return user;
  }

  getHumanUser(userId: string): HumanUser | undefined {
    return this.humans.get(userId);
  }

  listHumanUsers(orgId: string): HumanUser[] {
    return [...this.humans.values()].filter(h => h.orgId === orgId);
  }

  /**
   * Update (or insert) a user's in-memory identity without touching the DB.
   * Safe to call from auth endpoints that already persisted DB changes.
   * Never throws — logs warnings on failure.
   */
  syncHumanIdentity(userId: string, orgId: string, name: string, role: HumanRole, email?: string): void {
    try {
      const existing = this.humans.get(userId);
      if (existing) {
        existing.name = name;
        if (email !== undefined) existing.email = email;
        existing.role = role;
      } else {
        this.humans.set(userId, {
          id: userId,
          name,
          email,
          role,
          orgId,
          createdAt: new Date().toISOString(),
        });
      }
      this.refreshIdentityContextsForOrg(orgId);
    } catch (err) {
      log.warn('syncHumanIdentity failed (non-fatal)', { userId, error: String(err) });
    }
  }

  updateHumanUser(userId: string, updates: { name?: string; role?: HumanRole; email?: string }): HumanUser {
    const user = this.humans.get(userId);
    if (!user) throw new Error(`User not found: ${userId}`);

    if (updates.name !== undefined) user.name = updates.name;
    if (updates.role !== undefined) user.role = updates.role;
    if (updates.email !== undefined) user.email = updates.email;

    this.refreshIdentityContextsForOrg(user.orgId);

    if (this.storage) {
      this.storage.userRepo.updateProfile(userId, {
        name: updates.name,
        email: updates.email,
        role: updates.role,
      }).catch((error: unknown) => {
        log.warn('Failed to update user in DB', { error: String(error) });
      });
    }

    log.info(`Human user updated: ${user.name}`, { userId, updates });
    return user;
  }

  removeHumanUser(userId: string): void {
    const user = this.humans.get(userId);
    if (user) {
      this.humans.delete(userId);
      this.refreshIdentityContextsForOrg(user.orgId);

      if (this.storage) {
        this.storage.userRepo.delete(userId).catch((error: unknown) => {
          log.warn('Failed to delete user from DB', { error: String(error) });
        });
      }

      log.info(`Human user removed: ${user.name}`);
    }
  }

  resolveHumanIdentity(senderId?: string): { id: string; name: string; role: string; locale?: string; timezone?: string } | undefined {
    if (!senderId) return undefined;
    const user = this.humans.get(senderId);
    if (user) {
      const prefs = user.preferences ?? {};
      return {
        id: user.id,
        name: user.name,
        role: user.role,
        locale: typeof prefs.locale === 'string' ? prefs.locale : undefined,
        timezone: typeof prefs.timezone === 'string' ? prefs.timezone : undefined,
      };
    }
    return undefined;
  }

  /**
   * Persist user preferences (e.g. locale/timezone) both in-memory and in storage.
   */
  updateHumanPreferences(userId: string, preferences: Record<string, unknown>): void {
    const user = this.humans.get(userId);
    if (user) {
      user.preferences = { ...(user.preferences ?? {}), ...preferences };
    }
    try {
      this.storage?.userRepo.updatePreferences(userId, this.humans.get(userId)?.preferences ?? preferences);
    } catch (err) {
      log.warn('Failed to persist user preferences', { userId, error: String(err) });
    }
  }

  // ─── Message Routing ───

  /**
   * Given a message, determine which agent should handle it.
   * Priority: explicit @mention > channel binding > manager fallback
   */
  routeMessage(
    orgId: string,
    opts: { targetAgentId?: string; channelId?: string; text?: string }
  ): string | undefined {
    if (opts.targetAgentId) return opts.targetAgentId;

    const org = this.orgs.get(orgId);
    if (!org) return undefined;

    if (org.managerAgentId) return org.managerAgentId;

    const agents = this.agentManager.listAgents().filter(a => {
      try {
        const agent = this.agentManager.getAgent(a.id);
        return agent.config.orgId === orgId;
      } catch {
        return false;
      }
    });
    return agents[0]?.id;
  }

  async createOrganization(
    name: string,
    ownerId: string,
    explicitId?: string
  ): Promise<Organization> {
    const id = explicitId ?? orgId();
    const org: Organization = {
      id,
      name,
      ownerId,
      plan: 'free',
      createdAt: new Date().toISOString(),
    };

    this.orgs.set(org.id, org);

    if (this.storage) {
      try {
        await this.storage.orgRepo.createOrg({ id, name, ownerId });
      } catch (error) {
        log.warn('Failed to persist org to DB (may already exist)', { error: String(error) });
      }
    }

    log.info(`Organization created: ${name}`, { id: org.id });
    return org;
  }

  getOrganization(id: string): Organization | undefined {
    return this.orgs.get(id);
  }

  getDefaultOrganization(): Organization | undefined {
    return this.orgs.get('default') ?? [...this.orgs.values()][0];
  }

  /** Rename the in-memory default/local org (markus.json is updated by the caller). */
  renameOrganization(id: string, name: string): Organization | undefined {
    const org = this.orgs.get(id);
    if (!org) return undefined;
    org.name = name.trim();
    return org;
  }

  listOrganizations(): Organization[] {
    return [...this.orgs.values()];
  }

  getTeamDataDir(teamId: string): string {
    // ONE definition of "where team data lives" — must follow markusHome(), because
    // DeletionJobService's allowed roots are derived from markusHome() too. Hardcoding
    // `homedir()/.markus` here made a MARKUS_HOME install fail its own delete
    // validation (team dir outside the allowed roots → 400, directory never removed).
    return markusPath('teams', teamId);
  }

  ensureTeamDataDir(teamId: string, announcements?: string, norms?: string): void {
    const dir = this.getTeamDataDir(teamId);
    mkdirSync(dir, { recursive: true });
    const annPath = join(dir, 'ANNOUNCEMENT.md');
    if (announcements) {
      writeFileSync(annPath, announcements, 'utf-8');
    } else if (!existsSync(annPath)) {
      writeFileSync(annPath, '', 'utf-8');
    }
    const normsPath = join(dir, 'NORMS.md');
    if (norms) {
      writeFileSync(normsPath, norms, 'utf-8');
    } else if (!existsSync(normsPath)) {
      writeFileSync(normsPath, '', 'utf-8');
    }
  }

  async createTeam(orgId: string, name: string, description?: string): Promise<Team> {
    const org = this.orgs.get(orgId);
    if (!org) throw new Error(`Organization not found: ${orgId}`);

    const team: Team = {
      id: generateId('team'),
      orgId,
      name,
      description,
      memberAgentIds: [],
      humanMemberIds: [],
    };
    this.teams.set(team.id, team);

    this.ensureTeamDataDir(team.id);

    if (this.storage) {
      try {
        await this.storage.teamRepo.create({ id: team.id, orgId, name, description });
      } catch (error) {
        log.warn('Failed to persist team to DB', { error: String(error) });
      }
    }

    log.info(`Team created: ${name}`, { orgId, teamId: team.id });
    return team;
  }

  async updateTeam(
    teamId: string,
    data: {
      name?: string;
      description?: string;
      managerId?: string | null;
      managerType?: 'human' | 'agent' | null;
    }
  ): Promise<Team> {
    const team = this.teams.get(teamId);
    if (!team) throw new Error(`Team not found: ${teamId}`);
    if (data.name !== undefined) team.name = data.name;
    if (data.description !== undefined) team.description = data.description;
    if ('managerId' in data) team.managerId = data.managerId ?? undefined;
    if ('managerType' in data)
      team.managerType = (data.managerType as 'human' | 'agent' | undefined) ?? undefined;

    if (this.storage) {
      try {
        await this.storage.teamRepo.update(teamId, {
          name: data.name,
          description: data.description,
          managerId: 'managerId' in data ? (data.managerId ?? null) : undefined,
          managerType: 'managerType' in data ? (data.managerType ?? null) : undefined,
        });
      } catch (error) {
        log.warn('Failed to update team in DB', { error: String(error) });
      }
    }

    return team;
  }

  /**
   * Delete a team. **The request path only books the work** — it never removes a
   * directory here.
   *
   * Why: a member home directory can hold ~2M entries (worktrees). Removing that
   * synchronously blocks the single Node event loop, freezing every page and poll
   * in the app. So this method does three cheap things and returns:
   *   1. in-memory bookkeeping (team / membership maps),
   *   2. ONE transaction that clears DB references and writes one deletion job row,
   *   3. returns the job id — the caller answers 202 and the background runner
   *      removes the directories with async fs ops.
   *
   * `deletionJobs` being unwired is not silent: with no job service the team
   * directory removal falls back to inline async `purgeTeamDataDir` so the delete
   * still completes (just not deferred), and the caller gets `jobId: undefined`.
   */
  /**
   * Delete a team. **The request path only books the work** — it never removes a
   * directory here.
   *
   * Why: a member home directory can hold ~2M entries (worktrees). Removing that
   * synchronously blocks the single Node event loop, freezing every page and poll
   * in the app. So this method does three cheap things and returns:
   *   1. validate the paths (fail-closed, before touching anything),
   *   2. in-memory bookkeeping (team / membership maps),
   *   3. ONE transaction that clears DB references and writes one deletion job row.
   * The background runner then removes the directories with async fs ops.
   *
   * Throws `UnsafeDeletionPathError` (`code = 'UNSAFE_DELETE_PATH'`) when a path
   * escapes the allowed roots. That throw happens **before** any mutation, so a
   * rejected delete leaves memory and DB untouched and the directory in place:
   * better to fail the delete than to delete the wrong directory.
   */
  async deleteTeam(
    teamId: string,
    deleteMembers = false,
    opts?: { purgeFiles?: boolean },
  ): Promise<{ jobId?: string }> {
    const team = this.teams.get(teamId);
    if (!team) {
      const err = new Error(`Team not found: ${teamId}`) as Error & { code?: string };
      err.code = 'TEAM_NOT_FOUND';
      throw err;
    }

    const orgId = team.orgId;
    const memberAgentIds = [...team.memberAgentIds];
    const memberHumanIds = [...(team.humanMemberIds ?? [])];

    // Members we are allowed to delete (the org owner / protected Secretary are not).
    const agentIds = deleteMembers ? memberAgentIds.filter(id => !this.isProtectedAgent(id)) : [];
    const humanIds = deleteMembers
      ? memberHumanIds.filter(id => this.humans.get(id)?.role !== 'owner')
      : [];

    // ── 1. path validation, BEFORE any mutation (fail-closed) ───────────────
    const rawPaths: string[] = [];
    if (opts?.purgeFiles) {
      for (const id of agentIds) rawPaths.push(join(this.agentManager.getDataDir(), id));
      rawPaths.push(this.getTeamDataDir(teamId));
    }
    const paths = this.deletionJobs ? this.deletionJobs.assertPaths(rawPaths) : rawPaths;

    // ── labels snapshot, taken while the objects still exist ────────────────
    // Decorative and write-once: after the 202 these rows are gone, so this is the
    // last photo the UI can show. Never refreshed, never used for any decision.
    const labels: string[] = [];
    try {
      if (team.name) labels.push(team.name);
      for (const id of agentIds) {
        try { const n = this.agentManager.getAgent(id).config.name; if (n) labels.push(n); } catch { /* gone */ }
      }
    } catch { /* fail-open: labels may be empty */ }

    // ── 2. in-memory bookkeeping (no IO) ────────────────────────────────────
    if (!deleteMembers) {
      for (const agentId of memberAgentIds) {
        try {
          const agent = this.agentManager.getAgent(agentId);
          if (agent.config.teamId === teamId) agent.config.teamId = undefined;
        } catch { /* agent may not exist */ }
      }
      for (const userId of memberHumanIds) {
        const user = this.humans.get(userId);
        if (user && user.teamId === teamId) user.teamId = undefined;
      }
    }
    this.teams.delete(teamId);
    for (const userId of humanIds) this.humans.delete(userId);

    // ── 3. durable bookkeeping: refs + the one job row, atomically ──────────
    // Re-Deleting a team id must not stack a second job (e.g. id reused after a
    // failed create): reuse the unfinished one, org-scoped so another org's row
    // can never suppress this delete or leak its paths.
    const existing = this.deletionJobs?.findUnfinishedTeamJob(orgId, teamId);
    const plan: DeletionPlan = { orgId, kind: 'team', teamId, agentIds, humanUserIds: humanIds, paths, labels };

    let jobId: string | undefined = existing?.id;
    if (this.storage) {
      try {
        this.storage.runInTransaction(() => {
          // Bulk-clear ALL DB references to this team before deleting (avoids FK failures)
          this.storage!.agentRepo.clearTeamReferences(teamId);
          this.storage!.userRepo.clearTeamReferences(teamId);
          this.storage!.teamRepo.delete(teamId);
          for (const id of agentIds) {
            // soft-delete the member row in the SAME transaction: after the 202 the
            // agent must already be 404, not "alive until the runner gets to it".
            try { this.storage!.agentRepo.delete(id); } catch (err) {
              log.warn('Failed to delete member agent row', { teamId, agentId: id, error: String(err) });
            }
          }
          for (const id of humanIds) {
            try { this.storage!.userRepo.delete(id); } catch (err) {
              log.warn('Failed to delete member user row', { teamId, userId: id, error: String(err) });
            }
          }
          if (jobId === undefined) jobId = this.deletionJobs?.enqueue(plan);
        });
      } catch (error) {
        // The transaction rolled back, so the team row is still there — but the
        // in-memory maps were already mutated above. This catch keeps the old
        // behaviour on purpose (refs may outlive the failure); it is recorded
        // loudly because the ledger can now disagree with disk until the next
        // reconcile. Not silently swallowed.
        log.error('Failed to delete team from DB — in-memory state already changed', {
          teamId,
          error: String(error),
        });
      }
    } else {
      if (jobId === undefined) jobId = this.deletionJobs?.enqueue(plan);
    }

    // Fallback: no job service wired → still must not rmSync. Use async rm and let
    // the background promise clean up (old behaviour, without blocking the loop).
    if (jobId === undefined && paths.length > 0) {
      void this.purgeDirsInline(paths);
    }

    for (const userId of humanIds) {
      const user = this.humans.get(userId);
      if (user) this.refreshIdentityContextsForOrg(user.orgId);
    }

    log.info(`Team deleted: ${teamId}`, {
      deleteMembers,
      purgeFiles: !!opts?.purgeFiles,
      jobId,
      pendingPaths: paths.length,
    });
    return { jobId };
  }

  /** Inline (but **async**) directory removal — only used when no job service is wired. */
  private async purgeDirsInline(paths: string[]): Promise<void> {
    const { rm } = await import('node:fs/promises');
    for (const p of paths) {
      try {
        await rm(p, { recursive: true, force: true, maxRetries: 3 });
        log.info(`Deletion path purged inline: ${p}`);
      } catch (err) {
        log.warn('Failed to purge deletion path inline', { path: p, error: String(err) });
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  addMemberToTeam(teamId: string, memberId: string, memberType: 'human' | 'agent'): void {
    const team = this.teams.get(teamId);
    if (!team) throw new Error(`Team not found: ${teamId}`);
    if (memberType === 'agent') {
      if (!team.memberAgentIds.includes(memberId)) team.memberAgentIds.push(memberId);
      try {
        const agent = this.agentManager.getAgent(memberId);
        agent.config.teamId = teamId;
      } catch {
        /* agent may not exist */
      }
      if (this.storage) {
        this.storage.agentRepo.updateTeamId(memberId, teamId).catch((error: unknown) => {
          log.warn('Failed to update agent teamId in DB', { error: String(error) });
        });
      }
    } else {
      if (!team.humanMemberIds) team.humanMemberIds = [];
      if (!team.humanMemberIds.includes(memberId)) team.humanMemberIds.push(memberId);
      const user = this.humans.get(memberId);
      if (user) {
        user.teamId = teamId;
        if (this.storage) {
          this.storage.userRepo.updateTeamId(memberId, teamId).catch((error: unknown) => {
            log.warn('Failed to update user teamId in DB', { error: String(error) });
          });
        }
      }
    }
  }

  removeMemberFromTeam(teamId: string, memberId: string): void {
    const team = this.teams.get(teamId);
    if (!team) return;
    const wasAgent = team.memberAgentIds.includes(memberId);
    team.memberAgentIds = team.memberAgentIds.filter(id => id !== memberId);
    team.humanMemberIds = (team.humanMemberIds ?? []).filter(id => id !== memberId);
    if (team.managerId === memberId) {
      team.managerId = undefined;
      team.managerType = undefined;
    }
    try {
      const agent = this.agentManager.getAgent(memberId);
      if (agent.config.teamId === teamId) agent.config.teamId = undefined;
    } catch {
      /* ok */
    }
    if (wasAgent && this.storage) {
      this.storage.agentRepo.updateTeamId(memberId, null).catch((error: unknown) => {
        log.warn('Failed to clear agent teamId in DB', { error: String(error) });
      });
    }
    const user = this.humans.get(memberId);
    if (user && user.teamId === teamId) {
      user.teamId = undefined;
      if (this.storage) {
        this.storage.userRepo.updateTeamId(memberId, null).catch((error: unknown) => {
          log.warn('Failed to clear user teamId in DB', { error: String(error) });
        });
      }
    }
  }

  listTeamsWithMembers(orgId: string): TeamInfo[] {
    const teamsForOrg = [...this.teams.values()].filter(t => t.orgId === orgId);
    return teamsForOrg.map(team => {
      const members: TeamMemberInfo[] = [];

      for (const agentId of team.memberAgentIds) {
        try {
          const agent = this.agentManager.getAgent(agentId);
          const state = agent.getState();
          members.push({
            id: agentId,
            name: agent.config.name,
            type: 'agent',
            role: agent.role.name,
            agentRole: agent.config.agentRole ?? 'worker',
            status: state.status,
            teamId: team.id,
            currentTaskId: state.activeTaskIds?.[0],
          });
        } catch {
          /* skip removed agents */
        }
      }

      for (const userId of team.humanMemberIds ?? []) {
        const user = this.humans.get(userId);
        if (user) {
          members.push({
            id: userId,
            name: user.name,
            type: 'human',
            role: user.role,
            teamId: team.id,
          });
        }
      }

      let managerName: string | undefined;
      if (team.managerId) {
        if (team.managerType === 'agent') {
          try {
            managerName = this.agentManager.getAgent(team.managerId).config.name;
          } catch {
            /* ok */
          }
        } else {
          managerName = this.humans.get(team.managerId)?.name;
        }
      }

      return {
        id: team.id,
        orgId: team.orgId,
        name: team.name,
        description: team.description,
        avatarUrl: team.avatarUrl,
        managerId: team.managerId,
        managerType: team.managerType,
        managerName,
        members,
      };
    });
  }

  /** Returns ungrouped agents and humans (not in any team) */
  listUngroupedMembers(orgId: string): TeamMemberInfo[] {
    const allTeams = [...this.teams.values()].filter(t => t.orgId === orgId);
    const agentIdsInTeams = new Set(allTeams.flatMap(t => t.memberAgentIds));
    const humanIdsInTeams = new Set(allTeams.flatMap(t => t.humanMemberIds ?? []));

    const ungrouped: TeamMemberInfo[] = [];

    for (const a of this.agentManager.listAgents()) {
      try {
        const agent = this.agentManager.getAgent(a.id);
        if (agent.config.orgId !== orgId && orgId !== 'default') continue;
        if (!agentIdsInTeams.has(a.id)) {
          const state = agent.getState();
          ungrouped.push({
            id: a.id,
            name: a.name,
            type: 'agent',
            role: agent.role.name,
            agentRole: agent.config.agentRole ?? 'worker',
            status: state.status,
            currentTaskId: state.activeTaskIds?.[0],
          });
        }
      } catch {
        /* ok */
      }
    }

    for (const user of this.humans.values()) {
      if (user.orgId !== orgId) continue;
      if (!humanIdsInTeams.has(user.id)) {
        ungrouped.push({
          id: user.id,
          name: user.name,
          type: 'human',
          role: user.role,
        });
      }
    }

    return ungrouped;
  }

  getTeam(teamId: string): Team | undefined {
    return this.teams.get(teamId);
  }

  listTeams(orgId: string): Team[] {
    return [...this.teams.values()].filter(t => t.orgId === orgId);
  }

  // ─── Team Batch Agent Control ─────────────────────────────────────────────

  async startTeamAgents(teamId: string): Promise<{ success: string[]; failed: Array<{ id: string; error: string }> }> {
    const team = this.teams.get(teamId);
    if (!team) throw new Error(`Team not found: ${teamId}`);
    // 「启动团队」= 启动团队里的每一个。这是人的动作，所以 cause='human'：
    // 它可以推翻自己先前的单个停止决定（团队作用域与单个作用域都只有 start/stop 两个动词）。
    return this.agentManager.startAgentsByIds(team.memberAgentIds, { cause: 'human' });
  }

  async stopTeamAgents(teamId: string): Promise<{ success: string[]; failed: Array<{ id: string; error: string }> }> {
    const team = this.teams.get(teamId);
    if (!team) throw new Error(`Team not found: ${teamId}`);
    return this.agentManager.stopAgentsByIds(team.memberAgentIds);
  }


  getTeamAgentStatuses(teamId: string): Array<{ id: string; name: string; status: string; role?: string }> {
    const team = this.teams.get(teamId);
    if (!team) return [];
    return team.memberAgentIds.map(agentId => {
      try {
        const agent = this.agentManager.getAgent(agentId);
        const state = agent.getState();
        return { id: agentId, name: agent.config.name, status: state.status, role: agent.config.agentRole };
      } catch {
        return { id: agentId, name: 'unknown', status: 'not_found' };
      }
    });
  }

  async hireAgent(request: CreateAgentRequest & { orgId: string; skipAutoStart?: boolean }) {
    let org = this.orgs.get(request.orgId);
    if (!org && request.orgId === 'default') {
      org = this.getDefaultOrganization();
    }
    if (!org) throw new Error(`Organization not found: ${request.orgId}`);

    const agent = await this.agentManager.createAgent(request);

    // Persist agent to DB
    if (this.storage) {
      try {
        await this.storage.agentRepo.create({
          id: agent.id,
          name: agent.config.name,
          orgId: org.id,
          teamId: request.teamId,
          roleId: agent.config.roleId, // template folder name (e.g. 'developer')
          roleName: agent.role.name, // display name (e.g. 'Software Developer')
          agentRole: agent.config.agentRole ?? 'worker',
          skills: agent.config.skills,
          llmConfig: agent.config.llmConfig,
          heartbeatIntervalMs: agent.config.heartbeatIntervalMs,
        });
      } catch (error) {
        log.warn('Failed to persist agent to DB', { error: String(error) });
      }
    }

    if (request.teamId) {
      const team = this.teams.get(request.teamId);
      if (team && !team.memberAgentIds.includes(agent.id)) {
        team.memberAgentIds.push(agent.id);
      }
    }

    if (request.agentRole === 'manager' && org) {
      org.managerAgentId = agent.id;
      if (this.storage?.orgRepo?.updateManagerAgentId) {
        this.storage.orgRepo.updateManagerAgentId(request.orgId, agent.id)
          .catch((err: unknown) => log.warn('Failed to persist managerAgentId', { error: String(err) }));
      }
    }

    this.refreshIdentityContextsForOrg(request.orgId);

    // Onboard = always online. Auto-start the agent immediately
    // (unless skipAutoStart is set, e.g. when caller will copy custom role files first).
    if (!request.skipAutoStart) {
      try {
        await this.agentManager.startAgent(agent.id, { cause: 'creation' });
        log.info(`Agent onboarded: ${request.name} (auto-started)`, {
          orgId: request.orgId,
          agentId: agent.id,
          agentRole: request.agentRole ?? 'worker',
        });
      } catch (error) {
        log.warn(`Agent created but auto-start failed: ${request.name}`, { error: String(error) });
      }
    }

    return agent;
  }

  /** Alias for hireAgent — onboard semantics */
  async onboardAgent(request: CreateAgentRequest & { orgId: string }) {
    return this.hireAgent(request);
  }

  /**
   * Resolve the org-level Secretary (owner's hub agent), not team members that
   * happen to reuse the Secretary role template (e.g. research-lab「协调秘书」).
   * Preference: no team → exact name Secretary/秘书 → first match.
   *
   * Note: customized ROLE.md titles may be "Secretary 角色定义", not bare "Secretary".
   */
  findOrgSecretary(): { id: string; name: string; role: string; agentRole: string; teamId?: string } | undefined {
    // Delegates to the shared single source (`@markus/shared`) so the storage
    // migration and this runtime resolve "who is the Secretary" identically.
    return pickOrgSecretary(this.agentManager.listAgents());
  }

  /** True for agents whose role/name identifies them as a Secretary-class agent. */
  static isSecretaryLike(a: { name?: string; role?: string; agentRole?: string }): boolean {
    return isSecretaryLikeAgent(a);
  }

  /** Check whether an agent is the protected org-level Secretary (cannot be deleted). */
  isProtectedAgent(agentId: string): boolean {
    const orgSecretary = this.findOrgSecretary();
    return !!orgSecretary && orgSecretary.id === agentId;
  }

  async fireAgent(
    agentId: string,
    opts?: { purgeFiles?: boolean; deferFiles?: boolean },
  ): Promise<void> {
    if (this.isProtectedAgent(agentId)) {
      throw new Error('The Secretary agent is a protected system agent and cannot be deleted.');
    }

    // Migrate deliverable files out of the agent's workspace before deletion
    if (this.deliverableService) {
      const agentDir = join(this.agentManager.getDataDir(), agentId);
      const sharedDir = this.agentManager.getSharedDataDir();
      if (sharedDir) {
        try {
          await this.deliverableService.migrateAgentFiles(agentId, agentDir, sharedDir);
        } catch (err) {
          log.warn('Failed to migrate deliverable files before agent removal', { agentId, error: String(err) });
        }
      }
    }

    // `deferFiles` = the caller (a deletion job) owns the unbounded directory
    // removal; here we only do runtime teardown so the request path stays short.
    const orgIdToRefresh = this.findAgentOrgId(agentId);
    await this.agentManager.removeAgent(agentId, {
      purgeFiles: opts?.purgeFiles && !opts?.deferFiles,
    });

    for (const org of this.orgs.values()) {
      if (org.managerAgentId === agentId) {
        org.managerAgentId = undefined;
        if (this.storage?.orgRepo?.updateManagerAgentId) {
          this.storage.orgRepo.updateManagerAgentId(org.id, null)
            .catch((err: unknown) => log.warn('Failed to clear managerAgentId', { error: String(err) }));
        }
      }
    }

    if (this.storage) {
      try {
        await this.storage.agentRepo.delete(agentId);
      } catch (error) {
        log.error('Failed to remove agent from DB', { agentId, error: String(error) });
      }
    }

    for (const team of this.teams.values()) {
      team.memberAgentIds = team.memberAgentIds.filter(id => id !== agentId);
    }

    if (orgIdToRefresh) this.refreshIdentityContextsForOrg(orgIdToRefresh);
    log.info(`Agent offboarded: ${agentId}`);
  }

  /**
   * Delete one agent, deferring the (unbounded) home-directory removal to the
   * background deletion job. Returns the job id the caller should answer 202 with.
   *
   * Semantics (DB row, team membership, org manager, identity contexts) stay in
   * `fireAgent` — this is only the "who removes the directory, now or later"
   * decision that the request path must not make inline.
   */
  async requestAgentDeletion(
    agentId: string,
    opts?: { purgeFiles?: boolean },
  ): Promise<{ jobId?: string }> {
    const purgeFiles = !!opts?.purgeFiles;
    // Capture identity + paths BEFORE the agent row and runtime disappear.
    const orgId = this.findAgentOrgId(agentId) ?? 'default';
    let label: string | undefined;
    try { label = this.agentManager.getAgent(agentId).config.name; } catch { /* already gone */ }
    const rawPaths = purgeFiles ? [join(this.agentManager.getDataDir(), agentId)] : [];
    // Fail-closed validation before the irreversible part (row + runtime).
    const paths = this.deletionJobs ? this.deletionJobs.assertPaths(rawPaths) : rawPaths;

    await this.fireAgent(agentId, { purgeFiles, deferFiles: purgeFiles });

    let jobId: string | undefined;
    if (purgeFiles) {
      const plan: DeletionPlan = {
        orgId,
        kind: 'agent',
        agentIds: [agentId],
        paths,
        labels: label ? [label] : [],
      };
      jobId = this.deletionJobs?.enqueue(plan);
      if (jobId === undefined) {
        // No job service wired: still never rmSync — async inline removal.
        void this.purgeDirsInline(paths);
      }
    }
    return { jobId };
  }

  /**
   * Enqueue removal of plain directories (skill uninstall / builder uninstall).
   * Never removes inline-blocking, and validates fail-closed exactly like the
   * team/agent paths — this is the same "delayed arbitrary directory delete"
   * capability, so it must not have a laxer door.
   */
  requestPathDeletion(
    orgId: string,
    kind: 'skill' | 'agent' | 'team',
    paths: string[],
    extra?: {
      teamId?: string;
      agentIds?: string[];
      humanUserIds?: string[];
      labels?: string[];
    },
  ): string | undefined {
    const validated = this.deletionJobs ? this.deletionJobs.assertPaths(paths) : paths;
    const plan: DeletionPlan = { orgId, kind, paths: validated, ...extra };
    const jobId = this.deletionJobs?.enqueue(plan);
    if (jobId === undefined && validated.length > 0) void this.purgeDirsInline(validated);
    return jobId;
  }

  /** Alias for fireAgent — offboard semantics */
  async offboardAgent(agentId: string): Promise<void> {
    return this.fireAgent(agentId);
  }

  getManagerAgent(orgId: string): string | undefined {
    return this.orgs.get(orgId)?.managerAgentId;
  }

  private findAgentOrgId(agentId: string): string | undefined {
    try {
      const agent = this.agentManager.getAgent(agentId);
      return agent.config.orgId;
    } catch {
      return undefined;
    }
  }

  private refreshIdentityContextsForOrg(targetOrgId: string): void {
    const org = this.orgs.get(targetOrgId);
    if (!org) return;
    const humans = this.listHumanUsers(targetOrgId);
    const teams = this.listTeams(targetOrgId).map(t => ({
      id: t.id,
      name: t.name,
      description: t.description,
      memberAgentIds: t.memberAgentIds,
    }));
    this.agentManager.refreshIdentityContexts(targetOrgId, org.name, humans, teams);
  }

  listAvailableRoles(): string[] {
    return this.roleLoader.listAvailableRoles();
  }

  getRoleDetails(roleName: string): RoleTemplate {
    return this.roleLoader.loadRole(roleName);
  }

  getAgentManager(): AgentManager {
    return this.agentManager;
  }

  getStorage(): StorageBridge | undefined {
    return this.storage;
  }

  /**
   * C10-C: the ONLY path that changes organizations.cross_org_policy.
   * Human approval is structural, not conventional: the actor must resolve to a
   * row in the users table (agents have no users row, so an agent id or a ghost
   * id is refused), and every successful change writes exactly one audit row.
   * The repo writer (setCrossOrgPolicy) is this method's instrument — no other
   * caller may elevate trust. Downgrades are audited too: policy history must
   * be reconstructable from audit_logs alone.
   */
  async setCrossOrgPolicy(
    orgId: string,
    policy: CrossOrgPolicy,
    actorUserId?: string,
  ): Promise<{ from: CrossOrgPolicy; to: CrossOrgPolicy }> {
    const storage = this.storage;
    if (!storage) throw new Error('cross_org_policy change requires storage');
    if (!actorUserId) throw new Error('cross_org_policy change requires a human approval (no actor)');
    const human = storage.userRepo.findById(actorUserId);
    if (!human) {
      throw new Error('cross_org_policy change requires a human approval (actor is not a human user)');
    }
    const org = storage.orgRepo.findOrgById(orgId);
    if (!org) throw new Error(`organization not found: ${orgId}`);
    if (!storage.auditRepo) throw new Error('cross_org_policy change requires an audit writer');
    const from = ((org as { crossOrgPolicy?: string }).crossOrgPolicy ?? 'observe') as CrossOrgPolicy;
    storage.orgRepo.setCrossOrgPolicy(orgId, policy);
    await storage.auditRepo.insert({
      id: generateId('audit'),
      orgId,
      userId: actorUserId,
      type: 'cross_org_policy_changed',
      action: `cross_org_policy ${from} -> ${policy}`,
      metadata: { orgId, from, to: policy },
      success: true,
      createdAt: new Date(),
    });
    return { from, to: policy };
  }

  /**
   * C10-F: the ONLY path that changes organizations.external_ingress.
   *
   * Same structural shape as setCrossOrgPolicy and for the same reason: whether
   * an organization accepts input from outside its own agents is a human
   * decision, so the actor must resolve to a users row (agents have none) and
   * every successful change leaves exactly one audit row — including
   * downgrades, because "when did we close this" must be answerable from
   * audit_logs alone.
   *
   * This is deliberately NOT reachable from the agent tool surface: an agent
   * may register a source for itself (Owner ruling A, 2026-11-26), but it may
   * not grant its organization permission to receive external input.
   */
  async setExternalIngress(
    orgId: string,
    policy: ExternalIngressPolicy,
    actorUserId?: string,
  ): Promise<{ from: ExternalIngressPolicy; to: ExternalIngressPolicy }> {
    const storage = this.storage;
    if (!storage) throw new Error('external_ingress change requires storage');
    if (!actorUserId) throw new Error('external_ingress change requires a human approval (no actor)');
    const human = storage.userRepo.findById(actorUserId);
    if (!human) {
      throw new Error('external_ingress change requires a human approval (actor is not a human user)');
    }
    const org = storage.orgRepo.findOrgById(orgId);
    if (!org) throw new Error(`organization not found: ${orgId}`);
    if (!storage.auditRepo) throw new Error('external_ingress change requires an audit writer');
    const from = ((org as { externalIngress?: string }).externalIngress ?? 'off') as ExternalIngressPolicy;
    storage.orgRepo.setExternalIngress(orgId, policy);
    await storage.auditRepo.insert({
      id: generateId('audit'),
      orgId,
      userId: actorUserId,
      type: 'external_ingress_changed',
      action: `external_ingress ${from} -> ${policy}`,
      metadata: { orgId, from, to: policy },
      success: true,
      createdAt: new Date(),
    });
    return { from, to: policy };
  }

  /**
   * Restore all persisted data (teams, agents, users) from the database.
   * Should be called once during server startup after the org is created.
   */
  async loadFromDB(orgId: string): Promise<void> {
    if (!this.storage) return;

    log.info('Loading data from DB...', { orgId });

    // 0. Restore org-level fields from DB
    try {
      const orgRow = this.storage.orgRepo.findOrgById?.(orgId);
      if (orgRow) {
        const org = this.orgs.get(orgId);
        if (org && orgRow.managerAgentId) {
          org.managerAgentId = orgRow.managerAgentId;
        }
      }
    } catch (error) {
      log.warn('Failed to restore org fields from DB', { error: String(error) });
    }

    // 1. Restore teams
    try {
      const teamRows = await this.storage.teamRepo.findByOrgId(orgId);
      for (const row of teamRows) {
        if (this.teams.has(row.id)) continue; // already loaded
        const team: Team = {
          id: row.id,
          orgId: row.orgId,
          name: row.name,
          description: row.description ?? undefined,
          memberAgentIds: [],
          // T13：humanMemberIds 不是独立存储 —— 它是 users.team_id 的派生视图。
          // 团队行恢复时先置空，随后「恢复人类用户」步骤（见本文件 loadFromDB 的
          // step 3）遍历 users 行，按 row.teamId 把成员重新推进来；写侧（addMemberToTeam
          // / removeMemberFromTeam）经 userRepo.updateTeamId 落库。单团队模型下无损，
          // 重启不丢（原设计稿「只在内存、重启丢失」的断言经实测为假）。
          humanMemberIds: [],
          managerId: row.managerId ?? undefined,
          managerType: (row.managerType as 'human' | 'agent' | undefined) ?? undefined,
        };
        this.teams.set(team.id, team);
      }
      log.info(`Restored ${teamRows.length} teams from DB`);
    } catch (error) {
      log.warn('Failed to restore teams from DB', { error: String(error) });
    }

    // 2. Restore agent data (fast — no auto-start, just create agent objects)
    this.pendingAgentStartIds = [];
    try {
      const agentRows = await this.storage.agentRepo.findByOrgId(orgId);
      const toRestore = agentRows.filter((row: { id: string }) => !this.agentManager.hasAgent(row.id));
      const restorePromises = toRestore.map(async (row: typeof agentRows[number]) => {
          try {
            await this.agentManager.restoreAgent(row);
            const disabled = !!(row as Record<string, unknown>).disabled;
            log.info(`Restored agent ${row.id} (${row.name}), disabled: ${disabled}`);
            this.pendingAgentStartIds.push({ id: row.id, disabled });

            if (row.teamId) {
              const team = this.teams.get(row.teamId);
              if (team && !team.memberAgentIds.includes(row.id)) {
                team.memberAgentIds.push(row.id);
              }
            }
            return true;
          } catch (agentErr) {
            log.warn(`Failed to restore agent ${row.id}`, { error: String(agentErr) });
            return false;
          }
        });
      const results = await Promise.all(restorePromises);
      const restoredCount = results.filter(Boolean).length;
      log.info(`Restored ${restoredCount} agents from DB`);

      // H9: ONE aggregate warning for the whole restore pass. The per-agent degradation
      // ("assigned skill not installed → its tools never registered") used to be a per-agent
      // warn; with dozens of restored agents that floods startup and buries every other
      // message. Each restored agent already had its `skillWarnings` stamped inside
      // `AgentManager.restoreAgent()`, so we read it back here and emit a single line.
      try {
        const affected: Array<{ name: string; missing: string[] }> = [];
        for (const row of toRestore) {
          try {
            const inst = this.agentManager.getAgent(row.id);
            const w = getAgentSkillWarnings(inst);
            if (w && w.missing.length > 0) affected.push({ name: row.name, missing: w.missing });
          } catch { /* agent failed to restore — already logged per-agent above */ }
        }
        if (affected.length > 0) {
          log.warn(
            `${affected.length} of ${toRestore.length} restored agents reference skills that are not installed — those skills' tools are unavailable`,
            { affectedAgents: affected.map(a => a.name), details: affected },
          );
        }
      } catch (summaryErr) {
        log.warn('Failed to summarize missing-skill warnings after restore', { error: String(summaryErr) });
      }
    } catch (error) {
      log.warn('Failed to restore agents from DB', { error: String(error) });
    }

    // 3. Restore human users (merge DB data into existing in-memory users)
    try {
      const userRows = await this.storage.userRepo.listByOrg(orgId);
      let restoredCount = 0;
      for (const row of userRows) {
        const existing = this.humans.get(row.id);
        if (existing) {
          if (row.name) existing.name = row.name;
          if (row.email) existing.email = row.email;
          if (row.role) existing.role = row.role as HumanRole;
          if (row.preferences) existing.preferences = row.preferences as Record<string, unknown>;
          if (row.teamId) {
            existing.teamId = row.teamId;
            const team = this.teams.get(row.teamId);
            if (team && !team.humanMemberIds?.includes(row.id)) {
              if (!team.humanMemberIds) team.humanMemberIds = [];
              team.humanMemberIds.push(row.id);
            }
          }
          continue;
        }
        const user: HumanUser = {
          id: row.id,
          name: row.name,
          email: row.email ?? undefined,
          role: row.role as HumanRole,
          orgId: row.orgId,
          teamId: row.teamId ?? undefined,
          preferences: (row.preferences as Record<string, unknown> | undefined) ?? undefined,
          createdAt: row.createdAt.toISOString(),
        };
        this.humans.set(user.id, user);

        // Re-add to team membership
        if (row.teamId) {
          const team = this.teams.get(row.teamId);
          if (team && !team.humanMemberIds?.includes(row.id)) {
            if (!team.humanMemberIds) team.humanMemberIds = [];
            team.humanMemberIds.push(row.id);
          }
        }
        restoredCount++;
      }
      log.info(`Restored ${restoredCount} users from DB`);
    } catch (error) {
      log.warn('Failed to restore users from DB', { error: String(error) });
    }

    this.refreshIdentityContextsForOrg(orgId);
    log.info('Data restored from DB successfully', { orgId });
  }

  /**
   * Start all restored agents in the background with staggered delays.
   * Call this AFTER the HTTP server is already listening and all handlers are wired.
   * Returns immediately — agents start asynchronously.
   */
  startRestoredAgentsInBackground(): Promise<void> {
    const entries = this.pendingAgentStartIds;
    this.pendingAgentStartIds = [];
    if (entries.length === 0) return Promise.resolve();

    // 闸门需要先知道「哪些是人类停掉的」——必须在任何启动之前注入，
    // 否则开机恢复会以「不是人停的」误放行（这正是修复前的根因）。
    this.agentManager.hydrateHumanStopped(entries.filter(e => e.disabled).map(e => e.id));

    const STAGGER_MS = 1_000;
    log.info(`Starting ${entries.length} restored agents in background (heartbeats will be staggered)...`);

    const startAll = async () => {
      let started = 0;
      let skipped = 0;
      for (let i = 0; i < entries.length; i++) {
        const { id, disabled } = entries[i]!;
        if (disabled) {
          log.info(`Skipping agent ${id}: disabled by user`);
          skipped++;
          continue;
        }
        try {
          log.info(`Starting agent ${id}`);
          const activeEntries = entries.length - skipped;
          const initialHeartbeatDelayMs = activeEntries > 1
            ? Math.floor((started / activeEntries) * DEFAULT_HEARTBEAT_INTERVAL_MS) + Math.floor(Math.random() * HEARTBEAT_STARTUP_JITTER_MS)
            : undefined;
          await this.agentManager.startAgent(id, { initialHeartbeatDelayMs, skipDisabledFlag: true, cause: 'boot' });
          started++;
          if (started < activeEntries) {
            await new Promise(r => setTimeout(r, STAGGER_MS));
          }
        } catch (err) {
          log.warn(`Failed to auto-start restored agent ${id}`, { error: String(err) });
        }
      }
      log.info(`Background agent startup complete: ${started}/${entries.length} agents started, ${skipped} skipped (stopped)`);
    };

    const p = startAll().catch(err => {
      log.error('Background agent startup failed', { error: String(err) });
    });
    return p;
  }

  /**
   * Seed a Secretary agent for a fresh organization.
   * The Secretary is hired without a team — users create teams explicitly.
   * Skips if any agents already exist for the org.
   */
  async seedDefaultTeam(orgId: string, ownerUserId: string): Promise<void> {
    const existingAgents = this.agentManager.listAgents();
    if (existingAgents.length > 0) return; // Already has agents — nothing to seed

    // Localize the seeded Secretary's display name to the owner/host language,
    // so a first-run user in a non-English environment doesn't meet an English
    // label. Identification is unaffected (the `secretary` role template is the
    // stable key; the name is only a display label).
    const locale = this.resolveHumanIdentity(ownerUserId)?.locale ?? resolveHostLocale();
    const name = secretaryDisplayName(locale);

    log.info('Seeding Secretary agent for org', { orgId, locale, name });

    try {
      const secretary = await this.hireAgent({
        name,
        roleName: 'secretary',
        orgId,
        agentRole: 'worker',
        skills: ['agent-building', 'team-building', 'skill-building', 'workflow-building'],
      });

      log.info('Secretary agent seeded', {
        secretaryId: secretary.id,
      });
    } catch (error) {
      log.warn('Failed to seed Secretary agent', { error: String(error) });
    }
  }

  private static readonly BUILDING_SKILLS = new Set(['agent-building', 'team-building', 'skill-building', 'workflow-building']);

  /**
   * Register dynamic context providers on any agent with a building skill
   * so they see the live list of available skills/roles at runtime.
   */
  registerBuilderContextProviders(skillRegistry?: SkillRegistry): void {
    const allAgents = this.agentManager.listAgents();

    for (const info of allAgents) {
      try {
        const agent = this.agentManager.getAgent(info.id);
        const hasBuilderSkill = agent.config.skills.some(s => OrganizationService.BUILDING_SKILLS.has(s));
        if (!hasBuilderSkill) continue;
        agent.addDynamicContextProvider(() => this.buildBuilderDynamicContext(skillRegistry), 'builder-context');
      } catch {
        log.warn(`Could not register dynamic context for builder: ${info.name}`);
      }
    }
  }

  buildBuilderDynamicContext(skillRegistry?: SkillRegistry): string {
    const parts: string[] = [];

    // Available skills
    const skillNames = new Set<string>();
    const skillEntries: Array<{ name: string; description: string; type: string }> = [];

    if (skillRegistry) {
      for (const s of skillRegistry.list()) {
        skillNames.add(s.name);
        skillEntries.push({ name: s.name, description: s.description ?? '', type: s.sourcePath ? 'installed' : 'builtin' });
      }
    }
    for (const dir of WELL_KNOWN_SKILL_DIRS) {
      for (const { manifest } of discoverSkillsInDir(dir)) {
        if (skillNames.has(manifest.name)) continue;
        skillNames.add(manifest.name);
        skillEntries.push({ name: manifest.name, description: manifest.description ?? '', type: 'installed' });
      }
    }

    if (skillEntries.length > 0) {
      parts.push('## Available Skills (live from system)');
      parts.push('');
      parts.push('These skills are available for **you** to use. Activate one by name via `markus tool skill use <skill-id>` (through `shell_execute`) when you need its procedure — activation injects the skill\'s instructions into your context.');
      parts.push('');
      parts.push('| Skill ID | Description | Type |');
      parts.push('|----------|-------------|------|');
      for (const s of skillEntries) {
        parts.push(`| \`${s.name}\` | ${s.description.slice(0, 80)} | ${s.type} |`);
      }
      parts.push('');
      parts.push('Only use skill IDs from this table. Activate them on demand — do not attempt to assign skills to other agents; that is a human/manager configuration action, not an agent action.');
    }

    // Available role templates (for reference only — roleName is optional)
    const roleNames = this.listAvailableRoles();
    if (roleNames.length > 0) {
      parts.push('');
      parts.push('## Built-in Role Templates (for reference only)');
      parts.push('');
      parts.push('These templates are available for reading as **reference** when writing custom ROLE.md files. You do NOT need to set `roleName` — the agent\'s identity is fully defined by its ROLE.md.');
      parts.push('');
      for (const r of roleNames) {
        parts.push(`- \`${r}\``);
      }

      const templateDirs = this.roleLoader.getTemplateDirs();
      if (templateDirs.length > 0) {
        parts.push('');
        parts.push('**Tip**: Read existing templates for inspiration when writing custom ROLE.md files.');
        parts.push(`Use \`file_read\` to inspect any template, e.g.: \`file_read("${templateDirs[0]}/developer/ROLE.md")\``);
        parts.push('This is useful for understanding the level of detail and workflow guidance expected in a good ROLE.md.');
      }
    }

    // Platform capabilities — so builders write ROLE.md that leverages the system
    parts.push('');
    parts.push('## Platform Capabilities (reference when writing ROLE.md)');
    parts.push('');
    parts.push('When writing custom ROLE.md for agents, reference these platform capabilities where relevant:');
    parts.push('');
    parts.push('- **`spawn_subagent`** — Spawn lightweight in-process subagents for focused subtasks (deep analysis, research, boilerplate generation) without polluting the parent agent\'s context');
    parts.push('- **`background_exec`** — Run long-running commands (builds, test suites, deployments) in background with automatic completion notifications');
    parts.push('- **`shell_execute`** — Execute any shell command, including `git` (merge, diff, branch) and `gh` CLI (PRs, issues, releases) for Git/GitHub operations');
    parts.push('- **Workspace isolation** — Project-bound tasks get an isolated working directory (`task/<id>` branch). Agents work in isolation; the reviewer merges after approval.');
    parts.push('- **`web_search` / `web_fetch`** — Search the web and fetch page content for research, documentation lookup, and real-time information');
    parts.push('- **Task dependencies** — Use `blocked_by` (array of task IDs) to express dependencies between tasks. Dependent tasks wait for their prerequisites, block the dependent task until all prerequisites complete, then auto-start.');
    parts.push('- **Deliverables** — Use `deliverable_create` to register the **human-facing** outputs (the reports / docs / products / conventions / architecture decisions a person will read) as trackable artifacts — not each code file you changed');
    parts.push('- **Memory** — Use `memory_save` / `memory_search` for persistent knowledge across sessions');
    parts.push('');
    parts.push('Include workflow guidance in ROLE.md that tells the agent *when* and *how* to use these capabilities for their specific role.');

    return parts.join('\n');
  }
}
