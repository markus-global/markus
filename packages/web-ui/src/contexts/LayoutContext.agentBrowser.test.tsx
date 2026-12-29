/**
 * P1 guard: closing / evicting a right-panel tab must never destroy an
 * agent-owned page (`agent_page_*`). Those are execution resources of the
 * agent's browser session, not right-panel tabs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { LayoutProvider, useLayout, type LayoutContextValue } from './LayoutContext.tsx';

function installLocalStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  });
}

let layout: LayoutContextValue | null = null;
function Probe() { layout = useLayout(); return null; }

describe('LayoutContext · panel tab close never destroys agent pages', () => {
  let destroy = vi.fn();
  let hideAll = vi.fn();

  beforeEach(() => {
    installLocalStorage();
    destroy = vi.fn(async () => ({ ok: true }));
    hideAll = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('markusDesktop', { platform: 'darwin', browser: { destroy, hideAll } });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  function mount() {
    layout = null;
    render(<LayoutProvider><Probe /></LayoutProvider>);
  }

  it('closing an agent_page_* tab only unbinds — no browser.destroy', () => {
    mount();
    act(() => layout!.openRightPanel({ kind: 'url', url: 'https://a.test/', title: 'A', browserId: 'agent_page_a' }));
    const tab = layout!.rightPanelTabs.find(t => t.payload.kind === 'url' && t.payload.browserId === 'agent_page_a');
    expect(tab).toBeDefined();
    act(() => layout!.closeRightPanelTab(tab!.id));
    expect(destroy).not.toHaveBeenCalled();
  });

  it('closing a UI-owned eb_* tab still destroys its view (unchanged behaviour)', () => {
    mount();
    act(() => layout!.openRightPanel({ kind: 'url', url: 'https://u.test/', title: 'U', browserId: 'eb_1' }));
    const tab = layout!.rightPanelTabs.find(t => t.payload.kind === 'url' && t.payload.browserId === 'eb_1');
    act(() => layout!.closeRightPanelTab(tab!.id));
    expect(destroy).toHaveBeenCalledWith('eb_1');
  });

  it('panel hide paths keep agent views (hideAll receives keepAgent)', () => {
    mount();
    act(() => layout!.toggleRightPanel());
    act(() => layout!.collapseRightPanelOnly());
    expect(hideAll.mock.calls.some(c => (c[0] as { keepAgent?: boolean } | undefined)?.keepAgent === true)).toBe(true);
  });
});
