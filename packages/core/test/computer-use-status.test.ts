import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  capabilitiesResultFromText,
  describeComputerUsePlatform,
  getComputerUseStatus,
  resolveBundledCuaRuntime,
  resolveCuaHelperAppPath,
  resolveDshBinary,
} from '../src/tools/computer-use-status.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'markus-cua-status-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('describeComputerUsePlatform', () => {
  it('maps Darwin 23 to macOS 14 and rejects older macOS', () => {
    expect(describeComputerUsePlatform('darwin', '23.6.0')).toEqual({ label: 'macOS 14', supported: true });
    expect(describeComputerUsePlatform('darwin', '22.6.0').supported).toBe(false);
  });

  it('labels Darwin 25 as macOS 26 (year-based naming)', () => {
    expect(describeComputerUsePlatform('darwin', '25.4.0')).toEqual({ label: 'macOS 26', supported: true });
  });

  it('requires Windows 11 build 22000+', () => {
    expect(describeComputerUsePlatform('win32', '10.0.22631')).toEqual({ label: 'Windows 11', supported: true });
    expect(describeComputerUsePlatform('win32', '10.0.19045').supported).toBe(false);
  });

  it('marks Linux and other platforms unsupported', () => {
    expect(describeComputerUsePlatform('linux', '6.8.0').supported).toBe(false);
    expect(describeComputerUsePlatform('freebsd', '14.0').supported).toBe(false);
  });
});

describe('resolveDshBinary', () => {
  it('finds dsh on PATH', () => {
    const bin = join(dir, 'dsh');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
    expect(resolveDshBinary({ PATH: dir }, 'darwin')).toBe(bin);
  });

  it('honors MARKUS_CUA_DSH and rejects a missing override', () => {
    const bin = join(dir, 'my-dsh');
    writeFileSync(bin, '');
    chmodSync(bin, 0o755);
    expect(resolveDshBinary({ PATH: '', MARKUS_CUA_DSH: bin }, 'darwin')).toBe(bin);
    expect(resolveDshBinary({ PATH: '', MARKUS_CUA_DSH: join(dir, 'nope') }, 'darwin')).toBeUndefined();
  });
});

describe('resolveBundledCuaRuntime', () => {
  it('detects the dist/dsh-cua layout from MARKUS_CUA_RUNTIME', () => {
    const runtime = join(dir, 'dsh-cua');
    const bin = join(runtime, 'dsh-cli', 'lib', 'bin.js');
    const libDir = join(runtime, 'dsh-cli', 'lib');
    mkdirSync(libDir, { recursive: true });
    writeFileSync(bin, 'export function runCli() {}\n');
    writeFileSync(join(runtime, 'dsh-cli', 'package.json'), JSON.stringify({ version: '0.3.0-rc.4' }));
    const found = resolveBundledCuaRuntime({ MARKUS_CUA_RUNTIME: runtime }, { includeDefaultRoots: false });
    expect(found?.dir).toBe(runtime);
    expect(found?.bin).toBe(bin);
    expect(found?.version).toBe('0.3.0-rc.4');
  });

  it('returns undefined when no runtime is present', () => {
    const missing = join(dir, 'not-built');
    expect(resolveBundledCuaRuntime(
      { MARKUS_CUA_RUNTIME: missing, MARKUS_TEMPLATES_DIR: join(dir, 'templates') },
      { includeDefaultRoots: false },
    )).toBeUndefined();
  });
});

describe('getComputerUseStatus', () => {
  it('reports platform, missing DSH and missing profile without starting anything', async () => {
    const status = await getComputerUseStatus({
      skillAvailable: true,
      assignedAgents: [{ id: 'agt_1', name: 'Desktop Operator' }],
      platform: 'darwin',
      release: '24.1.0',
      env: { PATH: '', MARKUS_CUA_DSH: join(dir, 'missing'), DSH_HOME: join(dir, 'dsh-home') },
      bundledRuntime: null,
    });
    expect(status.platformLabel).toBe('macOS 15');
    expect(status.platformSupported).toBe(true);
    expect(status.dsh.available).toBe(false);
    expect(status.profile.exists).toBe(false);
    expect(status.skillAvailable).toBe(true);
    expect(status.assignedAgents).toEqual([{ id: 'agt_1', name: 'Desktop Operator' }]);
  });

  it('reports a bundled runtime as available without calling the CLI', async () => {
    const runtime = { dir: join(dir, 'dsh-cua'), bin: join(dir, 'dsh-cua', 'dsh-cli', 'lib', 'bin.js'), version: '0.3.0-rc.4' };
    const status = await getComputerUseStatus({
      skillAvailable: true,
      assignedAgents: [],
      platform: 'darwin',
      release: '24.1.0',
      env: { PATH: '', MARKUS_CUA_DSH: join(dir, 'missing'), DSH_HOME: join(dir, 'dsh-home') },
      bundledRuntime: runtime,
    });
    expect(status.dsh.available).toBe(true);
    expect(status.dsh.source).toBe('bundled');
    expect(status.dsh.version).toBe('0.3.0-rc.4');
    expect(status.dsh.path).toBe(runtime.bin);
  });
});

describe('resolveCuaHelperAppPath', () => {
  it('resolves the current helper app from the bundled runtime receipt', () => {
    const runtime = join(dir, 'dsh-cua');
    const arch = process.arch === 'x64' ? 'x64' : 'arm64';
    const binDir = join(runtime, 'node_modules', '@deepseek-ai', 'dsh-cua-macos', 'native', 'bin', `darwin-${arch}`);
    const bundle = 'a'.repeat(64);
    const app = join(binDir, bundle, 'Markus Computer Use.app');
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(runtime, 'dsh-cli', 'lib'), { recursive: true });
    writeFileSync(join(runtime, 'dsh-cli', 'lib', 'bin.js'), 'export {};\n');
    writeFileSync(join(binDir, 'current.json'), JSON.stringify({ bundle }));
    writeFileSync(join(app, 'Contents', 'MacOS', 'dsh-cua-native'), 'helper');
    expect(resolveCuaHelperAppPath({ MARKUS_CUA_RUNTIME: runtime }, { includeDefaultRoots: false })).toBe(app);
  });

  it('returns undefined without a runtime', () => {
    expect(resolveCuaHelperAppPath(
      { MARKUS_CUA_RUNTIME: join(dir, 'nope') },
      { includeDefaultRoots: false },
    )).toBeUndefined();
  });
});

describe('capabilitiesResultFromText', () => {
  it('parses the getCapabilities JSON and observed permissions', () => {
    const result = capabilitiesResultFromText(JSON.stringify({
      platform: 'darwin',
      permissions: { accessibility: true, screenRecording: false },
      sessionLocked: false,
      systemInput: false,
    }));
    expect(result).toEqual({
      ok: true,
      platform: 'darwin',
      accessibility: true,
      screenRecording: false,
      sessionLocked: false,
      systemInput: false,
    });
  });

  it('tolerates a notice around the JSON object', () => {
    const result = capabilitiesResultFromText(
      'notice: permissions follow\n{"platform":"darwin","permissions":{"accessibility":false,"screenRecording":true}}\nend',
    );
    expect(result.ok).toBe(true);
    expect(result.accessibility).toBe(false);
    expect(result.screenRecording).toBe(true);
  });

  it('surfaces code-run failures as an error string', () => {
    const result = capabilitiesResultFromText('code run failed (exception): NATIVE_IO: Writing a helper request failed');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('NATIVE_IO');
  });

  it('rejects non-JSON output', () => {
    expect(capabilitiesResultFromText('not json').ok).toBe(false);
    expect(capabilitiesResultFromText('').ok).toBe(false);
  });
});
