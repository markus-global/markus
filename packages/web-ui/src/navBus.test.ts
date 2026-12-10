import { beforeEach, describe, expect, it, vi } from 'vitest';
import { navBus } from './navBus.ts';
import { PAGE } from './routes.ts';

/** Minimal localStorage shim — same pattern as browserHistory.test.ts. */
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
  return store;
}

describe('navBus', () => {
  beforeEach(() => {
    installLocalStorage();
  });

  it('subscribeNav delivers (page, params) to EVERY subscriber — a late registration no longer overwrites an earlier one (LN-5)', () => {
    const a = vi.fn();
    const b = vi.fn();
    const unA = navBus.subscribeNav(a);
    navBus.subscribeNav(b);

    navBus.navigate(PAGE.TEAM, { selectAgent: 'agt_x' });
    expect(a).toHaveBeenCalledWith(PAGE.TEAM, { selectAgent: 'agt_x' });
    expect(b).toHaveBeenCalledWith(PAGE.TEAM, { selectAgent: 'agt_x' });

    unA();
    navBus.navigate(PAGE.WORK);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledWith(PAGE.WORK, undefined);
  });

  it('navigate writes params to markus_nav_* (the consume-on-read contract)', () => {
    navBus.navigate(PAGE.STORE, { storeTab: 'agents', installItem: 'ag_1' });
    expect(localStorage.getItem('markus_nav_storeTab')).toBe('agents');
    expect(localStorage.getItem('markus_nav_installItem')).toBe('ag_1');
  });

  it('navigate dispatches markus:navigate carrying page + params', () => {
    const seen: Array<{ page: string; params?: Record<string, string> }> = [];
    const onNav = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener('markus:navigate', onNav);
    navBus.navigate(PAGE.TEAM, { dm: 'u1' });
    window.removeEventListener('markus:navigate', onNav);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ page: PAGE.TEAM, params: { dm: 'u1' } });
  });

  it('leaveSettings returns to the single recorded origin page; Settings is never an origin (LN-14)', () => {
    navBus.setSettingsReturnPage(PAGE.DELIVERABLES);
    const target = vi.fn();
    navBus.subscribeNav(target);
    // Writing Settings itself as the origin must be ignored.
    navBus.setSettingsReturnPage(PAGE.SETTINGS);
    navBus.leaveSettings();
    expect(target).toHaveBeenCalledWith(PAGE.DELIVERABLES, undefined);
  });
});