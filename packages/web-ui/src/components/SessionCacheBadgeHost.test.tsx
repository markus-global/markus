/**
 * SessionCacheBadgeHost — per-bubble usage trigger/dialog host.
 *
 * The old inline cache sentence is gone; the bubble now renders only the
 * compact `用量 N tok` trigger, whose click opens DSH's `本轮用量` dialog with
 * exact buckets and provider/model. These tests pin:
 *  1. batched fetch by (sessionId, messageIds) and compact trigger text;
 *  2. the dialog's exact breakdown, including 1-decimal cache hit;
 *  3. cacheHitRate null is unknown (no "0%" / no cache row);
 *  4. llmCalls === 0 / empty / placeholder does not render or fetch;
 *  5. Escape, outside pointerdown and second click close;
 *  6. Team.tsx mounts the host once in the bubble action row.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionCacheBadgeHost } from './SessionCacheBadgeHost.tsx';
import { resetMessageUsageBatchForTests } from '../lib/messageUsageBatch.ts';

const h = vi.hoisted(() => ({ cacheMetrics: vi.fn(), messageUsages: vi.fn() }));

vi.mock('../api.ts', () => ({
  api: {
    sessions: {
      cacheMetrics: (...args: unknown[]) => h.cacheMetrics(...args),
      messageUsages: (...args: unknown[]) => h.messageUsages(...args),
    },
  },
}));

const metrics = (over: Record<string, unknown> = {}) => ({
  sessionId: 'cs_1',
  llmCalls: 12,
  inputTokens: 18_400,
  outputTokens: 900,
  cacheReadTokens: 12_300,
  cacheWriteTokens: 0,
  promptTokensTotal: 18_400,
  cacheHitRate: 0.6684,
  cacheHitSamples: 12,
  lastLlmAt: '2026-12-15T10:00:00.000Z',
  contextWindow: 1_000_000,
  contextUsedPct: 42,
  totalTokens: 19_300,
  routes: ['deepseek/deepseek-v4-flash'],
  ...over,
});

function openDialog(container: HTMLElement): HTMLElement {
  const trigger = container.querySelector('[data-turn-usage]') as HTMLButtonElement;
  expect(trigger).toBeTruthy();
  fireEvent.click(trigger);
  const dialog = document.querySelector('[data-turn-usage-dialog]') as HTMLElement;
  expect(dialog).toBeTruthy();
  return dialog;
}

describe('SessionCacheBadgeHost — 气泡用量浮窗宿主', () => {
  afterEach(() => {
    cleanup();
    resetMessageUsageBatchForTests();
    h.cacheMetrics.mockReset();
    h.messageUsages.mockReset();
  });

  it('batches by (sessionId, messageIds), shows only the compact trigger, and opens the breakdown on click', async () => {
    h.messageUsages.mockResolvedValue({ usages: { cm_1: metrics() } });
    const { container } = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_1" />);
    await waitFor(() => expect(container.querySelector('[data-turn-usage]')).toBeTruthy());
    expect(h.messageUsages).toHaveBeenCalledWith('cs_1', ['cm_1']);
    const trigger = container.querySelector('[data-turn-usage]') as HTMLElement;
    expect(trigger.dataset['turnUsage']).toBe('19300');
    expect(trigger.textContent).toContain('Usage 19.3k tok');
    // No expanded cache sentence under the bubble before clicking.
    expect(container.querySelector('[data-session-cache]')).toBeNull();
    expect(container.textContent).not.toContain('Cache hit');

    const dialog = openDialog(container);
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-label')).toBe('Turn usage');
    expect(dialog.querySelector('[data-turn-usage-details]')).toBeTruthy();
    const text = dialog.textContent ?? '';
    expect(text).toContain('19,300 tok');
    expect(text).toContain('Provider / model');
    expect(text).toContain('deepseek/deepseek-v4-flash');
    expect(text).toContain('Cache hit');
    expect(text).toContain('66.8%');
    expect(text).toContain('Uncached input');
    expect(text).toContain('6,100 tok');
    expect(text).toContain('Cache read');
    expect(text).toContain('12,300 tok');
    expect(text).toContain('Cache write');
    expect(text).toContain('0 tok');
    expect(text).toContain('Output');
    expect(text).toContain('900 tok');
  });

  it('cacheHitRate: null → 未知（不画缓存命中行，也不出现 0%）', async () => {
    h.messageUsages.mockResolvedValue({
      usages: { cm_1: metrics({ cacheHitRate: null, cacheHitSamples: 0, cacheReadTokens: 0 }) },
    });
    const { container } = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_1" />);
    await waitFor(() => expect(container.querySelector('[data-turn-usage]')).toBeTruthy());
    const dialog = openDialog(container);
    expect(dialog.textContent).not.toContain('Cache hit');
    expect(dialog.textContent).not.toContain('0%');
    expect(dialog.textContent).toContain('Uncached input');
  });

  it('llmCalls = 0 and placeholder/empty identifiers render nothing and do not fetch', async () => {
    h.messageUsages.mockResolvedValue({
      usages: { cm_old: metrics({ llmCalls: 0, cacheHitRate: null, cacheHitSamples: 0 }) },
    });
    const old = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_old" />);
    await waitFor(() => expect(h.messageUsages).toHaveBeenCalledWith('cs_1', ['cm_old']));
    expect(old.container.querySelector('[data-turn-usage]')).toBeNull();
    old.unmount();

    const a = render(<SessionCacheBadgeHost sessionId="__new__" messageId="cm_1" placeholderId="__new__" />);
    expect(h.messageUsages).toHaveBeenCalledTimes(1);
    expect(a.container.querySelector('[data-turn-usage]')).toBeNull();
    a.unmount();
    const b = render(<SessionCacheBadgeHost sessionId="cs_1" />);
    expect(h.messageUsages).toHaveBeenCalledTimes(1);
    expect(b.container.querySelector('[data-turn-usage]')).toBeNull();
  });

  it('closes on Escape, outside pointerdown and a second click', async () => {
    h.messageUsages.mockResolvedValue({ usages: { cm_1: metrics() } });
    const { container } = render(<SessionCacheBadgeHost sessionId="cs_1" messageId="cm_1" />);
    await waitFor(() => expect(container.querySelector('[data-turn-usage]')).toBeTruthy());

    openDialog(container);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('[data-turn-usage-dialog]')).toBeNull();

    openDialog(container);
    fireEvent.pointerDown(document.body);
    expect(document.querySelector('[data-turn-usage-dialog]')).toBeNull();

    openDialog(container);
    fireEvent.click(container.querySelector('[data-turn-usage]')!);
    expect(document.querySelector('[data-turn-usage-dialog]')).toBeNull();
  });

  it('Team.tsx mounts the host once in the bubble action row with msg.id', () => {
    const self = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(self, '../pages/Team.tsx'), 'utf8');
    expect(src).toContain("import { SessionCacheBadgeHost } from '../components/SessionCacheBadgeHost.tsx'");
    expect(src).toContain('<SessionCacheBadgeHost sessionId={activeSessionId} messageId={msg.id}');
    expect(src.split('<SessionCacheBadgeHost').length - 1).toBe(1);
    const mountIdx = src.indexOf('<SessionCacheBadgeHost');
    const actionsIdx = src.indexOf('group-hover/msg:opacity-100');
    expect(actionsIdx).toBeGreaterThan(-1);
    expect(mountIdx).toBeGreaterThan(actionsIdx);
  });
});
