import { app, BrowserWindow, shell, dialog } from 'electron';
import { setChromiumProxyApplier, SPLASH_COPY, splashStatus } from '@markus/shared';
import { getUiLocale } from './ui-locale.js';
import { getStoredTheme, resolveSplashTheme } from './ui-theme.js';
import { applyEmbeddedBrowserProxy } from './embedded-browser.js';
import { join } from 'node:path';
import { startMarkusBackend, shutdownBackend } from './backend.js';
import { createMainWindow, getMainWindow, restoreOrCreateWindow } from './window.js';
import { setupMenu } from './menu.js';
import { setupTray, destroyTray } from './tray.js';
import { setupIpcHandlers } from './ipc-handlers.js';
import { setupAutoUpdater, subscribeUpdateState } from './updater.js';
import { registerProtocol, handleSecondInstanceArgs, consumePendingLaunchUrl, setProtocolBackendUrl } from './protocol.js';
import { startNotificationBridge, stopNotificationBridge } from './notifications.js';
import { ensureWindowsShortcuts } from './windows-shortcuts.js';
import { setAppQuitting } from './app-lifecycle.js';
import { installBundledCli, markusBinDir, withMarkusBinOnPath } from './cli-shim.js';
import { decideBackendAction } from './version-compare.js';
import { detectHiddenLaunch } from './hidden-launch.js';

app.setName('Markus');

const IS_MAS = process.env['MARKUS_MAS'] === 'true';

interface HealthResult {
  running: boolean;
  version?: string;
}

const APP_VERSION: string = (() => {
  try { return require(join(app.getAppPath(), 'package.json')).version; } catch { return ''; }
})();

async function probeHealth(url: string): Promise<HealthResult> {
  const none: HealthResult = { running: false };
  try {
    const http = await import('node:http');
    return await new Promise<HealthResult>((resolve) => {
      const req = http.default.get(`${url}/api/health`, { timeout: 2000 }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => { body += c; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (data.status === 'ok') {
              resolve({ running: true, version: data.version });
              return;
            }
          } catch { /* not Markus */ }
          resolve(none);
        });
      });
      req.on('error', () => resolve(none));
      req.on('timeout', () => { req.destroy(); resolve(none); });
    });
  } catch { return none; }
}

async function stopPortProcess(port: number): Promise<void> {
  const { execSync } = await import('node:child_process');
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

  const getPids = (): string[] => {
    try {
      if (process.platform === 'win32') {
        // Parse Local Address port exactly — `findstr :8056` also matches :18056.
        const out = execSync('netstat -ano -p tcp', { encoding: 'utf-8' });
        const pids: string[] = [];
        for (const line of out.split('\n')) {
          if (!/LISTENING/i.test(line)) continue;
          const parts = line.trim().split(/\s+/);
          // Proto LocalAddress ForeignAddress State PID
          const local = parts[1] ?? '';
          const pid = parts[4];
          const m = /:(\d+)$/.exec(local);
          if (m && Number(m[1]) === port && pid && /^\d+$/.test(pid)) pids.push(pid);
        }
        return [...new Set(pids)];
      }
      return execSync(`lsof -ti :${port} 2>/dev/null`, { encoding: 'utf-8' }).trim().split('\n').filter(Boolean);
    } catch { return []; }
  };

  // Graceful: SIGTERM (Windows: taskkill without /F)
  const pids = getPids();
  if (pids.length === 0) return;
  try {
    if (process.platform === 'win32') {
      for (const pid of pids) execSync(`taskkill /PID ${pid}`, { stdio: 'ignore' });
    } else {
      for (const pid of pids) execSync(`kill ${pid}`, { stdio: 'ignore' });
    }
  } catch { /* process may have already exited */ }

  // Wait up to 5s for graceful exit
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    if (getPids().length === 0) return;
  }

  // Force kill as last resort
  const remaining = getPids();
  if (remaining.length === 0) return;
  try {
    if (process.platform === 'win32') {
      for (const pid of remaining) execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
    } else {
      for (const pid of remaining) execSync(`kill -9 ${pid}`, { stdio: 'ignore' });
    }
  } catch { /* best-effort */ }
  await sleep(1000);
}
let backendReady = false;
let backendUrl = 'http://localhost:8056';

async function waitForBackendHealth(url: string, attempts = 30): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const h = await probeHealth(url);
    if (h.running) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Backend health check failed at ${url}`);
}

// ── Startup instrumentation ─────────────────────────────────────────────────
// T0 = main module evaluation ≈ process start. Every phase below logs its
// offset so one launch attributes the whole "click → UI" span (the backend's
// own [timing] marks only cover startServerCore onwards).
const T0 = Date.now();
const elapsed = (label: string): void => {
  console.log(`[main] +${String(Date.now() - T0).padStart(5)}ms ${label}`);
};

// ── Splash buffering ────────────────────────────────────────────────────────
// The backend chain starts at MODULE scope now (see bootPromise below) — i.e.
// before the splash window exists. Stage updates that arrive too early are
// buffered as SOURCE (step id / en+zh pair, never rendered text) and replayed
// after the splash loads, so the copy is rendered with the locale re-resolved
// once `app` is ready (module-scope getUiLocale() may fall back to 'en' when
// app.getLocale() is not available yet).
type SplashMsg = { kind: 'step'; step: string } | { kind: 'text'; en: string; zh: string };
let pendingSplash: SplashMsg | null = null;

// Splash copy is owned HERE, keyed by the stage id the backend reports: the
// backend's own `message` strings are English diagnostics and belong in the
// log, not on screen (SPLASH_COPY table, shared/locale.ts).
let currentUiLocale = getUiLocale();
const splashStageText = (step: string): string => splashStatus(currentUiLocale, step);
const t = (en: string, zh: string): string => (currentUiLocale === 'zh-CN' ? zh : en);

const updateSplash = (msg: SplashMsg): Promise<void> => {
  const w = getMainWindow();
  if (w && !w.isDestroyed()) {
    const text = msg.kind === 'step' ? splashStageText(msg.step) : t(msg.en, msg.zh);
    return w.webContents.executeJavaScript(
      `document.getElementById('status')&&(document.getElementById('status').textContent=${JSON.stringify(text)})`,
    ).catch(() => {});
  }
  pendingSplash = msg;
  return Promise.resolve();
};

// ── Eager backend boot ──────────────────────────────────────────────────────
// The WHOLE probe → decide → start chain runs at module scope so it overlaps
// Electron's own boot (app-ready typically lands ~1-2s after process start;
// measured 2026-12-23: backend's first log line arrived ~1.4s after the
// process existed). Nothing in the chain needs `app`: config, SQLite, and the
// API server are pure node. The two app-dependent pieces are handled:
//   - MARKUS_TEMPLATES_DIR is set here (app.getAppPath() works pre-ready),
//     before the chain can read templates;
//   - the chromium proxy applier needs `app` for session.setProxy, so it is
//     wrapped with an isReady() guard — installEgress runs ~3s into the chain,
//     long after app-ready in practice, and a skipped sync is re-driven by the
//     OS-proxy watcher anyway.
const templatesDir = join(app.getAppPath().replace('app.asar', 'app.asar.unpacked'), 'dist', 'templates');
process.env['MARKUS_TEMPLATES_DIR'] = templatesDir;
// Bundled minimal DSH Computer Use runtime (node_modules closure + DSH CLI boot
// layer + its own Node 24 binary). Also discoverable relative to templatesDir,
// but set it explicitly so the settings status and the skill launcher agree.
process.env['MARKUS_CUA_RUNTIME'] = join(
  app.getAppPath().replace('app.asar', 'app.asar.unpacked'),
  'dist',
  'dsh-cua',
);
setChromiumProxyApplier((p) => (app.isReady() ? applyEmbeddedBrowserProxy(p) : Promise.resolve()));

type BackendInstance = Awaited<ReturnType<typeof startMarkusBackend>>;

// Single instance lock FIRST: a losing second instance quits at once and must
// not run a backend chain that is about to be torn down.
const gotLock = app.requestSingleInstanceLock();

const bootPromise = gotLock
  ? (async (): Promise<BackendInstance | null> => {
  elapsed('boot chain start (eager, overlaps Electron boot)');
  const port = 8056;
  const health = await probeHealth(backendUrl);
  const action = decideBackendAction(health, APP_VERSION);

  if (action === 'reuse') {
    console.log('[main] reusing existing Markus server (version:', health.version, ', app:', APP_VERSION, ')');
    void updateSplash({ kind: 'text', en: 'Connecting to running server...', zh: '正在连接已运行的服务...' });
    setProtocolBackendUrl(backendUrl);
    backendReady = true;
    return null;
  }

  if (action === 'takeover') {
    console.log('[main] old Markus server detected (', health.version, '→', APP_VERSION, '), restarting...');
    void updateSplash({ kind: 'text', en: 'Restarting server (upgrading)...', zh: '正在重启服务（升级中）...' });
    await stopPortProcess(port);
  }

  // 开库前的自愈（探测 → 备份 → 重建 → 校验 → 替换）全部发生在 startMarkusBackend 里。
  // 大库重建会阻塞主进程数分钟 —— 先把话说明白，别让用户对着不动的界面猜。
  void updateSplash({
    kind: 'text',
    en: 'Checking database… (a large database may take a few minutes on first upgrade)',
    zh: '正在检查数据库…（大库首次升级可能需要几分钟，请勿关闭）',
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  const instance = await startMarkusBackend({
    // Only the step id crosses the boundary: the message is backend English
    // diagnostics and belongs in the log, not on screen.
    onProgress: (step) => { void updateSplash({ kind: 'step', step }); },
  });
  elapsed('backend ready');
  return instance;
})()
  : Promise.resolve(null);
// Attach a handler NOW so a rejection that lands before whenReady awaits it is
// not an unhandledRejection; the `await bootPromise` below still observes it.
bootPromise.catch(() => { /* surfaced in whenReady */ });

// Without the lock, a second process must not run whenReady (it would race
// for port 8056 / windows).
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    // If argv carries markus://install|auth|…, protocol handler navigates.
    // Do not follow with bare backendUrl — that would wipe ?install= / #explore.
    const handledProtocol = handleSecondInstanceArgs(argv);
    if (!handledProtocol) restoreOrCreateWindow(backendUrl);
  });

app.whenReady().then(async () => {
  elapsed('app ready');
  // Re-resolve the locale NOW: app.getLocale() only works once the app is
  // ready, and the module-scope read may have fallen back to 'en' for a user
  // with no stored choice. Everything rendered from here on (splash subtitle
  // and tips, replayed stage updates, error copy) uses the fresh value.
  currentUiLocale = getUiLocale();

  registerProtocol();
  setupIpcHandlers();
  // The chromium proxy applier is registered at MODULE scope (the backend
  // chain can reach installEgress before app-ready) and carries its own
  // isReady() guard — one setting, one meaning, no re-registration here.
  void ensureWindowsShortcuts();

  // Bundled `markus` CLI (cli-shim.ts): write ~/.markus/bin/markus and put it
  // FIRST on PATH so every agent shell (shell.ts spawns with process.env) and
  // the embedded terminal get a CLI version-locked to THIS desktop build —
  // no global npm install, no second source of truth for the agent-facing CLI.
  // Non-fatal: a dev run without the bundle keeps whatever `markus` already
  // resolves on PATH. The shim is rewritten on every launch, so app moves and
  // auto-updates self-heal the absolute paths inside it.
  try {
    const cliStatus = installBundledCli();
    process.env['PATH'] = withMarkusBinOnPath(process.env['PATH'], markusBinDir(), process.platform);
    console.log(
      `[main] bundled markus CLI: ${cliStatus.status}`
      + (cliStatus.shimPath ? ` → ${cliStatus.shimPath}` : '')
      + (cliStatus.detail ? ` (${cliStatus.detail})` : ''),
    );
  } catch (err) {
    console.error('[main] bundled markus CLI shim failed (continuing):', err);
  }

  // Downloads (chat images, Chrome extension zip from Settings, …) are left to
  // Electron's default handling: when no will-download listener calls
  // item.setSavePath(), Electron shows the native save dialog so the user picks
  // the destination and confirms overwrites. Do NOT pin a path here.

  // Detect a hidden auto-start launch. Electron 44 removed openAsHidden /
  // wasOpenedAsHidden from the login-item APIs, so the `--hidden` arg we
  // register with setLoginItemSettings is the primary signal; the login-item
  // probe is a best-effort fallback for launches we did not register
  // (see hidden-launch.ts). The window is still created and the backend still
  // starts — it just stays in the tray until the user opens it, so booting the
  // machine doesn't pop the app to the foreground.
  const startHidden = detectHiddenLaunch(process.argv, () => app.getLoginItemSettings());

  // Show splash / loading window while backend starts
  const win = createMainWindow(!startHidden);
  elapsed('window created, loading splash');
  
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[main] did-fail-load:', code, desc, url);
  });
  win.webContents.on('did-finish-load', () => {
    console.log('[main] did-finish-load, URL:', win.webContents.getURL());
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[main] renderer crashed:', details.reason);
  });

  const splashPath = join(app.getAppPath().replace('app.asar', 'app.asar.unpacked'), 'dist', 'splash.html');
  // The splash must not disagree with the user's theme choice: resolve the
  // persisted desktop theme (written by the renderer via app:set-theme, same
  // pattern as ui-locale) and hand it to splash.html as a query param so the
  // right palette paints on the FIRST frame. 'system'/absent ⇒ no param ⇒
  // splash.html follows prefers-color-scheme by itself.
  const splashTheme = resolveSplashTheme(getStoredTheme());
  try {
    await win.loadFile(splashPath, splashTheme ? { query: { theme: splashTheme } } : undefined);
    elapsed('splash loaded');
  } catch (err) {
    console.error('[main] splash loadFile error:', err);
  }
  if (!startHidden) win.show();
  elapsed('splash shown');

  // Replay whatever the eager boot chain reported before the splash existed
  // (buffered as SOURCE at module scope; rendered here with the fresh locale).
  //
  // The backend's own `message` strings are English diagnostics — they belong
  // in the startup log, not on screen. The splash copy lives in SPLASH_COPY
  // (shared/locale.ts), keyed by stage id, and splash.html ships with no words
  // of its own — it cannot disagree with the app.
  if (pendingSplash) {
    const msg = pendingSplash;
    pendingSplash = null;
    void updateSplash(msg);
  }

  const splashCopy = SPLASH_COPY[currentUiLocale];
  await win.webContents.executeJavaScript(`(() => {
    const sub = document.getElementById('sub');
    if (sub) sub.textContent = ${JSON.stringify(splashCopy.subtitle)};
    if (typeof window.__markusSetTips === 'function') {
      window.__markusSetTips(${JSON.stringify(splashCopy.tips)});
    }
  })()`).catch(() => {});

  // The probe → decide → start chain has been running since MODULE scope, so
  // by the time the splash is painted it is usually already listening or
  // nearly done — this await normally resolves at once. THAT is the saving:
  // the boot cost is paid in parallel with Electron's own startup instead of
  // after it. Takeover rule lives in version-compare.ts: only a provably
  // OLDER server is stopped; equal/newer/unknown versions are always reused.
  try {
    const instance = await bootPromise;
    if (instance) {
      backendUrl = instance.url;
      setProtocolBackendUrl(backendUrl);
      backendReady = true;

      // Wire embedded WebContentsView as a CDP backend for browser tools.
      try {
        const { createEmbeddedBrowserHost } = await import('./embedded-browser-backend.js');
        const am = instance.apiServer.orgService.getAgentManager() as {
          setEmbeddedBrowserHost?: (host: ReturnType<typeof createEmbeddedBrowserHost>) => void;
          setEmbeddedTerminalHost?: (host: unknown) => void;
        };
        am.setEmbeddedBrowserHost?.(createEmbeddedBrowserHost());
        console.log('[main] embedded browser CDP host registered');
        try {
          const { createEmbeddedTerminalHost } = await import('./embedded-terminal-backend.js');
          am.setEmbeddedTerminalHost?.(createEmbeddedTerminalHost());
          console.log('[main] embedded terminal PTY host registered');
        } catch (termErr) {
          console.warn('[main] failed to register embedded terminal host:', termErr);
        }
      } catch (err) {
        console.warn('[main] failed to register embedded browser host:', err);
      }
    }

    startNotificationBridge(backendUrl);
    // start() now awaits listen, but still retry health before loading the UI
    // so a slow bind / antivirus delay cannot flash a failed page.
    await waitForBackendHealth(backendUrl);
    elapsed('UI loading');
    // Prefer a deep-link target queued during splash (markus://install, etc.).
    const launchUrl = consumePendingLaunchUrl() ?? backendUrl;
    win.loadURL(launchUrl);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('[main] backend startup error:', errorMsg);
    const errHtml = `<span style="color:#ef4444">${t('Error', '错误')}: ${errorMsg}</span><br><br>`
      + `<span style="color:#94a3b8">${t('You can use Markus CLI instead:', '你可以改用命令行启动：')}<br><code>markus start</code></span>`;
    win.webContents.executeJavaScript(
      `document.getElementById('status')&&(document.getElementById('status').innerHTML=${JSON.stringify(errHtml)})`,
    ).catch(() => {});
  }

  setupMenu(backendUrl);
  // The native menu's update item follows the update state (check → downloading
  // → restart), so it is rebuilt on every transition.
  subscribeUpdateState(() => setupMenu(backendUrl));
  setupTray(backendUrl);

  if (!IS_MAS) {
    setupAutoUpdater();
  }

  // Set window open handler DIRECTLY on the main window's webContents
  win.webContents.setWindowOpenHandler(({ url }) => {
    // Hash-only / unknown SPA fragments must NOT open a second Markus window —
    // markdown TOC links like `#section` resolve to localhost/#section and would
    // otherwise land on Home. Deny and let the renderer handle in-doc scroll.
    try {
      const parsed = new URL(url);
      const isLocalApp = parsed.origin === new URL(backendUrl).origin
        || parsed.hostname === 'localhost'
        || parsed.hostname === '127.0.0.1';
      if (isLocalApp) {
        const page = (parsed.hash || '').replace(/^#/, '').split(/[/?]/)[0] || '';
        // Allow real app routes (e.g. #team, #work/…) and auth paths; deny bare heading slugs.
        // Must match packages/web-ui/src/routes.ts PAGE_HASH + HASH_ALIASES (+ auth).
        const knownAppPages = /^(overview|team|tasks|explore|assets|output|settings|notifications|search|home|work|store|builder|deliverables|chat|dashboard|projects|login|auth)/i;
        if (page && !knownAppPages.test(page) && !parsed.pathname.includes('/auth')) {
          return { action: 'deny' };
        }
        return { action: 'allow' };
      }
    } catch {
      /* fall through */
    }
    // Allow local URLs (backend) that passed the SPA-hash check above
    if (url.startsWith('http://localhost') || url.startsWith(backendUrl)) {
      return { action: 'allow' };
    }
    // Auth flows (local OAuth callbacks + Hub login/connect) → popup window
    const isAuthFlow = url.includes('/auth/callback') || url.includes('/auth/login')
      || url.includes('/auth/connect') || url.includes('/oauth');
    if (isAuthFlow) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 500,
          height: 650,
          resizable: true,
          minimizable: false,
          maximizable: false,
          title: 'Markus Login',
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
          },
        },
      };
    }
    // data:/blob: URLs cannot be opened externally (macOS shows a broken
    // "choose application" dialog). Deny without shell.openExternal — the
    // renderer should preview these in-app instead.
    if (url.startsWith('data:') || url.startsWith('blob:')) {
      return { action: 'deny' };
    }
    // All other external URLs → system browser
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Mark Electron env when web UI loads (chrome CSS lives in web-ui; class also set in preload).
  win.webContents.on('did-finish-load', () => {
    const currentUrl = win.webContents.getURL();
    if (currentUrl.startsWith('http://localhost') || currentUrl.startsWith('http://127.0.0.1') || currentUrl.startsWith(backendUrl)) {
      win.webContents.executeJavaScript(`
        window.__MARKUS_ELECTRON__ = true;
        document.documentElement.classList.add('electron-app');
        if (${JSON.stringify(process.platform)} === 'darwin') {
          document.documentElement.classList.add('electron-darwin');
        }
      `).catch(() => {});
    }
  });
});

// Keep backend + tray alive when the last window is closed (macOS and Windows).
// User exits explicitly via tray / menu Quit.
app.on('window-all-closed', () => {
  /* no-op */
});

// Dock icon click / Cmd-Tab activation (macOS). Bring the existing window
// forward WITHOUT reloading it — a reload drops the SPA hash route (`#/work`,
// `#/chat/…`) and bounces the user back to the overview page. The backendReady
// guard only applies when no window exists at all (nothing to focus yet).
app.on('activate', () => {
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    restoreOrCreateWindow(backendUrl);
    return;
  }
  if (backendReady) {
    restoreOrCreateWindow(backendUrl);
  }
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  // Prevent default once so we can await a bounded shutdown; then force-exit
  // so Windows upgrades are not blocked by a hung backend close.
  event.preventDefault();
  quitting = true;
  setAppQuitting(true);

  // The force-exit watchdog is armed FIRST, before any cleanup step. A throwing
  // cleanup used to abort this handler before the timeout was registered, leaving
  // a zombie process: no window, tray still there, and `quitting` already true so
  // every later Quit attempt returned early. That is the "restart to update did
  // nothing" symptom.
  const forceExit = setTimeout(() => {
    console.warn('[main] shutdown timed out — forcing exit');
    app.exit(0);
  }, 2000);

  const safe = (label: string, step: () => void) => {
    try {
      step();
    } catch (err) {
      console.warn(`[main] shutdown step failed (${label}):`, err);
    }
  };

  // Allow the hidden main window to actually close now.
  safe('destroy-window', () => {
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      // close() — NOT destroy() — so the window's 'close' handler runs and
      // persists the window state. destroy() skips 'close' entirely (Electron
      // 35 docs), which is why Cmd+Q never saved resized bounds and the state
      // file went stale. isAppQuitting() is already true above, so the
      // handler saves without hiding-to-tray. destroy() stays as the fallback
      // for a page-level beforeunload that would defer close().
      win.close();
      if (!win.isDestroyed()) win.destroy();
    }
  });
  safe('notification-bridge', () => stopNotificationBridge());
  safe('tray', () => destroyTray());

  void shutdownBackend()
    .catch((err) => console.warn('[main] shutdown error:', err))
    .finally(() => {
      clearTimeout(forceExit);
      app.exit(0);
    });
});
} // end gotLock
