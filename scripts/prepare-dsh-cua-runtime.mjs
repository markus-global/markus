#!/usr/bin/env node
/**
 * Assemble the minimal DeepSeek Harness Computer Use runtime shipped with
 * Markus Desktop (and optionally the CLI bundle).
 *
 * The published `@deepseek-ai/dsh` CLI drags its full profile/dependency tree
 * (hundreds of MB). Computer Use only needs `@deepseek-ai/dsh-cua-mcp` plus the
 * small CLI boot layer — the latter is vendored under
 * templates/skills/computer-use/vendor/dsh-cli (same pinned release, MIT).
 *
 * Markus Desktop runs Electron 44.11.5, whose embedded Node 24.22.3 is accepted
 * by both @deepseek-ai/dsh's engines ("^24.22.3 || >=26.13.1") and the native
 * node-addon-require-builtin runtime fingerprint used by DSH's profile loader.
 * The launcher therefore runs the DSH CLI through ELECTRON_RUN_AS_NODE and no
 * separate Node binary is shipped.
 *
 * Output layout:
 *   <target>/node_modules/...                 @deepseek-ai/dsh-cua-mcp closure (npm ci --omit=dev)
 *   <target>/dsh-cli/run.mjs + lib/...        vendored DSH CLI boot layer (install anchor)
 *   <target>/.markus-dsh-cua.json             cache marker
 *
 * The skill launcher searches `<skillDir>/../../../dsh-cua` (desktop layout)
 * and env MARKUS_CUA_RUNTIME. Keeping this as a build step means no global
 * `dsh` installation is required by end users.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DSH_CUA_RUNTIME_VERSION = '0.3.0-rc.4';
export const DSH_CLI_VERSION = '0.3.0-rc.4';
/** Bump when the runtime layout changes (2 = Electron-as-Node, no bundled Node). */
export const RUNTIME_LAYOUT_VERSION = 2;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR_DIR = join(REPO_ROOT, 'templates', 'skills', 'computer-use', 'vendor', 'dsh-cli');
const RUNTIME_LOCK_FILE = join(REPO_ROOT, 'scripts', 'dsh-cua-runtime.package-lock.json');
const CACHE_ROOT = process.env.npm_config_cache || join(REPO_ROOT, 'node_modules', '.cache', 'dsh-cua-npm');

function readMarker(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function ensureDshCuaRuntime(targetDir, options = {}) {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'win32') {
    console.log(`  DSH Computer Use runtime is not available on ${platform} — skipping`);
    return null;
  }
  const absTarget = resolve(targetDir);
  const markerFile = join(absTarget, '.markus-dsh-cua.json');
  const installedBin = join(absTarget, 'dsh-cli', 'lib', 'bin.js');
  const installedPackage = join(absTarget, 'node_modules', '@deepseek-ai', 'dsh-cua-mcp', 'package.json');
  const marker = readMarker(markerFile);
  if (
    marker?.layoutVersion === RUNTIME_LAYOUT_VERSION &&
    marker?.runtimeVersion === DSH_CUA_RUNTIME_VERSION &&
    marker?.dshCliVersion === DSH_CLI_VERSION &&
    existsSync(installedBin) &&
    existsSync(installedPackage)
  ) {
    console.log(`  DSH CUA runtime already prepared (${DSH_CUA_RUNTIME_VERSION}) → ${absTarget}`);
    return absTarget;
  }
  if (process.env.MARKUS_SKIP_CUA_RUNTIME === '1') {
    console.log('  MARKUS_SKIP_CUA_RUNTIME=1 — skipping bundled DSH CUA runtime');
    return null;
  }

  const staging = `${absTarget}.staging-${process.pid}-${Date.now()}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeFileSync(
    join(staging, 'package.json'),
    `${JSON.stringify({
      name: 'markus-dsh-cua-runtime',
      private: true,
      description: 'Minimal DeepSeek Harness Computer Use runtime bundled with Markus',
      dependencies: { '@deepseek-ai/dsh-cua-mcp': DSH_CUA_RUNTIME_VERSION },
    }, null, 2)}\n`,
  );
  cpSync(RUNTIME_LOCK_FILE, join(staging, 'package-lock.json'));

  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  try {
    execFileSync(
      npm,
      ['ci', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline'],
      {
        cwd: staging,
        stdio: options.stdio ?? 'inherit',
        env: {
          ...process.env,
          npm_config_cache: CACHE_ROOT,
          npm_config_update_notifier: 'false',
        },
        timeout: 10 * 60 * 1000,
      },
    );
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw new Error(
      `Failed to install @deepseek-ai/dsh-cua-mcp@${DSH_CUA_RUNTIME_VERSION} for the bundled Computer Use runtime. ` +
      'Build machines need npm registry access (or a warm npm_config_cache). ' +
      'Set MARKUS_SKIP_CUA_RUNTIME=1 to deliberately build without the bundled runtime.',
      { cause: err },
    );
  }

  cpSync(VENDOR_DIR, join(staging, 'dsh-cli'), { recursive: true });
  writeFileSync(
    join(staging, '.markus-dsh-cua.json'),
    `${JSON.stringify({
      layoutVersion: RUNTIME_LAYOUT_VERSION,
      runtimeVersion: DSH_CUA_RUNTIME_VERSION,
      dshCliVersion: DSH_CLI_VERSION,
      installedAt: new Date().toISOString(),
    }, null, 2)}\n`,
  );

  rmSync(absTarget, { recursive: true, force: true });
  renameSync(staging, absTarget);
  console.log(`  Prepared bundled DSH CUA runtime ${DSH_CUA_RUNTIME_VERSION} → ${absTarget}`);
  return absTarget;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2] ?? join(REPO_ROOT, 'packages', 'desktop', 'dist', 'dsh-cua');
  await ensureDshCuaRuntime(target);
}
