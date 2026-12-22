import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as WindowModuleNs from './window.js';

/**
 * Controllable fake filesystem: window.ts reads ~/.markus/window-state.json
 * at module scope. Tests flip `stateFile` to exercise both the "remembered
 * size" path and the first-launch (work-area ratio) path.
 */
const fsMock = vi.hoisted(() => ({
  stateFile: null as string | null, // null = no state file (first launch)
  writes: [] as string[],           // every writeFileSync payload, in order
}));

vi.mock('node:fs', () => ({
  existsSync: (p: string) => (p.endsWith('window-state.json') ? fsMock.stateFile !== null : true),
  readFileSync: () => fsMock.stateFile ?? '',
  writeFileSync: (_p: string, data: string) => fsMock.writes.push(data),
  mkdirSync: () => undefined,
}));

/**
 * Regression guard for the "click the dock icon → back to overview" bug.
 *
 * `restoreOrCreateWindow` is the bring-to-front path used by macOS `activate`
 * (dock icon click), the tray menu and the second-instance handler. The web UI
 * is a hash-routed SPA, so any `loadURL(backendUrl)` on an already-loaded
 * window drops the hash and re-boots the app on the overview page.
 */

type MockWin = {
  calls: string[];
  url: string;
  visible: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  handlers: Record<string, (event?: { preventDefault: () => void }) => void>;
  webContents: { getURL: () => string };
  isVisible: () => boolean;
  isMinimized: () => boolean;
  isDestroyed: () => boolean;
  isMaximized: () => boolean;
  getBounds: () => { x: number; y: number; width: number; height: number };
  show: () => void;
  hide: () => void;
  restore: () => void;
  focus: () => void;
  maximize: () => void;
  loadURL: (url: string) => void;
  on: (event: string, fn: (event?: { preventDefault: () => void }) => void) => void;
  emit: (event: string) => void;
  setMenuBarVisibility: () => void;
};

const BACKEND = 'http://localhost:8056';
let created: MockWin[] = [];
let createdOpts: Array<Record<string, unknown>> = [];

/** The work area the electron mock reports (a 1728×1117 logical retina display). */
const WORK_AREA = { width: 1728, height: 1117 };

function makeMockWindow(): MockWin {
  const win: MockWin = {
    calls: [],
    url: BACKEND,
    visible: true,
    bounds: { x: 0, y: 0, width: 1280, height: 800 },
    handlers: {},
    webContents: { getURL: () => win.url },
    isVisible: () => win.visible,
    isMinimized: () => false,
    isDestroyed: () => false,
    isMaximized: () => false,
    getBounds: () => win.bounds,
    show: () => win.calls.push('show'),
    hide: () => win.calls.push('hide'),
    restore: () => win.calls.push('restore'),
    focus: () => win.calls.push('focus'),
    maximize: () => win.calls.push('maximize'),
    loadURL: (url: string) => win.calls.push(`loadURL:${url}`),
    on: (event, fn) => { win.handlers[event] = fn; },
    emit: (event) => win.handlers[event]?.({ preventDefault: () => win.calls.push('preventDefault') }),
    setMenuBarVisibility: () => undefined,
  };
  return win;
}

vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/markus-app' },
  screen: {
    getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1512, height: 982 } }],
    getPrimaryDisplay: () => ({ workAreaSize: WORK_AREA }),
  },
  BrowserWindow: class {
    constructor(opts: unknown) {
      createdOpts.push(opts as Record<string, unknown>);
      const win = makeMockWindow();
      created.push(win);
      return win as unknown as Electron.BrowserWindow;
    }
  },
}));

type WindowModule = typeof WindowModuleNs;
let mod: WindowModule;

/** Fresh module state per test (mainWindow is module-private). */
async function freshModule(): Promise<{ restore: (url: string, o?: { navigate?: boolean }) => void; getMW: () => unknown }> {
  vi.resetModules();
  created = [];
  createdOpts = [];
  mod = await import('./window.js');
  return {
    restore: (url, o) => mod.restoreOrCreateWindow(url, o),
    getMW: () => mod.getMainWindow(),
  };
}

async function withWindow(currentUrl: string, visible = true) {
  const api = await freshModule();
  api.restore(BACKEND); // creates the window
  const win = created[0]!;
  win.url = currentUrl;
  win.visible = visible;
  win.calls.length = 0;
  return { win, api };
}

describe('restoreOrCreateWindow', () => {
  beforeEach(() => {
    created = [];
    createdOpts = [];
    fsMock.stateFile = null;
  });

  it('focuses an existing window without reloading its SPA route', async () => {
    const { win, api } = await withWindow(`${BACKEND}/#/work/proj_123`);

    api.restore(BACKEND);

    expect(win.calls.filter(c => c.startsWith('loadURL'))).toHaveLength(0);
    expect(win.calls).toContain('focus');
    expect(api.getMW()).toBe(win);
  });

  it('does not reload when only the hash differs, even with navigate:true', async () => {
    const { win, api } = await withWindow(`${BACKEND}/#/chat/sess_1`);

    api.restore(BACKEND, { navigate: true });

    expect(win.calls.filter(c => c.startsWith('loadURL'))).toHaveLength(0);
  });

  it('navigates a real deep link when explicitly asked', async () => {
    const { win, api } = await withWindow(`${BACKEND}/#/work`);

    api.restore(`${BACKEND}/?install=abc`, { navigate: true });

    expect(win.calls).toContain(`loadURL:${BACKEND}/?install=abc`);
  });

  it('reveals a hidden window (hidden auto-start launch)', async () => {
    const { win, api } = await withWindow(`${BACKEND}/#/home`, false);

    api.restore(BACKEND);

    expect(win.calls).toContain('show');
    expect(win.calls).toContain('focus');
  });

  it('creates and loads a window when none exists', async () => {
    const api = await freshModule();

    api.restore(BACKEND);

    expect(created).toHaveLength(1);
    expect(created[0]!.calls).toContain(`loadURL:${BACKEND}`);
  });
});

/**
 * First-launch size follows the screen (Owner 2026-12-22): the old absolute
 * 1280×800 default ignored the display. Now = 80%×82% of the work area,
 * clamped to the minimums; a saved state still wins.
 */
describe('first-launch window size', () => {
  beforeEach(() => {
    created = [];
    createdOpts = [];
    fsMock.stateFile = null;
  });

  it('defaultWindowSize = 80%×82% of the work area', async () => {
    const { defaultWindowSize } = await import('./window.js');
    expect(defaultWindowSize(WORK_AREA)).toEqual({ width: 1382, height: 916 });
  });

  it('defaultWindowSize clamps tiny work areas to the 800×600 minimums', async () => {
    const { defaultWindowSize } = await import('./window.js');
    expect(defaultWindowSize({ width: 900, height: 700 })).toEqual({ width: 800, height: 600 });
  });

  it('no state file ⇒ the window is created at the work-area ratio, centered (no x/y)', async () => {
    const api = await freshModule();
    api.restore(BACKEND);

    expect(createdOpts[0]).toMatchObject({ width: 1382, height: 916 });
    expect(createdOpts[0]!.x).toBeUndefined();
    expect(createdOpts[0]!.y).toBeUndefined();
  });

  it('a saved state wins over the ratio (remembered size)', async () => {
    fsMock.stateFile = JSON.stringify({ x: 100, y: 50, width: 1510, height: 993 });
    const api = await freshModule();
    api.restore(BACKEND);

    expect(createdOpts[0]).toMatchObject({ width: 1510, height: 993, x: 100, y: 50 });
  });

  it('a hand-edited state without usable dimensions falls back to the ratio', async () => {
    fsMock.stateFile = JSON.stringify({ isMaximized: false });
    const api = await freshModule();
    api.restore(BACKEND);

    expect(createdOpts[0]).toMatchObject({ width: 1382, height: 916 });
  });
});

/**
 * Geometry persistence (Owner 2026-12-22 bug: resize → quit → relaunch lost
 * the new size). The quit path used win.destroy(), which skips the 'close'
 * event where the only save used to live — the state file froze at Dec 15.
 * Fix: trailing-debounced saves on resize/move (window.ts) + close() before
 * destroy() on quit (main.ts). These tests guard the window.ts half.
 */
describe('window state persistence', () => {
  beforeEach(() => {
    created = [];
    createdOpts = [];
    fsMock.stateFile = null;
    fsMock.writes = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resize persists the new bounds after the debounce, not before', async () => {
    const api = await freshModule();
    api.restore(BACKEND);
    const win = created[0]!;

    win.bounds = { x: 10, y: 20, width: 1600, height: 1000 };
    win.emit('resize');
    expect(fsMock.writes).toHaveLength(0); // debounced — nothing yet

    vi.advanceTimersByTime(500);
    expect(fsMock.writes).toHaveLength(1);
    expect(JSON.parse(fsMock.writes[0]!)).toMatchObject({ width: 1600, height: 1000, x: 10, y: 20 });
  });

  it('move persists too, and rapid changes collapse into ONE write (trailing)', async () => {
    const api = await freshModule();
    api.restore(BACKEND);
    const win = created[0]!;

    win.bounds = { x: 1, y: 1, width: 1400, height: 900 };
    win.emit('move');
    vi.advanceTimersByTime(200);
    win.bounds = { x: 2, y: 2, width: 1500, height: 950 };
    win.emit('move'); // restarts the debounce
    vi.advanceTimersByTime(500);

    expect(fsMock.writes).toHaveLength(1);
    expect(JSON.parse(fsMock.writes[0]!)).toMatchObject({ width: 1500, height: 950 });
  });

  it('close still saves immediately (hide-to-tray path unchanged)', async () => {
    const api = await freshModule();
    api.restore(BACKEND);
    const win = created[0]!;

    win.bounds = { x: 5, y: 6, width: 1300, height: 850 };
    win.emit('close');

    expect(fsMock.writes).toHaveLength(1); // synchronous, no timer needed
    expect(JSON.parse(fsMock.writes[0]!)).toMatchObject({ width: 1300, height: 850 });
  });
});
