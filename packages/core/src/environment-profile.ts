import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { platform, arch, release, homedir, cpus, totalmem } from 'node:os';
import { createLogger, markusPath } from '@markus/shared';

const log = createLogger('environment-profile');

export interface ToolInfo {
  name: string;
  version: string;
  path: string;
}

export interface BrowserInfo {
  name: string;
  path: string;
}

export interface RuntimeInfo {
  name: string;
  version: string;
}

export interface EnvironmentProfile {
  os: { platform: string; arch: string; release: string };
  shell: string;
  homedir: string;
  workdir: string;
  tools: ToolInfo[];
  browsers: BrowserInfo[];
  runtimes: RuntimeInfo[];
  packageManagers: string[];
  resources: {
    cpuCores: number;
    memoryMB: number;
    diskFreeMB: number;
  };
  detectedAt: string;
}

function tryExec(cmd: string, timeoutMs = 5000): string | null {
  // Two attempts, deliberately. Several probes — `docker --version` above all —
  // intermittently exceed the timeout under load. A single flaky failure removed
  // the tool from `## Your Environment`, which changed the system-prompt bytes
  // and invalidated the prefix cache for the rest of the session. Measured
  // 2026-09-16: only 4 of 150 consecutive same-agent calls were byte-identical,
  // with the divergence point at the `Available Tools` line.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return execSync(cmd, { timeout: timeoutMs, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    } catch {
      // fall through to retry
    }
  }
  return null;
}

function extractVersion(output: string | null): string {
  if (!output) return '';
  const match = output.match(/(\d+\.\d+[\w.-]*)/);
  return match ? match[1]! : output.slice(0, 30);
}

function whichCmd(name: string): string | null {
  return tryExec(platform() === 'win32' ? `where ${name}` : `which ${name}`);
}

function detectShell(): string {
  return process.env['SHELL'] ?? process.env['ComSpec'] ?? '/bin/sh';
}

function detectTools(): ToolInfo[] {
  const checks: Array<{ name: string; cmd: string }> = [
    { name: 'git', cmd: 'git --version' },
    { name: 'docker', cmd: 'docker --version' },
    { name: 'kubectl', cmd: 'kubectl version --client --short 2>/dev/null || kubectl version --client 2>&1' },
    { name: 'curl', cmd: 'curl --version' },
    { name: 'wget', cmd: 'wget --version' },
    { name: 'make', cmd: 'make --version' },
    { name: 'gcc', cmd: 'gcc --version' },
    { name: 'rustc', cmd: 'rustc --version' },
    { name: 'go', cmd: 'go version' },
  ];

  const tools: ToolInfo[] = [];
  for (const { name, cmd } of checks) {
    const output = tryExec(cmd, 3000);
    if (output) {
      const toolPath = whichCmd(name) ?? '';
      tools.push({ name, version: extractVersion(output), path: toolPath });
    }
  }
  return tools;
}

function detectRuntimes(): RuntimeInfo[] {
  const checks: Array<{ name: string; cmd: string }> = [
    { name: 'node', cmd: 'node --version' },
    { name: 'python3', cmd: 'python3 --version 2>&1' },
    { name: 'python', cmd: 'python --version 2>&1' },
    { name: 'java', cmd: 'java -version 2>&1' },
    { name: 'ruby', cmd: 'ruby --version' },
    { name: 'php', cmd: 'php --version' },
    { name: 'deno', cmd: 'deno --version' },
    { name: 'bun', cmd: 'bun --version' },
  ];

  const runtimes: RuntimeInfo[] = [];
  const seen = new Set<string>();
  for (const { name, cmd } of checks) {
    if (name === 'python' && seen.has('python3')) continue;
    const output = tryExec(cmd, 3000);
    if (output) {
      runtimes.push({ name, version: extractVersion(output) });
      seen.add(name);
    }
  }
  return runtimes;
}

function detectPackageManagers(): string[] {
  const managers = ['npm', 'pnpm', 'yarn', 'pip', 'pip3', 'brew', 'apt', 'cargo', 'gem'];
  return managers.filter(m => whichCmd(m) !== null);
}

function detectBrowsers(): BrowserInfo[] {
  const browsers: BrowserInfo[] = [];
  const p = platform();

  if (p === 'darwin') {
    const macBrowsers: Array<{ name: string; path: string }> = [
      { name: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { name: 'firefox', path: '/Applications/Firefox.app/Contents/MacOS/firefox' },
      { name: 'safari', path: '/Applications/Safari.app/Contents/MacOS/Safari' },
      { name: 'edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    ];
    for (const b of macBrowsers) {
      if (existsSync(b.path)) browsers.push(b);
    }
  } else if (p === 'linux') {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'firefox']) {
      const path = whichCmd(name);
      if (path) {
        browsers.push({ name: name.replace(/-stable$/, '').replace(/-browser$/, ''), path });
        break;
      }
    }
  } else if (p === 'win32') {
    const winPaths: Array<{ name: string; path: string }> = [
      { name: 'chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
      { name: 'edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
    ];
    for (const b of winPaths) {
      if (existsSync(b.path)) browsers.push(b);
    }
  }

  return browsers;
}

function detectDiskFree(): number {
  try {
    const p = platform();
    if (p === 'win32') {
      const output = tryExec('wmic logicaldisk get freespace /format:value');
      if (output) {
        const match = output.match(/FreeSpace=(\d+)/);
        return match ? Math.floor(parseInt(match[1]!, 10) / (1024 * 1024)) : 0;
      }
    } else {
      const output = tryExec("df -m / | tail -1 | awk '{print $4}'");
      return output ? parseInt(output, 10) || 0 : 0;
    }
  } catch { /* ignore */ }
  return 0;
}

let cachedProfile: EnvironmentProfile | null = null;

/**
 * Last-good on-disk profile. Probing runs ~7 `which`/`--version` execSync calls
 * and measured 0.28–1.27s per cold start (2026-12-23 runtime log); the first
 * agent's `start()` awaits it, and the probes are flaky under load (the same
 * machine reported 4 vs 7 tools across restarts, which also churns the system
 * prompt prefix cache). Persisting the last good profile makes the first call
 * instant and moves the probes to a background refresh.
 */
const PROFILE_CACHE_FILENAME = 'environment-profile-cache.json';

/** Test seam: swap the home directory the last-good cache lives in. */
export function setEnvironmentProfileCacheDir(dir: string | null): void {
  cacheDirOverride = dir;
}
let cacheDirOverride: string | null = null;

function profileCachePath(): string {
  return cacheDirOverride !== null
    ? join(cacheDirOverride, PROFILE_CACHE_FILENAME)
    : markusPath(PROFILE_CACHE_FILENAME);
}

/** Read the persisted last-good profile. Never throws; null when absent/corrupt. */
function readPersistedProfile(): EnvironmentProfile | null {
  try {
    const raw = readFileSync(profileCachePath(), 'utf-8');
    const parsed = JSON.parse(raw) as EnvironmentProfile;
    if (!parsed || typeof parsed !== 'object' || !parsed.os || !Array.isArray(parsed.tools)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Persist the last-good profile for the next cold start. Never throws. */
function persistProfile(profile: EnvironmentProfile): void {
  try {
    const path = profileCachePath();
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(profile), 'utf-8');
  } catch (err) {
    log.warn('Failed to persist environment profile cache', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Run the full probe suite (execSync-heavy; the part worth moving off the hot path). */
function runDetection(workdir?: string): EnvironmentProfile {
  log.info('Detecting runtime environment...');
  const start = Date.now();

  const profile: EnvironmentProfile = {
    os: { platform: platform(), arch: arch(), release: release() },
    shell: detectShell(),
    homedir: homedir(),
    workdir: workdir ?? process.cwd(),
    tools: detectTools(),
    browsers: detectBrowsers(),
    runtimes: detectRuntimes(),
    packageManagers: detectPackageManagers(),
    resources: {
      cpuCores: cpus().length,
      memoryMB: Math.floor(totalmem() / (1024 * 1024)),
      diskFreeMB: detectDiskFree(),
    },
    detectedAt: new Date().toISOString(),
  };

  cachedProfile = profile;
  persistProfile(profile);
  const elapsed = Date.now() - start;
  log.info('Environment detection complete', {
    os: `${profile.os.platform} ${profile.os.arch}`,
    tools: profile.tools.length,
    runtimes: profile.runtimes.length,
    browsers: profile.browsers.length,
    elapsedMs: elapsed,
  });

  return profile;
}

export async function detectEnvironment(workdir?: string): Promise<EnvironmentProfile> {
  if (cachedProfile && Date.now() - new Date(cachedProfile.detectedAt).getTime() < 300_000) {
    return cachedProfile;
  }

  // Cold start: serve the persisted last-good profile instantly and refresh in
  // the background, so the first agent's start() never blocks on the probes.
  const persisted = readPersistedProfile();
  if (persisted) {
    cachedProfile = persisted;
    log.info('Environment profile served from last-good cache; refreshing in background');
    void Promise.resolve().then(() => runDetection(workdir));
    return persisted;
  }

  return runDetection(workdir);
}

export function clearEnvironmentCache(): void {
  cachedProfile = null;
}
