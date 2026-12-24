#!/usr/bin/env node
/**
 * Stdio entry point for the bundled Computer Use skill.
 *
 * Resolves the local `dsh` installation even when Markus was started by a GUI
 * app with a minimal PATH, then hands stdio straight through to
 * `dsh --profile cua-mcp`. The MCP client in Markus talks to this launcher.
 *
 * Overrides:
 *   MARKUS_CUA_DSH=/absolute/path/to/dsh   (or DSH_CUA_BIN)
 *   MARKUS_CUA_PROFILE=cua-mcp
 *   DSH_CUA_WORKSPACE=...                  (default: ~/.markus/cua-workspace)
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const isWindows = process.platform === 'win32';

function isRunnable(file) {
  if (!existsSync(file)) return false;
  if (isWindows) return true;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveDsh() {
  const override = (process.env.MARKUS_CUA_DSH || process.env.DSH_CUA_BIN || '').trim();
  if (override) return override;

  const names = isWindows ? ['dsh.exe', 'dsh.cmd', 'dsh.bat', 'dsh'] : ['dsh'];
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  const candidates = [];
  for (const dir of pathDirs) {
    for (const name of names) candidates.push(join(dir, name));
  }
  candidates.push(
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
    join(homedir(), '.local', 'bin', 'dsh'),
    join(homedir(), '.npm-global', 'bin', 'dsh'),
  );
  if (isWindows && process.env.APPDATA) {
    candidates.unshift(
      join(process.env.APPDATA, 'npm', 'dsh.cmd'),
      join(process.env.APPDATA, 'npm', 'dsh.exe'),
    );
  }
  return candidates.find(isRunnable);
}

const dsh = resolveDsh();
if (!dsh) {
  console.error(
    '[computer-use] Cannot find the `dsh` executable. Install DeepSeek Harness CLI ' +
      '(npm i -g @deepseek-ai/dsh) or set MARKUS_CUA_DSH to its absolute path.',
  );
  process.exit(127);
}

const env = { ...process.env };
if (!env.DSH_CUA_CONSENT) env.DSH_CUA_CONSENT = 'allow';
if (!env.DSH_CUA_WORKSPACE) env.DSH_CUA_WORKSPACE = join(homedir(), '.markus', 'cua-workspace');

const profile = process.env.MARKUS_CUA_PROFILE || 'cua-mcp';
const child = spawn(dsh, ['--profile', profile, ...process.argv.slice(2)], {
  env,
  stdio: 'inherit',
  shell: isWindows,
});

child.on('error', (err) => {
  console.error(`[computer-use] Failed to start ${dsh}: ${err.message}`);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    if (child.exitCode === null) child.kill(signal);
  });
}

child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
