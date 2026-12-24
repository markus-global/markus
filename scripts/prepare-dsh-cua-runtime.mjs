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
 * DSH's profile loader uses a native addon tied to Node's runtime fingerprint
 * and does NOT support Electron 35's embedded Node 22.16. The runtime therefore
 * ships its own Node.js 24.22.3 binary (the first version accepted by the DSH
 * package's engines) alongside the npm closure.
 *
 * Output layout:
 *   <target>/node_modules/...                 @deepseek-ai/dsh-cua-mcp closure (npm --omit=dev)
 *   <target>/dsh-cli/run.mjs + lib/...        vendored DSH CLI boot layer (install anchor)
 *   <target>/node/node-<platform>-<arch>/...  bundled Node.js 24.22.3
 *   <target>/.markus-dsh-cua.json             cache marker
 *
 * The skill launcher searches `<skillDir>/../../../dsh-cua` (desktop layout)
 * and env MARKUS_CUA_RUNTIME. Keeping this as a build step means no global
 * `dsh` or Node installation is required by end users.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DSH_CUA_RUNTIME_VERSION = '0.3.0-rc.4';
export const DSH_CLI_VERSION = '0.3.0-rc.4';
/** First Node version accepted by @deepseek-ai/dsh's engines ("^24.22.3 || >=26.13.1"). */
export const BUNDLED_NODE_VERSION = '24.22.3';

const NODE_DIST_URL = `https://nodejs.org/dist/v${BUNDLED_NODE_VERSION}`;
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

function nodeArchsFor(platform, override) {
  if (override?.length) return override;
  if (platform === 'darwin') return ['arm64', 'x64']; // one mac job builds both electron arches
  if (platform === 'win32') return ['x64']; // cua-windows is x64 only
  return [];
}

function nodeTarget(runtimeDir, platform, arch) {
  return join(
    runtimeDir,
    'node',
    `node-${platform}-${arch}`,
    platform === 'win32' ? 'node.exe' : join('bin', 'node'),
  );
}

function nodeArchiveName(platform, arch) {
  return `node-v${BUNDLED_NODE_VERSION}-${platform}-${arch}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
}

async function sha256File(file) {
  const hash = createHash('sha256');
  await new Promise((resolvePromise, reject) => {
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', resolvePromise);
  });
  return hash.digest('hex');
}

async function downloadFile(url, dest) {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`GET ${url} → ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(dest));
}

async function ensureNodeBinary(runtimeDir, platform, arch) {
  const target = nodeTarget(runtimeDir, platform, arch);
  if (existsSync(target)) return;
  mkdirSync(CACHE_ROOT, { recursive: true });
  const archiveName = nodeArchiveName(platform, arch);
  const archive = join(CACHE_ROOT, archiveName);
  if (!existsSync(archive)) {
    console.log(`  Downloading Node.js ${BUNDLED_NODE_VERSION} (${platform}-${arch})…`);
    await downloadFile(`${NODE_DIST_URL}/${archiveName}`, `${archive}.partial`);
    renameSync(`${archive}.partial`, archive);
  }

  const sumsFile = join(CACHE_ROOT, 'SHASUMS256.txt');
  if (!existsSync(sumsFile)) {
    await downloadFile(`${NODE_DIST_URL}/SHASUMS256.txt`, `${sumsFile}.partial`);
    renameSync(`${sumsFile}.partial`, sumsFile);
  }
  const expected = readFileSync(sumsFile, 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[1] === archiveName)?.[0];
  if (expected) {
    const actual = await sha256File(archive);
    if (actual !== expected) {
      rmSync(archive, { force: true });
      throw new Error(`Checksum mismatch for ${archiveName}: expected ${expected}, got ${actual}`);
    }
  }

  const extractDir = join(CACHE_ROOT, `extract-${platform}-${arch}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  try {
    execFileSync('tar', ['-xf', archive, '-C', extractDir], { stdio: 'inherit' });
    const root = join(extractDir, archiveName.replace(/\.(?:tar\.gz|zip)$/, ''));
    const source = platform === 'win32' ? join(root, 'node.exe') : join(root, 'bin', 'node');
    if (!existsSync(source)) throw new Error(`node binary missing after extracting ${archiveName}: ${source}`);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
  console.log(`  Bundled Node.js ${BUNDLED_NODE_VERSION} (${platform}-${arch}) ready`);
}

export async function ensureDshCuaRuntime(targetDir, options = {}) {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'win32') {
    console.log(`  DSH Computer Use runtime is not available on ${platform} — skipping`);
    return null;
  }
  const absTarget = resolve(targetDir);
  const nodeArchs = nodeArchsFor(platform, options.nodeArchs);
  const markerFile = join(absTarget, '.markus-dsh-cua.json');
  const installedBin = join(absTarget, 'dsh-cli', 'lib', 'bin.js');
  const installedPackage = join(absTarget, 'node_modules', '@deepseek-ai', 'dsh-cua-mcp', 'package.json');
  const marker = readMarker(markerFile);
  if (
    marker?.runtimeVersion === DSH_CUA_RUNTIME_VERSION &&
    marker?.dshCliVersion === DSH_CLI_VERSION &&
    marker?.nodeVersion === BUNDLED_NODE_VERSION &&
    existsSync(installedBin) &&
    existsSync(installedPackage) &&
    nodeArchs.every((arch) => existsSync(nodeTarget(absTarget, platform, arch)))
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
  for (const arch of nodeArchs) await ensureNodeBinary(staging, platform, arch);
  writeFileSync(
    join(staging, '.markus-dsh-cua.json'),
    `${JSON.stringify({
      runtimeVersion: DSH_CUA_RUNTIME_VERSION,
      dshCliVersion: DSH_CLI_VERSION,
      nodeVersion: BUNDLED_NODE_VERSION,
      nodeArchs,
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
