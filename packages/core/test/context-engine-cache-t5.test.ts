import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContextEngine } from '../src/context-engine.js';
import { MemoryStore } from '../src/memory/store.js';
import type { EnvironmentProfile } from '../src/environment-profile.js';
import type { RoleTemplate } from '@markus/shared';

/**
 * R13-T5 · 缓存搬段 — the five per-turn mutable sections must ride the
 * volatile tail, never the byte-stable system text (segments join):
 *
 *   ① Organization Context   ② About the Owner (USER.md)
 *   ③ Environment            ④ L3 scenario policy (execute-like only)
 *   ⑤ Activated Skills
 *
 * Plus: the time line and the locale/language lines carry `##` headings so
 * the tail's change-gating (splitVolatileSections, keyed on `^##\s+`) only
 * invalidates THAT section when the 5-minute clock ticks.
 *
 * Method: table-driven. Each row changes exactly ONE input, rebuilds the
 * prompt, and asserts (a) system text (segments join) is byte-identical,
 * (b) the difference surfaces only in the volatile tail, (c) the prefix
 * invalidation count over all 5 variants is 0.
 */

const MOCK_ROLE: RoleTemplate = {
  id: 't5-role',
  name: 'T5 Cache Role',
  description: 'Role for R13-T5 cache tests',
  category: 'engineering',
  systemPrompt: 'You are a helpful engineering assistant.',
  defaultSkills: ['file_read_write'],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [{ name: 'Safety', description: 'Be safe', rules: ['No secrets in code'] }],
  builtIn: false,
};

const ENV_A: EnvironmentProfile = {
  os: { platform: 'darwin', arch: 'arm64', release: '24.1.0' },
  shell: '/bin/zsh',
  homedir: '/Users/t5',
  workdir: '/ws/t5',
  tools: [{ name: 'rg', version: '14.1.0', path: '/opt/homebrew/bin/rg' }],
  browsers: [{ name: 'Chrome', path: '/Applications/Google Chrome.app' }],
  runtimes: [{ name: 'node', version: '22.1.0' }],
  packageManagers: ['pnpm'],
  resources: { cpuCores: 10, memoryMB: 32_768, diskFreeMB: 500_000 },
  detectedAt: '2026-12-12T00:00:00.000Z',
};
const ENV_B: EnvironmentProfile = {
  ...ENV_A,
  shell: '/bin/bash',
  tools: [{ name: 'fd', version: '10.1.0', path: '/opt/homebrew/bin/fd' }],
};

let tempDir: string;
let sharedA: string;
let sharedB: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-ctx-t5-'));
  sharedA = join(tempDir, 'shared-a');
  sharedB = join(tempDir, 'shared-b');
  mkdirSync(sharedA, { recursive: true });
  mkdirSync(sharedB, { recursive: true });
  writeFileSync(join(sharedA, 'USER.md'), 'The owner prefers vim and zsh.');
  writeFileSync(join(sharedB, 'USER.md'), 'The owner prefers emacs and bash.');
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function makeEngine() {
  return new ContextEngine({ memorySearchTopK: 3 });
}

function baseOpts(overrides: Record<string, unknown> = {}) {
  return {
    agentId: 'agt_t5',
    agentName: 'T5 Agent',
    role: MOCK_ROLE,
    memory: new MemoryStore(tempDir),
    currentQuery: 'run the tests',
    agentWorkspace: { primaryWorkspace: join(tempDir, 'ws'), sharedWorkspace: sharedA },
    ...overrides,
  };
}

/** One table row: change exactly one input, assert tail-only divergence. */
const VARIANTS: Array<{
  name: string;
  /** lazy — tempDir/sharedB only exist inside beforeEach */
  overrides: () => Record<string, unknown>;
  /** marker that must appear in the variant's volatile tail */
  tailMarker: string;
}> = [
  {
    name: '① orgContext (team name change)',
    overrides: () => ({ orgContext: { orgName: 'Acme Corp', teamName: 'Platform-B' } }),
    tailMarker: 'Platform-B',
  },
  {
    name: '② USER.md content (owner profile change)',
    // Same workspace PATH both sides — only the USER.md CONTENT changes
    // (rewriting the file inside the lazy override is the side effect).
    overrides: () => {
      writeFileSync(join(sharedA, 'USER.md'), 'The owner prefers emacs and bash.');
      return {};
    },
    tailMarker: 'emacs',
  },
  {
    name: '③ environment profile (shell/tools change)',
    overrides: () => ({ environment: ENV_B }),
    tailMarker: '/bin/bash',
  },
  {
    name: '④ scenario policy (execute-like task_execution vs review)',
    overrides: () => ({ scenario: 'review', promptProfile: 'execute' }),
    tailMarker: '## Error Recovery',
  },
  {
    name: '⑤ activatedSkills (a discover_tools happened)',
    overrides: () => ({ activatedSkills: '\n## Activated Skills\n<skill name="t5-b">SKILL_BODY_B</skill>' }),
    tailMarker: 'SKILL_BODY_B',
  },
];

describe('R13-T5 · cache segment moves (5 per-turn sections out of the cached prefix)', () => {
  it('① orgContext change: system text byte-identical, divergence only in volatile tail', async () => {
    const engine = makeEngine();
    const base = await engine.buildSystemPrompt(baseOpts({
      orgContext: { orgName: 'Acme Corp', teamName: 'Platform-A' },
    }));
    const variant = await engine.buildSystemPrompt(baseOpts({
      orgContext: { orgName: 'Acme Corp', teamName: 'Platform-B' },
    }));
    expect(variant.text).toBe(base.text);
    expect(base.volatile).toContain('Platform-A');
    expect(variant.volatile).toContain('Platform-B');
    expect(base.text).not.toContain('## Organization Context');
  });

  it('② USER.md change: system text byte-identical, divergence only in volatile tail', async () => {
    const engine = makeEngine();
    const base = await engine.buildSystemPrompt(baseOpts());
    // Same path, different CONTENT — the only input that changes.
    writeFileSync(join(sharedA, 'USER.md'), 'The owner prefers emacs and bash.');
    const variant = await engine.buildSystemPrompt(baseOpts());
    expect(variant.text).toBe(base.text);
    expect(base.volatile).toContain('vim');
    expect(variant.volatile).toContain('emacs');
    expect(base.text).not.toContain('## About the Owner');
  });

  it('③ environment change: system text byte-identical, divergence only in volatile tail', async () => {
    const engine = makeEngine();
    const base = await engine.buildSystemPrompt(baseOpts({ environment: ENV_A }));
    const variant = await engine.buildSystemPrompt(baseOpts({ environment: ENV_B }));
    expect(variant.text).toBe(base.text);
    expect(base.volatile).toContain('/bin/zsh');
    expect(variant.volatile).toContain('/bin/bash');
    expect(base.text).not.toContain('## Your Environment');
  });

  it('④ scenario policy: structural — execute-like policy blocks ride the tail, never the system text', async () => {
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt(baseOpts({
      scenario: 'task_execution',
      promptProfile: 'execute',
    }));
    // Both execute-like scenarios carry identical policy text (buildScenarioPolicyBlocks
    // gates on task_execution||review), so the constructible assertion is structural:
    // the policy blocks are in the volatile tail and ABSENT from the system text.
    expect(result.volatile).toContain('## Error Recovery');
    expect(result.volatile).toContain('## Quality Gates');
    expect(result.text).not.toContain('## Error Recovery');
    expect(result.text).not.toContain('## Quality Gates');
    // And a converse (non-execute-like) peer never carries them anywhere.
    const converse = await engine.buildSystemPrompt(baseOpts({
      scenario: 'comment_response',
      promptProfile: 'converse',
    }));
    expect(converse.volatile ?? '').not.toContain('## Error Recovery');
    expect(converse.text).not.toContain('## Error Recovery');
  });

  it('⑤ activatedSkills change (discover_tools): system text byte-identical, divergence only in volatile tail', async () => {
    const engine = makeEngine();
    const base = await engine.buildSystemPrompt(baseOpts({
      activatedSkills: '\n## Activated Skills\n<skill name="t5-a">SKILL_BODY_A</skill>',
    }));
    const variant = await engine.buildSystemPrompt(baseOpts({
      activatedSkills: '\n## Activated Skills\n<skill name="t5-b">SKILL_BODY_B</skill>',
    }));
    expect(variant.text).toBe(base.text);
    expect(base.volatile).toContain('SKILL_BODY_A');
    expect(variant.volatile).toContain('SKILL_BODY_B');
    expect(base.text).not.toContain('## Activated Skills');
  });

  it('prefix invalidation count over all 5 variants: after = 0', async () => {
    const engine = makeEngine();
    const base = await engine.buildSystemPrompt(baseOpts({
      orgContext: { orgName: 'Acme Corp', teamName: 'Platform-A' },
      environment: ENV_A,
      activatedSkills: '\n## Activated Skills\n<skill name="t5-a">SKILL_BODY_A</skill>',
    }));
    let invalidated = 0;
    for (const row of VARIANTS) {
      const variant = await engine.buildSystemPrompt(baseOpts(row.overrides()));
      if (variant.text !== base.text) invalidated += 1;
      // Divergence (when any) must live in the tail, not the system text.
      expect(variant.volatile).toContain(row.tailMarker);
    }
    expect(invalidated).toBe(0);
  });

  it('time line carries a `##` heading (change-gating isolates the 5-min clock tick)', async () => {
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt(baseOpts());
    expect(result.volatile).toContain('## Current Date and Time');
    expect(result.volatile).toMatch(/## Current Date and Time\nCurrent date and time: \d{4}-\d{2}-\d{2}/);
    expect(result.text).not.toContain('Current date and time:');
  });

  it('locale line carries a `## User Locale` heading when a locale is configured', async () => {
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt(baseOpts({
      senderIdentity: { id: 'usr_t5', name: 'T5', role: 'owner', locale: 'zh-CN', timezone: 'Asia/Shanghai' },
    }));
    expect(result.volatile).toContain('## User Locale');
    expect(result.volatile).toContain('User locale:');
    // Locale section still trails the time section in the tail.
    expect(result.volatile!.indexOf('User locale:'))
      .toBeGreaterThan(result.volatile!.indexOf('Current date and time:'));
  });

  it('no-locale fallback line carries a `## User Language` heading', async () => {
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt(baseOpts());
    expect(result.volatile).toContain('## User Language');
    expect(result.volatile).toContain("User language: Match the language of the user's recent messages");
  });

  it('breakpoint count is unchanged: exactly the 2 system segments (stable + semiStable)', async () => {
    const engine = makeEngine();
    const result = await engine.buildSystemPrompt(baseOpts({
      scenario: 'task_execution',
      promptProfile: 'execute',
    }));
    expect(result.segments.length).toBe(2);
    for (const seg of result.segments) expect(seg.cacheBreakpoint).toBe(true);
  });
});

/**
 * The rest-deadline wake (`wakeForTriggerExpiry`) puts the agent's own HEARTBEAT.md
 * checklist into the `[REST EXPIRED]` mailbox message — i.e. the TAIL of the loop
 * session, after the cached prefix. This guards the other half of that guarantee: the
 * checklist must never reach the tier-1/tier-2 cache segments or the volatile tail.
 * HEARTBEAT.md is an agent-writable file (`reloadHeartbeat()`), so a checklist that
 * sat in the prefix would invalidate the cached system prompt every time an agent
 * edits its own checklist — and the checklist is per-wake text, not a system rule.
 *
 * Red would-be: put `heartbeatChecklist` into any `stable`/`semiStable`/`volatile`
 * push in `buildSystemPrompt` and this block fails for that scenario.
 */
describe('the HEARTBEAT.md checklist stays out of the cached system prompt', () => {
  const MARKER = 'CHECKLIST-MARKER-7f3a';
  const roleWithChecklist: RoleTemplate = {
    ...MOCK_ROLE,
    heartbeatChecklist: `- [ ] ${MARKER} — patrol step`,
  };

  // Sanity: the marker is really carried by the role (a stub/empty checklist would make
  // every assertion below vacuous).
  it('the role really carries the marker checklist', () => {
    expect(roleWithChecklist.heartbeatChecklist).toContain(MARKER);
  });

  for (const scenario of ['loop', 'heartbeat', 'task_execution'] as const) {
    it(`scenario=${scenario}: neither the cache segments nor the volatile tail contains it`, async () => {
      const engine = makeEngine();
      const result = await engine.buildSystemPrompt(baseOpts({
        role: roleWithChecklist,
        scenario,
        promptProfile: scenario === 'task_execution' ? 'execute' : 'converse',
      }));

      const cachedPrefix = result.segments.map(s => s.content).join('\n');
      expect(cachedPrefix).not.toContain(MARKER);
      expect(result.volatile ?? '').not.toContain(MARKER);
    });
  }
});