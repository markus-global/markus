#!/usr/bin/env node
/**
 * Stdio entry point for the bundled Computer Use skill.
 *
 * Prefers the minimal DSH Computer Use runtime bundled with Markus Desktop
 * (dist/dsh-cua: vendored DSH CLI boot layer + @deepseek-ai/dsh-cua-mcp closure)
 * and falls back to a locally installed `dsh` CLI. It then hands stdio straight
 * through to the `cua-mcp` profile. The MCP client in Markus talks to this launcher.
 *
 * Overrides:
 *   MARKUS_CUA_RUNTIME=/path/to/dsh-cua      (built runtime directory)
 *   MARKUS_CUA_DSH=/absolute/path/to/dsh   (or DSH_CUA_BIN)
 *   MARKUS_CUA_PROFILE=cua-mcp
 *   DSH_CUA_WORKSPACE=...                  (default: ~/.markus/cua-workspace)
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const isWindows = process.platform === 'win32';
const here = dirname(fileURLToPath(import.meta.url));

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

function resolveBundledRuntime() {
  const candidates = [
    process.env.MARKUS_CUA_RUNTIME,
    // Packaged desktop: dist/templates/skills/computer-use → dist/dsh-cua
    join(here, '..', '..', '..', 'dsh-cua'),
    // npm CLI bundle: <pkg>/templates/skills/computer-use → <pkg>/dist/dsh-cua
    join(here, '..', '..', '..', 'dist', 'dsh-cua'),
    // Repo checkout after a desktop / CLI build
    join(here, '..', '..', '..', 'packages', 'desktop', 'dist', 'dsh-cua'),
    join(here, '..', '..', '..', 'packages', 'cli', 'dist', 'dsh-cua'),
    process.env.MARKUS_TEMPLATES_DIR
      ? join(dirname(process.env.MARKUS_TEMPLATES_DIR), 'dsh-cua')
      : undefined,
  ];
  for (const dir of candidates) {
    if (!dir) continue;
    const bin = join(dir, 'dsh-cli', 'lib', 'bin.js');
    if (existsSync(bin)) return { dir, bin };
  }
  return undefined;
}

function nodeScriptEnv() {
  const childEnv = { ...env };
  if (process.versions.electron) childEnv.ELECTRON_RUN_AS_NODE = '1';
  return childEnv;
}

const env = { ...process.env };
if (!env.DSH_CUA_CONSENT) env.DSH_CUA_CONSENT = 'allow';
if (!env.DSH_CUA_WORKSPACE) env.DSH_CUA_WORKSPACE = join(homedir(), '.markus', 'cua-workspace');

const profileArgs = ['--profile', process.env.MARKUS_CUA_PROFILE || 'cua-mcp', ...process.argv.slice(2)];
const bundled = resolveBundledRuntime();
let child;
let launchLabel;

if (bundled) {
  // Markus Desktop runs Electron 44.11.5, whose embedded Node 24.22.3 is
  // accepted by DSH's native profile loader. ELECTRON_RUN_AS_NODE reuses that
  // Node — no separate Node binary is shipped in the runtime.
  const runner = join(here, 'dsh-run-cli.mjs');
  child = spawn(process.execPath, [runner, bundled.bin, ...profileArgs], {
    env: nodeScriptEnv(),
    stdio: 'inherit',
    windowsHide: true,
  });
  launchLabel = `bundled DSH CUA runtime (${bundled.dir})`;
} else {
  const dsh = resolveDsh();
  if (!dsh) {
    console.error(
      '[computer-use] Cannot find a DSH Computer Use runtime. The Markus Desktop build ships one ' +
        'in dist/dsh-cua; for a source/CLI install, install DeepSeek Harness CLI ' +
        '(npm i -g @deepseek-ai/dsh) or set MARKUS_CUA_DSH to its absolute path.',
    );
    process.exit(127);
  }
  let realPath = dsh;
  try {
    realPath = realpathSync(dsh);
  } catch {
    // keep the unresolved path
  }
  if (!isWindows && /\.[cm]?js$/i.test(realPath)) {
    // dsh is a JS entry with an `#!/usr/bin/env node` shebang; use the current
    // Node/Electron-as-Node (with explicit runCli so Node 22 import.meta.main
    // gaps do not matter).
    child = spawn(process.execPath, [join(here, 'dsh-run-cli.mjs'), realPath, ...profileArgs], {
      env: nodeScriptEnv(),
      stdio: 'inherit',
      windowsHide: true,
    });
  } else {
    child = spawn(dsh, profileArgs, {
      env,
      stdio: 'inherit',
      shell: isWindows,
    });
  }
  launchLabel = `dsh CLI (${dsh})`;
}

if (!child) {
  console.error(
    '[computer-use] Failed to start the DSH Computer Use runtime.',
  );
  process.exit(1);
}

child.on('error', (err) => {
  console.error(`[computer-use] Failed to start ${launchLabel ?? 'DSH'}: ${err.message}`);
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
