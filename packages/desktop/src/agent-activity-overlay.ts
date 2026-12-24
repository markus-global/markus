import { BrowserWindow, app, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { getMainWindow } from './window.js';

interface OverlayEntry {
  window: BrowserWindow;
  collapsed: boolean;
  expanded: { width: number; height: number };
}

const EXPANDED = { width: 330, height: 230 };
// Includes the CSS p-1 gutter + 40px title row.
const COLLAPSED_HEIGHT = 50;
const MIN_WIDTH = 260;

let getBackendUrl = (): string => 'http://localhost:8056';
let entries = new Map<string, OverlayEntry>();
let wanted = new Set<string>();
let hookedMain: BrowserWindow | null = null;
let installed = false;

function preloadPath(): string {
  return join(app.getAppPath().replace('app.asar', 'app.asar.unpacked'), 'dist', 'preload.js');
}

function overlayUrl(agentId: string): string {
  return `${getBackendUrl()}/#/agent-activity?agentId=${encodeURIComponent(agentId)}`;
}

function createOverlay(agentId: string, index: number): OverlayEntry {
  const main = getMainWindow();
  const mainBounds = main?.getBounds();
  const area = screen.getDisplayMatching(
    mainBounds ?? screen.getPrimaryDisplay().workArea,
  ).workArea;
  const width = EXPANDED.width;
  const height = EXPANDED.height;
  const x = Math.max(area.x + 12, area.x + area.width - width - 20 - (index % 3) * 22);
  const y = Math.min(
    Math.max(area.y + 12, (mainBounds?.y ?? area.y) + 74 + (index % 5) * 26),
    area.y + area.height - height - 12,
  );
  const window = new BrowserWindow({
    width,
    height,
    x,
    y,
    minWidth: MIN_WIDTH,
    minHeight: COLLAPSED_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    acceptFirstMouse: true,
    ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
    parent: main ?? undefined,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: false,
    },
  });
  window.setAlwaysOnTop(true, 'floating');
  window.setMenuBarVisibility(false);
  const entry: OverlayEntry = { window, collapsed: false, expanded: { width, height } };
  window.once('ready-to-show', () => {
    if (!window.isDestroyed() && wanted.has(agentId)) window.showInactive();
  });
  window.on('closed', () => {
    if (entries.get(agentId)?.window === window) entries.delete(agentId);
  });
  window.on('resize', () => {
    if (entry.collapsed || window.isDestroyed()) return;
    const [w, h] = window.getSize();
    entry.expanded = { width: w, height: h };
  });
  void window.loadURL(overlayUrl(agentId));
  entries.set(agentId, entry);
  return entry;
}

function collapseWindow(entry: OverlayEntry): void {
  entry.collapsed = true;
  if (entry.window.isDestroyed()) return;
  const [width, height] = entry.window.getSize();
  if (height > COLLAPSED_HEIGHT) entry.expanded = { width, height };
  entry.window.setResizable(false);
  entry.window.setMinimumSize(MIN_WIDTH, COLLAPSED_HEIGHT);
  entry.window.setSize(Math.max(MIN_WIDTH, width), COLLAPSED_HEIGHT, true);
}

function expandWindow(entry: OverlayEntry): void {
  entry.collapsed = false;
  if (entry.window.isDestroyed()) return;
  entry.window.setResizable(true);
  entry.window.setMinimumSize(MIN_WIDTH, COLLAPSED_HEIGHT);
  entry.window.setSize(
    Math.max(MIN_WIDTH, entry.expanded.width),
    Math.max(120, entry.expanded.height),
    true,
  );
}

function hideEntry(entry: OverlayEntry): void {
  if (!entry.window.isDestroyed()) entry.window.hide();
}

function applyWanted(): void {
  const main = getMainWindow();
  ensureMainHooks();
  if (!main || main.isDestroyed() || !main.isVisible() || main.isMinimized()) {
    for (const entry of entries.values()) hideEntry(entry);
    return;
  }
  for (const [agentId, entry] of [...entries]) {
    if (wanted.has(agentId)) continue;
    entries.delete(agentId);
    if (!entry.window.isDestroyed()) entry.window.close();
  }
  let index = entries.size;
  for (const agentId of wanted) {
    const existing = entries.get(agentId);
    if (existing) {
      if (!existing.window.isDestroyed() && !existing.window.isVisible()) existing.window.showInactive();
      continue;
    }
    createOverlay(agentId, index++);
  }
}

function ensureMainHooks(): void {
  const main = getMainWindow();
  if (!main || main === hookedMain || main.isDestroyed()) return;
  hookedMain = main;
  main.on('show', () => applyWanted());
  main.on('hide', () => {
    for (const entry of entries.values()) hideEntry(entry);
  });
  main.on('minimize', () => {
    for (const entry of entries.values()) hideEntry(entry);
  });
  main.on('restore', () => applyWanted());
  main.on('closed', () => {
    for (const entry of entries.values()) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    entries = new Map();
    hookedMain = null;
  });
}

/** Register the IPC used by the main renderer to publish active agent ids. */
export function installAgentActivityOverlay(getUrl: () => string): void {
  getBackendUrl = getUrl;
  if (installed) return;
  installed = true;
  ipcMain.on('agent-activity:sync', (_event, agentIds: unknown) => {
    if (!Array.isArray(agentIds)) return;
    wanted = new Set(agentIds.filter((id): id is string => typeof id === 'string' && id.length > 0));
    applyWanted();
  });
  ipcMain.handle('agent-activity:set-collapsed', (event, collapsed: unknown) => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender) return { ok: false };
    for (const entry of entries.values()) {
      if (entry.window !== sender) continue;
      if (collapsed === true) collapseWindow(entry);
      else expandWindow(entry);
      return { ok: true };
    }
    return { ok: false };
  });
}
