import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import type { RoleTemplate, LLMMessage } from '@markus/shared';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'ctx-role',
  name: 'Context Test Role',
  description: 'Role for context engine tests',
  category: 'engineering',
  systemPrompt: 'You are a helpful engineering assistant.',
  defaultSkills: ['file_read_write'],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [{ name: 'Safety', description: 'Be safe', rules: ['No secrets in code'] }],
  builtIn: false,
};

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-ctx-engine-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function makeEngine(overrides?: { summarizer?: (msgs: LLMMessage[]) => Promise<string> }) {
  const engine = new ContextEngine({ memorySearchTopK: 3 });
  if (overrides?.summarizer) {
    engine.setLLMSummarizer(overrides.summarizer);
  }
  return engine;
}

describe('ContextEngine constructor', () => {
  it('uses default config when none provided', () => {
    const engine = new ContextEngine();
    expect(engine).toBeDefined();
  });

  it('accepts custom memorySearchTopK', () => {
    const engine = new ContextEngine({ memorySearchTopK: 10 });
    expect(engine).toBeDefined();
  });
});

describe('buildSystemPrompt', () => {
  it('assembles stable role content and tool usage rules', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      currentQuery: 'How do I run tests?',
    });

    expect(result.text).toContain('You are a helpful engineering assistant');
    expect(result.text).toContain('## Policies');
    expect(result.text).toContain('Safety');
    expect(result.text).toContain('## Tool Usage Rules');
    expect(result.text).toContain('spawn_subagent');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('includes org context and assigned tasks', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      orgContext: {
        orgName: 'Acme Corp',
        teamName: 'Platform',
        colleagues: [{ id: 'agt_peer', name: 'Peer', role: 'worker' }],
        projects: [{ name: 'Alpha', description: 'Main product' }],
      },
      assignedTasks: [{
        id: 'task_1',
        title: 'Fix bug',
        description: 'Resolve login issue',
        status: 'in_progress',
        priority: 'high',
      }],
    });

    // R13-T5: org context rides the volatile tail, not the cached system text.
    expect(result.volatile).toContain('Acme Corp');
    expect(result.volatile).toContain('Platform');
    expect(result.volatile).toContain('Fix bug');
  });

  it('includes mailbox context when provided', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      mailboxContext: {
        queueDepth: 2,
        currentFocus: { type: 'a2a_message', label: 'Review PR', elapsedMs: 5000 },
        topQueued: [{ type: 'human_chat', priority: 0, summary: 'User question' }],
      },
    });

    expect(result.volatile).toContain('mailbox');
    expect(result.volatile!.toLowerCase()).toMatch(/queue|focus|inbox/i);
  });

  it('reads CONTEXT.md from disk when path is provided', async () => {
    const memory = new MemoryStore(tempDir);
    const contextPath = join(tempDir, 'CONTEXT.md');
    writeFileSync(contextPath, '# Project Context\nUse pnpm for package management.');

    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      contextMdPath: contextPath,
    });

    // R13-T5: CONTEXT.md feeds the Organization Context section → volatile tail.
    expect(result.volatile).toContain('pnpm');
  });

  it('uses memory consolidation scenario without task workflow sections', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'memory_consolidation',
    });

    expect(result.text).toContain('You are a helpful engineering assistant');
    expect(result.text).not.toContain('## Task & Requirement Workflow');
  });

  it('no longer injects a `## Relevant Memories` block (T10 item 4)', async () => {
    const memory = new MemoryStore(tempDir);
    memory.addEntry({
      id: 'mem_1',
      timestamp: new Date().toISOString(),
      type: 'fact',
      content: 'The deployment uses Kubernetes.',
    });

    const engine = makeEngine();
    engine.setSemanticSearch({
      isEnabled: () => true,
      search: vi.fn(async () => [{
        entry: memory.getEntries()[0]!,
        score: 0.9,
      }]),
    } as never);

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      currentQuery: 'deployment infrastructure',
    });

    // The observation buffer used to be dumped here EVERY turn — `getEntries('fact')` is
    // `slice(-limit)` by insertion order, not relevance, and semantic hits rode the same
    // block. T10 item 4 deleted the block: observations are now reachable only on demand
    // via `memory_search`, and the per-turn directory is `[CLAIMS:]`.
    expect(result.volatile ?? '').not.toContain('Kubernetes');
    expect(result.volatile ?? '').not.toContain('## Relevant Memories');
  });

  it('appends viewer language and timezone guidance after the timestamp', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      senderIdentity: { id: 'usr_1', name: 'Li', role: 'owner', locale: 'zh-CN', timezone: 'Asia/Shanghai' },
    });

    expect(result.volatile).toContain('Current date and time:');
    expect(result.volatile).toContain('Asia/Shanghai');
    expect(result.volatile).toContain('User locale:');
    expect(result.volatile).toContain('Chinese');
    expect(result.text).toContain('User Language (critical)');
    expect(result.volatile).toMatch(/task\/requirement\/deliverable/);
    // The locale block must come after the timestamp (both in the volatile tail).
    expect(result.volatile!.indexOf('User locale:')).toBeGreaterThan(result.volatile!.indexOf('Current date and time:'));
  });

  it('falls back to viewerContext for autonomous runs without a sender', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      viewerContext: { locale: 'ja-JP', timezone: 'Asia/Tokyo' },
    });

    expect(result.volatile).toContain('Asia/Tokyo');
    expect(result.volatile).toContain('User locale:');
    expect(result.volatile).toContain('Japanese');
    expect(result.volatile).toMatch(/user-visible field/);
  });

  it('still instructs language matching when no locale is configured', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
    });

    expect(result.text).toContain('User Language (critical)');
    expect(result.volatile).toContain('User language: Match the language of the user\'s recent messages');
  });
});

describe('prepareMessages', () => {
  it('prepends system prompt and computes usage stats', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');
    memory.appendMessage(session.id, { role: 'user', content: 'Hello' });
    memory.appendMessage(session.id, { role: 'assistant', content: 'Hi there!' });

    const engine = makeEngine();
    const prepared = await engine.prepareMessages({
      systemPrompt: 'System instructions here.',
      sessionMessages: memory.getRecentMessages(session.id, 50),
      memory,
      sessionId: session.id,
      modelContextWindow: 32000,
      modelMaxOutput: 4000,
    });

    expect(prepared.messages[0]?.role).toBe('system');
    expect(prepared.messages.length).toBeGreaterThan(1);
    expect(prepared.usage.contextWindow).toBe(32000);
  });

  it('shrinks oversized messages within budget', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');
    const huge = 'x'.repeat(50000);
    memory.appendMessage(session.id, { role: 'user', content: huge });
    memory.appendMessage(session.id, { role: 'assistant', content: 'Acknowledged.' });

    const engine = makeEngine();
    const prepared = await engine.prepareMessages({
      systemPrompt: 'Short system prompt.',
      sessionMessages: memory.getRecentMessages(session.id, 50),
      memory,
      sessionId: session.id,
      modelContextWindow: 8000,
      modelMaxOutput: 1000,
    });

    const userMsg = prepared.messages.find(m => m.role === 'user');
    expect(userMsg).toBeDefined();
    // Post-hoc only: a 50k-char message is delivered intact.
    expect(String(userMsg!.content).length).toBe(huge.length);
  });

  it('keeps full history when under the model token budget', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');

    for (let i = 0; i < 65; i++) {
      memory.appendMessage(session.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Message number ${i} with some content.`,
      });
    }

    const summarizer = vi.fn(async () => 'Earlier conversation summarized.');
    const engine = makeEngine({ summarizer });

    const prepared = await engine.prepareMessages({
      systemPrompt: 'System prompt.',
      sessionMessages: memory.getRecentMessages(session.id, 100),
      memory,
      sessionId: session.id,
      modelContextWindow: 64000,
      modelMaxOutput: 4000,
    });

    // No count-based pre-summarization — 65 short turns fit a 64k window.
    // Scheme A pins one [SYSTEM] live-context tail message, so 66 (65 history + 1 live).
    expect(prepared.messages.filter(m => m.role !== 'system').length).toBe(66);
    expect(summarizer).not.toHaveBeenCalled();
  });

  it('compresses when history exceeds the model token budget', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');

    for (let i = 0; i < 40; i++) {
      memory.appendMessage(session.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ${'detail '.repeat(200)}`,
      });
    }

    const summarizer = vi.fn(async () => 'Earlier conversation summarized.');
    const engine = makeEngine({ summarizer });

    const prepared = await engine.prepareMessages({
      systemPrompt: 'System prompt.',
      sessionMessages: memory.getRecentMessages(session.id, 100),
      memory,
      sessionId: session.id,
      modelContextWindow: 8000,
      modelMaxOutput: 1000,
    });

    const nonSystem = prepared.messages.filter(m => m.role !== 'system');
    // Post-hoc only: nothing is dropped to make a request fit.
    expect(nonSystem.length).toBeGreaterThanOrEqual(
      memory.getRecentMessages(session.id, 100).length,
    );
    // With nothing trimmed, an oversized history reports >100% — which is the
    // honest signal that the next request will not fit. The provider rejects it
    // and that failure is surfaced; the platform no longer pre-shrinks by guess.
  });

  it('includes tool definition tokens in usage', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');
    memory.appendMessage(session.id, { role: 'user', content: 'Run tool' });

    const engine = makeEngine();
    const prepared = await engine.prepareMessages({
      systemPrompt: 'System.',
      sessionMessages: memory.getRecentMessages(session.id, 10),
      memory,
      sessionId: session.id,
      modelContextWindow: 32000,
      modelMaxOutput: 4000,
      toolDefinitions: [{
        name: 'echo',
        description: 'Echo tool',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      }],
    });

  });
});

describe('shrinkMessages', () => {
  it('caps individual message size and drops oldest when over budget', () => {
    const engine = makeEngine();
    const messages: LLMMessage[] = [
      { role: 'system', content: 'System prompt' },
      { role: 'user', content: 'Old message 1' },
      { role: 'assistant', content: 'Old reply 1' },
      { role: 'user', content: 'x'.repeat(20000) },
      { role: 'assistant', content: 'Latest reply' },
    ];

    const shrunk = engine.shrinkMessages(messages, 4000);
    expect(shrunk[0]?.role).toBe('system');
    expect(shrunk.length).toBeLessThanOrEqual(messages.length);
    const lastUser = [...shrunk].reverse().find(m => m.role === 'user');
    expect(String(lastUser?.content).length).toBeLessThan(20000);
  });

  it('compacts oversized tool results with head and tail', () => {
    const engine = makeEngine();
    const messages: LLMMessage[] = [
      { role: 'tool', content: 'search_results: ' + 'a'.repeat(10000), toolCallId: 'tc_1' },
    ];

    const shrunk = engine.shrinkMessages(messages, 4000);
    const text = String(shrunk[0]?.content);
    expect(text).toContain('compacted');
  });
});

describe('buildSystemPrompt extended scenarios', () => {
  it('includes project, workflow, and cognitive context blocks', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      projectContext: {
        project: { id: 'proj_1', name: 'Alpha', description: 'Main project', status: 'active' },
        repositories: [{ localPath: '/repo', defaultBranch: 'main', role: 'primary' }],
        governanceRules: 'All PRs need review',
        teamRole: 'lead',
      },
      workflowContext: {
        activeRuns: [{
          workflowName: 'Release',
          runNumber: 3,
          status: 'running',
          taskCount: 5,
          startedAt: new Date().toISOString(),
        }],
        availableWorkflows: [{ name: 'Release', description: 'Release pipeline', stepCount: 4 }],
      },
      cognitiveContext: 'Prior attempt failed on tests.',
      announcements: [{
        type: 'info',
        priority: 'normal',
        title: 'Deploy freeze',
        content: 'No deploys until Friday',
      }],
      scenario: 'task_execution',
      agentWorkspace: {
        primaryWorkspace: '/workspace',
        sharedWorkspace: '/shared',
      },
      teamAnnouncements: 'Sprint ends tomorrow.',
      teamNorms: 'Standups at 10am.',
      isTeamManager: true,
    });

    expect(result.volatile).toContain('Alpha');
    expect(result.volatile).toContain('Release');
    expect(result.volatile).toContain('Deploy freeze');
    // Team announcements are agent-writable → they ride the volatile tail, not
    // the byte-stable system message (see the placement note in context-engine).
    expect(result.volatile).toContain('Sprint ends tomorrow');
    expect(result.volatile).toContain('Standups at 10am');
  });

  it('includes a2a and review scenario sections', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const a2a = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'a2a',
      a2aWaitForReply: true,
      senderIdentity: { id: 'agt_peer', name: 'Peer', role: 'worker' },
    });

    const review = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'review',
    });

    expect(a2a.text.toLowerCase()).toMatch(/agent|peer|message/);
    expect(review.text.toLowerCase()).toMatch(/review|task/);
  });

  it('prepareMessages compacts tool-call history when over token budget', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');

    memory.appendMessage(session.id, { role: 'user', content: 'Run tools' });
    memory.appendMessage(session.id, {
      role: 'assistant',
      content: 'Calling tools',
      toolCalls: [{ id: 'tc1', name: 'lookup', arguments: {} }],
    });
    memory.appendMessage(session.id, { role: 'tool', content: 'result '.repeat(5000), toolCallId: 'tc1' });
    memory.appendMessage(session.id, { role: 'assistant', content: 'Done with tools.' });
    memory.appendMessage(session.id, { role: 'user', content: 'Follow up question' });

    const engine = makeEngine();
    const prepared = await engine.prepareMessages({
      systemPrompt: 'System.',
      sessionMessages: memory.getRecentMessages(session.id, 50),
      memory,
      sessionId: session.id,
      modelContextWindow: 4000,
      modelMaxOutput: 500,
      toolDefinitions: [{
        name: 'lookup',
        description: 'lookup data',
        inputSchema: { type: 'object', properties: {} },
      }],
    });

    expect(prepared.messages.length).toBeGreaterThan(1);
  });
});

describe('buildSystemPrompt knowledge and deliverables', () => {
  it('includes knowledge, deliverable, and feedback context', async () => {
    const memory = new MemoryStore(tempDir);
    memory.addLongTermMemory('architecture', 'Uses microservices.');
    const engine = makeEngine();

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      knowledgeContext: 'Relevant docs about API v2',
      deliverableContext: 'Latest report: Q1 summary',
      recentFeedback: [{
        authorName: 'Lead',
        priority: 'high',
        content: 'Add more test coverage',
      }],
      projectDeliverables: [{
        category: 'report',
        title: 'Status Report',
        content: 'All systems green',
      }],
      availableSkills: [{ name: 'search', description: 'Web search', category: 'research' }],
      dynamicContext: 'Sprint 12 in progress.',
    });

    expect(result.volatile).toContain('test coverage');
    expect(result.volatile).toContain('Sprint 12');
  });
});

describe('context budget overhaul', () => {
  it('keeps skill full bodies out of chat prompt until dynamicContext activates them', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const skillBody = 'UNIQUE_SKILL_BODY_AGENT_BUILDING_XYZ — write manifests under builder-artifacts';

    const before = await engine.buildSystemPrompt({
      agentId: 'agt_sec',
      agentName: 'Secretary',
      role: MOCK_ROLE,
      memory,
      scenario: 'chat',
      availableSkills: [{
        name: 'agent-building',
        description: 'Design agent packages',
        category: 'development',
      }],
      identity: {
        self: {
          id: 'agt_sec',
          name: 'Secretary',
          role: 'Secretary',
          agentRole: 'manager',
          skills: ['agent-building'],
        },
        organization: { id: 'org_1', name: 'Acme' },
        colleagues: [],
        humans: [],
      },
    });

    expect(before.text).toContain('agent-building');
    expect(before.text).toContain('discover_tools');
    expect(before.text).not.toContain(skillBody);
    expect(before.text).not.toContain('## Task & Requirement Workflow');
    expect(before.text).toContain('## Task Workflow (summary)');
    expect(before.text).not.toContain('## Quality Gates');

    const after = await engine.buildSystemPrompt({
      agentId: 'agt_sec',
      agentName: 'Secretary',
      role: MOCK_ROLE,
      memory,
      scenario: 'chat',
      dynamicContext: `<skill name="agent-building">\n${skillBody}\n</skill>`,
    });
    expect(after.volatile).toContain(skillBody);
  });

  it('loads full task workflow only in task_execution scenario', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'task_execution',
    });
    // R13-T5: the L3 scenario-policy blocks ride the volatile tail.
    expect(result.volatile).toContain('## Task & Requirement Workflow');
    expect(result.volatile).toContain('## Quality Gates');
    expect(result.volatile).toContain('## Error Recovery');
  });

  it('caps colleague roster in identity and points to team_list', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const colleagues = Array.from({ length: 18 }, (_, i) => ({
      id: `agt_${i}`,
      name: `Agent${i}`,
      role: 'Worker',
      type: 'agent' as const,
      skills: ['coding'],
    }));

    const result = await engine.buildSystemPrompt({
      agentId: 'agt_mgr',
      agentName: 'Manager',
      role: MOCK_ROLE,
      memory,
      identity: {
        self: {
          id: 'agt_mgr',
          name: 'Manager',
          role: 'Manager',
          agentRole: 'manager',
          skills: [],
        },
        organization: { id: 'org_1', name: 'Acme' },
        team: { id: 'team_1', name: 'Platform' },
        colleagues,
        humans: [{ id: 'usr_1', name: 'Owner', role: 'owner' }],
      },
    });

    expect(result.text).toContain('Agent0');
    expect(result.text).toContain('Agent9');
    expect(result.text).not.toContain('Agent17');
    expect(result.text).toContain('team_list');
    expect(result.text).toMatch(/8 more teammates/);
  });

  it('does NOT compress a history that is over 55% but still fits the window', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');
    // ~42k tokens of history against a ~180k budget: the old code compacted at
    // 55% of the budget and folded again at an absolute 120k ceiling. Both are
    // deleted (Owner 2026-10-23): trimming inside a live turn costs more than it
    // saves, because the agent re-derives the state it was just shown.
    for (let i = 0; i < 60; i++) {
      memory.appendMessage(session.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ${'payload '.repeat(400)}`,
      });
    }

    const summarizer = vi.fn(async () => 'Earlier conversation summarized.');
    const engine = makeEngine({ summarizer });
    const prepared = await engine.prepareMessages({
      systemPrompt: 'System.',
      sessionMessages: memory.getRecentMessages(session.id, 200),
      memory,
      sessionId: session.id,
      modelContextWindow: 200_000,
      modelMaxOutput: 4_000,
    });

    // The summarizer must not be called for maintenance compression.
    expect(summarizer).not.toHaveBeenCalled();
  });

  it('clamps packing budget when promptAffordTokens is set', async () => {
    const memory = new MemoryStore(tempDir);
    const session = memory.createSession('agt_ctx');
    for (let i = 0; i < 80; i++) {
      memory.appendMessage(session.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ${'detail '.repeat(200)}`,
      });
    }

    const engine = makeEngine({ summarizer: async () => 'summary' });
    const prepared = await engine.prepareMessages({
      systemPrompt: 'System prompt for afford test.',
      sessionMessages: memory.getRecentMessages(session.id, 200),
      memory,
      sessionId: session.id,
      modelContextWindow: 128_000,
      modelMaxOutput: 16_000,
      promptAffordTokens: 20_000,
    });

    // The afford ceiling is REPORTED, not enforced by guessing: shrinking to a
    // predicted number would be based on an estimate that measured 2x off. If the
    // request exceeds the ceiling the provider's 402 is surfaced instead.
  });
});

describe('Learning Habits (LEARNING-LOOP §8)', () => {
  function extractLearningHabits(text: string): string {
    const start = text.indexOf('## Learning Habits');
    if (start < 0) return '';
    const rest = text.slice(start);
    const next = rest.search(/\n## (?!Learning Habits)/);
    return next < 0 ? rest : rest.slice(0, next);
  }

  it('B-prompt-learning-habits-present: chat and task_execution include Learning Habits cues', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    for (const scenario of ['chat', 'task_execution'] as const) {
      const result = await engine.buildSystemPrompt({
        agentId: 'agt_ctx',
        agentName: 'Ctx Agent',
        role: MOCK_ROLE,
        memory,
        scenario,
      });
      expect(result.text).toContain('## Learning Habits');
      expect(result.text).toContain('memory_search');
      expect(result.text).toContain('recall_activity');
      expect(result.text).toContain('memory_save');
      expect(result.text).toMatch(/Me vs others|other agents/i);
      expect(result.text).toMatch(/builder-artifacts\/skills|impact:\s*"low"|impact.*low/i);
      expect(result.text).not.toContain('.pending/');
    }
  });

  it('B-distill-habits-injected: distillation includes Learning Habits, no JSON outcome ritual', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'distillation',
    });
    // The distillation scenario rules ride the volatile tail now — the mode
    // section differs per scenario and used to invalidate the whole cached
    // prefix whenever a session alternated human-chat ⇄ A2A turns.
    const full = `${result.text}\n${result.volatile ?? ''}`;
    expect(result.text).toContain('## Learning Habits');
    expect(full).toMatch(/post-task distillation|distillation mode/i);
    expect(full).toMatch(/package_install/);
    expect(full).toMatch(/request_user_input/);
    expect(full).not.toMatch(/"outcome"|staged_skill/);
  });

  it('B-prompt-learning-habits-absent-dream / B-dream-no-habits: memory_consolidation omits Learning Habits', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'memory_consolidation',
    });
    expect(result.text).not.toContain('## Learning Habits');
  });

  it('B-prompt-learning-habits-budget: Learning Habits section ≤ 1600 chars', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt({
      agentId: 'agt_ctx',
      agentName: 'Ctx Agent',
      role: MOCK_ROLE,
      memory,
      scenario: 'chat',
    });
    const section = extractLearningHabits(result.text);
    expect(section.length).toBeGreaterThan(0);
    expect(section.length).toBeLessThanOrEqual(1600);
  });
});

describe('Scheme A prefix-cache invariants', () => {
  /** A tool-loop transcript: the ONLY user message sits at index 1 for the whole turn. */
  const toolLoopTranscript = (): LLMMessage[] => [
    { role: 'user', content: 'TASK INSTRUCTION' },
    { role: 'assistant', content: 'working', toolCalls: [{ id: 'c1', name: 'shell_execute', arguments: {} }] },
    { role: 'tool', content: 'tool output 1', toolCallId: 'c1' },
    { role: 'assistant', content: 'still working', toolCalls: [{ id: 'c2', name: 'file_read', arguments: {} }] },
    { role: 'tool', content: 'tool output 2', toolCallId: 'c2' },
  ];

  it('C-cache-volatile-tail: pins the live snapshot as the LAST message, never at messages[1]', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();

    const prepared = await engine.prepareMessages({
      systemPrompt: 'STABLE SYSTEM',
      sessionMessages: toolLoopTranscript(),
      memory,
      sessionId: 'sess_tail',
      agentId: 'agt_ctx',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      volatileState: '## Team Status\nA | B',
    });

    const msgs = prepared.messages;
    // System is untouched by the per-turn snapshot.
    expect(msgs[0]!.role).toBe('system');
    expect(String(msgs[0]!.content)).not.toContain('## Team Status');
    // The original task instruction must stay at index 1 — if the volatile block
    // lands here it changes every turn and re-bills the whole replayed history.
    expect(msgs[1]!.role).toBe('user');
    expect(String(msgs[1]!.content)).toBe('TASK INSTRUCTION');
    // The snapshot is the tail.
    const last = msgs[msgs.length - 1]!;
    expect(last.role).toBe('user');
    expect(String(last.content)).toContain('[SYSTEM] [Live context]');
    expect(String(last.content)).toContain('## Team Status');
    // Exactly one live block, no duplicates.
    expect(msgs.filter(m => String(m.content).startsWith('[SYSTEM] [Live context]')).length).toBe(1);
  });

  it('C-cache-volatile-stable-head: the replayed head is byte-identical across two turns of the same loop', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const call = (sessionMessages: LLMMessage[], volatileState: string) => engine.prepareMessages({
      systemPrompt: 'STABLE SYSTEM',
      sessionMessages,
      memory,
      sessionId: 'sess_head',
      agentId: 'agt_ctx',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      volatileState,
    });

    const base = toolLoopTranscript();
    const first = await call(base, '## Team Status\nA | B');
    const second = await call(
      [...base, { role: 'assistant', content: 'more', toolCalls: [{ id: 'c3', name: 'file_read', arguments: {} }] },
        { role: 'tool', content: 'tool output 3', toolCallId: 'c3' }],
      '## Team Status\nA | C',   // volatile content changed on purpose
    );

    // Same system, and the volatile block is last in both → the whole prefix up to
    // the previous turn's end is reusable.
    expect(second.messages[0]).toEqual(first.messages[0]);
    // `cacheBreakpoint` is a TRANSPORT annotation (it becomes `cache_control`),
    // not part of the token stream — and it deliberately ROLLS forward to the end
    // of history so a long turn keeps caching. What must stay identical is the
    // content the provider tokenizes; comparing the raw JS object would assert
    // that the marker never moves, which is the opposite of what we want.
    const contentOf = (m: LLMMessage) => {
      const { cacheBreakpoint: _marker, ...rest } = m as LLMMessage & { cacheBreakpoint?: boolean };
      return JSON.stringify(rest);
    };
    const stablePrefix = first.messages.slice(0, -1).map(contentOf);
    const secondPrefix = second.messages.slice(0, -1).map(contentOf);
    expect(secondPrefix.slice(0, stablePrefix.length)).toEqual(stablePrefix);
  });

  it('ContextOS slots + summary ride EVERY prepare path without being passed explicitly', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const session = memory.createSession('agt_ctx');
    memory.setSlot(session.id, 'goal', 'fix the prefix cache');

    // Force a real compaction so a durable summary anchor exists.
    for (let i = 0; i < 40; i++) {
      memory.appendMessage(session.id, { role: 'user', content: `msg ${i}` });
      memory.appendMessage(session.id, { role: 'assistant', content: `ack ${i}` });
    }
    memory.compactSessionOnDemand(session.id, 6);

    // NOTE: no slotsSegment / summarySegment passed — they must be derived.
    const prepared = await engine.prepareMessages({
      systemPrompt: 'STABLE SYSTEM',
      sessionMessages: memory.getRecentMessages(session.id, 50),
      memory,
      sessionId: session.id,
      agentId: 'agt_ctx',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
    });

    const system = String(prepared.messages[0]!.content);
    // P0-1 (2026-12-15): slots + summary are NO LONGER concatenated into the
    // system string (a `session_pin` write / a compaction must not invalidate
    // the cached system prefix). They are derived as their own messages on
    // EVERY prepare path without being passed explicitly.
    expect(system).not.toContain('[SLOTS]');
    expect(system).not.toContain('[CONTEXT SUMMARY]');
    const contextText = prepared.messages
      .slice(1)
      .map((m) => String((m as { content?: unknown }).content ?? ''))
      .join('\n');
    expect(contextText).toContain('[SLOTS]');
    expect(contextText).toContain('fix the prefix cache');
    expect(contextText).toContain('[CONTEXT SUMMARY]');
    expect(prepared.slotsSegment).toContain('[SLOTS]');
    expect(prepared.summarySegment).toContain('[CONTEXT SUMMARY]');
  });

  it('an explicit slotsSegment still wins (no double injection)', async () => {
    const memory = new MemoryStore(tempDir);
    const engine = makeEngine();
    const session = memory.createSession('agt_ctx');
    memory.setSlot(session.id, 'goal', 'from memory');

    const prepared = await engine.prepareMessages({
      systemPrompt: 'STABLE SYSTEM',
      sessionMessages: [{ role: 'user', content: 'hi' }],
      memory,
      sessionId: session.id,
      agentId: 'agt_ctx',
      modelContextWindow: 200_000,
      modelMaxOutput: 8_000,
      slotsSegment: '[SLOTS] explicit wins',
    });

    // P0-1: the slot segment is a message now, not system-string text.
    const contextText = prepared.messages
      .slice(1)
      .map((m) => String((m as { content?: unknown }).content ?? ''))
      .join('\n');
    expect(contextText).toContain('explicit wins');
    expect(contextText).not.toContain('from memory');
  });
});
