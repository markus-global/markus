/**
 * Pure ownership + viewport rules for the embedded browser (Electron main).
 *
 * Two separate concerns live here, both independent of Electron so they can be
 * unit-tested:
 *
 *  1. **Origin** — who owns a native page. Agent-created pages use the
 *     `agent_page_*` prefix (see embedded-browser-backend.ts). Their popups
 *     inherit the prefix. The renderer uses this to keep agent pages out of the
 *     user's right panel (they live in the "Agent browser" lane instead).
 *
 *  2. **Fixed viewport** — an agent page owns its layout viewport. It starts at
 *     a working size (1280×800), the agent may change it with `resize_page`,
 *     and the *display* box (panel / floating pane) must never change it:
 *     opening, closing or dragging the viewer only changes the fit scale
 *     passed to `Emulation.setDeviceMetricsOverride`. This replaces the old
 *     "panel is visible → clear the agent's device metrics" behaviour, which
 *     made the same script see different layout sizes depending on whether the
 *     user happened to have the panel open.
 *
 *     UI-owned pages (`eb_*`, `rb_*`) keep the old behaviour (layout follows
 *     the display box) — their `fixedViewport` is simply undefined.
 */

export type BrowserOrigin = 'agent' | 'ui';

export const AGENT_PAGE_PREFIX = 'agent_page_';

/** Owner of a native page, derived from its browserId prefix (single rule). */
export function browserOrigin(browserId: string): BrowserOrigin {
  return browserId.startsWith(AGENT_PAGE_PREFIX) ? 'agent' : 'ui';
}

export function isAgentBrowserId(browserId: string): boolean {
  return browserOrigin(browserId) === 'agent';
}

/** Working viewport an agent page gets before any `resize_page` call. */
export const AGENT_DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

export interface FixedViewport {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
}

export function createFixedViewport(
  width: number = AGENT_DEFAULT_VIEWPORT.width,
  height: number = AGENT_DEFAULT_VIEWPORT.height,
): FixedViewport {
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), deviceScaleFactor: 1, mobile: false };
}

/**
 * Scale that fits a page of `pageW×pageH` into a display box of `viewW×viewH`.
 * Never upscales (scale ≤ 1): a page smaller than the pane keeps native size.
 * Invalid/zero sizes fall back to 1 (no scaling).
 */
export function computeFitScale(viewW: number, viewH: number, pageW: number, pageH: number): number {
  if (![viewW, viewH, pageW, pageH].every(Number.isFinite)) return 1;
  if (viewW < 2 || viewH < 2 || pageW < 1 || pageH < 1) return 1;
  return Math.min(1, viewW / pageW, viewH / pageH);
}

/**
 * CDP `Emulation.setDeviceMetricsOverride` params for a fixed-viewport page.
 * `view` === null means "not displayed" (hidden): scale 1, full working size —
 * so snapshot / screenshot / evaluate see the same layout as when displayed.
 */
export function fixedViewportMetrics(
  fp: FixedViewport,
  view: { width: number; height: number } | null,
): { width: number; height: number; deviceScaleFactor: number; mobile: boolean; scale: number } {
  const scale = view ? computeFitScale(view.width, view.height, fp.width, fp.height) : 1;
  return {
    width: fp.width,
    height: fp.height,
    deviceScaleFactor: fp.deviceScaleFactor > 0 ? fp.deviceScaleFactor : 1,
    mobile: fp.mobile,
    scale,
  };
}

/**
 * Merge an incoming `Emulation.setDeviceMetricsOverride` (from an agent's
 * `resize_page` / `emulate`) into the page's fixed viewport. Missing or invalid
 * fields keep the previous value.
 */
export function applyDeviceMetricsToFixedViewport(
  fp: FixedViewport,
  params: Record<string, unknown> | undefined,
): FixedViewport {
  const p = params ?? {};
  const width = typeof p.width === 'number' && Number.isFinite(p.width) && p.width > 0 ? Math.round(p.width) : fp.width;
  const height = typeof p.height === 'number' && Number.isFinite(p.height) && p.height > 0 ? Math.round(p.height) : fp.height;
  const dsf = typeof p.deviceScaleFactor === 'number' && Number.isFinite(p.deviceScaleFactor) && p.deviceScaleFactor > 0
    ? p.deviceScaleFactor
    : fp.deviceScaleFactor;
  const mobile = typeof p.mobile === 'boolean' ? p.mobile : fp.mobile;
  return { width, height, deviceScaleFactor: dsf, mobile };
}

/** Size a hidden fixed-viewport page is parked at (keeps capture full-size). */
export function hiddenFixedViewportSize(fp: FixedViewport): { width: number; height: number } {
  return { width: Math.max(2, Math.round(fp.width)), height: Math.max(2, Math.round(fp.height)) };
}

/**
 * Should `hideAllEmbeddedBrowsers` touch this page?
 *
 * `keepAgent: true` is used by the right panel's own hide paths (collapse /
 * mode switch / restored-terminal boot): they hide the *panel's* views, not the
 * user's standalone agent viewer pane. Page leave and modal overlays use the
 * default (hide everything — native views paint above HTML).
 */
export function shouldHideForOption(browserId: string, opts?: { keepAgent?: boolean }): boolean {
  return !(opts?.keepAgent && isAgentBrowserId(browserId));
}

/**
 * Delivery outcome of an agent `present_page` request (pure, no Electron).
 *
 * `ok: true` MUST mean the invitation actually reached the renderer's
 * `browser:presentation-request` channel. Reporting success when the window is
 * gone (or the send throws) tells the agent "Presentation requested for …"
 * while nobody was asked — the ok-lies shape this helper exists to prevent.
 */
export interface PresentableWindow {
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload: unknown): void };
}

export function presentPageOutcome(args: {
  slotFound: boolean;
  window: PresentableWindow | null;
  readPage: () => { browserId: string; pageId: number; url: string; title: string; reason?: string };
}): { ok: true } | { ok: false; error: string } {
  if (!args.slotFound) return { ok: false, error: 'Browser not found' };
  const win = args.window;
  if (!win || win.isDestroyed()) {
    return { ok: false, error: 'Window unavailable — the presentation request was not delivered' };
  }
  let req: { browserId: string; pageId: number; url: string; title: string; reason?: string };
  try {
    req = args.readPage();
  } catch (err) {
    return { ok: false, error: `Page unavailable: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    win.webContents.send('browser:presentation-request', req);
  } catch (err) {
    return { ok: false, error: `Failed to deliver presentation request: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true };
}
