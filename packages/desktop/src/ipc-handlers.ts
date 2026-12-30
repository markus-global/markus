import { ipcMain, app, shell, Notification, BrowserWindow, dialog } from 'electron';
import {
  consumePendingDeepLinkAuth,
  peekPendingDeepLinkAuth,
  clearPendingDeepLinkAuth,
  consumePendingInstall,
} from './protocol.js';
import {
  createEmbeddedBrowser,
  destroyEmbeddedBrowser,
  hideAllEmbeddedBrowsers,
  setEmbeddedBrowserBounds,
  focusEmbeddedBrowser,
  navigateEmbeddedBrowser,
  embeddedBrowserAction,
  getEmbeddedBrowserState,
  executeInEmbeddedBrowser,
  captureEmbeddedBrowser,
  debuggerSendEmbeddedBrowser,
  listEmbeddedBrowserPages,
  openEmbeddedBrowserDevTools,
} from './embedded-browser.js';
import {
  createEmbeddedTerminal,
  destroyEmbeddedTerminal,
  getEmbeddedTerminalBuffer,
  listEmbeddedTerminals,
  defaultEmbeddedTerminalCwd,
  resizeEmbeddedTerminal,
  selectEmbeddedTerminal,
  writeEmbeddedTerminal,
} from './embedded-terminal.js';
import { checkForUpdatesNow, getUpdateState, installUpdateNow } from './updater.js';
import { setStoredUiLocale } from './ui-locale.js';
import { setStoredTheme } from './ui-theme.js';

export function setupIpcHandlers(): void {
  ipcMain.handle('app:get-version', () => {
    return app.getVersion();
  });

  ipcMain.handle('app:get-default-cwd', () => defaultEmbeddedTerminalCwd());

  // Hand a pending markus://auth deep-link session to the renderer (cold start).
  // peek = read without clearing (consent gate); consume = take ownership.
  ipcMain.handle('auth:peek-pending-deep-link', () => peekPendingDeepLinkAuth());
  ipcMain.handle('auth:consume-pending-deep-link', () => consumePendingDeepLinkAuth());
  ipcMain.handle('auth:clear-pending-deep-link', () => { clearPendingDeepLinkAuth(); });
  // Hub → desktop install deep link (cold start if renderer missed IPC).
  ipcMain.handle('install:consume-pending-deep-link', () => consumePendingInstall());

  ipcMain.handle('app:open-external', async (_event, url: string) => {
    await shell.openExternal(url);
    return { ok: true };
  });

  // Native directory picker (system dialog) — returns selected path or null on cancel.
  ipcMain.handle('dialog:open-directory', async (event, title?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getAllWindows()[0];
    const opts = {
      title: title || '选择目录',
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = win
      ? await dialog.showOpenDialog(win, opts)
      : await dialog.showOpenDialog(opts);
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });

  ipcMain.handle('app:focus-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getAllWindows()[0];
    if (!win) return { ok: false };
    if (!win.isVisible()) win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
    try { win.flashFrame(true); } catch { /* unsupported */ }
    return { ok: true };
  });

  ipcMain.handle('app:open-in-browser', () => {
    const win = BrowserWindow.getFocusedWindow();
    const url = win?.webContents.getURL() ?? 'http://localhost:8056';
    // Open the base URL (without hash) to let browser handle routing
    const baseUrl = url.split('#')[0];
    return shell.openExternal(baseUrl);
  });

  ipcMain.handle('app:show-notification', (_event, title: string, body: string) => {
    if (Notification.isSupported()) {
      const notification = new Notification({ title, body });
      notification.show();
      notification.on('click', () => {
        const win = BrowserWindow.getAllWindows()[0];
        if (win) {
          if (win.isMinimized()) win.restore();
          win.focus();
        }
      });
    }
  });

  ipcMain.handle('app:set-traffic-light-position', (event, x: number, y: number) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getAllWindows()[0];
    if (win && process.platform === 'darwin') {
      win.setWindowButtonPosition({ x, y });
    }
  });

  // Launch-at-login (auto-start on boot). User-controlled via Settings.
  // Supported on Windows and macOS; Linux support depends on the desktop
  // environment (Electron writes an autostart .desktop entry where possible).
  ipcMain.handle('app:get-login-item-settings', () => {
    try {
      return { openAtLogin: app.getLoginItemSettings().openAtLogin };
    } catch {
      return { openAtLogin: false };
    }
  });

  // The renderer owns the *choice*; the main process owns the *storage* because
  // it must know the language before any renderer exists (splash, menu).
  ipcMain.handle('app:set-ui-locale', (_event, locale: unknown) => setStoredUiLocale(locale));

  // Same ownership split as the locale: the renderer owns the *choice*, the
  // main process owns the *storage* — the splash is painted before any
  // renderer exists and cannot read the renderer's localStorage.
  ipcMain.handle('app:set-theme', (_event, theme: unknown) => setStoredTheme(theme));

  ipcMain.handle('app:set-login-item-settings', (_event, openAtLogin: boolean) => {
    try {
      // On Windows, launch the app minimized to the tray so auto-start is
      // unobtrusive; macOS honors openAsHidden natively.
      app.setLoginItemSettings({
        openAtLogin: !!openAtLogin,
        openAsHidden: !!openAtLogin,
        ...(process.platform === 'win32' ? { args: ['--hidden'] } : {}),
      });
      return { openAtLogin: app.getLoginItemSettings().openAtLogin };
    } catch (err) {
      return { openAtLogin: false, error: String(err) };
    }
  });

  // Update lifecycle has exactly ONE writer: updater.ts. These handlers only
  // read its state or ask it to act — never call electron-updater from here.
  ipcMain.handle('app:update-state', () => getUpdateState());

  ipcMain.handle('app:check-for-updates', async () => {
    if (process.env['MARKUS_MAS'] === 'true') {
      return { phase: 'idle', version: null, percent: null, error: 'updates-managed-by-app-store', unsupportedReason: 'mas' };
    }
    return checkForUpdatesNow();
  });

  ipcMain.handle('app:install-update', () => installUpdateNow());

  // ── Embedded browser (right-panel WebContentsView) ────────────────────────
  ipcMain.handle('browser:create', (_e, id: string, url?: string) => createEmbeddedBrowser(id, url));
  ipcMain.handle('browser:destroy', (_e, id: string) => destroyEmbeddedBrowser(id));
  ipcMain.handle('browser:set-bounds', (_e, id: string, bounds: { x: number; y: number; width: number; height: number }, visible?: boolean) =>
    setEmbeddedBrowserBounds(id, bounds, visible !== false));
  ipcMain.handle('browser:focus', (_e, id: string) => focusEmbeddedBrowser(id));
  ipcMain.handle('browser:hide-all', (_e, opts?: { keepAgent?: boolean }) => hideAllEmbeddedBrowsers(opts));
  ipcMain.handle('browser:list-pages', () => ({ ok: true, pages: listEmbeddedBrowserPages() }));
  ipcMain.handle('browser:navigate', (_e, id: string, url: string) => navigateEmbeddedBrowser(id, url));
  ipcMain.handle('browser:action', (_e, id: string, action: 'back' | 'forward' | 'reload' | 'stop') =>
    embeddedBrowserAction(id, action));
  ipcMain.handle('browser:get-state', (_e, id: string) => getEmbeddedBrowserState(id));
  ipcMain.handle('browser:execute-js', (_e, id: string, code: string) => executeInEmbeddedBrowser(id, code));
  ipcMain.handle('browser:capture', (_e, id: string) => captureEmbeddedBrowser(id));
  ipcMain.handle('browser:cdp', (_e, id: string, method: string, params?: Record<string, unknown>) =>
    debuggerSendEmbeddedBrowser(id, method, params));
  ipcMain.handle('browser:open-devtools', (_e, id: string) => openEmbeddedBrowserDevTools(id));

  // ── Embedded terminal (right-panel PTY) ───────────────────────────────────
  ipcMain.handle('terminal:create', (_e, id: string, opts?: { cwd?: string; title?: string; cols?: number; rows?: number }) =>
    createEmbeddedTerminal(id, opts));
  ipcMain.handle('terminal:destroy', (_e, id: string) => destroyEmbeddedTerminal(id));
  ipcMain.handle('terminal:write', (_e, id: string, data: string) => writeEmbeddedTerminal(id, data));
  ipcMain.handle('terminal:resize', (_e, id: string, cols: number, rows: number) =>
    resizeEmbeddedTerminal(id, cols, rows));
  ipcMain.handle('terminal:list', () => listEmbeddedTerminals());
  ipcMain.handle('terminal:get-buffer', (_e, id: string, opts?: { maxChars?: number; maxLines?: number }) =>
    getEmbeddedTerminalBuffer(id, opts));
  ipcMain.handle('terminal:select', (_e, id: string) => selectEmbeddedTerminal(id));
}
