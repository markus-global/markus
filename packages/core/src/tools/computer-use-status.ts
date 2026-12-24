/**
 * Computer Use settings page backend helpers.
 *
 * - `getComputerUseStatus` is the cheap "what is installed" check (no helper or
 *   desktop access): platform support, DSH CLI, cua-mcp profile, skill + agents.
 * - `probeComputerUseCapabilities` starts the same MCP server agents use and asks
 *   `cua.getCapabilities()` for Accessibility / Screen Recording permission state.
 * - `openComputerUsePermissionSettings` opens the macOS Privacy panes.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir, release as osRelease } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createLogger, type MCPServerConfig } from '@markus/shared';
import { MCPClientManager } from './mcp-client.js';

const execFileAsync = promisify(execFile);
const log = createLogger('computer-use-status');

export interface ComputerUseAgentRef {
  id: string;
  name: string;
}

export interface ComputerUseStatus {
  platform: string;
  platformLabel: string;
  platformSupported: boolean;
  dsh: { available: boolean; path?: string; version?: string; source?: 'bundled' | 'cli' };
  profile: { exists: boolean };
  skillAvailable: boolean;
  assignedAgents: ComputerUseAgentRef[];
}

export interface ComputerUseCapabilitiesResult {
  ok: boolean;
  platform?: string;
  accessibility?: boolean;
  screenRecording?: boolean;
  sessionLocked?: boolean | null;
  systemInput?: boolean;
  /** macOS helper app (the copy in Application Support once launched) the permissions must belong to. */
  helperAppPath?: string;
  error?: string;
}

export type ComputerUsePermissionPane = 'accessibility' | 'screen-recording';

/**
 * macOS: Darwin 23 = macOS 14 (Sonoma). Windows: build 22000 = Windows 11.
 * DSH's cua-mcp provider supports exactly macOS 14+ and Windows 11 (x64).
 */
export function describeComputerUsePlatform(
  platform: string = process.platform,
  release: string = osRelease(),
): { label: string; supported: boolean } {
  if (platform === 'darwin') {
    const darwinMajor = Number.parseInt(release.split('.')[0] ?? '', 10);
    // macOS 11–15 were Darwin 20–24 (`-9`); macOS 26 (Tahoe, Darwin 25)
    // switched to year-based version names (`Darwin + 1` from there on).
    const version = Number.isFinite(darwinMajor)
      ? (darwinMajor >= 25 ? darwinMajor + 1 : darwinMajor - 9)
      : NaN;
    return {
      label: Number.isFinite(version) ? `macOS ${version}` : 'macOS',
      supported: Number.isFinite(version) ? version >= 14 : true,
    };
  }
  if (platform === 'win32') {
    const build = Number.parseInt(release.split('.')[2] ?? '', 10);
    const isWin11 = Number.isFinite(build) ? build >= 22_000 : true;
    return { label: isWin11 ? 'Windows 11' : 'Windows', supported: isWin11 };
  }
  return { label: platform === 'linux' ? 'Linux' : platform || 'unknown', supported: false };
}

function isRunnable(file: string, platform: string): boolean {
  if (!existsSync(file)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Mirrors templates/skills/computer-use/cua-mcp-server.mjs path resolution. */
export function resolveDshBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | undefined {
  const override = (env.MARKUS_CUA_DSH || env.DSH_CUA_BIN || '').trim();
  if (override) return isRunnable(override, platform) ? override : undefined;

  const names = platform === 'win32' ? ['dsh.exe', 'dsh.cmd', 'dsh.bat', 'dsh'] : ['dsh'];
  const pathValue = env.PATH ?? env.Path ?? '';
  const pathDirs = pathValue.split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  const candidates: string[] = [];
  for (const dir of pathDirs) {
    for (const name of names) candidates.push(join(dir, name));
  }
  candidates.push(
    '/opt/homebrew/bin/dsh',
    '/usr/local/bin/dsh',
    join(homedir(), '.local', 'bin', 'dsh'),
    join(homedir(), '.npm-global', 'bin', 'dsh'),
  );
  if (platform === 'win32' && env.APPDATA) {
    candidates.unshift(
      join(env.APPDATA, 'npm', 'dsh.cmd'),
      join(env.APPDATA, 'npm', 'dsh.exe'),
    );
  }
  return candidates.find((candidate) => isRunnable(candidate, platform));
}

export async function getDshVersion(dshPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(dshPath, ['--version'], {
      timeout: 5000,
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    return String(stdout).trim().split(/\r?\n/).find(Boolean)?.slice(0, 120);
  } catch {
    return undefined;
  }
}

export interface BundledCuaRuntime {
  dir: string;
  bin: string;
  version?: string;
}

/**
 * The minimal DSH Computer Use runtime built by scripts/prepare-dsh-cua-runtime.mjs.
 * Desktop main sets MARKUS_CUA_RUNTIME / MARKUS_TEMPLATES_DIR; the repo/compiled
 * module paths cover a dev checkout after `pnpm --filter @markus/desktop build:electron`.
 */
export function resolveBundledCuaRuntime(
  env: NodeJS.ProcessEnv = process.env,
  opts: { includeDefaultRoots?: boolean } = {},
): BundledCuaRuntime | undefined {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    env.MARKUS_CUA_RUNTIME?.trim(),
    env.MARKUS_TEMPLATES_DIR?.trim()
      ? join(env.MARKUS_TEMPLATES_DIR.trim(), '..', 'dsh-cua')
      : undefined,
  ];
  if (opts.includeDefaultRoots !== false) {
    candidates.push(
      resolve(moduleDir, '..', '..', '..', 'desktop', 'dist', 'dsh-cua'),
      join(process.cwd(), 'packages', 'desktop', 'dist', 'dsh-cua'),
      join(process.cwd(), 'packages', 'cli', 'dist', 'dsh-cua'),
    );
  }
  for (const dir of candidates) {
    if (!dir) continue;
    const bin = join(dir, 'dsh-cli', 'lib', 'bin.js');
    if (!existsSync(bin)) continue;
    let version: string | undefined;
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'dsh-cli', 'package.json'), 'utf8')) as { version?: unknown };
      if (typeof manifest.version === 'string') version = manifest.version;
    } catch {
      // version is display-only; a runtime without a readable manifest is still usable
    }
    return { dir, bin, ...(version ? { version } : {}) };
  }
  return undefined;
}

export async function getComputerUseStatus(opts: {
  skillAvailable: boolean;
  assignedAgents: ComputerUseAgentRef[];
  platform?: string;
  release?: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit runtime override (tests): null disables bundled-runtime detection. */
  bundledRuntime?: BundledCuaRuntime | null;
}): Promise<ComputerUseStatus> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const platformInfo = describeComputerUsePlatform(platform, opts.release);
  const bundled = opts.bundledRuntime === undefined
    ? resolveBundledCuaRuntime(env)
    : opts.bundledRuntime;
  const dshPath = resolveDshBinary(env, platform);
  const version = bundled?.version ?? (dshPath ? await getDshVersion(dshPath) : undefined);
  const dshHome = env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return {
    platform,
    platformLabel: platformInfo.label,
    platformSupported: platformInfo.supported,
    dsh: {
      available: !!(bundled || dshPath),
      ...(bundled ? { path: bundled.bin, source: 'bundled' as const } : dshPath ? { path: dshPath, source: 'cli' as const } : {}),
      ...(version ? { version } : {}),
    },
    profile: { exists: existsSync(join(dshHome, 'profiles', 'cua-mcp')) },
    skillAvailable: opts.skillAvailable,
    assignedAgents: opts.assignedAgents,
  };
}

/**
 * The `.app` macOS actually attributes Accessibility / Screen Recording to.
 * DSH copies the signed helper out of the nested app bundle to
 * `~/Library/Application Support/Markus Desktop/Computer Use/<sha256>/`
 * before launching it; multiple generations can coexist there and look alike
 * in System Settings.
 */
export function resolveCuaHelperAppPath(
  env: NodeJS.ProcessEnv = process.env,
  opts: { includeDefaultRoots?: boolean } = {},
): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const runtime = resolveBundledCuaRuntime(env, opts);
  if (!runtime) return undefined;
  try {
    const arch = process.arch === 'x64' ? 'x64' : 'arm64';
    const binDir = join(
      runtime.dir, 'node_modules', '@deepseek-ai', 'dsh-cua-macos',
      'native', 'bin', `darwin-${arch}`,
    );
    const receipt = JSON.parse(readFileSync(join(binDir, 'current.json'), 'utf8')) as { bundle?: unknown };
    if (typeof receipt.bundle !== 'string') return undefined;
    const bundle = receipt.bundle;
    // Current runtime builds rebrand the helper to Markus Computer Use; the
    // DSH name remains a fallback for older runtimes / unit-test fixtures.
    const bundledApp = ['Markus Computer Use.app', 'DSH Computer Use.app']
      .map((name) => join(binDir, bundle, name))
      .find((candidate) => existsSync(join(candidate, 'Contents', 'MacOS', 'dsh-cua-native')));
    if (!bundledApp) return undefined;
    const executable = join(bundledApp, 'Contents', 'MacOS', 'dsh-cua-native');
    const runtimeKey = createHash('sha256').update(readFileSync(executable)).digest('hex');
    const support = join(homedir(), 'Library', 'Application Support');
    const appName = basename(bundledApp);
    const sharedApp = [
      join(support, 'Markus Desktop', 'Computer Use', runtimeKey, appName),
      // Older builds / an independently installed DSH helper used this root.
      join(support, 'DeepSeek Harness', 'Computer Use', runtimeKey, appName),
    ].find((candidate) => existsSync(candidate));
    return sharedApp ?? bundledApp;
  } catch {
    return undefined;
  }
}

function parseCapabilityObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to the brace slice for notice-prefixed output
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // not JSON
    }
  }
  return undefined;
}

/** Parse the text emitted by `inspect(JSON.stringify(await cua.getCapabilities()))`. */
export function capabilitiesResultFromText(raw: string): ComputerUseCapabilitiesResult {
  const text = raw.trim();
  if (!text) return { ok: false, error: 'Empty capability result' };
  if (/^code run failed/i.test(text)) return { ok: false, error: text.slice(0, 800) };
  const caps = parseCapabilityObject(text);
  if (!caps) return { ok: false, error: `Unexpected capability result: ${text.slice(0, 300)}` };

  const permissions = caps.permissions && typeof caps.permissions === 'object'
    ? caps.permissions as Record<string, unknown>
    : {};
  const result: ComputerUseCapabilitiesResult = {
    ok: true,
    accessibility: permissions.accessibility === true,
    screenRecording: permissions.screenRecording === true,
  };
  if (typeof caps.platform === 'string') result.platform = caps.platform;
  if (typeof caps.sessionLocked === 'boolean' || caps.sessionLocked === null) {
    result.sessionLocked = caps.sessionLocked;
  }
  if (typeof caps.systemInput === 'boolean') result.systemInput = caps.systemInput;
  return result;
}

const PROBE_TIMEOUT_MS = 30_000;

/**
 * Ask the same MCP server agents use for observed capabilities. The probe
 * strips `machineLock` so opening the settings page never races a real agent
 * for the desktop lock, and uses a shorter tools/call ceiling.
 */
async function probeCapabilitiesOnce(
  config: MCPServerConfig,
): Promise<ComputerUseCapabilitiesResult> {
  const manager = new MCPClientManager();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const scopeId = `settings-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const probeConfig: MCPServerConfig = {
      ...config,
      callTimeoutMs: Math.min(config.callTimeoutMs ?? PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS),
    };
    delete probeConfig.machineLock;

    const work = (async (): Promise<ComputerUseCapabilitiesResult> => {
      await manager.connectServerScoped('cua', probeConfig, scopeId);
      const result = await manager.callToolScoped('cua', scopeId, 'cua_run_code', {
        code: 'inspect(JSON.stringify(await cua.getCapabilities()))',
        description: 'Read Computer Use capability flags',
        timeoutMs: 20_000,
      });
      return capabilitiesResultFromText(typeof result === 'string' ? result : result.content);
    })();
    work.catch(() => {});

    const timeout = new Promise<ComputerUseCapabilitiesResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: `Computer Use capability check timed out after ${PROBE_TIMEOUT_MS / 1000}s` }),
        PROBE_TIMEOUT_MS + 2000,
      );
      timer.unref?.();
    });
    const result = await Promise.race([work, timeout]);
    const helperAppPath = resolveCuaHelperAppPath();
    if (helperAppPath) result.helperAppPath = helperAppPath;
    return result;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
    await manager.disconnectAll().catch((err) => {
      log.debug('Computer Use status probe disconnect failed', { error: String(err) });
    });
  }
}

/**
 * Probe capabilities, but when a Settings permission request was just granted
 * for the running helper, end that request's connection and probe with a fresh
 * helper. macOS only delivers a Screen Recording grant to a new process, so a
 * still-open request connection would otherwise keep reporting the old grant.
 */
export async function probeComputerUseCapabilities(
  config: MCPServerConfig,
): Promise<ComputerUseCapabilitiesResult> {
  const active = activePermissionRequest;
  const result = await probeCapabilitiesOnce(config);
  if (!active || active !== activePermissionRequest || !result.ok) return result;
  const granted = active.pane === 'accessibility'
    ? result.accessibility === true
    : result.screenRecording === true;
  if (!granted) return result;
  await closeActivePermissionRequest();
  await new Promise((resolve) => setTimeout(resolve, 350));
  return probeCapabilitiesOnce(config);
}

export interface ComputerUsePermissionRequestResult {
  ok: boolean;
  accessibility?: boolean;
  screenRecording?: boolean;
  error?: string;
}

const PERMISSION_REQUEST_KEEPALIVE_MS = 10 * 60 * 1000;
let activePermissionRequest: {
  manager: MCPClientManager;
  timer: ReturnType<typeof setTimeout>;
  pane: ComputerUsePermissionPane;
} | undefined;
let permissionRequestQueue: Promise<void> = Promise.resolve();

async function closeActivePermissionRequest(): Promise<void> {
  const active = activePermissionRequest;
  if (!active) return;
  activePermissionRequest = undefined;
  clearTimeout(active.timer);
  await active.manager.disconnectAll().catch((err) => {
    log.debug('Computer Use permission request cleanup failed', { error: String(err) });
  });
}

export function requestComputerUsePermission(
  config: MCPServerConfig,
  pane: ComputerUsePermissionPane,
  locale = 'en',
): Promise<ComputerUsePermissionRequestResult> {
  const run = permissionRequestQueue.then(
    () => requestPermissionInner(config, pane, locale),
    () => requestPermissionInner(config, pane, locale),
  );
  permissionRequestQueue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Ask the DSH provider to show its native drag guide for a permission. The MCP
 * connection must stay alive while the guide is visible (the guide owns this
 * request), so we keep the manager for 10 minutes instead of using a short
 * probe. Requesting never grants the permission by itself.
 */
async function requestPermissionInner(
  config: MCPServerConfig,
  pane: ComputerUsePermissionPane,
  locale: string,
): Promise<ComputerUsePermissionRequestResult> {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Computer Use system permission requests are only available on macOS' };
  }
  await closeActivePermissionRequest();
  const manager = new MCPClientManager();
  const scopeId = `settings-permission-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const requestConfig: MCPServerConfig = {
      ...config,
      callTimeoutMs: Math.min(config.callTimeoutMs ?? PROBE_TIMEOUT_MS, PROBE_TIMEOUT_MS),
    };
    delete requestConfig.machineLock;
    await manager.connectServerScoped('cua', requestConfig, scopeId);
    const result = await manager.callToolScoped('cua', scopeId, 'cua_request_permission', {
      permission: pane === 'accessibility' ? 'accessibility' : 'screenRecording',
      locale,
    });
    const text = typeof result === 'string' ? result : result.content;
    let state: Record<string, unknown>;
    try {
      state = JSON.parse(text) as Record<string, unknown>;
    } catch {
      await manager.disconnectAll().catch(() => {});
      return { ok: false, error: `Computer Use permission request failed: ${text.slice(0, 500)}` };
    }
    if (state.platform !== 'darwin' || typeof state.accessibility !== 'boolean' || typeof state.screenRecording !== 'boolean') {
      await manager.disconnectAll().catch(() => {});
      return { ok: false, error: 'Unexpected Computer Use permission response' };
    }
    const timer = setTimeout(() => {
      void closeActivePermissionRequest();
    }, PERMISSION_REQUEST_KEEPALIVE_MS);
    timer.unref?.();
    activePermissionRequest = { manager, timer, pane };
    return {
      ok: true,
      accessibility: state.accessibility,
      screenRecording: state.screenRecording,
    };
  } catch (err) {
    await manager.disconnectAll().catch(() => {});
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const MACOS_PRIVACY_PANES: Record<ComputerUsePermissionPane, string> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
};

export async function openComputerUsePermissionSettings(
  pane: ComputerUsePermissionPane,
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Computer Use system permission settings are only available on macOS' };
  }
  try {
    await execFileAsync('open', [MACOS_PRIVACY_PANES[pane]], { timeout: 5000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Reveal the exact helper app in Finder so it can be dragged into the permission list. */
export async function revealComputerUseHelperApp(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Computer Use helper settings are only available on macOS' };
  }
  const appPath = resolveCuaHelperAppPath(env);
  if (!appPath) return { ok: false, error: 'Markus Computer Use helper app not found' };
  try {
    await execFileAsync('open', ['-R', appPath], { timeout: 5000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
