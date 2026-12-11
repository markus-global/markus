/**
 * Scenario × context matrix invariants — PROMPT-ENGINEERING §2.2.
 *
 * Every AgentScenario must render a `## Current Interaction Mode` block that
 * tells the agent (a) whether its text is human-visible, (b) which tool reaches
 * a human, and (c) when to stay silent. These are the facts a model cannot infer
 * from history — losing them is a completeness regression, not a token saving.
 *
 * The group-chat case guards a real defect: an `a2a` item whose `channelKey` is a
 * GROUP channel was rendered with the 1:1-A2A wording ("humans do NOT see this
 * conversation … absorb silently"), which is false inside a group chat where the
 * reply is auto-broadcast to humans.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import type { AgentScenario } from '../src/session-workspace.js';
import type { RoleTemplate } from '@markus/shared';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-scenario-matrix-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const MOCK_ROLE = {
  id: 'test-role',
  name: 'Test Role',
  description: 'Scenario matrix test role',
  category: 'engineering',
  systemPrompt: 'You are a test agent.',
  defaultSkills: [],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [],
  builtIn: false,
} as RoleTemplate;

async function build(opts: { scenario: AgentScenario; channelKey?: string; isManager?: boolean }) {
  const memory = new MemoryStore(tempDir);
  const engine = new ContextEngine({ memorySearchTopK: 3 });
  const r = await engine.buildSystemPrompt({
    agentId: 'agt_scenario_matrix',
    agentName: 'Test Agent',
    role: MOCK_ROLE,
    memory,
    scenario: opts.scenario,
    channelKey: opts.channelKey,
    isTeamManager: opts.isManager,
  });
  // `## Current Interaction Mode` now rides the volatile TAIL instead of the
  // byte-stable system message: it differs per scenario, so while it sat in
  // `system`, a session alternating human-chat ⇄ A2A turns invalidated the whole
  // cached prefix each time (measured 2026-10-29: 58.2% of the hour's prompt
  // tokens had ZERO prefix reuse for this one reason). The rules must still
  // reach the model — assert on the full prompt, not the system message alone.
  return { ...r, text: [r.text, r.volatile ?? ''].join('\n') };
}

const ALL_SCENARIOS: AgentScenario[] = [
  'chat',
  'task_execution',
  'heartbeat',
  'a2a',
  'group_chat',
  'comment_response',
  'memory_consolidation',
  'distillation',
  'review',
  'requirement_action',
  'workflow_action',
  'deliberation',
];

describe('scenario matrix: every scenario renders its interaction-mode block', () => {
  it('all AgentScenario values produce a non-trivial section (no silent gap)', async () => {
    for (const scenario of ALL_SCENARIOS) {
      const { text } = await build({ scenario });
      const idx = text.indexOf('## Current Interaction Mode');
      expect(idx, `scenario='${scenario}' has no interaction-mode section`).toBeGreaterThanOrEqual(0);
      // Each block carries at least a channel sentence + a rule list.
      expect(text.slice(idx).length, `scenario='${scenario}' block looks empty`).toBeGreaterThan(200);
    }
  });

  it('every scenario states who can see the output or which tool reaches a human', async () => {
    for (const scenario of ALL_SCENARIOS) {
      const { text } = await build({ scenario });
      const block = text.slice(text.indexOf('## Current Interaction Mode'));
      const saysVisibility = /visible|NOT visible|automatically sent|auto-sent|appears in|persisted/i.test(block);
      const namesReachTool = /notify_user/.test(block);
      expect(
        saysVisibility || namesReachTool,
        `scenario='${scenario}' never explains output visibility / human reachability`,
      ).toBe(true);
    }
  });
});

describe('chat scenario carries the first-turn session-title contract', () => {
  it('renders the MUST rule with the rename call shape', async () => {
    const { text } = await build({ scenario: 'chat' });
    // The tab bar / History list shows ONLY the session title, so naming the
    // session must be a first-turn obligation, not a nice-to-have.
    expect(text).toContain('**Session title (MUST — first turn)**');
    expect(text).toContain('"operation": "rename"');
    // …and it must survive the "understand first, then name" ordering.
    expect(text).toMatch(/AFTER you understand what the user actually wants/i);
  });

  it('does not leak the title rule into non-chat scenarios', async () => {
    for (const scenario of ['heartbeat', 'task_execution'] as AgentScenario[]) {
      const { text } = await build({ scenario });
      expect(text, `scenario='${scenario}' should not carry the chat-only title rule`)
        .not.toContain('**Session title (MUST — first turn)**');
    }
  });
});

describe('group chat is never rendered with 1:1-A2A semantics', () => {
  it("scenario='a2a' + group channel renders the group-chat block", async () => {
    const { text } = await build({ scenario: 'a2a', channelKey: 'group:team_abc' });

    // Group-chat facts the agent needs:
    expect(text).toContain('team group chat channel');
    // 回写频道只有一个写者：`agent_send_group_message`。文字输出**不会**被自动投递
    // （T8 已删除 collectReply + postReply 自动回写），提示词必须说真话，并把本频道
    // 的 channel_key 直接给出来，否则 agent 只能去猜或用 notify_user 送私聊。
    expect(text).toContain('channel_key: "group:team_abc"');
    expect(text).not.toContain('automatically sent');
    expect(text).toMatch(/NEVER use it to answer a message in this channel/);
    // …and NOT the DM/A2A-only wording:
    expect(text).not.toContain('direct message (DM) conversation');
    expect(text).not.toContain('Humans do NOT see this conversation');
  });

  it("scenario='a2a' without a channel keeps the direct-message block", async () => {
    const { text } = await build({ scenario: 'a2a' });
    // T12：这一块不再描述已删除的 A2A 对话媒介，而是「另一个 agent 直接发来一条消息」。
    expect(text).toContain('Another agent sent you this message directly');
    expect(text).not.toContain('team group chat channel');
    // 且不得再教已删除的工具（否则 agent 被教去调不存在的东西）。
    expect(text).not.toContain('agent_send_message');
  });

  it('manager group-chat block demands task-backed delegation', async () => {
    const { text } = await build({ scenario: 'group_chat', channelKey: 'group:team_abc', isManager: true });
    expect(text).toContain('team group chat channel');
    expect(text).toMatch(/MUST use `task_create`/);
  });
});

describe('reflex scenarios restrict tools in the prompt (and the runtime enforces it)', () => {
  it('heartbeat runs with full session capability (boundaries via HEARTBEAT.md + interval)', async () => {
    const { text } = await build({ scenario: 'heartbeat' });
    expect(text).toContain('full session capability');
    expect(text).not.toContain('reflex pack only');
    expect(text).not.toContain('Do **not** call `task_create`');
    expect(text).toContain('HEARTBEAT_OK');
  });

  it('task_execution gets the full ANALYZE→SUBMIT cycle', async () => {
    const { text } = await build({ scenario: 'task_execution' });
    expect(text).toContain('task execution mode');
    expect(text).toContain('Phase 1 — ANALYZE');
    expect(text).toContain('task_submit_review');
  });

  it('comment_response mandates context-first gathering before replying', async () => {
    const { text } = await build({ scenario: 'comment_response' });
    expect(text).toContain('task_get');
    // Silence is now a typed tool call, not a magic token (see `end_turn`).
    expect(text).toContain('end_turn');
  });
});
