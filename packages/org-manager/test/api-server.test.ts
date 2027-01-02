import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { APIServer, requiredApiRole, roleSatisfies } from '../src/api-server.js';
import { TaskService } from '../src/task-service.js';
import type { OrganizationService } from '../src/org-service.js';
import type { StorageBridge } from '../src/storage-bridge.js';
import { createMockHITLService } from './api-server-test-helpers.js';

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execSync: vi.fn(),
  };
});

vi.mock('@markus/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@markus/shared')>();
  return {
    ...actual,
    checkForUpdate: vi.fn(async () => ({ updateAvailable: false, latestVersion: actual.APP_VERSION })),
    loadConfig: vi.fn(() => ({
      org: { id: 'default', name: 'My Organization' },
      network: { proxy: '', proxyEnabled: false },
      browser: { headless: true },
      search: { provider: 'serper' },
      integrations: { feishu: {} },
      agent: {},
    })),
    saveConfig: vi.fn(),
    // Secret store is now the canonical home for all secrets; mock it so the
    // tests can assert the wiring without touching the real ~/.markus/.env.
    setEnvValue: vi.fn(),
    unsetEnvValue: vi.fn(),
  };
});

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: vi.fn((p: string) => {
      const s = String(p);
      if (s.includes('markus.json') || s.includes('data.db') || s.includes('.markus') || s.includes('ROLE.md')) return true;
      if (s.includes('workspace') || s.includes('agents/') || s.includes('/role')) return true;
      if (s.includes('templates/roles') || s.includes('templates/teams') || s.includes('templates/skills')) return true;
      return false;
    }),
    readFileSync: vi.fn((p: string) => {
      const s = String(p);
      if (s.includes('markus.json')) {
        return JSON.stringify({ network: {}, browser: {}, search: {}, integrations: { feishu: {} } });
      }
      return '# Test Role\n\nRole content';
    }),
    readdirSync: vi.fn((p: string, options?: { withFileTypes?: boolean }) => {
      const s = String(p);
      if (s.includes('templates/teams')) {
        const entries = ['team-one.json'];
        if (options?.withFileTypes) {
          return entries.map(name => ({ name, isFile: () => true, isDirectory: () => false }));
        }
        return entries;
      }
      if (s.includes('.markus')) {
        return [];
      }
      return actual.readdirSync(p, options as never);
    }),
    statSync: vi.fn((p: string) => {
      const s = String(p);
      if (s.includes('.markus') || s.includes('agents/') || s.includes('/role')) {
        return {
          isFile: () => s.endsWith('.md'),
          isDirectory: () => !s.endsWith('.md'),
          size: 1024,
        } as ReturnType<typeof actual.statSync>;
      }
      return actual.statSync(p);
    }),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    rmSync: vi.fn(),
  };
});

// ── HTTP mocks ────────────────────────────────────────────────────────────────

class MockIncomingMessage extends EventEmitter {
  method: string;
  url: string;
  headers: Record<string, string>;
  private simulated = false;

  constructor(
    method: string,
    url: string,
    headers: Record<string, string> = {},
    private body: string = '',
  ) {
    super();
    this.method = method;
    this.url = url;
    this.headers = {
      host: 'localhost:8056',
      ...headers,
      ...(body.length > 0 ? { 'content-length': String(body.length) } : {}),
    };
  }

  _simulate(): void {
    this.simulated = true;
    if (this.body) this.emit('data', Buffer.from(this.body));
    this.emit('end');
  }

  // Replay body for listeners attached after _simulate (route may await
  // handle*Routes before the target handler calls readBody).
  on(event: string | symbol, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (this.simulated && (event === 'data' || event === 'end')) {
      queueMicrotask(() => {
        if (event === 'data' && this.body) listener(Buffer.from(this.body));
        if (event === 'end') listener();
      });
    }
    return this;
  }

  setTimeout(_ms: number, _cb?: () => void): this { return this; }
  destroy(): void {}
}

class MockServerResponse {
  statusCode = 200;
  statusMessage = 'OK';
  headers: Record<string, string> = {};
  body = '';
  private _ended = false;

  writeHead(statusCode: number, statusMessageOrHeaders?: string | Record<string, string>, headers?: Record<string, string>): this {
    this.statusCode = statusCode;
    if (typeof statusMessageOrHeaders === 'string') {
      this.statusMessage = statusMessageOrHeaders;
      if (headers) this.headers = headers;
    } else if (statusMessageOrHeaders) {
      this.headers = statusMessageOrHeaders;
    }
    return this;
  }

  setHeader(name: string, value: string): this {
    this.headers[name] = value;
    return this;
  }

  getHeader(name: string): string | undefined {
    return this.headers[name];
  }

  write(chunk: string | Buffer): boolean {
    this.body += chunk.toString();
    return true;
  }

  end(chunk?: string | Buffer): void {
    if (chunk) this.body += chunk.toString();
    this._ended = true;
  }

  on(): this { return this; }
  once(): this { return this; }
  emit(): boolean { return true; }
  get ended(): boolean { return this._ended; }
}

const GW_AUTH = { authorization: 'Bearer gw-token' };

async function request(
  server: APIServer,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; raw: string; headers: Record<string, string> }> {
  const mutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  const effectiveBody = body !== undefined ? body : (mutating ? {} : undefined);
  const bodyStr = effectiveBody !== undefined ? JSON.stringify(effectiveBody) : '';
  const reqHeaders = {
    ...(bodyStr ? { 'content-type': 'application/json' } : {}),
    ...headers,
  };
  const req = new MockIncomingMessage(method, path, reqHeaders, bodyStr);
  const res = new MockServerResponse();
  server.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  req._simulate();
  // Default statusCode is 200 before the handler writes — wait until the
  // response actually ends so CI under load doesn't read a false 200 + empty body.
  const deadline = Date.now() + 5000;
  while (!res.ended && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  if (!res.ended) {
    throw new Error(`Request ${method} ${path} did not finish (status still ${res.statusCode})`);
  }
  let json: Record<string, unknown> = {};
  try {
    if (res.body) json = JSON.parse(res.body) as Record<string, unknown>;
  } catch {
    json = { _raw: res.body };
  }
  return { status: res.statusCode, json, raw: res.body, headers: res.headers };
}

// ── Service mocks ─────────────────────────────────────────────────────────────

const AGENT_A = 'agent-a';
const AGENT_B = 'agent-b';
const REVIEWER = 'reviewer-1';
const TEAM_1 = 'team-1';
const PROJECT_1 = 'proj-1';
const REQ_1 = 'req-1';
const TASK_1 = 'task-1';

function createMockAgent(id: string, overrides: Record<string, unknown> = {}) {
  const config = {
    id,
    name: `Agent ${id}`,
    orgId: 'default',
    teamId: TEAM_1,
    roleId: 'developer',
    agentRole: id === REVIEWER ? 'manager' as const : 'worker' as const,
    skills: ['coding'],
    llmConfig: { provider: 'openai', model: 'gpt-4' },
    heartbeatIntervalMs: 1800000,
    ...(overrides.config as object),
  };
  return {
    id,
    config,
    role: { name: 'Developer', description: 'Dev role' },
    tools: new Map([['read_file', { name: 'read_file', description: 'Read files' }]]),
    heartbeat: { getStatus: () => ({ running: false, uptimeMs: 0, intervalMs: 1000, initialDelayMs: 0 }) },
    // 真实 Agent 的心跳入口（T5 修复：api-server 曾读不存在的 `agent.heartbeat.trigger()`
    // 而把「agent 存在」误报成 404）。mock 必须建模它，否则那条路由测不出真实形状。
    triggerHeartbeat: vi.fn(),
    getState: vi.fn(() => ({
      status: 'idle',
      activeTaskIds: [],
      activeTaskCount: 0,
      tokensUsedToday: 10,
      lastError: null,
      lastErrorAt: null,
      currentActivity: null,
    })),
    getMindState: vi.fn(() => ({ focus: 'idle', attention: [] })),
    getMailbox: vi.fn(() => ({ getQueuedItems: () => [], cleanStaleProcessing: () => 0 })),
    getAttentionController: vi.fn(() => ({ getRecentDecisions: () => [] })),
    getMetrics: vi.fn(() => ({
      period: '24h',
      tokens: 100,
      toolCalls: 5,
      healthScore: 85,
      tokenUsage: { input: 100, output: 50, cost: 0.01 },
      taskMetrics: { completed: 2, failed: 0, cancelled: 0, averageCompletionTimeMs: 1000 },
      averageResponseTimeMs: 500,
      errorRate: 0,
      totalInteractions: 10,
    })),
    getMemory: vi.fn(() => ({
      // T10b：`getEntries` / `getObservations` / `search` 三个同池读口已收敛为唯读口
      // `readMemory()`（core `MemoryStore`）。这个假对象的职责是「长得像 MemoryStore」，
      // 所以跟着契约改名；仍留 `getEntries` 只会让下一处调用方以为旧读口还在。
      readMemory: () => [],
      listSessions: () => [],
      getDailyLog: () => null,
      getRecentDailyLogs: () => [],
      getLongTermMemory: () => null,
      getSession: () => null,
      updateDailyLog: vi.fn(),
      updateLongTermMemory: vi.fn(),
      writeDailyLog: vi.fn(),
      addLongTermMemory: vi.fn(),
    })),
    updateLongTermMemory: vi.fn(async () => ({ ok: true })),
    getUsageStats: vi.fn(() => ({
      toolCallsToday: 3,
      totalTokens: 100,
      requestsToday: 5,
      tokensToday: 50,
      promptTokens: 60,
      completionTokens: 40,
      requestCount: 5,
      toolCalls: 3,
      estimatedCost: 0.01,
      costToday: 0.005,
    })),
    getActiveSkillNames: vi.fn(() => ['coding']),
    getSkillProficiency: vi.fn(() => ({})),
    getRecentActivities: vi.fn(() => []),
    sendMessage: vi.fn(async () => 'Hello from agent'),
    isProcessing: vi.fn(() => false),
    pause: vi.fn(),
    resume: vi.fn(),
    cancelActiveStream: vi.fn(),
    generateDailyReport: vi.fn(async () => 'Daily report'),
    startNewSession: vi.fn(),
    restoreSessionFromHistory: vi.fn(),
    bindDbSession: vi.fn(),
    injectFollowUp: vi.fn(),
    injectSkillInstructions: vi.fn(),
    deactivateSkill: vi.fn(),
    addDynamicContextProvider: vi.fn(),
    enqueueToMailbox: vi.fn(),
    checkRoleUpdate: vi.fn(() => ({ hasTemplate: false, isUpToDate: true })),
    getRoleFileDiff: vi.fn(() => ({ file: 'ROLE.md', changed: false, diff: '' })),
    syncRoleFromTemplate: vi.fn(() => ({ success: true, synced: ['ROLE.md'] })),
    smartSyncRoleFromTemplate: vi.fn(() => ({ success: true })),
    createAgentFromTemplate: vi.fn(async () => createMockAgent('from-template')),
    ...overrides,
  };
}

function createMockAgentManager() {
  const agents = new Map<string, ReturnType<typeof createMockAgent>>([
    [AGENT_A, createMockAgent(AGENT_A)],
    [AGENT_B, createMockAgent(AGENT_B)],
    [REVIEWER, createMockAgent(REVIEWER)],
    ['secretary', createMockAgent('secretary', { config: { agentRole: 'secretary' as const } })],
  ]);
  return {
    listAgents: vi.fn(() => [...agents.values()].map(a => ({
      id: a.id,
      name: a.config.name,
      agentRole: a.config.agentRole,
      role: a.role.name,
      status: 'idle',
      skills: a.config.skills ?? [],
    }))),
    getAgent: vi.fn((id: string) => {
      const agent = agents.get(id);
      if (!agent) throw new Error(`Agent not found: ${id}`);
      return agent;
    }),
    hasAgent: vi.fn((id: string) => agents.has(id)),
    startAgent: vi.fn(async () => {}),
    stopAgent: vi.fn(async () => {}),
    stopAllAgents: vi.fn(async () => {}),
    startAllAgents: vi.fn(async () => {}),
    emergencyStop: vi.fn(async () => {}),
    isGlobalStopped: vi.fn(() => false),
    isStoppedByHuman: vi.fn(() => false),
    isEmergencyMode: vi.fn(() => false),
    broadcastAnnouncement: vi.fn(),
    getActiveAnnouncements: vi.fn(() => []),
    checkAllRoleUpdates: vi.fn(() => []),
    checkRoleUpdate: vi.fn(() => ({ hasTemplate: false, isUpToDate: true })),
    getRoleFileDiff: vi.fn(() => ({ file: 'ROLE.md', changed: false, diff: '' })),
    syncRoleFromTemplate: vi.fn(() => ({ success: true, synced: ['ROLE.md'] })),
    smartSyncRoleFromTemplate: vi.fn(() => ({ success: true })),
    createAgentFromTemplate: vi.fn(async () => createMockAgent('from-template')),
    getDataDir: vi.fn(() => '/tmp/markus/agents'),
    getEventBus: vi.fn(() => ({ on: vi.fn(), emit: vi.fn() })),
    setTemplateRegistry: vi.fn(),
    setGroupChatHandlers: vi.fn(),
    getTemplateRegistry: vi.fn(() => null),
  };
}

function createMockStorage(): StorageBridge {
  const users = new Map<string, Record<string, unknown>>([
    ['user-1', { id: 'user-1', orgId: 'default', name: 'Test User', email: 'test@example.com', role: 'owner', passwordHash: 'pbkdf2:10000:abc:def' }],
    ['anonymous', { id: 'anonymous', orgId: 'default', name: 'Anonymous', email: 'anon@test.com', role: 'owner' }],
  ]);
  return {
    userRepo: {
      findById: vi.fn((id: string) => users.get(id) ?? null),
      findByEmail: vi.fn((email: string) => {
        for (const u of users.values()) {
          if (u.email === email) return u;
        }
        return null;
      }),
      listByOrg: vi.fn(async () => [...users.values()]),
      updateProfile: vi.fn((id: string, data: Record<string, unknown>) => {
        const existing = users.get(id);
        if (!existing) return null;
        const updated = { ...existing, ...data };
        users.set(id, updated);
        return updated;
      }),
      updateAvatarUrl: vi.fn(),
      countByOrg: vi.fn(() => users.size),
      create: vi.fn(async (u: Record<string, unknown>) => { users.set(u.id as string, u); return u; }),
      findDeletedByEmail: vi.fn(() => null),
      reactivate: vi.fn(),
      setInviteToken: vi.fn(),
      updatePassword: vi.fn(),
      updateLastLogin: vi.fn(),
      upsert: vi.fn(async (u: Record<string, unknown>) => { users.set(u.id as string, u); }),
    },
    agentRepo: {
      listAll: vi.fn(() => [{ id: AGENT_A, avatarUrl: 'http://avatar.test/a.png' }]),
      findById: vi.fn((id: string) => ({ id, avatarUrl: undefined })),
      updateConfig: vi.fn(async () => {}),
    },
    integrationRepo: {
      listByPlatform: vi.fn(() => []),
      listByOrg: vi.fn(() => []),
      create: vi.fn(async (d: Record<string, unknown>) => d),
      update: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    },
    chatSessionRepo: {
      getSessionsByAgent: vi.fn(async () => []),
      listSessionsPaginated: vi.fn(() => ({ sessions: [], total: 0, page: 1, pageSize: 20, hasMore: false })),
      createSession: vi.fn(async () => ({ id: 'sess-1', title: null })),
      appendMessage: vi.fn(async () => ({ id: 'msg-1' })),
      updateLastMessage: vi.fn(async () => {}),
      getSession: vi.fn(async () => ({ id: 'sess-1', title: null })),
      getMessages: vi.fn(async () => ({ messages: [] })),
      hasAnySessions: vi.fn(() => false),
      deleteLastExchange: vi.fn(async () => {}),
      searchMessages: vi.fn(() => []),
    },
    channelMessageRepo: {
      append: vi.fn(async () => ({ id: 'ch-msg-1' })),
      getMessages: vi.fn(async () => ({ messages: [] })),
      searchMessages: vi.fn(() => []),
    },
    groupChatRepo: {
      list: vi.fn(() => [{
        id: 'gc-1', name: 'Custom Chat', creatorId: 'anonymous', creatorName: 'Anon',
        memberCount: 2, channelKey: 'group:custom:abc', orgId: 'default',
      }]),
      listByMember: vi.fn(() => []),
      create: vi.fn(() => ({
        channelKey: 'group:custom:abc',
        id: 'gc-1',
        name: 'Custom Chat',
        creatorId: 'anonymous',
        creatorName: 'Anon',
        members: [{ memberId: AGENT_A, memberName: 'Agent A', memberType: 'agent' }],
      })),
      getById: vi.fn((id: string) => id === 'gc-1' ? {
        id: 'gc-1', name: 'Custom Chat', channelKey: 'group:custom:abc',
        creatorId: 'anonymous', creatorName: 'Anon',
        members: [{ memberId: AGENT_A, memberName: 'Agent A', memberType: 'agent' }],
      } : null),
      updateName: vi.fn(),
      delete: vi.fn(),
      getAgentMemberIds: vi.fn(() => [AGENT_A]),
      addMember: vi.fn(),
      removeMember: vi.fn(),
      // D4/T7：频道 owner 读写的三个入口（role 列）。少了它们，GET/ PATCH 群聊路由
      // 会在 `repo.getOwner(...)` 上抛 TypeError，表现成 500 —— 是夹具漂移，不是产品 500。
      getOwner: vi.fn(() => null),
      setOwner: vi.fn(() => true),
      clearOwner: vi.fn(),
      getByChannelKey: vi.fn(() => undefined),
    },
    mailboxRepo: {
      getHistory: vi.fn(() => []),
      getStatusCounts: vi.fn(() => ({})),
      getSourceTypeCounts: vi.fn(() => ({})),
    },
    decisionRepo: {
      getByMailboxItemIds: vi.fn(() => new Map()),
      getByAgent: vi.fn(() => []),
    },
    activityRepo: {
      getByMailboxItemIds: vi.fn(() => new Map()),
      queryActivities: vi.fn(() => []),
    },
    taskCommentRepo: {
      getByTask: vi.fn(async () => []),
    },
    requirementCommentRepo: {
      getByRequirement: vi.fn(async () => []),
    },
    taskLogRepo: {
      getRoundsSummary: vi.fn(() => []),
      getByTaskRound: vi.fn(() => []),
      getByTask: vi.fn(async () => []),
    },
    executionStreamRepo: {
      getBySource: vi.fn(() => []),
    },
    notificationRepo: {
      list: vi.fn(() => []),
    },
    apiKeyRepo: {
      list: vi.fn(() => []),
      create: vi.fn(() => ({ id: 'key-1', name: 'test', prefix: 'mk_test' })),
      delete: vi.fn(() => true),
    },
  } as unknown as StorageBridge;
}

function createMockOrgService(agentManager = createMockAgentManager()): OrganizationService {
  return {
    getAgentManager: () => agentManager,
    getTeam: vi.fn((id: string) => id === TEAM_1 ? {
      id: TEAM_1,
      name: 'Team One',
      orgId: 'default',
      memberAgentIds: [AGENT_A, AGENT_B],
      description: 'Test team',
    } : null),
    listTeams: vi.fn(() => [{ id: TEAM_1, name: 'Team One', orgId: 'default' }]),
    listTeamsWithMembers: vi.fn(() => [{
      id: TEAM_1,
      name: 'Team One',
      orgId: 'default',
      members: [{ id: AGENT_A, type: 'agent', name: 'Agent A' }],
    }]),
    listUngroupedMembers: vi.fn(() => []),
    listAvailableRoles: vi.fn(() => ['developer', 'secretary']),
    listOrganizations: vi.fn(() => [{ id: 'default', name: 'Default Org' }]),
    getDefaultOrganization: vi.fn(() => ({ id: 'default', name: 'Default Org' })),
    renameOrganization: vi.fn((id: string, name: string) => ({ id, name })),
    listHumanUsers: vi.fn(() => [{ id: 'user-1', name: 'Test User' }]),
    getRoleDetails: vi.fn((name: string) => ({ name, description: `${name} role`, category: 'builtin' })),
    isProtectedAgent: vi.fn((id: string) => id === 'secretary'),
    findOrgSecretary: vi.fn(() => ({
      id: 'secretary',
      name: 'Secretary',
      role: 'secretary',
      agentRole: 'secretary',
    })),
    resolveHumanIdentity: vi.fn((id: string) => ({ id, name: 'Test User', role: 'owner' })),
    getHumanUser: vi.fn((id: string) => ({ id, name: 'Test User', email: 'test@example.com', role: 'owner' })),
    syncHumanIdentity: vi.fn(),
    hireAgent: vi.fn(async (req: { name: string; orgId: string }) => {
      const agent = createMockAgent(`agent-new-${Date.now()}`);
      agent.config.name = req.name;
      return agent;
    }),
    fireAgent: vi.fn(async () => {}),
    createOrganization: vi.fn(async (name: string, ownerId: string) => ({
      id: 'org-new', name, ownerId, createdAt: new Date().toISOString(), status: 'active' as const,
    })),
    getTeamDataDir: vi.fn(() => '/tmp/markus/teams/team-1'),
    buildBuilderDynamicContext: vi.fn(() => 'builder context'),
    getTeamAgentStatuses: vi.fn(() => []),
    addHumanUser: vi.fn(),
    createTeam: vi.fn(async () => ({ id: 'team-new', name: 'New Team' })),
    updateTeam: vi.fn(async () => ({ id: TEAM_1, name: 'Updated' })),
    deleteTeam: vi.fn(async () => {}),
    addTeamMember: vi.fn(async () => {}),
    removeTeamMember: vi.fn(async () => {}),
    removeMemberFromTeam: vi.fn(async () => {}),
    addMemberToTeam: vi.fn(async () => {}),
  } as unknown as OrganizationService;
}

function createTaskServiceWithAgents(): TaskService {
  const ts = new TaskService();
  ts.setAgentManager(createMockAgentManager() as never);
  ts.setWSBroadcaster({ broadcast: vi.fn(), broadcastTaskCreate: vi.fn(), broadcastTaskUpdate: vi.fn() } as never);
  ts.setGovernancePolicy({
    enabled: false,
    defaultTier: 'auto',
    maxPendingTasksPerAgent: 100,
    maxTotalActiveTasks: 100,
    requireApprovalForPriority: [],
    requireRequirement: false,
    rules: [],
  });
  return ts;
}

interface TestContext {
  server: APIServer;
  taskService: TaskService;
  storage: StorageBridge;
  agentManager: ReturnType<typeof createMockAgentManager>;
}

function createTestServer(): TestContext {
  const agentManager = createMockAgentManager();
  const orgService = createMockOrgService(agentManager);
  const taskService = createTaskServiceWithAgents();
  const storage = createMockStorage();
  const server = new APIServer(orgService, taskService, 0);
  server.setStorage(storage);
  server.setAuditService({
    record: vi.fn(),
    query: vi.fn(() => []),
    summary: vi.fn(() => ({ total: 0, byType: {} })),
    getSummary: vi.fn(() => ({ total: 0 })),
    getTokenUsage: vi.fn(() => []),
  } as never);
  server.setHITLService(createMockHITLService());
  server.setBillingService({
    getUsage: vi.fn(() => ({ tokens: 0, cost: 0 })),
    getAgentUsage: vi.fn(() => []),
    getUsageSummary: vi.fn(() => ({ storageBytes: 1024 })),
    setOrgPlan: vi.fn(),
    getOrgPlan: vi.fn(() => 'free'),
    listAPIKeys: vi.fn(() => []),
    createAPIKey: vi.fn(() => ({ id: 'key-1', name: 'test', prefix: 'mk_test' })),
    revokeAPIKey: vi.fn(() => true),
  } as never);
  server.setLicenseService({
    getInfo: vi.fn(() => ({ plan: 'free', features: [], limits: { maxTeams: 100, maxToolCallsPerDay: 5000, maxUsers: 100 } })),
    revalidate: vi.fn(async () => ({ plan: 'free', features: [], limits: { maxTeams: 100, maxToolCallsPerDay: 5000, maxUsers: 100 } })),
    getLimits: vi.fn(() => ({ maxTeams: 100, maxToolCallsPerDay: 5000, maxUsers: 100 })),
    getLicenseInfo: vi.fn(async () => ({ plan: 'free', valid: true })),
    refreshLicense: vi.fn(async () => ({ success: true })),
    activateLicense: vi.fn(async () => ({ success: true })),
    activateTrial: vi.fn(async () => ({ success: true })),
    importOfflineLicense: vi.fn(() => ({ success: true })),
    deactivate: vi.fn(async () => {}),
    getPlan: vi.fn(() => 'free'),
  } as never);
  server.setTelemetryService({
    isEnabled: vi.fn(() => false),
    setEnabled: vi.fn(),
  } as never);
  server.setDeliverableService({
    search: vi.fn(() => ({ results: [], total: 0 })),
    checkFileHealth: vi.fn(() => []),
    create: vi.fn(async (d: Record<string, unknown>) => ({ id: 'deliv-1', ...d })),
    get: vi.fn(async (id: string) => id === 'deliv-1' ? { id, title: 'Test' } : null),
    update: vi.fn(async (id: string, data: Record<string, unknown>) => ({ id, ...data })),
    remove: vi.fn(async () => {}),
    flagOutdated: vi.fn(async () => {}),
  } as never);
  server.setProjectService({
    listProjects: vi.fn(() => [{ id: PROJECT_1, name: 'Project One', orgId: 'default' }]),
    getProject: vi.fn((id: string) => id === PROJECT_1 ? { id, name: 'Project One', orgId: 'default' } : null),
    createProject: vi.fn((data: Record<string, unknown>) => ({ id: 'proj-new', ...data })),
    updateProject: vi.fn((id: string, data: Record<string, unknown>) => ({ id, ...data })),
    deleteProject: vi.fn(() => true),
  } as never);
  server.setRequirementService({
    listRequirements: vi.fn(() => [{ id: REQ_1, title: 'Req One', status: 'draft' }]),
    getRequirement: vi.fn((id: string) => id === REQ_1 ? { id, title: 'Req One', orgId: 'default', projectId: PROJECT_1 } : null),
    createRequirement: vi.fn((data: Record<string, unknown>) => ({ id: 'req-new', ...data })),
    updateRequirement: vi.fn((id: string, data: Record<string, unknown>) => ({ id, ...data })),
    updateRequirementStatus: vi.fn((id: string, status: string) => ({ id, status })),
    approveRequirement: vi.fn((id: string) => ({ id, status: 'approved' })),
    rejectRequirement: vi.fn((id: string) => ({ id, status: 'rejected' })),
    cancelRequirement: vi.fn((id: string) => ({ id, status: 'cancelled' })),
    getRequirementStatusHistory: vi.fn(() => []),
    postRequirementComment: vi.fn(async () => ({ comment: { id: 'rc-1' } })),
  } as never);
  server.setWorkflowService({
    listWorkflows: vi.fn(() => []),
    addWorkflow: vi.fn(() => ({ name: 'wf', displayName: 'WF', description: '', version: 1, steps: [] })),
    getWorkflow: vi.fn(() => null),
    updateWorkflow: vi.fn(() => ({ name: 'wf', displayName: 'WF', description: '', version: 2 })),
    removeWorkflow: vi.fn(),
    listRoles: vi.fn(() => []),
    listRuns: vi.fn(() => []),
    startRun: vi.fn(() => ({ id: 'run-1' })),
  } as never);
  server.setWorkflowRunner({
    getRun: vi.fn(() => null),
    cancelRun: vi.fn(async () => {}),
    listRuns: vi.fn(() => []),
  } as never);
  server.setReportService({
    listReports: vi.fn(() => []),
    getReport: vi.fn(() => null),
    generateReport: vi.fn(async () => ({ id: 'rpt-1' })),
    approvePlan: vi.fn(async () => ({})),
    rejectPlan: vi.fn(async () => ({})),
    getFeedback: vi.fn(() => []),
    addFeedback: vi.fn(async () => ({ id: 'fb-1' })),
  } as never);
  server.setKnowledgeService({
    search: vi.fn(() => []),
    addEntry: vi.fn(async () => ({ id: 'know-1' })),
  } as never);
  server.setLLMRouter({
    getEnhancedSettings: vi.fn(() => ({
      defaultProvider: 'openai',
      providers: {},
      autoFallback: true,
      capabilityRouting: { assignments: {} },
    })),
    updateSettings: vi.fn(),
    addProvider: vi.fn(),
    removeProvider: vi.fn(),
    updateProvider: vi.fn(),
    getProvider: vi.fn(() => ({ apiKey: 'test-key', baseUrl: 'https://api.openai.com' })),
    updateProviderModelConfig: vi.fn(),
    testProvider: vi.fn(async () => ({ ok: true })),
    listProviders: vi.fn(() => []),
    setDefaultProvider: vi.fn(),
    setAutoFallback: vi.fn(),
    setCapabilityRouting: vi.fn(),
    setRoutingDefaultModel: vi.fn(),
    capabilityRouting: { assignments: {} },
    getModelCatalog: vi.fn(() => [{ id: 'gpt-4', provider: 'openai' }]),
  } as never);
  server.setModelCatalog({
    getModelsByProvider: vi.fn(() => [{ id: 'gpt-4', name: 'GPT-4' }]),
    getAllProviders: vi.fn(() => ['openai']),
    getStatus: vi.fn(() => ({ loaded: true })),
    refresh: vi.fn(async () => true),
    getModelInfo: vi.fn(() => null),
  } as never);
  server.setReviewService({
    createReview: vi.fn(() => ({ id: 'rev-1' })),
    getReview: vi.fn(() => null),
    listReviews: vi.fn(() => []),
    getRecentReports: vi.fn(() => []),
    getReportsByTask: vi.fn(() => []),
    getReport: vi.fn(() => null),
  } as never);
  server.setGateway({
    listRegistrations: vi.fn(() => []),
    unregister: vi.fn(async () => {}),
    register: vi.fn(async () => ({ externalAgentId: 'ext-1' })),
    authenticate: vi.fn(async () => ({ token: 'gw-token' })),
    verifyToken: vi.fn(() => ({ markusAgentId: AGENT_A, orgId: 'default' })),
    handleMessage: vi.fn(async () => ({ reply: 'ok' })),
    routeMessage: vi.fn(async () => ({ reply: 'ok' })),
    getStatus: vi.fn(() => ({ connected: true, agents: 1 })),
    resetConnectionStatus: vi.fn(),
  } as never, 'gw-secret');
  return { server, taskService, storage, agentManager };
}

// ============================================================================
// Existing body-parsing tests (preserved)
// ============================================================================

describe('ApiServer request body parsing', () => {
  let server: APIServer;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env['AUTH_ENABLED'] = 'false';
    ({ server } = createTestServer());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env['AUTH_ENABLED'];
  });

  describe('BUG-003: null/array body → 400 Bad Request', () => {
    it('should return 400 for JSON null body', async () => {
      const res = await request(server, 'POST', '/api/auth/login', null);
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('Invalid request body');
    });

    it('should return 400 for JSON array body', async () => {
      const req = new MockIncomingMessage('POST', '/api/auth/login', { 'content-type': 'application/json' }, '[1,2,3]');
      const res = new MockServerResponse();
      server.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      req._simulate();
      await new Promise<void>((r) => setImmediate(r));
      expect(res.statusCode).toBe(400);
    });

    it('should accept empty JSON body as empty object', async () => {
      const res = await request(server, 'POST', '/api/auth/login');
      expect(res.status).toBe(200);
    });
  });

  describe('BUG-005: missing/wrong Content-Type → 415', () => {
    it('returns 415 for POST without content-type', async () => {
      const req = new MockIncomingMessage('POST', '/api/agents', {}, 'some body');
      const res = new MockServerResponse();
      server.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      req._simulate();
      await new Promise<void>((r) => setImmediate(r));
      expect(res.statusCode).toBe(415);
    });

    it('returns 415 for text/plain', async () => {
      const req = new MockIncomingMessage('POST', '/api/agents', { 'content-type': 'text/plain' }, 'plain');
      const res = new MockServerResponse();
      server.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      req._simulate();
      await new Promise<void>((r) => setImmediate(r));
      expect(res.statusCode).toBe(415);
    });

    it('passes through application/json', async () => {
      const res = await request(server, 'POST', '/api/auth/login', { a: 1 });
      expect(res.status).toBe(200);
    });
  });

  describe('Regression: valid requests', () => {
    it('handles GET /api/auth/me', async () => {
      const res = await request(server, 'GET', '/api/auth/me');
      expect(res.status).toBe(200);
    });

    it('handles malformed JSON without 500', async () => {
      const req = new MockIncomingMessage('POST', '/api/auth/login', { 'content-type': 'application/json' }, 'not-json');
      const res = new MockServerResponse();
      server.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      req._simulate();
      await new Promise<void>((r) => setImmediate(r));
      expect(res.statusCode).not.toBe(500);
    });
  });
});

describe('APIServer Route Table (405 Method Not Allowed)', () => {
  const table = APIServer.buildRouteTable();

  it('returns a non-empty route table', () => {
    expect(table.length).toBeGreaterThan(50);
  });

  it('has POST for /api/auth/login', () => {
    const entry = table.find(r => r.test('/api/auth/login'));
    expect(entry?.methods).toContain('POST');
  });

  it('returns 405 for wrong method on known route', async () => {
    process.env['AUTH_ENABLED'] = 'false';
    const { server } = createTestServer();
    const res = await request(server, 'DELETE', '/api/auth/login');
    expect(res.status).toBe(405);
    delete process.env['AUTH_ENABLED'];
  });
});

// ============================================================================
// Comprehensive route handler tests
// ============================================================================

describe('APIServer route handlers', () => {
  let ctx: TestContext;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env['AUTH_ENABLED'] = 'false';
    mockFetch.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => '| [skill-a](url) | Desc... | Cat | [GitHub](https://github.com/x) | 2024 |\n',
      json: async () => ({ ok: true }),
      headers: { get: () => null },
    });
    ctx = createTestServer();
    vi.spyOn(ctx.server['ws'] as { broadcastTeamUpdate: (...args: unknown[]) => void }, 'broadcastTeamUpdate').mockImplementation(() => {});
    vi.spyOn(ctx.server as unknown as { detectOrphans: () => unknown }, 'detectOrphans').mockReturnValue({
      orphans: [{ id: 'orph-1', path: '/tmp/orphan', size: 100, reason: 'test' }],
      totalSize: 100,
    });
    vi.spyOn(ctx.server as unknown as { purgeOrphans: (ids?: string[]) => unknown }, 'purgeOrphans').mockReturnValue({
      removed: 1,
      freedBytes: 100,
    });
  });

  afterEach(() => {
    ctx?.taskService?.stopTimeoutChecker();
    delete process.env['AUTH_ENABLED'];
  });

  // ── Auth ──────────────────────────────────────────────────────────────────

  describe('Auth routes', () => {
    it('GET /api/auth/status', async () => {
      const res = await request(ctx.server, 'GET', '/api/auth/status');
      expect(res.status).toBe(200);
      expect(res.json.initialized).toBe(true);
    });

    it('POST /api/auth/login without auth enabled', async () => {
      const res = await request(ctx.server, 'POST', '/api/auth/login', { email: 'a@b.com', password: 'x' });
      expect(res.status).toBe(200);
      expect(res.json.user).toBeDefined();
    });

    it('GET /api/auth/me', async () => {
      const res = await request(ctx.server, 'GET', '/api/auth/me');
      expect(res.status).toBe(200);
    });

    it('POST /api/auth/logout', async () => {
      const res = await request(ctx.server, 'POST', '/api/auth/logout');
      expect(res.status).toBe(200);
    });

    it('GET /api/auth/invite-info without token', async () => {
      const res = await request(ctx.server, 'GET', '/api/auth/invite-info');
      expect(res.status).toBe(400);
    });

    it('POST /api/auth/init without storage users returns 503 path', async () => {
      const res = await request(ctx.server, 'POST', '/api/auth/init', {
        name: 'Admin', email: 'admin@test.com', password: 'secret1',
      });
      expect([200, 403, 503]).toContain(res.status);
    });

    it('POST /api/auth/change-password missing fields', async () => {
      const res = await request(ctx.server, 'POST', '/api/auth/change-password', {});
      expect(res.status).toBe(400);
    });

    it('PUT /api/auth/profile', async () => {
      const res = await request(ctx.server, 'PUT', '/api/auth/profile', { name: 'New Name' });
      expect([200, 401]).toContain(res.status);
      if (res.status === 200) expect(res.json.user).toBeDefined();
    });
  });

  // ── Health & System ───────────────────────────────────────────────────────

  describe('Health & system routes', () => {
    it('GET /api/health', async () => {
      const res = await request(ctx.server, 'GET', '/api/health');
      expect(res.status).toBe(200);
      expect(res.json.status).toBe('ok');
    });

    it('OPTIONS returns 204', async () => {
      const req = new MockIncomingMessage('OPTIONS', '/api/health');
      const res = new MockServerResponse();
      ctx.server.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      req._simulate();
      await new Promise<void>((r) => setImmediate(r));
      expect(res.statusCode).toBe(204);
    });

    it('GET /api/system/status', async () => {
      const res = await request(ctx.server, 'GET', '/api/system/status');
      expect(res.status).toBe(200);
    });

    it('the global pause-all / resume-all endpoints are gone — only per-agent and per-team start/stop exist', async () => {
      // 页面上只有「停止」和「启动」，作用域只有单个 agent 和整个团队。
      // 全局「暂停全部 / 恢复全部」曾是一对多余的同义词（停止就是停止），已删除；
      // 保留这两条断言，防止它们被悄悄加回来。
      expect((await request(ctx.server, 'POST', '/api/system/pause-all', { reason: 'test' })).status).toBe(404);
      expect((await request(ctx.server, 'POST', '/api/system/resume-all')).status).toBe(404);
    });

    it('POST /api/system/emergency-stop', async () => {
      const res = await request(ctx.server, 'POST', '/api/system/emergency-stop');
      expect(res.status).toBe(200);
    });

    it('GET /api/system/storage', async () => {
      const res = await request(ctx.server, 'GET', '/api/system/storage');
      expect(res.status).toBe(200);
    });

    it('GET /api/system/storage/orphans', async () => {
      const res = await request(ctx.server, 'GET', '/api/system/storage/orphans');
      expect(res.status).toBe(200);
    });

    it('DELETE /api/system/storage/orphans', async () => {
      const res = await request(ctx.server, 'DELETE', '/api/system/storage/orphans', { ids: [] });
      expect(res.status).toBe(200);
    });

    it('GET /api/system/announcements', async () => {
      const res = await request(ctx.server, 'GET', '/api/system/announcements');
      expect(res.status).toBe(200);
    });

    it('POST /api/system/announcements', async () => {
      const res = await request(ctx.server, 'POST', '/api/system/announcements', {
        title: 'Hello', content: 'World',
      });
      expect(res.status).toBe(201);
    });

    it('POST /api/system/open-path invalid path', async () => {
      const res = await request(ctx.server, 'POST', '/api/system/open-path', { path: '/nonexistent/path' });
      expect(res.status).toBe(400);
    });
  });

  // ── Agents ────────────────────────────────────────────────────────────────

  describe('Agent routes', () => {
    it('GET /api/agents', async () => {
      const res = await request(ctx.server, 'GET', '/api/agents');
      expect(res.status).toBe(200);
      expect(Array.isArray((res.json.agents as unknown[]))).toBe(true);
    });

    it('POST /api/agents creates agent', async () => {
      const res = await request(ctx.server, 'POST', '/api/agents', { name: 'New Agent' });
      expect(res.status).toBe(201);
    });

    it('POST /api/agents rejects empty name', async () => {
      const res = await request(ctx.server, 'POST', '/api/agents', { name: '  ' });
      expect(res.status).toBe(400);
    });

    it('GET /api/agents/:id', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}`);
      expect(res.status).toBe(200);
      expect(res.json.id).toBe(AGENT_A);
      // Per-agent effective model info is exposed for the overview page.
      expect(res.json.effectiveModel).toBeDefined();
      expect(['override', 'custom', 'global']).toContain(res.json.effectiveModel.source);
    });

    it('GET /api/agents/:id 404 for unknown', async () => {
      const res = await request(ctx.server, 'GET', '/api/agents/unknown-agent');
      expect(res.status).toBe(404);
    });

    it('DELETE /api/agents/:id', async () => {
      const res = await request(ctx.server, 'DELETE', `/api/agents/${AGENT_B}`);
      expect(res.status).toBe(200);
    });

    it('DELETE protected secretary agent', async () => {
      const res = await request(ctx.server, 'DELETE', '/api/agents/secretary');
      expect(res.status).toBe(403);
    });

    it('POST /api/agents/:id/start', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/start`);
      expect(res.status).toBe(200);
    });

    it('POST /api/agents/:id/stop', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/stop`);
      expect(res.status).toBe(200);
    });

    it('POST /api/agents/:id/pause and /resume no longer exist — stop/start are the only verbs', async () => {
      // 「暂停」曾经只是 stop 的第二个名字（同一动作两种叫法 = 歧义温床，
      // 还会让人以为存在第三种状态）。删掉后必须有测试挡住它被悄悄加回来。
      expect((await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/pause`)).status).toBe(404);
      expect((await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/resume`)).status).toBe(404);
    });

    it('POST /api/agents/:id/cancel-processing', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/cancel-processing`);
      expect(res.status).toBe(200);
    });

    it('POST /api/agents/:id/daily-report', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/daily-report`);
      expect(res.status).toBe(200);
    });

    it('POST /api/agents/:id/message non-stream', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/message`, { text: 'Hi' });
      expect(res.status).toBe(200);
      expect(res.json.reply).toBeDefined();
    });

    it('POST /api/agents/:id/message inject', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/message`, {
        text: 'follow up', inject: true, sessionId: 'sess-1',
      });
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/:id/sessions', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/sessions`);
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/:id/mind', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/mind`);
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/:id/mailbox', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/mailbox`);
      expect(res.status).toBe(200);
    });

    it('POST /api/agents/:id/mailbox/recover-stale (stale processing 手动恢复入口)', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/mailbox/recover-stale`);
      expect(res.status).toBe(200);
      // C3 起 recover-stale 的结局是 `bounced(lease_expired)`（进 catch-all 概览），
      // 旧 `dropped` 终态已删除，响应字段随之改名 —— 与 web-ui api.ts 的
      // `{ bounced: number }` 同名，两处描述同一事实。
      expect(typeof (res.json.bounced as number)).toBe('number');
      // 幂等：再调一次不炸（无陈旧行时 bounced=0）
      const again = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/mailbox/recover-stale`);
      expect(again.status).toBe(200);
    });

    it('GET /api/agents/:id/decisions', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/decisions`);
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/:id/metrics', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/metrics?period=24h`);
      expect(res.status).toBe(200);
    });

    it('PATCH /api/agents/:id/config', async () => {
      const res = await request(ctx.server, 'PATCH', `/api/agents/${AGENT_A}/config`, { name: 'Renamed' });
      expect(res.status).toBe(200);
    });

    /**
     * The model binding must survive a restart, which means the ROW has to be
     * right — not just the live process. Three ways that used to fail silently:
     * clearing sent `undefined` (dropped by JSON, old model kept on the row),
     * an unrelated PATCH rewrote the whole column from memory, and a failed
     * write still answered 200 so the UI claimed success.
     */
    it('PATCH config: defaultModel=null removes the key from the persisted row', async () => {
      const agent = ctx.agentManager.getAgent(AGENT_A)!;
      (agent.config as Record<string, unknown>).llmConfig = {
        modelMode: 'custom', primary: 'markus', defaultModel: 'qwen/qwen4-max',
      };
      const updateConfig = ctx.storage.agentRepo.updateConfig as ReturnType<typeof vi.fn>;
      updateConfig.mockClear();

      const res = await request(ctx.server, 'PATCH', `/api/agents/${AGENT_A}/config`, {
        llmConfig: { modelMode: 'default', primary: '', defaultModel: null },
      });

      expect(res.status).toBe(200);
      const persisted = updateConfig.mock.calls.at(-1)![1] as { llmConfig: Record<string, unknown> };
      expect(persisted.llmConfig.modelMode).toBe('default');
      // Absent, not null and not the old model: a leftover resurrects itself the
      // next time the mode flips back to 'custom'.
      expect(Object.prototype.hasOwnProperty.call(persisted.llmConfig, 'defaultModel')).toBe(false);
    });

    it('PATCH config: an unrelated field does not rewrite the model column', async () => {
      const updateConfig = ctx.storage.agentRepo.updateConfig as ReturnType<typeof vi.fn>;
      updateConfig.mockClear();

      const res = await request(ctx.server, 'PATCH', `/api/agents/${AGENT_A}/config`, { name: 'Just A Rename' });

      expect(res.status).toBe(200);
      const persisted = updateConfig.mock.calls.at(-1)![1] as { llmConfig?: unknown };
      expect(persisted.llmConfig).toBeUndefined();
    });

    it('PATCH config: a failed persist answers 5xx and rolls the live value back', async () => {
      const agent = ctx.agentManager.getAgent(AGENT_A)!;
      const before = { modelMode: 'custom', primary: 'markus', defaultModel: 'qwen/qwen4-max' };
      (agent.config as Record<string, unknown>).llmConfig = { ...before };
      const updateConfig = ctx.storage.agentRepo.updateConfig as ReturnType<typeof vi.fn>;
      updateConfig.mockRejectedValueOnce(new Error('db is locked'));

      const res = await request(ctx.server, 'PATCH', `/api/agents/${AGENT_A}/config`, {
        llmConfig: { modelMode: 'custom', primary: 'openai', defaultModel: 'gpt-4' },
      });

      // Reporting 200 here is what made a lost binding look saved until restart.
      expect(res.status).toBe(500);
      expect((agent.config as Record<string, unknown>).llmConfig).toEqual(before);
    });

    it('GET /api/agents/:id/memory', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/memory`);
      expect(res.status).toBe(200);
    });

    it('PUT /api/agents/:id/memory/daily', async () => {
      const res = await request(ctx.server, 'PUT', `/api/agents/${AGENT_A}/memory/daily`, { content: 'log' });
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/:id/files', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/files`);
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/role-updates', async () => {
      const res = await request(ctx.server, 'GET', '/api/agents/role-updates');
      expect(res.status).toBe(200);
    });

    it('POST /api/agents/:id/skills', async () => {
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/skills`, { skillName: 'testing' });
      expect(res.status).toBe(200);
    });

    it('GET /api/agents/:id/heartbeat', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/heartbeat`);
      expect([200, 404]).toContain(res.status);
    });

    // T5：这里曾经打的是一个**不存在的对象**（`agent.heartbeat.trigger()`），TypeError 被裸
    // catch 兜成 404 —— 对一个真实存在的 agent 报「Agent not found」。断言「存在的 agent
    // 必须 200 且真的调到了 triggerHeartbeat」，这比断言「不 404」更贴根因。
    it('POST /api/agents/:id/heartbeat/trigger 调真实入口并返回结果（T5 回归）', async () => {
      const agent = ctx.agentManager.getAgent(AGENT_A);
      const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/heartbeat/trigger`);
      expect(res.status).toBe(200);
      expect(res.json['status']).toBe('triggered');
      expect(res.json['agentId']).toBe(AGENT_A);
      // 幻影对象 bug 的特征是「入口根本没被调到」——必须直接验调用。
      expect((agent.triggerHeartbeat as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    });

    it('POST /api/agents/:missing/heartbeat/trigger 才是 404', async () => {
      const res = await request(ctx.server, 'POST', '/api/agents/no-such-agent/heartbeat/trigger');
      expect(res.status).toBe(404);
    });

    it('GET /api/agents/:id/activities', async () => {
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/activities`);
      expect(res.status).toBe(200);
    });
  });

  // ── Teams ─────────────────────────────────────────────────────────────────

  describe('Team routes', () => {
    it('GET /api/teams', async () => {
      const res = await request(ctx.server, 'GET', '/api/teams');
      expect(res.status).toBe(200);
    });

    it('POST /api/teams', async () => {
      const res = await request(ctx.server, 'POST', '/api/teams', { name: 'New Team', orgId: 'default' });
      expect([200, 201, 400]).toContain(res.status);
    });

    it('GET /api/teams/:id/status', async () => {
      const res = await request(ctx.server, 'GET', `/api/teams/${TEAM_1}/status`);
      expect([200, 404]).toContain(res.status);
    });

    it('POST /api/teams/:id/start', async () => {
      const res = await request(ctx.server, 'POST', `/api/teams/${TEAM_1}/start`);
      expect([200, 404]).toContain(res.status);
    });

    it('GET /api/teams/:id/export', async () => {
      const res = await request(ctx.server, 'GET', `/api/teams/${TEAM_1}/export`);
      expect(res.status).toBe(200);
    });
  });

  // ── Tasks ─────────────────────────────────────────────────────────────────

  describe('Task routes', () => {
    let taskId: string;

    beforeEach(() => {
      const task = ctx.taskService.createTask({
        orgId: 'default',
        title: 'Test Task',
        description: 'Do work',
        assignedAgentId: AGENT_A,
        reviewerId: REVIEWER,
      } as never);
      taskId = task.id;
    });

    it('GET /api/tasks', async () => {
      const res = await request(ctx.server, 'GET', '/api/tasks');
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/scheduled', async () => {
      const res = await request(ctx.server, 'GET', '/api/tasks/scheduled');
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/deliverables', async () => {
      const res = await request(ctx.server, 'GET', '/api/tasks/deliverables');
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/dashboard', async () => {
      const res = await request(ctx.server, 'GET', '/api/tasks/dashboard');
      expect(res.status).toBe(200);
    });

    it('GET /api/taskboard', async () => {
      const res = await request(ctx.server, 'GET', '/api/taskboard');
      expect(res.status).toBe(200);
    });

    it('GET /api/ops/dashboard', async () => {
      const res = await request(ctx.server, 'GET', '/api/ops/dashboard?period=24h');
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/:id', async () => {
      const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}`);
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/:id 404', async () => {
      const res = await request(ctx.server, 'GET', '/api/tasks/nonexistent');
      expect(res.status).toBe(404);
    });

    it('POST /api/tasks missing required fields', async () => {
      const res = await request(ctx.server, 'POST', '/api/tasks', { title: 'X' });
      expect(res.status).toBe(400);
    });

    it('POST /api/tasks creates task', async () => {
      const res = await request(ctx.server, 'POST', '/api/tasks', {
        title: 'New Task',
        description: 'Desc',
        assignedAgentId: AGENT_A,
        reviewerId: REVIEWER,
      });
      expect(res.status).toBe(201);
    });

    it('PUT /api/tasks/:id', async () => {
      const res = await request(ctx.server, 'PUT', `/api/tasks/${taskId}`, { title: 'Updated' });
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/:id/history', async () => {
      const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}/history`);
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/:id/comments', async () => {
      const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}/comments`);
      expect(res.status).toBe(200);
    });

    it('POST /api/tasks/:id/comments', async () => {
      const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/comments`, { content: 'Note' });
      expect([201, 500]).toContain(res.status);
    });

    it('GET /api/tasks/:id/logs', async () => {
      const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}/logs`);
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/:id/logs/summary', async () => {
      const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}/logs/summary`);
      expect(res.status).toBe(200);
    });

    it('GET /api/tasks/:id/subtasks', async () => {
      const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}/subtasks`);
      expect(res.status).toBe(200);
    });

    it('POST /api/tasks/:id/approve', async () => {
      const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/approve`);
      expect([200, 400]).toContain(res.status);
    });

    it('DELETE /api/tasks/:id', async () => {
      const res = await request(ctx.server, 'DELETE', `/api/tasks/${taskId}`);
      expect([200, 400]).toContain(res.status);
    });

    it('GET /api/execution-logs missing params', async () => {
      const res = await request(ctx.server, 'GET', '/api/execution-logs');
      expect(res.status).toBe(400);
    });

    it('GET /api/execution-logs with params', async () => {
      const res = await request(ctx.server, 'GET', '/api/execution-logs?sourceType=task&sourceId=x');
      expect(res.status).toBe(200);
    });
  });

  // ── Projects & Requirements ─────────────────────────────────────────────────

  describe('Project & requirement routes', () => {
    it('GET /api/projects', async () => {
      const res = await request(ctx.server, 'GET', '/api/projects');
      expect(res.status).toBe(200);
    });

    it('POST /api/projects', async () => {
      const res = await request(ctx.server, 'POST', '/api/projects', { name: 'P2', orgId: 'default' });
      expect(res.status).toBe(201);
    });

    it('GET /api/projects/:id', async () => {
      const res = await request(ctx.server, 'GET', `/api/projects/${PROJECT_1}`);
      expect(res.status).toBe(200);
    });

    it('GET /api/projects/:id 404', async () => {
      const res = await request(ctx.server, 'GET', '/api/projects/missing');
      expect(res.status).toBe(404);
    });

    it('PUT /api/projects/:id', async () => {
      const res = await request(ctx.server, 'PUT', `/api/projects/${PROJECT_1}`, { name: 'Updated' });
      expect(res.status).toBe(200);
    });

    it('DELETE /api/projects/:id', async () => {
      const res = await request(ctx.server, 'DELETE', `/api/projects/${PROJECT_1}`);
      expect(res.status).toBe(200);
    });

    it('DELETE /api/projects/:id returns 404 when the project does not exist', async () => {
      const svc = (ctx.server as unknown as { projectService: { deleteProject: ReturnType<typeof vi.fn> } }).projectService;
      svc.deleteProject.mockImplementationOnce(() => { throw new Error('Project not found: proj-missing'); });
      const res = await request(ctx.server, 'DELETE', '/api/projects/proj-missing');
      expect(res.status).toBe(404);
    });

    it('GET /api/requirements', async () => {
      const res = await request(ctx.server, 'GET', '/api/requirements');
      expect(res.status).toBe(200);
    });

    it('GET /api/requirements/:id', async () => {
      const res = await request(ctx.server, 'GET', `/api/requirements/${REQ_1}`);
      expect(res.status).toBe(200);
    });

    it('POST /api/requirements validation', async () => {
      const res = await request(ctx.server, 'POST', '/api/requirements', { title: 'R' });
      expect(res.status).toBe(400);
    });

    it('POST /api/requirements creates', async () => {
      const res = await request(ctx.server, 'POST', '/api/requirements', {
        title: 'New Req', description: 'Desc', projectId: PROJECT_1,
      });
      expect(res.status).toBe(201);
    });

    it('PUT /api/requirements/:id', async () => {
      const res = await request(ctx.server, 'PUT', `/api/requirements/${REQ_1}`, { title: 'Updated' });
      expect(res.status).toBe(200);
    });

    it('GET /api/requirements/:id/comments', async () => {
      const res = await request(ctx.server, 'GET', `/api/requirements/${REQ_1}/comments`);
      expect(res.status).toBe(200);
    });

    it('GET /api/requirements/:id/history', async () => {
      const res = await request(ctx.server, 'GET', `/api/requirements/${REQ_1}/history`);
      expect(res.status).toBe(200);
    });
  });

  // ── Deliverables & Knowledge ──────────────────────────────────────────────

  describe('Deliverable & knowledge routes', () => {
    it('GET /api/deliverables', async () => {
      const res = await request(ctx.server, 'GET', '/api/deliverables');
      expect(res.status).toBe(200);
    });

    it('GET /api/deliverables/health', async () => {
      const res = await request(ctx.server, 'GET', '/api/deliverables/health');
      expect(res.status).toBe(200);
    });

    it('POST /api/deliverables', async () => {
      const res = await request(ctx.server, 'POST', '/api/deliverables', {
        type: 'document', title: 'Doc', summary: 'S', reference: '/tmp/f', tags: [], taskId: 't1', agentId: AGENT_A, projectId: PROJECT_1, requirementId: REQ_1,
      });
      expect(res.status).toBe(201);
    });

    it('GET /api/deliverables/:id', async () => {
      const res = await request(ctx.server, 'GET', '/api/deliverables/deliv-1');
      expect(res.status).toBe(200);
    });

    it('PUT /api/deliverables/:id', async () => {
      const res = await request(ctx.server, 'PUT', '/api/deliverables/deliv-1', { title: 'New' });
      expect(res.status).toBe(200);
    });

    it('DELETE /api/deliverables/:id', async () => {
      const res = await request(ctx.server, 'DELETE', '/api/deliverables/deliv-1');
      expect(res.status).toBe(200);
    });

    it('POST /api/knowledge', async () => {
      const res = await request(ctx.server, 'POST', '/api/knowledge', { title: 'K', content: 'C', tags: [], source: AGENT_A });
      expect([201, 500, 503]).toContain(res.status);
    });

    it('GET /api/knowledge/search', async () => {
      const res = await request(ctx.server, 'GET', '/api/knowledge/search?q=test');
      expect([200, 503]).toContain(res.status);
    });

    it('DELETE /api/knowledge/:id', async () => {
      const res = await request(ctx.server, 'DELETE', '/api/knowledge/know-1');
      expect(res.status).toBe(200);
    });
  });

  // ── Orgs, Roles, Users ────────────────────────────────────────────────────

  describe('Org, role, and user routes', () => {
    it('GET /api/orgs', async () => {
      const res = await request(ctx.server, 'GET', '/api/orgs');
      expect(res.status).toBe(200);
    });

    it('POST /api/orgs', async () => {
      const res = await request(ctx.server, 'POST', '/api/orgs', { name: 'New Org' });
      expect(res.status).toBe(201);
    });

    it('GET /api/roles', async () => {
      const res = await request(ctx.server, 'GET', '/api/roles');
      expect(res.status).toBe(200);
    });

    it('GET /api/roles/:name', async () => {
      const res = await request(ctx.server, 'GET', '/api/roles/developer');
      expect(res.status).toBe(200);
    });

    it('GET /api/users', async () => {
      const res = await request(ctx.server, 'GET', '/api/users');
      expect([200, 401]).toContain(res.status);
    });

    it('POST /api/users validation', async () => {
      const res = await request(ctx.server, 'POST', '/api/users', { password: 'secret' });
      expect(res.status).toBe(400);
      expect(String(res.json.error)).toContain('Email');
    });
  });

  // ── Settings ──────────────────────────────────────────────────────────────

  describe('Settings routes', () => {
    it('GET /api/settings/telemetry', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/telemetry');
      expect(res.status).toBe(200);
    });

    it('POST /api/settings/telemetry', async () => {
      const res = await request(ctx.server, 'POST', '/api/settings/telemetry', { enabled: true });
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/hub', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/hub');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/org returns the DB org (canonical), not the config seed', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/org');
      expect(res.status).toBe(200);
      // DB is canonical (mock org = 'Default Org'); markus.json org.name is a
      // one-time seed only, so it must not win.
      expect(res.json.org).toEqual({ id: 'default', name: 'Default Org' });
    });

    it('PUT /api/settings/org renames the DB org — single writer, no file write', async () => {
      const shared = await import('@markus/shared');
      vi.mocked(shared.saveConfig).mockClear();
      const res = await request(ctx.server, 'PUT', '/api/settings/org', { name: 'Acme Team' });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json).toMatchObject({ ok: true, org: { id: 'default', name: 'Acme Team' } });
      // DB is canonical; markus.json must NOT be written (no duplication).
      expect(vi.mocked(shared.saveConfig)).not.toHaveBeenCalled();
    });

    it('POST /api/settings/search stores keys in the secret env store, never markus.json', async () => {
      const shared = await import('@markus/shared');
      vi.mocked(shared.saveConfig).mockClear();
      vi.mocked(shared.setEnvValue).mockClear();
      const res = await request(ctx.server, 'POST', '/api/settings/search', { serpApiKey: 'serp-secret' });
      expect(res.status).toBe(200);
      expect(vi.mocked(shared.setEnvValue)).toHaveBeenCalledWith('SERPAPI_API_KEY', 'serp-secret');
      const saved = vi.mocked(shared.saveConfig).mock.calls.at(-1)?.[0] as { integrations?: { search?: Record<string, unknown> } };
      expect(saved?.integrations?.search?.serpApiKey).toBeNull(); // legacy plaintext stripped
      expect(saved?.integrations?.search?.serpApiKey).not.toBe('serp-secret');
    });

    it('POST /api/settings/hub-token', async () => {
      const res = await request(ctx.server, 'POST', '/api/settings/hub-token', { token: 'abc' });
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/llm', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/llm');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/agent', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/agent');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/network', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/network');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/browser', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/browser');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/search', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/search');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/env-models', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/env-models');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/detect-ollama', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/detect-ollama');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/remote', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/remote');
      expect(res.status).toBe(200);
    });

    it('GET /api/models/catalog', async () => {
      const res = await request(ctx.server, 'GET', '/api/models/catalog');
      expect(res.status).toBe(200);
    });

    it('GET /api/models/catalog/openai', async () => {
      const res = await request(ctx.server, 'GET', '/api/models/catalog/openai');
      expect(res.status).toBe(200);
    });

    it('POST /api/models/validate-key missing fields', async () => {
      const res = await request(ctx.server, 'POST', '/api/models/validate-key', {});
      expect(res.status).toBe(400);
    });

    it('GET /api/models/live/openai', async () => {
      const res = await request(ctx.server, 'GET', '/api/models/live/openai');
      expect(res.status).toBe(200);
    });

    it('GET /api/models/live/ollama', async () => {
      const res = await request(ctx.server, 'GET', '/api/models/live/ollama');
      expect(res.status).toBe(200);
    });

    it('GET /api/settings/integrations/feishu', async () => {
      const res = await request(ctx.server, 'GET', '/api/settings/integrations/feishu');
      expect(res.status).toBe(200);
    });
  });

  // ── License, Audit, Usage ─────────────────────────────────────────────────

  describe('License, audit, and usage routes', () => {
    it('GET /api/license', async () => {
      const res = await request(ctx.server, 'GET', '/api/license');
      expect(res.status).toBe(200);
    });

    it('POST /api/license/refresh', async () => {
      const res = await request(ctx.server, 'POST', '/api/license/refresh');
      expect(res.status).toBe(200);
    });

    it('POST /api/license/activate missing key', async () => {
      const res = await request(ctx.server, 'POST', '/api/license/activate', {});
      expect(res.status).toBe(400);
    });

    it('POST /api/license/trial', async () => {
      const res = await request(ctx.server, 'POST', '/api/license/trial');
      expect(res.status).toBe(200);
    });

    it('GET /api/audit', async () => {
      const res = await request(ctx.server, 'GET', '/api/audit');
      expect(res.status).toBe(200);
    });

    it('GET /api/audit/summary', async () => {
      const res = await request(ctx.server, 'GET', '/api/audit/summary');
      expect(res.status).toBe(200);
    });

    it('GET /api/usage', async () => {
      const res = await request(ctx.server, 'GET', '/api/usage');
      expect(res.status).toBe(200);
    });

    it('GET /api/usage/agents', async () => {
      const res = await request(ctx.server, 'GET', '/api/usage/agents');
      expect(res.status).toBe(200);
    });

    it('GET /api/plan', async () => {
      const res = await request(ctx.server, 'GET', '/api/plan');
      expect(res.status).toBe(200);
    });
  });

  // ── Approvals, Notifications, Activity ──────────────────────────────────

  describe('Approvals & notifications', () => {
    it('GET /api/approvals', async () => {
      const res = await request(ctx.server, 'GET', '/api/approvals');
      expect(res.status).toBe(200);
    });

    it('POST /api/approvals', async () => {
      const res = await request(ctx.server, 'POST', '/api/approvals', {
        agentId: AGENT_A, title: 'Approve', description: 'Please',
      });
      expect(res.status).toBe(201);
    });

    it('GET /api/notifications', async () => {
      const res = await request(ctx.server, 'GET', '/api/notifications');
      expect(res.status).toBe(200);
    });

    it('POST /api/notifications/mark-all-read', async () => {
      const res = await request(ctx.server, 'POST', '/api/notifications/mark-all-read');
      expect(res.status).toBe(200);
    });

    it('GET /api/activity', async () => {
      const res = await request(ctx.server, 'GET', '/api/activity');
      expect(res.status).toBe(200);
    });

    it('GET /api/messages/search', async () => {
      const res = await request(ctx.server, 'GET', '/api/messages/search?q=hello');
      expect(res.status).toBe(200);
    });
  });

  // ── Gateway & Builder ───────────────────────────────────────────────────────

  describe('Gateway & builder routes', () => {
    it('GET /api/gateway/info requires admin', async () => {
      const res = await request(ctx.server, 'GET', '/api/gateway/info');
      expect(res.status).toBe(403);
    });

    it('GET /api/gateway/status', async () => {
      const res = await request(ctx.server, 'GET', '/api/gateway/status', undefined, GW_AUTH);
      expect(res.status).toBe(200);
    });

    it('GET /api/gateway/team', async () => {
      const res = await request(ctx.server, 'GET', '/api/gateway/team', undefined, GW_AUTH);
      expect(res.status).toBe(200);
    });

    it('GET /api/gateway/projects', async () => {
      const res = await request(ctx.server, 'GET', '/api/gateway/projects', undefined, GW_AUTH);
      expect(res.status).toBe(200);
    });

    it('POST /api/gateway/auth', async () => {
      const res = await request(ctx.server, 'POST', '/api/gateway/auth', {
        agentId: 'ext-1', orgId: 'default', secret: 'gw-secret',
      });
      expect(res.status).toBe(200);
    });

    it('POST /api/gateway/register', async () => {
      const res = await request(ctx.server, 'POST', '/api/gateway/register', {
        agentId: 'ext-1', agentName: 'External', orgId: 'default',
      });
      expect(res.status).toBe(201);
    });

    it('POST /api/gateway/message', async () => {
      const res = await request(ctx.server, 'POST', '/api/gateway/message', {
        type: 'heartbeat', content: 'ping',
      }, GW_AUTH);
      expect(res.status).toBe(200);
    });

    it('GET /api/gateway/requirements', async () => {
      const res = await request(ctx.server, 'GET', '/api/gateway/requirements', undefined, GW_AUTH);
      expect(res.status).toBe(200);
    });

    it('GET /api/gateway/deliverables', async () => {
      const res = await request(ctx.server, 'GET', '/api/gateway/deliverables', undefined, GW_AUTH);
      expect(res.status).toBe(200);
    });

    it('GET /api/builder/artifacts', async () => {
      const res = await request(ctx.server, 'GET', '/api/builder/artifacts');
      expect(res.status).toBe(200);
    });

    it('GET /api/builder/artifacts/installed', async () => {
      const res = await request(ctx.server, 'GET', '/api/builder/artifacts/installed');
      expect(res.status).toBe(200);
    });
  });

  // ── Skills, Templates, Workflows ──────────────────────────────────────────

  describe('Skills, templates, and workflows', () => {
    it('GET /api/skills', async () => {
      const res = await request(ctx.server, 'GET', '/api/skills');
      expect(res.status).toBe(200);
    });

    it('GET /api/skills/builtin', async () => {
      const res = await request(ctx.server, 'GET', '/api/skills/builtin');
      expect(res.status).toBe(200);
    });

    it('GET /api/skills/registry', async () => {
      const res = await request(ctx.server, 'GET', '/api/skills/registry');
      expect(res.status).toBe(200);
    });

    it('GET /api/templates', async () => {
      const res = await request(ctx.server, 'GET', '/api/templates');
      expect(res.status).toBe(200);
    });

    it('GET /api/templates/teams', async () => {
      const res = await request(ctx.server, 'GET', '/api/templates/teams');
      expect(res.status).toBe(200);
    });

    it('GET /api/team-templates', async () => {
      const res = await request(ctx.server, 'GET', '/api/team-templates');
      expect(res.status).toBe(200);
    });

    it('GET /api/workflows (removed legacy route)', async () => {
      const res = await request(ctx.server, 'GET', '/api/workflows');
      expect(res.status).toBe(404);
    });

    it('GET /api/governance/policy', async () => {
      const res = await request(ctx.server, 'GET', '/api/governance/policy');
      expect(res.status).toBe(200);
    });

    it('GET /api/teams/:id/workflows', async () => {
      const res = await request(ctx.server, 'GET', `/api/teams/${TEAM_1}/workflows`);
      expect(res.status).toBe(200);
    });
  });

  // ── Files, Keys, External agents ──────────────────────────────────────────

  describe('Files, keys, and external agents', () => {
    it('POST /api/files/check missing paths', async () => {
      const res = await request(ctx.server, 'POST', '/api/files/check', {});
      expect(res.status).toBe(400);
    });

    it('POST /api/files/check with paths', async () => {
      const res = await request(ctx.server, 'POST', '/api/files/check', { paths: ['/tmp'] });
      expect(res.status).toBe(200);
    });

    it('GET /api/keys', async () => {
      const res = await request(ctx.server, 'GET', '/api/keys');
      expect(res.status).toBe(200);
    });

    it('GET /api/external-agents', async () => {
      const res = await request(ctx.server, 'GET', '/api/external-agents');
      expect(res.status).toBe(200);
    });

    it('GET /api/reports', async () => {
      const res = await request(ctx.server, 'GET', '/api/reports');
      expect(res.status).toBe(200);
    });

    it('GET /api/reviews', async () => {
      const res = await request(ctx.server, 'GET', '/api/reviews');
      expect(res.status).toBe(200);
    });
  });

  // ── Extended route coverage ─────────────────────────────────────────────────

  describe('Extended route coverage', () => {
    let taskId: string;

    beforeEach(() => {
      const task = ctx.taskService.createTask({
        orgId: 'default',
        title: 'Extended Task',
        description: 'Work',
        assignedAgentId: AGENT_A,
        reviewerId: REVIEWER,
      } as never);
      taskId = task.id;
    });

    describe('Group chats', () => {
      it('GET /api/group-chats', async () => {
        const res = await request(ctx.server, 'GET', '/api/group-chats');
        expect(res.status).toBe(200);
        expect(Array.isArray(res.json.chats)).toBe(true);
      });

      it('POST /api/group-chats requires an agent owner', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats', {
          name: 'Dev Chat', creatorId: 'anonymous', creatorName: 'Anon', memberIds: [AGENT_A], ownerId: AGENT_A,
        });
        expect(res.status).toBe(201);
      });

      it('POST /api/group-chats missing name', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats', { creatorId: 'x' });
        expect(res.status).toBe(400);
      });

      it('POST /api/group-chats rejects a missing owner', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats', {
          name: 'Ownerless Chat', creatorId: 'anonymous', creatorName: 'Anon', memberIds: [AGENT_A],
        });
        expect(res.status).toBe(400);
        expect(res.json.error).toContain('ownerId is required');
      });

      it('POST /api/group-chats rejects a non-agent owner', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats', {
          name: 'Wrong Owner Chat', creatorId: 'anonymous', creatorName: 'Anon',
          memberIds: [AGENT_A], ownerId: 'anonymous',
        });
        expect(res.status).toBe(400);
        expect(res.json.error).toContain('agent member');
      });

      it('GET /api/group-chats/:id', async () => {
        const res = await request(ctx.server, 'GET', '/api/group-chats/gc-1');
        expect(res.status).toBe(200);
      });

      it('PATCH /api/group-chats/:id', async () => {
        const res = await request(ctx.server, 'PATCH', '/api/group-chats/gc-1', { name: 'Renamed' });
        expect(res.status).toBe(200);
      });

      it('DELETE /api/group-chats/:id', async () => {
        const res = await request(ctx.server, 'DELETE', '/api/group-chats/gc-1');
        expect(res.status).toBe(200);
      });

      it('POST /api/group-chats/:id/members 非闭集 memberType ⇒ 400（不是 500，也不是假 200）', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats/gc-1/members', {
          memberId: AGENT_A, memberType: 'robot',
        });
        expect(res.status).toBe(400);
        expect(String(res.json['error'])).toMatch(/memberType/);
        // 不得落库：400 之后 repo 不能被调用
        expect(ctx.storage.groupChatRepo.addMember).not.toHaveBeenCalled();
      });

      it('POST /api/group-chats/:id/members 缺 memberId ⇒ 400', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats/gc-1/members', { memberType: 'agent' });
        expect(res.status).toBe(400);
        expect(String(res.json['error'])).toMatch(/memberId/);
        expect(ctx.storage.groupChatRepo.addMember).not.toHaveBeenCalled();
      });

      it('POST /api/group-chats/:id/members 合法请求仍 200 并落库', async () => {
        const res = await request(ctx.server, 'POST', '/api/group-chats/gc-1/members', {
          memberId: AGENT_B, memberType: 'agent',
        });
        expect(res.status).toBe(200);
        expect(ctx.storage.groupChatRepo.addMember).toHaveBeenCalledTimes(1);
      });
    });

    describe('Teams extended', () => {
      it('PATCH /api/teams/:id', async () => {
        const res = await request(ctx.server, 'PATCH', `/api/teams/${TEAM_1}`, { name: 'Updated Team' });
        expect(res.status).toBe(200);
      });

      it('DELETE /api/teams/:id', async () => {
        const res = await request(ctx.server, 'DELETE', `/api/teams/${TEAM_1}`);
        // 删除异步化：请求路径只记任务 → 202 受理（文件清理在后台）
        expect(res.status).toBe(202);
        expect(res.json['deleted']).toBe(true);
      });

      it('POST /api/teams/:id/members', async () => {
        const res = await request(ctx.server, 'POST', `/api/teams/${TEAM_1}/members`, {
          memberId: AGENT_B, memberType: 'agent',
        });
        expect(res.status).toBe(200);
      });

      it('DELETE /api/teams/:id/members/:memberId', async () => {
        const res = await request(ctx.server, 'DELETE', `/api/teams/${TEAM_1}/members/${AGENT_B}`);
        expect(res.status).toBe(200);
      });

      it('POST /api/teams/:id/stop', async () => {
        const res = await request(ctx.server, 'POST', `/api/teams/${TEAM_1}/stop`);
        expect([200, 404]).toContain(res.status);
      });

      it('GET /api/teams/:id/files', async () => {
        const res = await request(ctx.server, 'GET', `/api/teams/${TEAM_1}/files`);
        expect([200, 404]).toContain(res.status);
      });
    });

    describe('Task lifecycle', () => {
      it('POST /api/tasks/:id/reject', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/reject`, { reason: 'No' });
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/cancel', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/cancel`, { cascade: false });
        expect([200, 400]).toContain(res.status);
      });

      it('GET /api/tasks/:id/dependents', async () => {
        const res = await request(ctx.server, 'GET', `/api/tasks/${taskId}/dependents`);
        expect(res.status).toBe(200);
      });

      it('DELETE /api/tasks/:id blocked', async () => {
        const res = await request(ctx.server, 'DELETE', `/api/tasks/${taskId}`);
        expect(res.status).toBe(400);
      });

      it('POST /api/tasks/:id/subtasks', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/subtasks`, { title: 'Sub 1' });
        expect(res.status).toBe(201);
      });

      it('POST /api/tasks/:id/pause', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/pause`);
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/resume', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/resume`);
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/retry', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/retry`);
        expect([200, 202, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/run wrong status', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/run`);
        expect(res.status).toBe(400);
      });
    });

    describe('Requirements extended', () => {
      it('POST /api/requirements/:id/status', async () => {
        const res = await request(ctx.server, 'POST', `/api/requirements/${REQ_1}/status`, { status: 'review' });
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/requirements/:id/approve', async () => {
        const res = await request(ctx.server, 'POST', `/api/requirements/${REQ_1}/approve`);
        expect(res.status).toBe(200);
      });

      it('POST /api/requirements/:id/reject', async () => {
        const res = await request(ctx.server, 'POST', `/api/requirements/${REQ_1}/reject`, { reason: 'Nope' });
        expect(res.status).toBe(200);
      });

      it('POST /api/requirements/:id/cancel', async () => {
        const res = await request(ctx.server, 'POST', `/api/requirements/${REQ_1}/cancel`);
        expect(res.status).toBe(200);
      });

      it('POST /api/requirements/:id/comments', async () => {
        const res = await request(ctx.server, 'POST', `/api/requirements/${REQ_1}/comments`, { content: 'Note' });
        expect([201, 400, 500]).toContain(res.status);
      });
    });

    describe('Sessions and channels', () => {
      it('GET /api/sessions/has-any', async () => {
        const res = await request(ctx.server, 'GET', '/api/sessions/has-any');
        expect(res.status).toBe(200);
      });

      it('GET /api/channels/:key/messages', async () => {
        const res = await request(ctx.server, 'GET', '/api/channels/group%3Ateam-1/messages');
        expect(res.status).toBe(200);
      });

      it('POST /api/channels/:key/messages', async () => {
        const res = await request(ctx.server, 'POST', '/api/channels/group%3Ateam-1/messages', {
          text: 'Hello', senderId: 'anonymous', senderName: 'Anon',
        });
        expect([200, 201, 400]).toContain(res.status);
      });
    });

    describe('Agent extended', () => {
      it('GET /api/agents/:id/role-status', async () => {
        const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/role-status`);
        expect(res.status).toBe(200);
      });

      it('GET /api/agents/:id/role-diff', async () => {
        const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/role-diff?file=ROLE.md`);
        expect(res.status).toBe(200);
      });

      it('POST /api/agents/:id/role-sync', async () => {
        const res = await request(ctx.server, 'POST', `/api/agents/${AGENT_A}/role-sync`, { files: ['ROLE.md'] });
        expect(res.status).toBe(200);
      });

      it('PUT /api/agents/:id/system-prompt', async () => {
        const res = await request(ctx.server, 'PUT', `/api/agents/${AGENT_A}/system-prompt`, { systemPrompt: 'Be helpful' });
        expect(res.status).toBe(200);
      });

      it('PUT /api/agents/:id/memory/longterm is SEALED (T9 6a: knowledge.md is a derived export)', async () => {
        const res = await request(ctx.server, 'PUT', `/api/agents/${AGENT_A}/memory/longterm`, { key: 'fact', content: 'x' });
        expect(res.status).toBe(410);
      });

      it('DELETE /api/agents/:id/skills/:skill', async () => {
        const res = await request(ctx.server, 'DELETE', `/api/agents/${AGENT_A}/skills/coding`);
        expect(res.status).toBe(200);
      });

      it('GET /api/agents/:id/recent-activities', async () => {
        const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/recent-activities`);
        expect(res.status).toBe(200);
      });
    });

    describe('Settings POST routes', () => {
      it('POST /api/settings/llm', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/llm', { defaultProvider: 'openai' });
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/llm missing fields', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/llm', {});
        expect(res.status).toBe(400);
      });

      it('POST /api/settings/agent', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/agent', { maxConcurrentTasks: 3 });
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/agent {concurrent} → GET 读回一致（并发配置往返，问题3 验收#1）', async () => {
        const post = await request(ctx.server, 'POST', '/api/settings/agent', {
          concurrent: { enabled: true, maxWorkers: 6, conflictPolicy: 'report' },
        });
        expect(post.status).toBe(200);

        const get = await request(ctx.server, 'GET', '/api/settings/agent');
        expect(get.status).toBe(200);
        // 写进去什么，读出来就是什么（maxWorkers / enabled / conflictPolicy 三字段往返一致）
        expect(get.json.concurrent).toEqual({ enabled: true, maxWorkers: 6, conflictPolicy: 'report' });
      });

      it('POST /api/settings/agent {maxPendingTasksPerAgent} → GET 读回一致（任务上限往返，问题2 验收#2）', async () => {
        const post = await request(ctx.server, 'POST', '/api/settings/agent', {
          maxPendingTasksPerAgent: 7,
        });
        expect(post.status).toBe(200);
        expect(post.json.maxPendingTasksPerAgent).toBe(7);

        const get = await request(ctx.server, 'GET', '/api/settings/agent');
        expect(get.status).toBe(200);
        expect(get.json.maxPendingTasksPerAgent).toBe(7);
      });

      it('GET /api/settings/agent 未配置任务上限时回显治理策略值（与实际生效口径一致）', async () => {
        delete (ctx.agentManager as unknown as { maxPendingTasksPerAgent?: number }).maxPendingTasksPerAgent;
        const get = await request(ctx.server, 'GET', '/api/settings/agent');
        expect(get.status).toBe(200);
        // 未配置 per-agent 上限 → 回显治理策略值（不落 0/null）。
        expect(get.json.maxPendingTasksPerAgent)
          .toBe(ctx.taskService.getGovernancePolicy().maxPendingTasksPerAgent);
      });

      it('GET/POST /api/settings/agent 把 Infinity 回显为 0（0 = 不限），绝不回 null', async () => {
        // JSON 不能表达 Infinity：直接回 am.maxToolIterations 会序列化成 null，
        // 前端 typeof 'number' 判不过 → 静默显示回默认 200（2026-12-29 实测）。
        ctx.agentManager.maxToolIterations = Infinity as never;
        const get = await request(ctx.server, 'GET', '/api/settings/agent');
        expect(get.status).toBe(200);
        expect(get.json.maxToolIterations).toBe(0);

        const post = await request(ctx.server, 'POST', '/api/settings/agent', { maxToolIterations: 0 });
        expect(post.status).toBe(200);
        expect(post.json.maxToolIterations).toBe(0); // 不是 null
      });

      it('POST /api/settings/network', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/network', { proxy: '', proxyEnabled: false });
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/browser', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/browser', { headless: true });
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/search', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/search', { provider: 'serper' });
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/env-models', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/env-models', { models: {} });
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/settings/export', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/export', {});
        expect(res.status).toBe(200);
      });

      it('GET /api/settings/llm/models', async () => {
        const res = await request(ctx.server, 'GET', '/api/settings/llm/models');
        expect(res.status).toBe(200);
      });

      it('GET /api/models/routing-candidates', async () => {
        const res = await request(ctx.server, 'GET', '/api/models/routing-candidates');
        expect([200, 401, 500]).toContain(res.status);
      });

      it('GET /api/settings/llm/routing', async () => {
        const res = await request(ctx.server, 'GET', '/api/settings/llm/routing');
        expect(res.status).toBe(200);
      });

      it('GET /api/settings/oauth/providers', async () => {
        const res = await request(ctx.server, 'GET', '/api/settings/oauth/providers');
        expect(res.status).toBe(200);
      });

      it('GET /api/settings/oauth/profiles', async () => {
        const res = await request(ctx.server, 'GET', '/api/settings/oauth/profiles');
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/integrations/feishu', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/integrations/feishu', {
          appId: 'cli_test', appSecret: 'secret',
        });
        expect([200, 400, 500]).toContain(res.status);
      });
    });

    describe('Users, keys, and reviews', () => {
      it('POST /api/users creates user', async () => {
        const res = await request(ctx.server, 'POST', '/api/users', {
          name: 'New User', email: 'new@test.com', role: 'member',
        });
        expect([201, 200]).toContain(res.status);
      });

      it('POST /api/keys', async () => {
        const res = await request(ctx.server, 'POST', '/api/keys', { name: 'My Key' });
        expect(res.status).toBe(201);
      });

      it('POST /api/reviews', async () => {
        const res = await request(ctx.server, 'POST', '/api/reviews', {
          taskId: taskId, reviewerId: REVIEWER, verdict: 'approved', comments: 'LGTM',
        });
        expect([201, 400, 500]).toContain(res.status);
      });

      it('POST /api/plan', async () => {
        const res = await request(ctx.server, 'POST', '/api/plan', { plan: 'pro' });
        expect([200, 400]).toContain(res.status);
      });
    });

    describe('License and audit extended', () => {
      it('POST /api/license/import missing fileContent', async () => {
        const res = await request(ctx.server, 'POST', '/api/license/import', {});
        expect(res.status).toBe(400);
      });

      it('POST /api/license/deactivate', async () => {
        const res = await request(ctx.server, 'POST', '/api/license/deactivate');
        expect(res.status).toBe(200);
      });

      it('GET /api/audit/tokens', async () => {
        const res = await request(ctx.server, 'GET', '/api/audit/tokens');
        expect(res.status).toBe(200);
      });
    });

    describe('Builder, skills, templates', () => {
      it('POST /api/builder/artifacts/save validation', async () => {
        const res = await request(ctx.server, 'POST', '/api/builder/artifacts/save', {});
        expect(res.status).toBe(400);
      });

      it('POST /api/skills/install missing name', async () => {
        const res = await request(ctx.server, 'POST', '/api/skills/install', {});
        expect(res.status).toBe(400);
      });

      it('GET /api/skills/registry', async () => {
        const res = await request(ctx.server, 'GET', '/api/skills/registry');
        expect(res.status).toBe(200);
      });

      it('POST /api/templates/instantiate validation', async () => {
        const res = await request(ctx.server, 'POST', '/api/templates/instantiate', { name: 'X' });
        expect(res.status).toBe(400);
      });

      it('GET /api/templates/teams', async () => {
        const res = await request(ctx.server, 'GET', '/api/templates/teams');
        expect(res.status).toBe(200);
      });

      it('POST /api/team-templates validation', async () => {
        const res = await request(ctx.server, 'POST', '/api/team-templates', {});
        expect(res.status).toBe(400);
      });
    });

    describe('Workflows and governance', () => {
      it('PUT /api/governance/policy', async () => {
        const res = await request(ctx.server, 'PUT', '/api/governance/policy', {
          enabled: true, defaultTier: 'auto', maxPendingTasksPerAgent: 10,
        });
        expect(res.status).toBe(200);
      });

      // T5：这条路由曾经落在 ROLE_RULES 的默认桶（member）——任何登录成员都能把
      // `requireApprovalForPriority` 清空，等于自己关掉审批闸。断言路由→角色的映射本身，
      // 而不是靠「设一个 member 会话再发请求」——后者只能测到 302/401 的边角。
      it('治理策略的写操作归类为 admin（owner 亦可），读仍对 member 开放', () => {
        expect(requiredApiRole('/api/governance/policy', 'PUT')).toBe('admin');
        expect(requiredApiRole('/api/governance/policy', 'PATCH')).toBe('admin');
        expect(requiredApiRole('/api/governance/policy', 'GET')).toBe('member');
        expect(roleSatisfies('admin', requiredApiRole('/api/governance/policy', 'PUT'))).toBe(true);
        expect(roleSatisfies('owner', requiredApiRole('/api/governance/policy', 'PUT'))).toBe(true);
        expect(roleSatisfies('member', requiredApiRole('/api/governance/policy', 'PUT'))).toBe(false);
      });

      it('POST /api/reports/generate', async () => {
        const res = await request(ctx.server, 'POST', '/api/reports/generate', {
          type: 'daily', orgId: 'default',
        });
        expect([200, 201, 400]).toContain(res.status);
      });
    });

    describe('Misc routes', () => {
      it('POST /api/message', async () => {
        const res = await request(ctx.server, 'POST', '/api/message', {
          agentId: AGENT_A, text: 'Hello',
        });
        expect([200, 400, 500]).toContain(res.status);
      });

      it('GET /api/unread', async () => {
        const res = await request(ctx.server, 'GET', '/api/unread');
        expect(res.status).toBe(200);
      });

      it('GET /api/messages/search short query', async () => {
        const res = await request(ctx.server, 'GET', '/api/messages/search?q=a');
        expect(res.status).toBe(400);
      });

      it('POST /api/external-agents/register', async () => {
        const res = await request(ctx.server, 'POST', '/api/external-agents/register', {
          externalAgentId: 'ext-2', agentName: 'External Two',
        });
        expect(res.status).toBe(201);
      });

      it('GET /api/files/preview missing path', async () => {
        const res = await request(ctx.server, 'GET', '/api/files/preview');
        expect(res.status).toBe(400);
      });

      it('POST /api/files/reveal missing path', async () => {
        const res = await request(ctx.server, 'POST', '/api/files/reveal', {});
        expect(res.status).toBe(400);
      });

      it('GET /api/gateway/manual unauthorized', async () => {
        const res = await request(ctx.server, 'GET', '/api/gateway/manual');
        expect(res.status).toBe(401);
      });

      it('POST /api/auth/change-password wrong fields', async () => {
        const res = await request(ctx.server, 'POST', '/api/auth/change-password', { oldPassword: 'a' });
        expect(res.status).toBe(400);
      });
    });

    describe('Hub, gateway sync, and builder deep routes', () => {
      it('POST /api/hub/publish missing token', async () => {
        const res = await request(ctx.server, 'POST', '/api/hub/publish', { payload: { title: 'X' } });
        expect(res.status).toBe(401);
      });

      it('POST /api/hub/publish with token', async () => {
        mockFetch.mockResolvedValueOnce({
          status: 201,
          json: async () => ({ id: 'item-1' }),
          headers: { get: () => null },
        });
        const res = await request(ctx.server, 'POST', '/api/hub/publish', {
          hubToken: 'hub-tok', payload: { title: 'Item', type: 'skill' },
        });
        expect([201, 200, 502]).toContain(res.status);
      });

      it('GET /api/hub/items proxy', async () => {
        mockFetch.mockResolvedValueOnce({
          status: 200,
          json: async () => ({ items: [] }),
          headers: { get: () => null },
        });
        const res = await request(ctx.server, 'GET', '/api/hub/items', undefined, { authorization: 'Bearer hub-tok' });
        expect([200, 502]).toContain(res.status);
      });

      it('POST /api/gateway/sync', async () => {
        const res = await request(ctx.server, 'POST', '/api/gateway/sync', { inbox: [] }, GW_AUTH);
        expect([200, 500]).toContain(res.status);
      });

      it('POST /api/gateway/tasks/:id/accept', async () => {
        const res = await request(ctx.server, 'POST', `/api/gateway/tasks/${taskId}/accept`, {}, GW_AUTH);
        expect([200, 400, 404]).toContain(res.status);
      });

      it('POST /api/gateway/tasks/:id/progress', async () => {
        const res = await request(ctx.server, 'POST', `/api/gateway/tasks/${taskId}/progress`, { progress: 50 }, GW_AUTH);
        expect([200, 404]).toContain(res.status);
      });

      it('POST /api/gateway/tasks/:id/complete', async () => {
        const res = await request(ctx.server, 'POST', `/api/gateway/tasks/${taskId}/complete`, {}, GW_AUTH);
        expect([200, 400, 404, 500]).toContain(res.status);
      });

      it('POST /api/gateway/tasks/:id/fail', async () => {
        const res = await request(ctx.server, 'POST', `/api/gateway/tasks/${taskId}/fail`, {}, GW_AUTH);
        expect([200, 400, 404, 500]).toContain(res.status);
      });

      it('POST /api/gateway/tasks/:id/delegate', async () => {
        const res = await request(ctx.server, 'POST', `/api/gateway/tasks/${taskId}/delegate`, {}, GW_AUTH);
        expect(res.status).toBe(400);
      });

      it('POST /api/gateway/tasks/:id/subtasks', async () => {
        const res = await request(ctx.server, 'POST', `/api/gateway/tasks/${taskId}/subtasks`, { title: 'Sub' }, GW_AUTH);
        expect([201, 404]).toContain(res.status);
      });

      it('POST /api/builder/artifacts/save agent', async () => {
        const res = await request(ctx.server, 'POST', '/api/builder/artifacts/save', {
          mode: 'agent',
          artifact: {
            name: 'test-agent',
            description: 'Test',
            files: { 'ROLE.md': '# Role\n' },
          },
        });
        expect([201, 500]).toContain(res.status);
      });

      it('POST /api/builder/artifacts/save team', async () => {
        const res = await request(ctx.server, 'POST', '/api/builder/artifacts/save', {
          mode: 'team',
          artifact: {
            name: 'test-team',
            description: 'Team',
            announcement: 'Hello',
            norms: 'Be nice',
            team: { members: [{ name: 'Worker', roleContent: '# Worker' }] },
          },
        });
        expect([201, 500]).toContain(res.status);
      });

      it('POST /api/builder/artifacts/import', async () => {
        const res = await request(ctx.server, 'POST', '/api/builder/artifacts/import', {
          type: 'agent', name: 'imported', files: { 'ROLE.md': '# Imported' },
        });
        expect([201, 400, 500]).toContain(res.status);
      });

      it('GET /api/builder/artifacts/agent/test-agent', async () => {
        await request(ctx.server, 'POST', '/api/builder/artifacts/save', {
          mode: 'agent',
          artifact: { name: 'test-agent', files: { 'ROLE.md': '# R' } },
        });
        const res = await request(ctx.server, 'GET', '/api/builder/artifacts/agent/test-agent');
        expect([200, 404, 500]).toContain(res.status);
      });
    });

    describe('Task scheduling and archive routes', () => {
      it('PUT /api/tasks/:id/schedule', async () => {
        const res = await request(ctx.server, 'PUT', `/api/tasks/${taskId}/schedule`, {
          cron: '0 9 * * *', timezone: 'UTC',
        });
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/schedule/pause', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/schedule/pause`);
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/schedule/resume', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/schedule/resume`);
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/archive', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/archive`);
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/accept', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/accept`);
        expect([200, 400]).toContain(res.status);
      });

      it('POST /api/tasks/:id/revision', async () => {
        const res = await request(ctx.server, 'POST', `/api/tasks/${taskId}/revision`, { feedback: 'Fix it' });
        expect([200, 400]).toContain(res.status);
      });
    });

    describe('Settings deep routes', () => {
      it('POST /api/settings/hub-token', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/hub-token', { token: 'stored-hub-token' });
        expect(res.status).toBe(200);
      });

      it('GET /api/settings/remote/enable', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/remote/enable', { host: '127.0.0.1', port: 8057 });
        expect([200, 400, 503]).toContain(res.status);
      });

      it('POST /api/settings/remote/disable', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/remote/disable');
        expect([200, 503]).toContain(res.status);
      });

      it('POST /api/models/catalog/refresh', async () => {
        const res = await request(ctx.server, 'POST', '/api/models/catalog/refresh');
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/llm/providers', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/llm/providers', {
          name: 'custom', apiKey: 'key', baseUrl: 'https://api.example.com',
        });
        expect([200, 201, 400]).toContain(res.status);
      });

      it('GET /api/settings/oauth/status', async () => {
        const res = await request(ctx.server, 'GET', '/api/settings/oauth/status');
        expect(res.status).toBe(200);
      });

      it('POST /api/settings/oauth/login missing provider', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/oauth/login', {});
        expect([400, 503]).toContain(res.status);
      });

      it('POST /api/settings/import', async () => {
        const res = await request(ctx.server, 'POST', '/api/settings/import', {
          config: { network: { proxy: '' } },
        });
        expect([200, 400]).toContain(res.status);
      });

      it('DELETE /api/settings/integrations/feishu', async () => {
        const res = await request(ctx.server, 'DELETE', '/api/settings/integrations/feishu');
        expect([200, 404]).toContain(res.status);
      });

      it('GET /api/settings/browser/check', async () => {
        const res = await request(ctx.server, 'GET', '/api/settings/browser/check');
        expect([200, 404]).toContain(res.status);
      });

      it('GET /api/models/suggested-assignments', async () => {
        const res = await request(ctx.server, 'GET', '/api/models/suggested-assignments');
        expect(res.status).toBe(200);
      });
    });

    describe('Workflows, templates, and team-templates', () => {
      it('GET /api/team-templates/:id', async () => {
        const res = await request(ctx.server, 'GET', '/api/team-templates/default');
        expect([200, 404]).toContain(res.status);
      });

      it('GET /api/templates/:id', async () => {
        const res = await request(ctx.server, 'GET', '/api/templates/developer');
        expect([200, 404]).toContain(res.status);
      });

      it('POST /api/templates/instantiate', async () => {
        const res = await request(ctx.server, 'POST', '/api/templates/instantiate', {
          templateId: 'developer', name: 'New From Template',
        });
        expect([201, 400, 404]).toContain(res.status);
      });
    });

    describe('Auth and avatar routes', () => {
      it('POST /api/auth/setup validation', async () => {
        const res = await request(ctx.server, 'POST', '/api/auth/setup', { email: 'a@b.com' });
        expect(res.status).toBe(400);
      });

      it('POST /api/avatars/upload invalid image', async () => {
        const res = await request(ctx.server, 'POST', '/api/avatars/upload', { image: 'not-a-data-url' });
        expect(res.status).toBe(400);
      });

      it('POST /api/avatars/upload valid image', async () => {
        const res = await request(ctx.server, 'POST', '/api/avatars/upload', {
          image: 'data:image/png;base64,iVBORw0KGgo=',
        });
        expect(res.status).toBe(200);
      });

      it('GET /api/avatars/missing', async () => {
        const res = await request(ctx.server, 'GET', '/api/avatars/nonexistent.png');
        expect(res.status).toBe(404);
      });
    });
  });

  // ── 404 ───────────────────────────────────────────────────────────────────

  describe('Not found', () => {
    it('returns 404 for unknown API path', async () => {
      const res = await request(ctx.server, 'GET', '/api/unknown-endpoint-xyz');
      expect(res.status).toBe(404);
    });
  });

  // ── Auth enabled ──────────────────────────────────────────────────────────

  describe('Auth enabled', () => {
    beforeEach(() => {
      process.env['AUTH_ENABLED'] = 'true';
      ctx = createTestServer();
    });

    it('returns 401 for protected route without token', async () => {
      const res = await request(ctx.server, 'POST', '/api/agents', { name: 'X' });
      expect(res.status).toBe(401);
    });

    it('GET /api/auth/login with auth enabled still needs POST', async () => {
      const res = await request(ctx.server, 'GET', '/api/auth/login');
      expect(res.status).toBe(405);
    });
  });
});
