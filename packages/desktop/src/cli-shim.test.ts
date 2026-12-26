import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, statSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  markusBinDir, shimFileName, renderCliShim, withMarkusBinOnPath,
  ensureMarkusCliShim, installBundledCli, fishBinPathInit, shBinPathFixCmd,
} from './cli-shim.js';

describe('cli-shim (bundled markus CLI)', () => {
  it('names the shim per platform', () => {
    expect(shimFileName('darwin')).toBe('markus');
    expect(shimFileName('linux')).toBe('markus');
    expect(shimFileName('win32')).toBe('markus.cmd');
  });

  it('renders a POSIX shim that runs the bundled CLI through Electron-as-Node', () => {
    const script = renderCliShim({
      binDir: '/tmp/x', electronPath: '/Applications/Markus.app/Contents/MacOS/Markus',
      cliPath: '/Applications/Markus.app/Contents/Resources/app.asar/dist/markus.mjs',
      platform: 'darwin',
    });
    expect(script.startsWith('#!/bin/sh')).toBe(true);
    expect(script).toContain('ELECTRON_RUN_AS_NODE=1 NODE_OPTIONS="--disable-warning=ExperimentalWarning" exec "/Applications/Markus.app/Contents/MacOS/Markus" "/Applications/Markus.app/Contents/Resources/app.asar/dist/markus.mjs" "$@"');
  });

  it('suppresses the node:sqlite ExperimentalWarning in the POSIX shim', () => {
    // Electron-as-Node ignores the markus.mjs shebang (`env -S node --disable-warning=…`),
    // so the warning must be silenced via NODE_OPTIONS on the exec line instead.
    const script = renderCliShim({
      binDir: '/tmp/x', electronPath: '/Applications/Markus.app/Contents/MacOS/Markus',
      cliPath: '/Applications/Markus.app/Contents/Resources/app.asar/dist/markus.mjs',
      platform: 'darwin',
    });
    expect(script).toContain('NODE_OPTIONS=');
    expect(script).toContain('--disable-warning=ExperimentalWarning');
  });

  it('suppresses the node:sqlite ExperimentalWarning in the Windows shim', () => {
    const script = renderCliShim({
      binDir: 'C:\\x', electronPath: 'C:\\Markus\\Markus.exe',
      cliPath: 'C:\\Markus\\resources\\app.asar\\dist\\markus.mjs',
      platform: 'win32',
    });
    expect(script).toContain('set "NODE_OPTIONS=');
    expect(script).toContain('--disable-warning=ExperimentalWarning');
  });

  it('prepends the bin dir to PATH and dedupes on repeat', () => {
    const bin = '/home/u/.markus/bin';
    const once = withMarkusBinOnPath('/usr/bin:/bin', bin, 'linux');
    expect(once.split(':')[0]).toBe(bin);
    expect(once).toBe(`${bin}:/usr/bin:/bin`);
    // Second launch: no duplicate, same result.
    expect(withMarkusBinOnPath(once, bin, 'linux')).toBe(once);
    // Empty/undefined PATH still yields the bin dir.
    expect(withMarkusBinOnPath(undefined, bin, 'linux')).toBe(bin);
    expect(withMarkusBinOnPath('', bin, 'linux')).toBe(bin);
    // Windows separator.
    expect(withMarkusBinOnPath('C:\\windows', 'C:\\markus\\bin', 'win32')).toBe('C:\\markus\\bin;C:\\windows');
  });

  it('writes the shim idempotently: created → unchanged → updated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'markus-cli-shim-'));
    try {
      const inputs = {
        binDir: join(dir, 'bin'),
        electronPath: '/Applications/Markus.app/Contents/MacOS/Markus',
        cliPath: '/Applications/Markus.app/Contents/Resources/app.asar/dist/markus.mjs',
        platform: 'darwin',
      };
      const first = ensureMarkusCliShim(inputs);
      expect(first.result).toBe('created');
      expect(first.shimPath).toBe(join(dir, 'bin', 'markus'));
      expect(statSync(first.shimPath).mode & 0o111).toBeTruthy(); // executable bit
      expect(readFileSync(first.shimPath, 'utf8')).toBe(renderCliShim(inputs));

      const second = ensureMarkusCliShim(inputs);
      expect(second.result).toBe('unchanged');

      // App moved (update) → content changes → shim is refreshed.
      const third = ensureMarkusCliShim({ ...inputs, electronPath: '/new/Markus' });
      expect(third.result).toBe('updated');
      expect(readFileSync(third.shimPath, 'utf8')).toContain('/new/Markus');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installBundledCli reports missing bundle without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'markus-cli-shim-'));
    try {
      const status = installBundledCli({
        binDir: join(dir, 'bin'),
        resourcesPath: join(dir, 'no-such-resources'),
        electronPath: '/x/Markus',
        platform: 'darwin',
      });
      expect(status.status).toBe('missing');
      expect(existsSync(join(dir, 'bin', 'markus'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installBundledCli installs from a fake app tree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'markus-cli-shim-'));
    try {
      const resources = join(dir, 'Resources');
      const cliDir = join(resources, 'app.asar', 'dist');
      mkdirSync(cliDir, { recursive: true });
      writeFileSync(join(cliDir, 'markus.mjs'), '#!/usr/bin/env node\n');
      const status = installBundledCli({
        binDir: join(dir, 'bin'),
        resourcesPath: resources,
        electronPath: join(dir, 'Markus'),
        platform: 'darwin',
      });
      expect(status.status).toBe('installed');
      expect(status.shimPath).toBe(join(dir, 'bin', 'markus'));
      expect(readFileSync(status.shimPath!, 'utf8')).toContain(join(cliDir, 'markus.mjs'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bin dir lives under ~/.markus/bin', () => {
    expect(markusBinDir().endsWith(join('.markus', 'bin'))).toBe(true);
  });
});

describe('shell-side PATH repair (bundled CLI wins over stale global markus)', () => {
  it('fish hook re-asserts MARKUS_BIN_DIR on fish_postinit (after rc files)', () => {
    const cmd = fishBinPathInit();
    expect(cmd).toContain('fish_postinit');
    expect(cmd).toContain('MARKUS_BIN_DIR');
    expect(cmd).toContain('string match -v'); // dedupe prior occurrences
    expect(cmd).toContain('functions --erase'); // one-shot: no repeated firing
  });

  it('POSIX snippet is a no-op without MARKUS_BIN_DIR and exports PATH with it', () => {
    const cmd = shBinPathFixCmd();
    expect(cmd).toContain('MARKUS_BIN_DIR');
    expect(cmd).toContain('export PATH');
  });

  it('functional: fish -C hook makes the bundled bin dir win a polluted PATH', (ctx) => {
    const fish = ['/opt/homebrew/bin/fish', '/usr/local/bin/fish'].find(f => existsSync(f));
    if (!fish) { ctx.skip(); return; }
    const dir = mkdtempSync(join(tmpdir(), 'markus-pathfix-'));
    try {
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const shim = join(binDir, 'markus');
      writeFileSync(shim, '#!/bin/sh\necho bundled\n');
      chmodSync(shim, 0o755);
      // Polluted PATH: the bin dir sits LAST (a stale global markus would win
      // without the hook) — mirrors what rc files do after main.ts prepends.
      const res = spawnSync(fish, ['-C', fishBinPathInit(), '-c', 'which markus'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `/usr/bin:/bin:${binDir}`, MARKUS_BIN_DIR: binDir },
      });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe(shim);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
