import { describe, it, expect } from 'vitest';
import {
  AGENT_DEFAULT_VIEWPORT,
  AGENT_PAGE_PREFIX,
  applyDeviceMetricsToFixedViewport,
  browserOrigin,
  computeFitScale,
  createFixedViewport,
  fixedViewportMetrics,
  hiddenFixedViewportSize,
  isAgentBrowserId,
  shouldHideForOption,
} from './embedded-browser-layout.js';

describe('browserOrigin / isAgentBrowserId', () => {
  it('agent page prefix is the agreed literal (web-ui agentBrowser.ts asserts the same one)', () => {
    // 同一前缀在 desktop（embedded-browser-layout.ts）与 web-ui（lib/agentBrowser.ts）
    // 各定义一份（两个包无共享导出）。任一处改字面量，另一处静默分叉——
    // 两边测试各钉字面量，改一个就会红。
    expect(AGENT_PAGE_PREFIX).toBe('agent_page_');
  });

  it('agent pages are recognised by their prefix', () => {
    expect(browserOrigin('agent_page_abc')).toBe('agent');
    expect(isAgentBrowserId('agent_page_abc')).toBe(true);
  });

  it('UI-owned pages (eb_* / rb_* / legacy) are not agent pages', () => {
    expect(browserOrigin('eb_123')).toBe('ui');
    expect(browserOrigin('rb_123')).toBe('ui');
    expect(browserOrigin('anything-else')).toBe('ui');
    expect(isAgentBrowserId('eb_123')).toBe(false);
  });
});

describe('computeFitScale', () => {
  it('fits a larger page into the display box', () => {
    expect(computeFitScale(640, 400, 1280, 800)).toBe(0.5);
    expect(computeFitScale(390, 844, 1280, 800)).toBeCloseTo(390 / 1280, 5);
  });

  it('never upscales a page smaller than the display box', () => {
    expect(computeFitScale(1600, 1200, 1280, 800)).toBe(1);
  });

  it('falls back to 1 for degenerate sizes / non-finite input', () => {
    expect(computeFitScale(0, 400, 1280, 800)).toBe(1);
    expect(computeFitScale(640, 400, 0, 800)).toBe(1);
    expect(computeFitScale(Number.NaN, 400, 1280, 800)).toBe(1);
  });
});

describe('fixedViewportMetrics', () => {
  const fp = createFixedViewport();

  it('hidden page keeps its working viewport at scale 1', () => {
    expect(fixedViewportMetrics(fp, null)).toEqual({
      width: AGENT_DEFAULT_VIEWPORT.width,
      height: AGENT_DEFAULT_VIEWPORT.height,
      deviceScaleFactor: 1,
      mobile: false,
      scale: 1,
    });
  });

  it('displayed page keeps layout size and only changes scale', () => {
    const m = fixedViewportMetrics(fp, { width: 640, height: 480 });
    expect(m.width).toBe(1280);
    expect(m.height).toBe(800);
    expect(m.scale).toBe(0.5);
  });

  it('a dragged pane only changes scale, never the layout viewport', () => {
    const a = fixedViewportMetrics(fp, { width: 640, height: 400 });
    const b = fixedViewportMetrics(fp, { width: 900, height: 700 });
    expect(a.width).toBe(b.width);
    expect(a.height).toBe(b.height);
    expect(a.scale).not.toBe(b.scale);
  });
});

describe('applyDeviceMetricsToFixedViewport', () => {
  it('takes width/height/deviceScaleFactor/mobile from resize_page', () => {
    const next = applyDeviceMetricsToFixedViewport(createFixedViewport(), {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    expect(next).toEqual({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  });

  it('keeps previous values for missing / invalid fields', () => {
    const fp = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
    expect(applyDeviceMetricsToFixedViewport(fp, { width: 0, height: -5 })).toEqual(fp);
    expect(applyDeviceMetricsToFixedViewport(fp, undefined)).toEqual(fp);
    expect(applyDeviceMetricsToFixedViewport(fp, { width: Number.NaN })).toEqual(fp);
  });
});

describe('hiddenFixedViewportSize', () => {
  it('parks hidden pages at their session viewport (full-size capture)', () => {
    expect(hiddenFixedViewportSize(createFixedViewport(390, 844))).toEqual({ width: 390, height: 844 });
  });
});

describe('hidden viewport from birth (source invariant)', () => {
  it('createEmbeddedBrowser schedules the fixed viewport before the opened event', async () => {
    // Live finding 2026-12-30: an invisible WebContentsView lays out at 0×0 in
    // Electron, so a hidden agent page saw window.innerWidth === 0 until a
    // resize_page happened. The create path must push the fixed viewport.
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('./embedded-browser.ts', import.meta.url)), 'utf8');
    const createAt = src.indexOf('fixedViewport: isAgentBrowserId(id) ? createFixedViewport() : undefined');
    expect(createAt).toBeGreaterThan(-1);
    const after = src.slice(createAt);
    const applyAt = after.indexOf('if (slot.fixedViewport) scheduleFixedViewportApply(slot);');
    const openedAt = after.indexOf("type: 'opened'");
    expect(applyAt).toBeGreaterThan(-1);
    expect(openedAt).toBeGreaterThan(applyAt);
  });
});

describe('shouldHideForOption', () => {
  it('keepAgent hides only panel-owned views', () => {
    expect(shouldHideForOption('eb_1', { keepAgent: true })).toBe(true);
    expect(shouldHideForOption('agent_page_1', { keepAgent: true })).toBe(false);
  });

  it('default / page-leave hides everything including agent views', () => {
    expect(shouldHideForOption('agent_page_1')).toBe(true);
    expect(shouldHideForOption('agent_page_1', {})).toBe(true);
    expect(shouldHideForOption('eb_1')).toBe(true);
  });
});
