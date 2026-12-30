/**
 * `markus doctor` on Windows (rc.2 verification, 2026-12-30):
 *  - it reported "No LLM API keys configured" while the platform was running —
 *    the config uses `apiKeyEnv` (env-var indirection), not a plain `apiKey`;
 *  - it emitted ANSI colours into pipes/files and ignored NO_COLOR.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ENV_NAME = 'MARKUS_TEST_PROVIDER_KEY';

describe('doctor — apiKeyEnv indirection + colour gating', () => {
  let tmpHome: string;
  let originalHome: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  function writeConfig(providers: Record<string, unknown>) {
    const markusDir = join(tmpHome, '.markus');
    mkdirSync(markusDir, { recursive: true });
    writeFileSync(join(markusDir, 'markus.json'), JSON.stringify({ llm: { providers } }));
  }

  function output() {
    return logSpy.mock.calls.map(c => String(c[0])).join('\n');
  }

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'markus-doctor-env-'));
    originalHome = process.env.HOME!;
    process.env.HOME = tmpHome;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => ({
      ok: true, status: 200, head: async () => ({}), text: async () => '',
      json: async () => ({ data: [{ id: 'claude-opus-4-6' }] }),
    })));
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    delete process.env[ENV_NAME];
    delete process.env.NO_COLOR;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('counts a provider configured via apiKeyEnv (env var present)', async () => {
    process.env[ENV_NAME] = 'sk-test-0123456789abcdef';
    writeConfig({ markus: { apiKeyEnv: ENV_NAME, model: 'claude-opus-4-6' } });
    const { runDoctor } = await import('../src/commands/doctor.js');
    await runDoctor({ verbose: false });
    expect(output()).not.toContain('No LLM API keys configured');
  });

  it('names the missing env var when apiKeyEnv points at an unset variable', async () => {
    writeConfig({ markus: { apiKeyEnv: ENV_NAME } });
    const { runDoctor } = await import('../src/commands/doctor.js');
    await runDoctor({ verbose: false });
    expect(output()).toContain(ENV_NAME);
  });

  it('emits no ANSI escapes when stdout is not a TTY (pipe / redirect)', async () => {
    process.env[ENV_NAME] = 'sk-test-0123456789abcdef';
    writeConfig({ markus: { apiKeyEnv: ENV_NAME } });
    const { runDoctor } = await import('../src/commands/doctor.js');
    await runDoctor({ verbose: false });
    expect(output()).not.toContain('\x1b[');
  });

  it('still colours a real TTY, and honours NO_COLOR on it', async () => {
    process.env[ENV_NAME] = 'sk-test-0123456789abcdef';
    writeConfig({ markus: { apiKeyEnv: ENV_NAME } });
    const fd = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      const { runDoctor } = await import('../src/commands/doctor.js');
      await runDoctor({ verbose: false });
      expect(output()).toContain('\x1b[');

      logSpy.mockClear();
      process.env.NO_COLOR = '1';
      await runDoctor({ verbose: false });
      expect(output()).not.toContain('\x1b[');
    } finally {
      if (fd) Object.defineProperty(process.stdout, 'isTTY', fd);
      else delete (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    }
  });
});
