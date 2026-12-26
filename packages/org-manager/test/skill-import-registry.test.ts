import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemorySkillRegistry } from '@markus/core';
import { importSkillFromDirectory } from '../src/skill-service.js';

/**
 * importSkillFromDirectory must register the imported skill into the runtime
 * SkillRegistry so `skill use` can activate it immediately — no server restart.
 *
 * Regression: discoverSkillsInDir scans the CHILD directories of its argument;
 * passing the skill dir itself found nothing and the registration silently
 * no-opped (files on disk, registry empty, activate → "unknown").
 */
describe('importSkillFromDirectory runtime registration', () => {
  let srcDir: string;
  let targetDir: string;

  function setup(): void {
    const root = mkdtempSync(join(tmpdir(), 'skill-import-'));
    srcDir = join(root, 'src', 'probe-mcp');
    targetDir = join(root, 'target');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'skill.json'), JSON.stringify({
      type: 'skill',
      name: 'probe-mcp',
      version: '1.0.0',
      description: 'Hand-written probe skill.',
      author: 'test',
      category: 'custom',
      skill: {
        skillFile: 'SKILL.md',
        mcpServers: {
          'probe-echo': { command: 'node', args: ['${SKILL_DIR}/server.mjs'] },
        },
      },
    }));
    writeFileSync(join(srcDir, 'SKILL.md'), '# Probe\n\nProbe instructions.\n');
    writeFileSync(join(srcDir, 'server.mjs'), '// server\n');
  }

  it('registers the imported skill into the runtime registry', async () => {
    setup();
    const registry = new InMemorySkillRegistry();
    const result = await importSkillFromDirectory(srcDir, { targetDir }, registry);
    expect(result.name).toBe('probe-mcp');

    const skill = registry.get('probe-mcp');
    expect(skill, 'skill must be in the runtime registry right after import').toBeDefined();
    expect(Object.keys(skill!.manifest.mcpServers ?? {})).toContain('probe-echo');
    expect(skill!.manifest.instructions).toContain('Probe instructions');
  });

  it('re-import with force refreshes without duplicating', async () => {
    setup();
    const registry = new InMemorySkillRegistry();
    await importSkillFromDirectory(srcDir, { targetDir }, registry);
    writeFileSync(join(srcDir, 'SKILL.md'), '# Probe v2\n\nUpdated instructions.\n');
    const result = await importSkillFromDirectory(srcDir, { targetDir, force: true }, registry);
    expect(result.name).toBe('probe-mcp');
    const skill = registry.get('probe-mcp');
    expect(skill).toBeDefined();
    expect(skill!.manifest.instructions).toContain('Updated instructions');
  });
});