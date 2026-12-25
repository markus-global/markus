import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  markusBinDir, shimFileName, renderCliShim, withMarkusBinOnPath,
  ensureMarkusCliShim, installBundledCli,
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
    expect(script).toContain('ELECTRON_RUN_AS_NODE=1 exec "/Applications/Markus.app/Contents/MacOS/Markus" "/Applications/Markus.app/Contents/Resources/app.asar/dist/markus.mjs" "$@"');
  });

  it('renders a Windows .cmd shim', () => {
    const script = renderCliShim({
      binDir: 'C:\\x', electronPath: 'C:\\Markus\\Markus.exe',
      cliPath: 'C:\\Markus\\resources\\app.asar\\dist\\markus.mjs',
      platform: 'win32',
    });
    expect(script.startsWith('@echo off')).toBe(true);
    expect(script).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(script).toContain('%*');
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
