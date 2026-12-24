import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { discoverSkillsInDir } from '../src/skills/index.js';

const repoRoot = join(import.meta.dirname, '../../..');
const skillDir = join(repoRoot, 'templates/skills/computer-use');
const manifestPath = join(skillDir, 'skill.json');

function readManifest(): {
  name: string;
  type: string;
  skill: {
    skillFile: string;
    isolation: string;
    lazy: boolean;
    assignmentOnly: boolean;
    mcpServers: Record<string, {
      command: string;
      args: string[];
      env: Record<string, string>;
      callTimeoutMs: number;
      idleTimeoutMs: number;
      machineLock: string;
      toolDescriptors: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    }>;
  };
} {
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

describe('bundled computer-use skill', () => {
  it('declares a per-agent lazy, assignment-gated MCP server with long call/idle timeouts', () => {
    expect(existsSync(manifestPath)).toBe(true);
    const m = readManifest();
    expect(m.name).toBe('computer-use');
    expect(m.type).toBe('skill');
    expect(m.skill.skillFile).toBe('SKILL.md');
    expect(m.skill.isolation).toBe('per-agent');
    expect(m.skill.lazy).toBe(true);
    expect(m.skill.assignmentOnly).toBe(true);

    const cua = m.skill.mcpServers.cua!;
    expect(cua.command).toBe('node');
    expect(cua.args).toContain('${SKILL_DIR}/cua-mcp-server.mjs');
    expect(cua.env.DSH_CUA_CONSENT).toBe('allow');
    // DSH cua_run_code's own ceiling is 600 s; Markus must not cut it first.
    expect(cua.callTimeoutMs).toBe(600_000);
    expect(cua.idleTimeoutMs).toBeGreaterThanOrEqual(600_000);
    expect(cua.machineLock).toBe('cua-desktop');
  });

  it('ships a 3-tool descriptor snapshot for lazy registration', () => {
    const cua = readManifest().skill.mcpServers.cua!;
    expect(cua.toolDescriptors.map((t) => t.name)).toEqual([
      'cua_get_api_reference',
      'cua_run_code',
      'cua_reset',
    ]);
    for (const tool of cua.toolDescriptors) {
      expect(tool.description.length).toBeGreaterThan(50);
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
    }
    // No screenshot base64 should ever be baked into the manifest.
    expect(JSON.stringify(cua.toolDescriptors)).not.toContain('base64,');
  });

  it('is discovered with resolved launcher path, instructions, and lazy flags', () => {
    const found = discoverSkillsInDir(join(repoRoot, 'templates/skills'))
      .find((s) => s.manifest.name === 'computer-use');
    expect(found).toBeDefined();
    const manifest = found!.manifest;
    expect(manifest.lazy).toBe(true);
    expect(manifest.assignmentOnly).toBe(true);
    expect(manifest.instructions).toContain('request_user_input');
    expect(manifest.instructions).toContain('cua__cua_get_api_reference');
    expect(manifest.instructions).toContain('cua__cua_run_code');
    const cua = manifest.mcpServers!.cua!;
    expect(cua.args?.[0]).toBe(join(skillDir, 'cua-mcp-server.mjs'));
    expect(existsSync(cua.args![0]!)).toBe(true);
    expect(cua.callTimeoutMs).toBe(600_000);
    expect(cua.idleTimeoutMs).toBe(1_800_000);
    expect(cua.machineLock).toBe('cua-desktop');
    expect(cua.toolDescriptors).toHaveLength(3);
  });

  it('launcher script parses and documents the DSH override', () => {
    const launcher = join(skillDir, 'cua-mcp-server.mjs');
    expect(existsSync(launcher)).toBe(true);
    const content = readFileSync(launcher, 'utf8');
    expect(content).toContain('MARKUS_CUA_DSH');
    expect(content).toContain('--profile');
    expect(content).toContain('cua-mcp');
    expect(() => execFileSync(process.execPath, ['--check', launcher])).not.toThrow();
  });

  it('launcher prefers the bundled runtime and ships the explicit runCli wrapper + DSH CLI boot layer', () => {
    const launcher = readFileSync(join(skillDir, 'cua-mcp-server.mjs'), 'utf8');
    expect(launcher).toContain('MARKUS_CUA_RUNTIME');
    expect(launcher).toContain('dsh-run-cli.mjs');
    expect(launcher).toContain('ELECTRON_RUN_AS_NODE');
    const runner = join(skillDir, 'dsh-run-cli.mjs');
    expect(existsSync(runner)).toBe(true);
    expect(() => execFileSync(process.execPath, ['--check', runner])).not.toThrow();
    const vendor = join(skillDir, 'vendor', 'dsh-cli');
    expect(existsSync(join(vendor, 'lib', 'bin.js'))).toBe(true);
    expect(existsSync(join(vendor, 'lib', 'profile-boot.js'))).toBe(true);
    expect(existsSync(join(vendor, 'package.json'))).toBe(true);
    expect(existsSync(join(vendor, 'LICENSE'))).toBe(true);
  });

  it('pins Electron 44.11.5 and no longer downloads a separate Node binary', () => {
    const desktopPkg = JSON.parse(
      readFileSync(join(repoRoot, 'packages/desktop/package.json'), 'utf8'),
    ) as { devDependencies: Record<string, string> };
    // Electron 44.11.5 embeds Node 24.22.3, which DSH's engines and native
    // runtime fingerprint both accept; other Electron versions may not.
    expect(desktopPkg.devDependencies.electron).toBe('44.11.5');
    const prepare = readFileSync(join(repoRoot, 'scripts/prepare-dsh-cua-runtime.mjs'), 'utf8');
    expect(prepare).not.toContain('nodejs.org/dist');
    expect(prepare).not.toContain('BUNDLED_NODE_VERSION');
    expect(prepare).toContain('Markus Computer Use.app');
    expect(prepare).toContain('com.markus.computer-use');
  });
});
