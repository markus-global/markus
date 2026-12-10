/**
 * A lightweight event bus for triggering navigation from deep components
 * without needing to thread callbacks through the whole tree.
 *
 * LN-5 (2026-12-06): handlers are a Set with explicit unsubscribe. The old
 * single-value `setHandler` let a late registration silently overwrite an
 * earlier one, and nothing could ever remove a handler. App is the only
 * subscriber today (it owns `navigate`), but the contract no longer depends
 * on that being true forever.
 */
import { PAGE, type PageId } from './routes.ts';

type NavHandler = (page: PageId, params?: Record<string, string>) => void;

const _handlers = new Set<NavHandler>();

/**
 * Page to restore when leaving Settings (H / Back). SINGLE owner of that fact
 * (LN-14): App writes it when entering Settings; no second mirror exists
 * (the old `pageBeforeSettingsRef` in App wrote a copy nobody ever read).
 */
let _settingsReturnPage: PageId = PAGE.HOME;

export const navBus = {
  /** Register a navigation handler. Returns the unsubscribe function. */
  subscribeNav(h: NavHandler): () => void {
    _handlers.add(h);
    return () => { _handlers.delete(h); };
  },
  navigate(page: PageId, params?: Record<string, string>) {
    if (params) {
      Object.entries(params).forEach(([k, v]) => localStorage.setItem(`markus_nav_${k}`, v));
    }
    // Page-level navigation FIRST, then the page-specific handler.
    //
    // The reverse order looks harmless but is a URL race: the specific handler
    // sets a sub-route (e.g. `team/d` to open a conversation) and the generic
    // navigation then rewrites the URL to the page root (`team`), so the
    // app-wide state — including "is this a sub-page, hide the bottom nav" —
    // disagrees with what the user was actually sent to.
    _handlers.forEach(h => h(page, params));
    window.dispatchEvent(new CustomEvent('markus:navigate', { detail: { page, params } }));
  },
  setSettingsReturnPage(page: PageId) {
    if (page !== PAGE.SETTINGS) _settingsReturnPage = page;
  },
  /** Leave Settings and return to the page that was open before entering it. */
  leaveSettings() {
    const target = _settingsReturnPage !== PAGE.SETTINGS ? _settingsReturnPage : PAGE.HOME;
    this.navigate(target);
  },
};