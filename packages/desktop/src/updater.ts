import { app, BrowserWindow, dialog, shell } from 'electron';
import { getUiLocale } from './ui-locale.js';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { compareVersions } from '@markus/shared';
import { setAppQuitting } from './app-lifecycle.js';
import {
  INITIAL_CHECK_DELAY_MS,
  UP_TO_DATE_VISIBLE_MS,
  channelNameFor,
  channelPolicy,
  type ChannelPolicy,
  initialUpdateState,
  nextCheckIntervalMs,
  reduceUpdateState,
  resolveUpdaterSupport,
  type UpdateEvent,
  type UpdateState,
} from './update-policy.js';

/**
 * The single IO shell around electron-updater.
 *
 * Everything here is wiring; every decision lives in `update-policy.ts` so it
 * can be tested without launching Electron. Do NOT add a second caller of
 * `electron-updater` anywhere else (the menu used to import it directly and
 * bypassed this state machine — that is exactly the "two writers" shape we are
 * removing).
 */

/** Minimal structural type of the bits we use, so we never import at module load. */
interface AutoUpdaterHandle {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall: boolean;
  /**
   * Point the updater at a feed that is not the one baked into app-update.yml.
   * Accepts any publish configuration (generic needs `url`, github needs
   * `owner`/`repo`), so the fallback feed can be swapped in without a second type.
   */
  setFeedURL(options: { provider: string; url?: string; owner?: string; repo?: string }): void;
  /**
   * Where the provider config is read from. Defaults to
   * `<resources>/app-update.yml`, which does not exist in builds packaged with
   * `--publish never` — and its absence is fatal in the DOWNLOAD path, not in the
   * check path: `getOrCreateDownloadHelper()` reads
   * `(await configOnDisk.value).updaterCacheDirName`. So "check for updates"
   * answers fine and the first real update dies.
   */
  updateConfigPath: string | null;
  /** Feed channel: `latest` for stable builds, `rc` for candidates. */
  channel: string;
  /** Follow the prerelease channel (GitHub provider only; harmless with generic). */
  allowPrerelease: boolean;
  logger: unknown;
  on(event: string, listener: (...args: never[]) => void): void;
  checkForUpdates(): Promise<{ updateInfo?: { version?: string } } | null>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

/**
 * Where the desktop app reads its update feed.
 *
 * The website wildcard-forwards `/releases/*` to the R2 bucket (verified
 * 2026-11-27), so this URL stays valid when a custom domain is attached later —
 * the client never needs to know which storage backend answers.
 */
const UPDATE_FEED_URL = 'https://markus.global/releases/';

/**
 * Secondary feed. Every release still publishes its artifacts to the GitHub
 * Release, so it is a ready-made fallback for a storage/domain outage — without
 * it, one CDN problem would mean no install can ever learn about an update.
 */
const GITHUB_FEED = { provider: 'github', owner: 'markus-global', repo: 'markus' };

/**
 * Guarantee a provider config on disk and return its path.
 *
 * Released builds get one from electron-builder. Locally packaged builds
 * (`--publish never`) do not, and the resulting failure is quiet and misleading:
 * the check says "up to date" happily, then the download helper cannot read
 * `configOnDisk` and throws. Writing the file ourselves removes the difference
 * between a release build and a self-built one.
 */
function ensureUpdateConfig(): string {
  const dir = join(homedir(), '.markus');
  const file = join(dir, 'app-update.yml');
  const body = [
    'provider: generic',
    `url: ${UPDATE_FEED_URL}`,
    // Must match electron-builder's value, or the download cache would move and
    // every restart would forget a package it already downloaded.
    "updaterCacheDirName: '@markusdesktop-updater'",
    '',
  ].join('\n');
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(file, body, 'utf-8');
  } catch (err) {
    log(`could not write updater config: ${err instanceof Error ? err.message : String(err)}`);
  }
  return file;
}

let state: UpdateState = initialUpdateState();
/**
 * Was the check in flight asked for by the user?
 *
 * "You are up to date" is an answer someone deserves only when they asked. The
 * 4-hourly background pass must stay silent, or the menu would announce it at a
 * user who never requested anything.
 */
let manualCheck = false;
let updater: AutoUpdaterHandle | null = null;
let consecutiveFailures = 0;
let checkTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;

export function getUpdateState(): UpdateState {
  return state;
}

type UpdateStateListener = (state: UpdateState) => void;
const stateListeners = new Set<UpdateStateListener>();

/**
 * Subscribe to update-state transitions inside the main process.
 *
 * The renderer gets these over IPC; the native menu cannot, so it subscribes
 * here and rebuilds its item labels (check → downloading → restart). Same state,
 * same transitions — a second *view*, never a second source.
 */
export function subscribeUpdateState(listener: UpdateStateListener): () => void {
  stateListeners.add(listener);
  return () => { stateListeners.delete(listener); };
}

function log(message: string): void {
  // `MARKUS_UPDATE_DEBUG=1` is a permanent, switchable diagnostic facility (not
  // a temporary probe): when a user reports "update never arrives", this is the
  // only way to see which stage failed on their machine.
  if (process.env['MARKUS_UPDATE_DEBUG'] === '1') {
    // console.warn rather than console.log: the lint config allows warn/error
    // only, and this channel is diagnostics, not product output.
    console.warn(`[updater] ${message}`);
  }
}

function broadcast(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('update:state', state);
  }
  // In-process listeners (the native menu) follow the same state. Guarded so a
  // listener throwing can never break the state machine.
  for (const listener of stateListeners) {
    try {
      listener(state);
    } catch (err) {
      log(`state listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function publish(event: UpdateEvent): void {
  const next = reduceUpdateState(state, event);
  if (next === state) return; // no-op transitions must not wake the renderer
  state = next;
  log(`state → ${state.phase}${state.version ? ` v${state.version}` : ''}${state.percent !== null ? ` ${state.percent}%` : ''}${state.error ? ` (${state.error})` : ''}`);
  broadcast();
}

/**
 * macOS cannot swap a bundle that is not in /Applications: Squirrel.Mac fails
 * when the app runs translocated from a mounted DMG. We surface it instead of
 * letting the install fail silently at quit time.
 */
function isOutsideApplicationsFolder(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    return app.isInApplicationsFolder() === false;
  } catch {
    return false;
  }
}

function scheduleNextCheck(delayMs: number): void {
  if (checkTimer) clearTimeout(checkTimer);
  checkTimer = setTimeout(() => {
    checkTimer = null;
    void runCheck();
  }, delayMs);
  // Never keep the process alive just to poll for updates.
  checkTimer.unref?.();
}

/** Apply the channel/allowPrerelease pair implied by the policy. */
function applyChannel(policy: ChannelPolicy): void {
  if (!updater) return;
  updater.channel = channelNameFor(policy);
  updater.allowPrerelease = policy.isPrerelease;
}

/** One probe pass against whatever feed is currently configured. */
async function probe(policy: ChannelPolicy): Promise<void> {
  if (!updater) return;
  if (!policy.probeStableFirst) {
    await updater.checkForUpdates();
    return;
  }
  // Graduation: a candidate must be able to leave the candidate channel once the
  // final X.Y.Z ships, so probe the STABLE feed first and only fall back to the
  // candidate feed when stable is not newer. Two files, one directory.
  updater.channel = 'latest';
  updater.allowPrerelease = false;
  try {
    const stable = await updater.checkForUpdates();
    const stableVersion = stable?.updateInfo?.version;
    if (stableVersion && compareVersions(stableVersion, app.getVersion()) > 0) {
      log(`graduating from candidate to stable v${stableVersion}`);
      return;
    }
  } catch (err) {
    // Nothing stable is published on this feed yet — must not abort the
    // candidate check.
    log(`stable probe failed (${err instanceof Error ? err.message : String(err)}) — staying on the candidate channel`);
  }
  updater.channel = 'rc';
  updater.allowPrerelease = true;
  await updater.checkForUpdates();
}

async function runCheck(): Promise<void> {
  if (!updater) return;
  const policy = channelPolicy(app.getVersion());
  try {
    publish({ type: 'checking' });
    await probe(policy);
    consecutiveFailures = 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`primary feed failed (${message}) — retrying against the GitHub release feed`);
    try {
      updater.setFeedURL(GITHUB_FEED);
      applyChannel(policy);
      await probe(policy);
      consecutiveFailures = 0;
    } catch (fallbackErr) {
      consecutiveFailures += 1;
      const fallbackMessage = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      log(`fallback feed failed too (${fallbackMessage})`);
      publish({ type: 'error', message: fallbackMessage });
    } finally {
      // Always restore the primary feed for the next cycle.
      updater.setFeedURL({ provider: 'generic', url: UPDATE_FEED_URL });
      applyChannel(policy);
    }
  }
  scheduleNextCheck(nextCheckIntervalMs(consecutiveFailures));
}

/** Manual "Check for Updates…" — resolves once the check settles. */
export async function checkForUpdatesNow(): Promise<UpdateState> {
  if (!updater) {
    return { ...state, error: state.error ?? 'updater-unavailable' };
  }
  manualCheck = true;
  try {
    await runCheck();
  } finally {
    manualCheck = false;
  }
  // "Up to date" is feedback about an action, not a state to live in: hand the
  // entry back so it becomes clickable again without the user having to reopen
  // the popover.
  if (state.phase === 'up-to-date') {
    setTimeout(() => {
      if (state.phase === 'up-to-date') publish({ type: 'idle' });
    }, UP_TO_DATE_VISIBLE_MS).unref?.();
  }
  return state;
}

export interface InstallResult {
  ok: boolean;
  error?: 'updater-unavailable' | 'no-update-ready' | 'move-to-applications-required';
}

/**
 * Restart into the downloaded update. `isSilent=false` shows the installer UI
 * where the platform has one; `isForceRunAfter=true` relaunches the app so the
 * user lands back where they were.
 */
/** Tell the user why "restart to upgrade" cannot work, and what to do about it. */
async function showMoveToApplicationsDialog(): Promise<void> {
  const zh = getUiLocale() === 'zh-CN';
  try {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: zh ? '请先把 Markus 移到「应用程序」文件夹' : 'Move Markus into Applications first',
      detail: zh
        ? '当前运行的是开发构建（不在「应用程序」中），系统无法替换它，所以更新装不上。\n\n把 Markus.app 拖进「应用程序」后再点一次「重启升级版本」。'
        : 'This copy runs from a build directory, so macOS cannot replace it and the update cannot be installed.\n\nMove Markus.app into Applications, then click "Restart to upgrade" again.',
      buttons: zh ? ['在访达中显示', '知道了'] : ['Show in Finder', 'OK'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) {
      shell.showItemInFolder(app.getPath('exe'));
    }
  } catch (err) {
    log(`could not show move-to-applications dialog: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function installUpdateNow(): InstallResult {
  if (!updater) return { ok: false, error: 'updater-unavailable' };
  if (state.phase !== 'ready') return { ok: false, error: 'no-update-ready' };
  if (state.requiresMoveToApplications) {
    // Squirrel.Mac can only replace an app in /Applications. When the bundle runs
    // from a build directory (dist-electron, a DMG mount, a temp copy) the install
    // is impossible — and refusing silently is what makes the menu item look like
    // a dead button. Say it, and offer the one action that unblocks it.
    log('install refused: bundle is outside /Applications');
    void showMoveToApplicationsDialog();
    return { ok: false, error: 'move-to-applications-required' };
  }
  log('install requested by user → quitAndInstall');
  // Mark the app as quitting BEFORE Electron starts terminating. The main window
  // hides itself on 'close' while `isAppQuitting()` is false, so without this the
  // window disappears into the tray and the process keeps running — which looks
  // exactly like "the restart button does nothing" (observed on 0.12.5-rc.1).
  try {
    setAppQuitting(true);
  } catch (err) {
    log(`could not mark app as quitting: ${String(err)}`);
  }
  // Defer so the IPC reply reaches the renderer before the window goes away.
  setImmediate(() => {
    try {
      updater?.quitAndInstall(false, true);
    } catch (err) {
      // Never leave the app marked as quitting if the installer refused to start:
      // that would make the close button stop working.
      try { setAppQuitting(false); } catch { /* ignore */ }
      publish({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  });
  // Permanent diagnostic: if the process is still alive this long after asking the
  // installer to run, the quit path was blocked by something in the app.
  setTimeout(() => log('still alive 5s after quitAndInstall — quit path blocked'), 5000).unref?.();
  return { ok: true };
}

async function start(): Promise<void> {
  const support = resolveUpdaterSupport({
    platform: process.platform,
    isMas: process.env['MARKUS_MAS'] === 'true',
    isPackaged: app.isPackaged,
    // electron-updater only updates Linux via AppImageUpdater, which needs this
    // to know which file to replace. A deb/rpm install has no writable AppImage.
    appImagePath: process.env['APPIMAGE'],
  });
  if (!support.supported) {
    log(`skipped: ${support.reason}`);
    return;
  }

  const mod = await import('electron-updater');
  const candidate = (mod.autoUpdater ?? (mod as unknown as { default?: { autoUpdater?: AutoUpdaterHandle } }).default?.autoUpdater) as
    | AutoUpdaterHandle
    | undefined;
  if (!candidate || typeof candidate.checkForUpdates !== 'function') {
    console.warn('[updater] electron-updater unavailable — auto-update disabled');
    return;
  }
  updater = candidate;

  if (process.env['MARKUS_UPDATE_DEBUG'] === '1') {
    updater.logger = console;
  }

  // Download in the background for everyone; whether it installs without asking
  // is the channel policy's call (candidates wait for an explicit restart).
  const policy = channelPolicy(app.getVersion());
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = policy.installOnQuit;
  updater.autoRunAppAfterInstall = true;
  updater.allowPrerelease = policy.isPrerelease;
  updater.channel = channelNameFor(policy);
  // The baked app-update.yml still says `github`: that config is also what makes
  // electron-builder GENERATE latest*.yml, and pairing `--publish never` with
  // `provider: generic` silently produced no feed at all (rc.4). So the build
  // side stays on github and the READ side is redirected here — one writer, in
  // this file.
  // Config first, then the feed override: the config supplies
  // `updaterCacheDirName`, which the download path reads unconditionally, and a
  // local `--publish never` build has no app-update.yml at all.
  updater.updateConfigPath = ensureUpdateConfig();
  updater.setFeedURL({ provider: 'generic', url: UPDATE_FEED_URL });

  updater.on('checking-for-update', () => publish({ type: 'checking' }));
  updater.on('update-available', ((info: { version: string }) => {
    publish({ type: 'available', version: info.version });
  }) as (...args: never[]) => void);
  updater.on('update-not-available', () => {
    if (manualCheck) {
      publish({ type: 'up-to-date' });
    } else {
      publish({ type: 'not-available' });
    }
  });
  updater.on('download-progress', ((progress: { percent: number }) => {
    publish({ type: 'progress', percent: progress.percent });
  }) as (...args: never[]) => void);
  updater.on('update-downloaded', ((info: { version: string }) => {
    publish({ type: 'downloaded', version: info.version });
    if (isOutsideApplicationsFolder()) {
      log('downloaded but bundle is outside /Applications — install will need a move');
      publish({ type: 'location-blocked' });
    }
  }) as (...args: never[]) => void);
  updater.on('error', ((err: Error) => {
    consecutiveFailures += 1;
    publish({ type: 'error', message: err.message });
  }) as (...args: never[]) => void);

  scheduleNextCheck(INITIAL_CHECK_DELAY_MS);
}

/**
 * Idempotent: the first call starts the updater, later calls are no-ops. Safe to
 * call from every window-creation path.
 */
export function setupAutoUpdater(): void {
  if (started) return;
  started = true;
  void start().catch((err: unknown) => {
    console.error('[updater] failed to start:', err instanceof Error ? err.message : String(err));
  });
}
