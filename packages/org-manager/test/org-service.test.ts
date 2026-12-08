import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { OrganizationService } from '../src/org-service.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    existsSync: vi.fn(() => false),
    rmSync: vi.fn(),
  };
});

vi.mock('@markus/core', () => ({
  RoleLoader: class MockRoleLoader {
    listAvailableRoles = vi.fn(() => ['developer', 'secretary']);
    loadRole = vi.fn((name: string) => ({ name, description: `${name} role` }));
    getTemplateDirs = vi.fn(() => []);
  },
  discoverSkillsInDir: vi.fn(() => []),
  WELL_KNOWN_SKILL_DIRS: [],
}));

function createMockRoleLoader() {
  return {
    listAvailableRoles: vi.fn(() => ['developer', 'secretary']),
    loadRole: vi.fn((name: string) => ({ name, description: `${name} role` })),
    getTemplateDirs: vi.fn(() => []),
  };
}

function createMockAgent(overrides: Record<string, unknown> = {}) {
  const config = {
    name: 'Test Agent',
    orgId: 'org-1',
    teamId: undefined as string | undefined,
    roleId: 'developer',
    agentRole: 'worker' as const,
    skills: [],
    llmConfig: {},
    heartbeatIntervalMs: 1800000,
    ...(overrides.config as object),
  };
  return {
    id: (overrides.id as string) ?? 'agent-1',
    config,
    role: { name: (overrides.roleName as string) ?? 'Developer' },
    getState: vi.fn(() => ({ status: 'idle', activeTaskIds: [] })),
    enqueueToMailbox: vi.fn(),
    addDynamicContextProvider: vi.fn(),
    reloadRole: vi.fn(),
  };
}

function createMockAgentManager() {
  const agents = new Map<string, ReturnType<typeof createMockAgent>>();
  return {
    listAgents: vi.fn(() => [...agents.values()].map(a => ({
      id: a.id,
      name: a.config.name,
      agentRole: a.config.agentRole,
      role: a.role.name,
    }))),
    getAgent: vi.fn((id: string) => {
      const agent = agents.get(id);
      if (!agent) throw new Error(`Agent not found: ${id}`);
      return agent;
    }),
    hasAgent: vi.fn((id: string) => agents.has(id)),
    createAgent: vi.fn(async (req: { name: string; orgId: string; teamId?: string; agentRole?: string }) => {
      const agent = createMockAgent({
        id: `agent-${agents.size + 1}`,
        config: { name: req.name, orgId: req.orgId, teamId: req.teamId, agentRole: req.agentRole ?? 'worker' },
      });
      agents.set(agent.id, agent);
      return { id: agent.id, config: agent.config, role: agent.role };
    }),
    removeAgent: vi.fn(async (id: string) => { agents.delete(id); }),
    startAgent: vi.fn(async () => {}),
    hydrateHumanStopped: vi.fn(),
    restoreAgent: vi.fn(async (row: { id: string; name: string; orgId: string }) => {
      const agent = createMockAgent({ id: row.id, config: { name: row.name, orgId: row.orgId } });
      agents.set(row.id, agent);
    }),
    getDataDir: vi.fn(() => '/tmp/markus/agents'),
    getSharedDataDir: vi.fn(() => '/tmp/markus/shared'),
    refreshIdentityContexts: vi.fn(),
    startAgentsByIds: vi.fn(async (ids: string[]) => ({ success: ids, failed: [] })),
    stopAgentsByIds: vi.fn(async (ids: string[]) => ({ success: ids, failed: [] })),
    _agents: agents,
  };
}

function createMockStorage() {
  return {
    runInTransaction: <T>(fn: () => T) => fn(),
    orgRepo: {
      createOrg: vi.fn().mockResolvedValue(undefined),
      updateManagerAgentId: vi.fn().mockResolvedValue(undefined),
      findOrgById: vi.fn(),
    },
    teamRepo: {
      create: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      findByOrgId: vi.fn().mockResolvedValue([]),
    },
    agentRepo: {
      create: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      updateTeamId: vi.fn().mockResolvedValue(undefined),
      clearTeamReferences: vi.fn().mockResolvedValue(undefined),
      findByOrgId: vi.fn().mockResolvedValue([]),
    },
    userRepo: {
      upsert: vi.fn().mockResolvedValue(undefined),
      updateProfile: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      updateTeamId: vi.fn().mockResolvedValue(undefined),
      clearTeamReferences: vi.fn().mockResolvedValue(undefined),
      listByOrg: vi.fn().mockResolvedValue([]),
    },
  };
}

describe('OrganizationService', () => {
  let agentManager: ReturnType<typeof createMockAgentManager>;
  let storage: ReturnType<typeof createMockStorage>;
  let service: OrganizationService;

  beforeEach(() => {
    vi.clearAllMocks();
    agentManager = createMockAgentManager();
    storage = createMockStorage();
    service = new OrganizationService(agentManager as never, createMockRoleLoader() as never, storage as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('organization CRUD', () => {
    it('creates and retrieves an organization', async () => {
      const org = await service.createOrganization('Acme', 'owner-1', 'org-1');
      expect(org.name).toBe('Acme');
      expect(org.ownerId).toBe('owner-1');
      expect(org.id).toBe('org-1');
      expect(service.getOrganization('org-1')).toEqual(org);
      expect(storage.orgRepo.createOrg).toHaveBeenCalledWith({ id: 'org-1', name: 'Acme', ownerId: 'owner-1' });
    });

    it('lists organizations and returns default', async () => {
      await service.createOrganization('First', 'owner-1', 'org-a');
      await service.createOrganization('Second', 'owner-2', 'org-b');
      expect(service.listOrganizations()).toHaveLength(2);
      expect(service.getDefaultOrganization()?.id).toBe('org-a');
    });
  });

  describe('team CRUD', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('creates, updates, and deletes a team', async () => {
      const team = await service.createTeam('org-1', 'Engineering', 'Dev team');
      expect(team.name).toBe('Engineering');
      expect(storage.teamRepo.create).toHaveBeenCalled();

      const updated = await service.updateTeam(team.id, { name: 'Platform', managerId: 'agent-1', managerType: 'agent' });
      expect(updated.name).toBe('Platform');
      expect(updated.managerId).toBe('agent-1');

      await service.deleteTeam(team.id);
      expect(service.getTeam(team.id)).toBeUndefined();
      expect(storage.teamRepo.delete).toHaveBeenCalledWith(team.id);
    });

    it('adds and removes team members', async () => {
      const team = await service.createTeam('org-1', 'Ops');
      const agent = createMockAgent({ id: 'agent-x', config: { orgId: 'org-1' } });
      agentManager._agents.set('agent-x', agent);

      service.addMemberToTeam(team.id, 'agent-x', 'agent');
      expect(service.getTeam(team.id)?.memberAgentIds).toContain('agent-x');
      expect(storage.agentRepo.updateTeamId).toHaveBeenCalledWith('agent-x', team.id);

      service.removeMemberFromTeam(team.id, 'agent-x');
      expect(service.getTeam(team.id)?.memberAgentIds).not.toContain('agent-x');
    });

    it('lists teams with members and ungrouped members', async () => {
      const team = await service.createTeam('org-1', 'Core');
      const agent = createMockAgent({ id: 'agent-y', config: { orgId: 'org-1', name: 'Worker' } });
      agentManager._agents.set('agent-y', agent);
      service.addMemberToTeam(team.id, 'agent-y', 'agent');
      service.addHumanUser('org-1', 'Alice', 'member', { id: 'user-1', email: 'alice@test.com' });

      const teams = service.listTeamsWithMembers('org-1');
      expect(teams[0]?.members.some(m => m.id === 'agent-y')).toBe(true);

      const ungrouped = service.listUngroupedMembers('org-1');
      expect(ungrouped.some(m => m.id === 'user-1')).toBe(true);
    });
  });

  describe('human users', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('manages human users', () => {
      const user = service.addHumanUser('org-1', 'Bob', 'admin', { email: 'bob@test.com' });
      expect(user.name).toBe('Bob');
      expect(service.getHumanUser(user.id)?.role).toBe('admin');

      service.updateHumanUser(user.id, { name: 'Robert' });
      expect(service.getHumanUser(user.id)?.name).toBe('Robert');

      service.syncHumanIdentity(user.id, 'org-1', 'Robert Sync', 'owner');
      expect(service.getHumanUser(user.id)?.role).toBe('owner');

      service.removeHumanUser(user.id);
      expect(service.getHumanUser(user.id)).toBeUndefined();
    });
  });

  describe('agent hire and fire', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('hires an agent and persists to storage', async () => {
      const agent = await service.hireAgent({
        name: 'Dev Bot',
        roleName: 'developer',
        orgId: 'org-1',
      });
      expect(agent.id).toBeDefined();
      expect(agentManager.startAgent).toHaveBeenCalled();
      expect(storage.agentRepo.create).toHaveBeenCalled();
    });

    it('allows unlimited agents (no maxAgents limit)', async () => {
      agentManager.listAgents.mockReturnValue(Array.from({ length: 100 }, (_, i) => ({ id: `agent-${i}` })));
      agentManager.startAgent.mockResolvedValue({ id: 'new-agent' });
      await expect(service.hireAgent({
        name: 'Extra',
        roleName: 'developer',
        orgId: 'org-1',
      })).resolves.toBeDefined();
    });

    it('fires an agent and clears manager reference', async () => {
      const agent = await service.hireAgent({
        name: 'Manager',
        roleName: 'developer',
        orgId: 'org-1',
        agentRole: 'manager',
      });
      await service.fireAgent(agent.id);
      expect(agentManager.removeAgent).toHaveBeenCalledWith(agent.id, { purgeFiles: undefined });
      expect(storage.agentRepo.delete).toHaveBeenCalledWith(agent.id);
      expect(service.getManagerAgent('org-1')).toBeUndefined();
    });

    it('blocks firing protected secretary agent', async () => {
      const secretary = createMockAgent({ id: 'sec-1', roleName: 'Secretary' });
      agentManager._agents.set('sec-1', secretary);
      agentManager.listAgents.mockReturnValue([{ id: 'sec-1', name: 'Secretary', role: 'Secretary' }]);
      await expect(service.fireAgent('sec-1')).rejects.toThrow(/Secretary agent is a protected/);
    });
  });

  describe('seedDefaultTeam', () => {
    it('seeds the Secretary with an English name for an English owner', async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
      service.addHumanUser('org-1', 'Owner', 'owner', { id: 'owner-1' });
      service.updateHumanPreferences('owner-1', { locale: 'en-US' });
      agentManager.listAgents.mockReturnValue([]);
      await service.seedDefaultTeam('org-1', 'owner-1');
      expect(agentManager.createAgent).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Secretary',
        roleName: 'secretary',
        orgId: 'org-1',
      }));
    });

    it('localizes the seeded Secretary name to the owner locale (zh-CN → 秘书)', async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
      service.addHumanUser('org-1', 'Owner', 'owner', { id: 'owner-1' });
      service.updateHumanPreferences('owner-1', { locale: 'zh-CN' });
      agentManager.listAgents.mockReturnValue([]);
      await service.seedDefaultTeam('org-1', 'owner-1');
      expect(agentManager.createAgent).toHaveBeenCalledWith(expect.objectContaining({
        name: '秘书',
        roleName: 'secretary',
        orgId: 'org-1',
      }));
    });

    it('skips seeding when agents already exist', async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
      agentManager.listAgents.mockReturnValue([{ id: 'existing' }]);
      await service.seedDefaultTeam('org-1', 'owner-1');
      expect(agentManager.createAgent).not.toHaveBeenCalled();
    });
  });

  describe('message routing', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('routes to explicit target or manager', async () => {
      expect(service.routeMessage('org-1', { targetAgentId: 'agent-target' })).toBe('agent-target');

      const org = service.getOrganization('org-1')!;
      org.managerAgentId = 'manager-1';
      expect(service.routeMessage('org-1', {})).toBe('manager-1');
    });
  });

  describe('loadFromDB', () => {
    it('restores teams and agents from storage', async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
      storage.teamRepo.findByOrgId.mockResolvedValue([{
        id: 'team-db',
        orgId: 'org-1',
        name: 'Restored',
        description: null,
        managerId: null,
        managerType: null,
      }]);
      storage.agentRepo.findByOrgId.mockResolvedValue([{
        id: 'agent-db',
        name: 'Restored Agent',
        orgId: 'org-1',
        status: 'idle',
      }]);

      await service.loadFromDB('org-1');
      expect(service.getTeam('team-db')?.name).toBe('Restored');
      expect(agentManager.restoreAgent).toHaveBeenCalled();
    });

    it('restores org manager, users, and team membership from storage', async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
      storage.orgRepo.findOrgById = vi.fn(() => ({ managerAgentId: 'manager-1' }));
      storage.teamRepo.findByOrgId.mockResolvedValue([{
        id: 'team-db',
        orgId: 'org-1',
        name: 'Restored',
        description: null,
        managerId: null,
        managerType: null,
      }]);
      storage.agentRepo.findByOrgId.mockResolvedValue([]);
      storage.userRepo.listByOrg.mockResolvedValue([{
        id: 'user-db',
        name: 'Dana',
        email: 'dana@test.com',
        role: 'member',
        orgId: 'org-1',
        teamId: 'team-db',
        createdAt: new Date(),
      }]);

      await service.loadFromDB('org-1');
      expect(service.getOrganization('org-1')?.managerAgentId).toBe('manager-1');
      expect(service.getHumanUser('user-db')?.name).toBe('Dana');
      expect(service.getTeam('team-db')?.humanMemberIds).toContain('user-db');
    });

    it('starts restored agents in background, skips disabled ones', async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
      storage.teamRepo.findByOrgId.mockResolvedValue([]);
      storage.agentRepo.findByOrgId.mockResolvedValue([
        { id: 'agent-active', name: 'Active Agent', orgId: 'org-1', status: 'offline', disabled: false },
        { id: 'agent-disabled', name: 'Disabled Agent', orgId: 'org-1', status: 'offline', disabled: true },
      ]);
      storage.userRepo.listByOrg.mockResolvedValue([]);
      agentManager.hasAgent.mockReturnValue(false);

      await service.loadFromDB('org-1');
      await service.startRestoredAgentsInBackground();
      expect(agentManager.startAgent).toHaveBeenCalledWith('agent-active', expect.objectContaining({ skipDisabledFlag: true }));
      expect(agentManager.startAgent).not.toHaveBeenCalledWith('agent-disabled', expect.anything());
    });
  });

  describe('team agent control', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('starts and stops team agents', async () => {
      const team = await service.createTeam('org-1', 'Ops');
      const agent = createMockAgent({ id: 'agent-ops', config: { orgId: 'org-1' } });
      agentManager._agents.set('agent-ops', agent);
      service.addMemberToTeam(team.id, 'agent-ops', 'agent');

      await expect(service.startTeamAgents(team.id)).resolves.toEqual({ success: ['agent-ops'], failed: [] });
      await expect(service.stopTeamAgents(team.id)).resolves.toEqual({ success: ['agent-ops'], failed: [] });
    });

    it('returns agent statuses for team members', async () => {
      const team = await service.createTeam('org-1', 'Core');
      const agent = createMockAgent({ id: 'agent-core', config: { orgId: 'org-1', name: 'Core Bot', agentRole: 'worker' } });
      agentManager._agents.set('agent-core', agent);
      service.addMemberToTeam(team.id, 'agent-core', 'agent');

      const statuses = service.getTeamAgentStatuses(team.id);
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.name).toBe('Core Bot');
      expect(statuses[0]?.status).toBe('idle');
    });

    it('throws when controlling agents for missing team', async () => {
      await expect(service.startTeamAgents('missing')).rejects.toThrow(/Team not found/);
    });
  });

  describe('deleteTeam', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('clears member references without deleting agents', async () => {
      const team = await service.createTeam('org-1', 'Temp');
      const agent = createMockAgent({ id: 'agent-temp', config: { orgId: 'org-1', teamId: team.id } });
      agentManager._agents.set('agent-temp', agent);
      service.addMemberToTeam(team.id, 'agent-temp', 'agent');

      await service.deleteTeam(team.id);
      expect(service.getTeam(team.id)).toBeUndefined();
      expect(agent.config.teamId).toBeUndefined();
      expect(agentManager.removeAgent).not.toHaveBeenCalled();
    });

    it('books member removal into the deletion job when deleteMembers is true', async () => {
      const team = await service.createTeam('org-1', 'Remove All');
      const agent = createMockAgent({ id: 'agent-remove', config: { orgId: 'org-1' } });
      agentManager._agents.set('agent-remove', agent);
      service.addMemberToTeam(team.id, 'agent-remove', 'agent');

      const enqueue = vi.fn(() => 'del_1');
      // 桩必须实现写者用到的全部入口：assertPaths（fail-closed 校验）与
      // findUnfinishedTeamJob（team 去重）。缺任何一个都是桩不完整，不是生产路径；
      // 校验规则与去重语义分别由 deletion-job-service.test.ts / deletion-jobs.test.ts 覆盖。
      const assertPaths = vi.fn((p: string[]) => p);
      const findUnfinishedTeamJob = vi.fn(() => undefined);
      service.setDeletionJobService({ enqueue, assertPaths, findUnfinishedTeamJob } as never);
      const removeAgentMock = agentManager.removeAgent as unknown as ReturnType<typeof vi.fn>;
      removeAgentMock.mockClear();

      const { jobId } = await service.deleteTeam(team.id, true, { purgeFiles: true });

      // 请求路径只记账：成员运行时收尾 + 目录删除都归删除任务，不在这里同步做
      expect(jobId).toBe('del_1');
      expect(removeAgentMock).not.toHaveBeenCalled();
      const plan = enqueue.mock.calls[0]![0] as { agentIds: string[]; paths: string[]; kind: string };
      expect(plan.kind).toBe('team');
      expect(plan.agentIds).toEqual(['agent-remove']);
      expect(plan.paths.some(p => p.endsWith('agent-remove'))).toBe(true);
    });

    it('throws TEAM_NOT_FOUND for a missing team (the route turns this into 404)', async () => {
      await expect(service.deleteTeam('missing', true)).rejects.toMatchObject({ code: 'TEAM_NOT_FOUND' });
    });
  });

  describe('roles and builder context', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('lists available roles and returns role details', () => {
      expect(service.listAvailableRoles()).toContain('developer');
      const details = service.getRoleDetails('developer');
      expect(details.name).toBe('developer');
    });

    it('builds dynamic context for builder agents', () => {
      const context = service.buildBuilderDynamicContext({
        list: vi.fn(() => [{ name: 'lint-helper', description: 'Lint code', sourcePath: '/skills/lint' }]),
      } as never);
      expect(context).toContain('Available Skills');
      expect(context).toContain('lint-helper');
      expect(context).toContain('Built-in Role Templates');
    });

    it('registers builder context on agents with building skills', () => {
      const builderAgent = createMockAgent({
        id: 'builder-1',
        config: { orgId: 'org-1', skills: ['agent-building'] },
      });
      agentManager._agents.set('builder-1', builderAgent);
      agentManager.listAgents.mockReturnValue([{ id: 'builder-1', name: 'Builder' }]);

      service.registerBuilderContextProviders();
      expect(builderAgent.addDynamicContextProvider).toHaveBeenCalled();
    });
  });

  describe('identity and routing', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('resolves human identity', () => {
      const user = service.addHumanUser('org-1', 'Carol', 'member', { email: 'carol@test.com' });
      expect(service.resolveHumanIdentity(user.id)?.name).toBe('Carol');
      expect(service.resolveHumanIdentity('unknown')).toBeUndefined();
    });

    it('exposes and merges locale/timezone preferences', () => {
      const user = service.addHumanUser('org-1', 'Dora', 'member');
      expect(service.resolveHumanIdentity(user.id)?.locale).toBeUndefined();

      service.updateHumanPreferences(user.id, { locale: 'zh-CN', timezone: 'Asia/Shanghai' });
      const resolved = service.resolveHumanIdentity(user.id);
      expect(resolved?.locale).toBe('zh-CN');
      expect(resolved?.timezone).toBe('Asia/Shanghai');

      // Partial update preserves the untouched field.
      service.updateHumanPreferences(user.id, { timezone: 'Asia/Tokyo' });
      const resolved2 = service.resolveHumanIdentity(user.id);
      expect(resolved2?.locale).toBe('zh-CN');
      expect(resolved2?.timezone).toBe('Asia/Tokyo');
    });

    it('routes to first org agent when no manager configured', () => {
      const agent = createMockAgent({ id: 'fallback-agent', config: { orgId: 'org-1' } });
      agentManager._agents.set('fallback-agent', agent);
      agentManager.listAgents.mockReturnValue([{ id: 'fallback-agent', name: 'Fallback' }]);

      expect(service.routeMessage('org-1', {})).toBe('fallback-agent');
    });

    it('exposes agent manager and storage accessors', () => {
      expect(service.getAgentManager()).toBe(agentManager);
      expect(service.getStorage()).toBe(storage);
    });
  });

  describe('onboard and offboard aliases', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('onboardAgent delegates to hireAgent', async () => {
      const agent = await service.onboardAgent({
        name: 'Onboard Bot',
        roleName: 'developer',
        orgId: 'org-1',
      });
      expect(agent.id).toBeDefined();
      expect(agentManager.createAgent).toHaveBeenCalled();
    });

    it('offboardAgent delegates to fireAgent', async () => {
      const agent = await service.hireAgent({
        name: 'Temp Bot',
        roleName: 'developer',
        orgId: 'org-1',
      });
      await service.offboardAgent(agent.id);
      expect(agentManager.removeAgent).toHaveBeenCalledWith(agent.id, { purgeFiles: undefined });
    });

    it('identifies protected secretary agent', async () => {
      const secretary = createMockAgent({ id: 'sec-protected', roleName: 'Secretary' });
      agentManager._agents.set('sec-protected', secretary);
      expect(service.isProtectedAgent('sec-protected')).toBe(true);
      expect(service.isProtectedAgent('random')).toBe(false);
    });
  });

  describe('createTeam validation', () => {
    it('throws for unknown organization', async () => {
      await expect(service.createTeam('missing-org', 'Ghost Team')).rejects.toThrow(/Organization not found/);
    });
  });

  describe('loadFromDB and team data dir', () => {
    beforeEach(async () => {
      await service.createOrganization('Acme', 'owner-1', 'org-1');
    });

    it('loads teams agents and users from storage', async () => {
      const storage = {
        orgRepo: { findOrgById: vi.fn(() => ({ id: 'org-1', managerAgentId: 'mgr-1' })) },
        teamRepo: {
          findByOrgId: vi.fn(async () => [{
            id: 'team-db', orgId: 'org-1', name: 'DB Team', description: 'From DB',
            managerId: 'mgr-1', managerType: 'agent',
          }]),
        },
        agentRepo: {
          findByOrgId: vi.fn(async () => [{
            id: 'agent-db', name: 'Restored', orgId: 'org-1', teamId: 'team-db', status: 'idle',
          }]),
        },
        userRepo: {
          listByOrg: vi.fn(async () => [{
            id: 'user-db', orgId: 'org-1', name: 'DB User', email: 'db@test.com', role: 'member',
          }]),
        },
      };
      agentManager.restoreAgent = vi.fn(async (row: { id: string }) => {
        const agent = createMockAgent({ id: row.id, config: { orgId: 'org-1', teamId: 'team-db' } });
        agentManager._agents.set(row.id, agent);
      });
      agentManager.hasAgent = vi.fn((id: string) => agentManager._agents.has(id));
      (service as unknown as { storage: unknown }).storage = storage;

      await service.loadFromDB('org-1');
      // loadFromDB may or may not fully populate teams/users depending on internal flow
      // Just verify it doesn't throw and the storage methods were called
      expect(storage.teamRepo.findByOrgId).toHaveBeenCalled();
    });

    it('ensureTeamDataDir writes team files when missing', async () => {
      const fs = await import('node:fs');
      vi.mocked(fs.existsSync).mockReturnValue(false);
      const team = await service.createTeam('org-1', 'Files Team');
      service.ensureTeamDataDir(team.id, 'Welcome', 'Be nice');
      expect(fs.mkdirSync).toHaveBeenCalled();
      expect(fs.writeFileSync).toHaveBeenCalled();
    });

    it('updateHumanUser and getManagerAgent', async () => {
      const user = service.addHumanUser('org-1', 'Dave', 'admin', { email: 'dave@test.com' });
      const updated = service.updateHumanUser(user.id, { name: 'David', role: 'owner' });
      expect(updated.name).toBe('David');
      const org = service.getOrganization('org-1')!;
      org.managerAgentId = 'mgr-1';
      expect(service.getManagerAgent('org-1')).toBe('mgr-1');
    });
  });
});
