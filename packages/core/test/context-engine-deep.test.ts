import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import type { RoleTemplate } from '@markus/shared';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'deep-role',
  name: 'Deep Role',
  description: 'Deep coverage role',
  category: 'engineering',
  systemPrompt: 'You are a deep test agent.',
  defaultSkills: [],
  heartbeatChecklist: '',
  defaultPolicies: [],
  builtIn: false,
};

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-ctx-deep-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function makeEngine() {
  return new ContextEngine({ memorySearchTopK: 5 });
}

describe('ContextEngine identity and trust', () => {
  it('renders full identity section for manager with team context', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_mgr',
      agentName: 'Manager Bot',
      role: MOCK_ROLE,
      memory,
      identity: {
        self: { name: 'Manager Bot', agentRole: 'manager', skills: ['search', 'file_read_write'] },
        organization: { id: 'org_1', name: 'Acme Inc' },
        team: { id: 'team_1', name: 'Platform' },
        manager: undefined,
        colleagues: [
          { id: 'agt_w1', name: 'Worker One', role: 'worker', status: 'idle', skills: ['shell'] },
          { id: 'agt_w2', name: 'Worker Two', role: 'worker', status: 'busy' },
        ],
        humans: [
          { id: 'u1', name: 'Alice Owner', role: 'owner' },
          { id: 'u2', name: 'Bob Admin', role: 'admin' },
        ],
        otherTeams: [{
          id: 'team_2',
          name: 'Design',
          members: [{ id: 'agt_d1', name: 'Designer', role: 'worker' }],
        }],
        teamProjects: [{
          id: 'proj_1', name: 'Alpha', description: 'Main product', status: 'active',
        }],
      },
      availableSkills: [
        { name: 'search', description: 'Web search', category: 'research' },
        { name: 'shell', description: 'Run commands', category: 'dev' },
        { name: 'unused', description: 'Rare skill', category: 'misc' },
      ],
      currentQuery: 'search deployment logs',
    });

    expect(result.text).toContain('Team Manager of **Platform**');
    expect(result.text).toContain('Manager Responsibilities');
    expect(result.text).toContain('Worker One');
    expect(result.text).toContain('Alice Owner');
    expect(result.text).toContain('Design');
    expect(result.text).toContain('Alpha');
    expect(result.text).toContain('search');
  });

  it('includes USER.md from shared workspace', async () => {
    const shared = join(tempDir, 'shared');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'USER.md'), 'Owner prefers concise answers and uses vim.');

    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      agentWorkspace: { primaryWorkspace: join(tempDir, 'ws'), sharedWorkspace: shared },
    });

    expect(result.text).toContain('About the Owner');
    expect(result.text).toContain('vim');
  });

  it('renders all trust level guidance strings', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const levels = ['probation', 'standard', 'trusted', 'senior'] as const;

    for (const level of levels) {
      const result = await engine.buildSystemPrompt({
        agentId: 'agt_1',
        agentName: 'Agent',
        role: MOCK_ROLE,
        memory,
        trustLevel: { level, score: 50 },
      });
      expect(result.text).toContain(`**${level}**`);
    }
  });
});

describe('ContextEngine task board and mailbox', () => {
  it('partitions my vs team tasks by actionability (no closed-count noise)', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const assignedTasks = [];

    // 16 active + 2 closed of my own tasks: the active ones are expanded up to
    // the per-section limit, and the closed ones are NOT counted at all.
    for (let i = 0; i < 18; i++) {
      assignedTasks.push({
        id: `mine_${i}`,
        title: `My task ${i}`,
        description: `Desc ${i}`,
        status: i < 16 ? 'in_progress' : 'completed',
        priority: 'medium',
        assignedAgentId: 'agt_1',
      });
    }
    // 10 team tasks owned by a peer, all expanded (they are real signal) but
    // ranked so the actionable `review` ones come first.
    for (let i = 0; i < 10; i++) {
      assignedTasks.push({
        id: `other_${i}`,
        title: `Team task ${i}`,
        description: `Team desc ${i}`,
        status: i < 2 ? 'review' : 'in_progress',
        priority: 'high',
        assignedAgentId: 'agt_peer',
        assignedAgentName: 'Peer Agent',
      });
    }

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      assignedTasks,
    });

    expect(result.volatile).toContain('My Tasks');
    expect(result.volatile).toContain('Team Tasks');
    expect(result.volatile).toContain('Peer Agent');
    expect(result.volatile).toContain('more active tasks not shown');
    // Reverse guard: the byte-constant closed-task counters must be gone.
    expect(result.volatile).not.toContain('completed/closed tasks');
  });

  it('omits empty task board stub in converse; shows it for execute', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const chat = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      assignedTasks: [],
      scenario: 'chat',
    });
    expect(chat.text).not.toContain('No tasks on the board');
    expect(chat.text).not.toContain('## Task Board');

    const execute = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      assignedTasks: [],
      scenario: 'task_execution',
    });
    expect(execute.volatile).toContain('## Task Board');
    expect(execute.volatile).toContain('No tasks on the board');
  });

  it('lists all active team tasks but ranks actionable ones first', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    // 1 actionable (review) + 3 non-actionable (in_progress) tasks owned by a peer.
    const assignedTasks = [
      {
        id: 'team_review',
        title: 'Team review task',
        description: 'needs your review',
        status: 'review',
        priority: 'high',
        assignedAgentId: 'agt_peer',
        assignedAgentName: 'Peer Agent',
      },
      {
        id: 'team_p0', title: 'Team in-progress task 0', description: '',
        status: 'in_progress', priority: 'medium',
        assignedAgentId: 'agt_peer', assignedAgentName: 'Peer Agent',
      },
      {
        id: 'team_p1', title: 'Team in-progress task 1', description: '',
        status: 'in_progress', priority: 'medium',
        assignedAgentId: 'agt_peer', assignedAgentName: 'Peer Agent',
      },
      {
        id: 'team_p2', title: 'Team in-progress task 2', description: '',
        status: 'in_progress', priority: 'medium',
        assignedAgentId: 'agt_peer', assignedAgentName: 'Peer Agent',
      },
    ];

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      assignedTasks,
      scenario: 'chat',
    });

    // Information preservation: every ACTIVE team task stays listed — collapsing
    // them into a count bucket would hide real signal ("what is my team doing?")
    // from a manager.
    expect(result.volatile).toContain('Team review task');
    expect(result.volatile).toContain('Team in-progress task 0');
    expect(result.volatile).toContain('Team in-progress task 2');
    // Ranking: the actionable review task is surfaced BEFORE the in-progress ones.
    expect(result.volatile.indexOf('Team review task')).toBeLessThan(
      result.volatile.indexOf('Team in-progress task 0'),
    );
    // Reverse guard: the old closed-task counters must be gone.
    expect(result.volatile).not.toContain('other completed/closed tasks');
    expect(result.volatile).not.toContain('completed/closed tasks');
  });

  it('omits the Task Board for converse when assigned tasks are all closed', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    // assignedTasks is NON-empty, but every task is closed => nothing actionable.
    const assignedTasks = [
      { id: 'done_0', title: 'Closed task 0', description: '', status: 'completed', priority: 'low', assignedAgentId: 'agt_1' },
      { id: 'done_1', title: 'Closed task 1', description: '', status: 'cancelled', priority: 'low', assignedAgentId: 'agt_1' },
      { id: 'done_2', title: 'Closed task 2', description: '', status: 'archived', priority: 'low', assignedAgentId: 'agt_peer', assignedAgentName: 'Peer Agent' },
    ];

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      assignedTasks,
      scenario: 'chat',
    });

    expect(result.volatile ?? '').not.toContain('## Task Board');
  });

  it('injects an explicit empty Task Board for execute when assigned tasks are all closed', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const assignedTasks = [
      { id: 'done_0', title: 'Closed task 0', description: '', status: 'completed', priority: 'low', assignedAgentId: 'agt_1' },
      { id: 'done_1', title: 'Closed task 1', description: '', status: 'cancelled', priority: 'low', assignedAgentId: 'agt_1' },
    ];

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      assignedTasks,
      scenario: 'task_execution',
    });

    expect(result.volatile).toContain('## Task Board');
    expect(result.volatile).toContain('No tasks on the board.');
  });

  it('renders rich mailbox section with focus, queue, decisions, and merged content', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_1',
      agentName: 'Agent',
      role: MOCK_ROLE,
      memory,
      mailboxContext: {
        queueDepth: 3,
        currentFocus: { type: 'task_execution', label: 'Fix bug', elapsedMs: 12000, taskId: 'task_99' },
        topQueued: [
          { type: 'human_chat', priority: 0, summary: 'Need help now' },
          { type: 'a2a_message', priority: 2, summary: 'Status update' },
        ],
        recentDecisions: [{ type: 'preempt', reasoning: 'User message arrived during task' }],
        mergedContent: 'Prior thread about deployment failure',
      },
    });

    expect(result.volatile).toContain('Current focus');
    expect(result.volatile).toContain('task_99');
    expect(result.volatile).toContain('Message Processing Checklists');
    expect(result.volatile).toContain('Merged context');
    expect(result.volatile).toContain('deployment failure');
  });
});

describe('ContextEngine scenario sections', () => {
  const scenarios = [
    'chat',
    'task_execution',
    'heartbeat',
    'a2a',
    'group_chat',
    'comment_response',
    'review',
    'memory_consolidation',
    'deliberation',
    'requirement_action',
    'workflow_action',
  ] as const;

  for (const scenario of scenarios) {
    it(`includes guidance for ${scenario} scenario`, async () => {
      const memory = new MemoryStore(tempDir);
      const engine = makeEngine();
      const result = await engine.buildSystemPrompt({
        agentId: 'agt_1',
        agentName: 'Agent',
        role: MOCK_ROLE,
        memory,
        scenario,
        a2aWaitForReply: scenario === 'a2a',
        senderIdentity: scenario === 'a2a'
          ? { id: 'agt_peer', name: 'Peer', role: 'worker', isFirstConversation: true }
          : scenario === 'chat'
            ? { id: 'u1', name: 'Owner', role: 'owner' }
            : undefined,
      });
      // Scenario/mode content rides the volatile tail now, so measure the FULL
      // prompt the model sees — `text` alone is legitimately short for the
      // memory_consolidation profile.
      const full = `${result.text}\n${result.volatile ?? ''}`;
      expect(full.length).toBeGreaterThan(100);
      if (scenario === 'memory_consolidation') {
        expect(full).not.toContain('## Task & Requirement Workflow');
      }
      if (scenario === 'chat' && result.text.includes('Current Conversation')) {
        expect(result.text).toContain('organization owner');
      }
    });
  }
});

describe('ContextEngine prepareMessages compaction paths', () => {
  it('compacts old tool history when over budget with many tool rounds', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_1');

    for (let round = 0; round < 12; round++) {
      memory.appendMessage(session.id, { role: 'user', content: `Step ${round}` });
      memory.appendMessage(session.id, {
        role: 'assistant',
        content: 'Using tool',
        toolCalls: [{ id: `tc_${round}`, name: 'lookup', arguments: {} }],
      });
      memory.appendMessage(session.id, {
        role: 'tool',
        content: 'x'.repeat(12000),
        toolCallId: `tc_${round}`,
      });
    }

    const engine = makeEngine();
    const prepared = await engine.prepareMessages({
      systemPrompt: 'System.',
      sessionMessages: memory.getRecentMessages(session.id, 100),
      memory,
      sessionId: session.id,
      modelContextWindow: 3000,
      modelMaxOutput: 300,
    });

    const toolMsgs = prepared.messages.filter(m => m.role === 'tool');
    expect(toolMsgs.length).toBeGreaterThan(0);

    // ── T3 把这里的契约一分为二，两个半边都必须锁住 ──────────────────────
    //
    // 原来只有一句：“No pre-flight shrinking: the recorded result is delivered as-is。”
    // 那条不可变量针对的是**静默按预算比例切碎**的历史行为（不声不响地删掉 agent 的
    // 工作内存）。T3 并不恢复那个行为：它把**超出 keepRecent 窗口的陈旧结果**换成
    // 一条可见 stub（自带原始大小 + 如何取回），而**窗口内的工作集仍然一字不改地送达**。
    //
    // 所以断言分两半，而不是把 12000 放宽成任意值：
    //   (a) 最新一条工具结果必须 12000 字符原样送达（抗静默切碎的不变量仍成立）；
    //   (b) 最老一条必须是可见 stub，且**声明了原始大小**（不遮蔽损失）。
    const newest = toolMsgs[toolMsgs.length - 1]!;
    expect(String(newest.content).length).toBe(12000);

    const oldest = toolMsgs[0]!;
    const oldestText = String(oldest.content);
    expect(oldestText.startsWith('[tool result elided')).toBe(true);
    expect(oldestText).toContain('12,000 chars');
    // 身份不丢：消枝改的是 content，绝不是 toolCallId。
    expect((oldest as { toolCallId?: string }).toolCallId).toBe('tc_0');
  });

  it('summarizer failure falls back without throwing', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_1');
    for (let i = 0; i < 70; i++) {
      memory.appendMessage(session.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${i} with content.`,
      });
    }

    const engine = makeEngine();
    engine.setLLMSummarizer(vi.fn(async () => { throw new Error('summarizer down'); }));

    const prepared = await engine.prepareMessages({
      systemPrompt: 'System.',
      sessionMessages: memory.getRecentMessages(session.id, 100),
      memory,
      sessionId: session.id,
      modelContextWindow: 64000,
      modelMaxOutput: 4000,
    });

    expect(prepared.messages.length).toBeGreaterThan(1);
  });
});
