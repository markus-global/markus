import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api as httpApi } from '../api.ts';
import {
  acquireNativeBrowserOverlay,
  isNativeBrowserOverlayActive,
  isNativeBrowserPagePaintAllowed,
} from '../lib/nativeBrowserOverlay.ts';
import {
  resolveBrowserAddress,
  SEARCH_ENGINE_IDS,
  SEARCH_ENGINES,
  getSearchEngine,
  setSearchEngine,
  type SearchEngineId,
} from '../lib/browserUrl.ts';
import {
  clearBrowserHistory,
  historyEntryKey,
  historyNavFromModifierKey,
  recordBrowserVisit,
  removeHistoryEntry,
  searchBrowserHistory,
  stepHistoryIndex,
  subscribeBrowserHistory,
  type BrowserHistoryEntry,
} from '../lib/browserHistory.ts';
import { reopenHistoryEntry } from '../lib/historyReopen.ts';
import { shouldFocusGuestOnOpen } from '../lib/embeddedBrowserFocus.ts';
import { useLayout } from '../contexts/LayoutContext.tsx';
import { BrowserHistoryMenu } from './BrowserHistoryMenu.tsx';

/**
 * Electron-only embedded browser host.
 *
 * Renders a placeholder div whose screen rect is synced to a native
 * WebContentsView via IPC. Outside Electron, falls back to an external-open UI.
 *
 * When `browserId` is provided (layout/agent-owned page), reuses that native
 * view and does not destroy it on unmount (panel collapse keeps the session).
 */
export function EmbeddedBrowser({
  url,
  browserId: externalBrowserId,
  className,
  onMeta,
  autoFocusOnOpen = true,
}: {
  url: string;
  browserId?: string;
  className?: string;
  /** Sync native pageId (and optional url/title) back to the right-panel tab model. */
  onMeta?: (meta: { pageId?: number; url?: string; title?: string }) => void;
  /**
   * Move the keyboard into the guest/address bar when this host mounts. The
   * right panel (a surface the user just opened) wants this; the standalone
   * agent viewer must NOT steal focus from the composer (P2).
   */
  autoFocusOnOpen?: boolean;
}) {
  const { t } = useTranslation('common');
  const reactId = useId().replace(/:/g, '');
  const browserId = externalBrowserId || `eb_${reactId}`;
  /** Ephemeral preview without a stable layout browserId — destroy on unmount. */
  const ownsView = !externalBrowserId;
  const hostRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const directoryPathRef = useRef<string | null>(null);
  const [address, setAddress] = useState(url === 'about:blank' ? '' : url);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [directoryPath, setDirectoryPath] = useState<string | null>(null);
  const [searchEngine, setSearchEngineIdState] = useState<SearchEngineId>(() => getSearchEngine());
  const [openingFolder, setOpeningFolder] = useState(false);
  /** Address-bar history dropdown: visible / items / highlighted row (-1 = none). */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<BrowserHistoryEntry[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const api = typeof window !== 'undefined' ? window.markusDesktop?.browser : undefined;
  const platform = typeof window !== 'undefined' ? window.markusDesktop?.platform : undefined;
  /** Reopening a file / deliverable row needs the layout's openRightPanel. */
  const layout = useLayout();
  directoryPathRef.current = directoryPath;

  const folderAppLabel =
    platform === 'darwin' ? t('browserFolderAppFinder')
      : platform === 'win32' ? t('browserFolderAppExplorer')
        : t('browserFolderAppGeneric');

  /**
   * Address-bar history helpers.
   *
   * The suggestion list is refreshed from localStorage on every keystroke.
   * The menu is only opened when it actually has rows — an empty list must not
   * hide the native page (opening the menu acquires the native-overlay lock,
   * which hides the WebContentsView so the HTML list is visible at all).
   */
  const refreshHistory = (query: string): BrowserHistoryEntry[] => {
    const items = searchBrowserHistory(query, 8);
    setHistoryItems(items);
    return items;
  };

  const closeHistory = () => {
    setHistoryOpen(false);
    setHistoryIndex(-1);
  };

  const openHistory = (query: string) => {
    const items = refreshHistory(query);
    setHistoryOpen(items.length > 0);
    setHistoryIndex(-1);
  };

  /** Single navigation path for ⌨️ Enter, history picks and menu clicks. */
  const navigateTo = (raw: string, title?: string) => {
    const next = resolveBrowserAddress(raw, searchEngine);
    if (!next) return;
    closeHistory();
    setIsLoading(true);
    setLoadError(null);
    setDirectoryPath(null);
    setAddress(next);
    void api?.navigate(browserId, next);
    // Record optimistically so a failed/slow load still shows up in history.
    recordBrowserVisit(next, title);
  };

  const pickHistory = (entry: BrowserHistoryEntry) => {
    // A url row keeps the current tab and navigates it in place — that is what
    // an address-bar history pick should do. File / deliverable rows are not
    // navigations: they reopen the right panel on that target.
    if (entry.kind === 'url') {
      navigateTo(entry.target, entry.title);
      return;
    }
    closeHistory();
    void reopenHistoryEntry(entry, { openPanel: layout?.openRightPanel });
  };

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    void (async () => {
      const s = await api.getState(browserId);
      if (cancelled) return;
      if (!s.ok) {
        setIsLoading(true);
        const created = await api.create(browserId, url);
        // Tab closed/switched while create was in flight. Desktop tombstones
        // closed ids so layout tabs cannot revive headless audio; only
        // ephemeral ownsView previews destroy on cancel (tab switch must keep
        // background media for layout browserIds).
        if (cancelled || !created.ok) {
          if (cancelled && ownsView) void api.destroy(browserId);
          return;
        }
      } else if (url && s.url !== url && !s.directoryPath) {
        setIsLoading(true);
        await api.navigate(browserId, url);
      } else if (url && s.directoryPath && s.url !== url) {
        // Re-navigate when the tab URL changed (including another directory).
        await api.navigate(browserId, url);
      }
      if (cancelled) return;
      const state = await api.getState(browserId);
      if (cancelled || !state.ok) return;
      if (document.activeElement !== addressRef.current) {
        setAddress(state.url && state.url !== 'about:blank' ? state.url : (url === 'about:blank' ? '' : url));
      }
      setIsLoading(!!state.isLoading);
      setLoadError(state.loadError ?? null);
      setDirectoryPath(state.directoryPath ?? null);
      if (state.pageId != null || state.url || state.title) {
        onMeta?.({
          pageId: state.pageId,
          url: state.url && state.url !== 'about:blank' ? state.url : undefined,
          title: state.title || undefined,
        });
      }
      // After native create, blank tabs should keep the address bar focused.
      if (autoFocusOnOpen && url === 'about:blank') {
        requestAnimationFrame(() => {
          if (cancelled) return;
          addressRef.current?.focus({ preventScroll: true });
          addressRef.current?.select();
        });
      } else if (autoFocusOnOpen && shouldFocusGuestOnOpen(url)) {
        // The panel is the surface the user just opened, so the keyboard moves
        // into it. Without this the focus stays in the chat composer and every
        // shortcut is swallowed as typing (the composer is editable). Focus is
        // the ONLY channel into the guest: it is a separate renderer process.
        // A frame first, so the native view has bounds to receive the focus.
        window.dispatchEvent(new Event('markus:embedded-browser-resync'));
        requestAnimationFrame(() => {
          if (cancelled) return;
          void api.focus?.(browserId);
        });
      }
    })();
    return () => {
      cancelled = true;
      if (ownsView) void api.destroy(browserId);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, browserId, url, ownsView]);

  // Blank tabs (Cmd/Ctrl+T): focus the address bar so the user can type immediately.
  // Native WebContentsView often steals focus after create/bounds — retry briefly.
  useEffect(() => {
    if (!autoFocusOnOpen || url !== 'about:blank') return;
    let cancelled = false;
    const focusAddress = () => {
      if (cancelled) return;
      const el = addressRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.select();
    };
    focusAddress();
    const timers = [0, 50, 150, 300].map((ms) => window.setTimeout(focusAddress, ms));
    const raf = requestAnimationFrame(focusAddress);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      for (const id of timers) clearTimeout(id);
    };
  }, [url, browserId, autoFocusOnOpen]);

  // Reset the address-bar suggestion list when the tab / URL changes.
  useEffect(() => {
    setHistoryOpen(false);
    setHistoryIndex(-1);
  }, [url, browserId]);

  // The native WebContentsView paints ABOVE the HTML layer, so an HTML dropdown
  // would be invisible under the page. Reuse the platform overlay lock (the same
  // mechanism modals use) to hide native paint while the list is open.
  useEffect(() => {
    if (!historyOpen) return;
    const release = acquireNativeBrowserOverlay();
    return release;
  }, [historyOpen]);

  // Another panel tab / window recording a visit should be visible immediately.
  useEffect(() => {
    if (!historyOpen) return;
    return subscribeBrowserHistory(() => {
      setHistoryItems(searchBrowserHistory(addressRef.current?.value ?? '', 8));
    });
  }, [historyOpen]);

  // Prefer page events for snappy loading UX (poll remains for back/forward).
  useEffect(() => {
    if (!api?.onPageEvent) return;
    return api.onPageEvent((event) => {
      if (event.browserId !== browserId) return;
      if (event.type === 'directory') {
        setDirectoryPath(event.directoryPath || null);
        setIsLoading(false);
        setLoadError(null);
        if (event.url && document.activeElement !== addressRef.current) {
          setAddress(event.url);
        }
        return;
      }
      if (event.type === 'loading') {
        setIsLoading(true);
        setLoadError(null);
        setDirectoryPath(null);
        return;
      }
      if (event.type === 'loaded') {
        setIsLoading(false);
        if (directoryPathRef.current) return;
        // Remember real page loads (title included when the page reports one).
        if (event.url && event.url !== 'about:blank') recordBrowserVisit(event.url, event.title);
        if (event.url && document.activeElement !== addressRef.current) {
          setAddress(event.url === 'about:blank' ? '' : event.url);
        }
        // After load, re-sync host bounds so a freshly painted WebContentsView
        // is not stuck blank until the next unrelated layout change.
        window.dispatchEvent(new Event('markus:embedded-browser-resync'));
        return;
      }
      if (event.type === 'load-failed') {
        setIsLoading(false);
        if (directoryPathRef.current) return;
        setLoadError(event.error || 'Load failed');
        if (event.url && document.activeElement !== addressRef.current) {
          setAddress(event.url === 'about:blank' ? '' : event.url);
        }
        return;
      }
      if (event.type === 'navigated' && event.url && document.activeElement !== addressRef.current) {
        if (!directoryPathRef.current) {
          setAddress(event.url === 'about:blank' ? '' : event.url);
        }
      }
    });
  }, [api, browserId]);

  useEffect(() => {
    if (!api || !hostRef.current) return;
    const el = hostRef.current;
    let alive = true;

    // Team (and other pages) stay mounted via CSS visibility:hidden. Native
    // WebContentsView ignores that, so never sync bounds from a hidden host.
    const hostPageActive = () => {
      let node: HTMLElement | null = el;
      while (node) {
        const style = getComputedStyle(node);
        if (style.visibility === 'hidden' || style.display === 'none') return false;
        node = node.parentElement;
      }
      return true;
    };

    const sync = () => {
      if (!alive) return;
      // Page leave / panel collapse / HTML modals / folder prompt — hide native paint.
      // Also keep about:blank hidden so the guest view cannot steal address-bar focus.
      if (
        !isNativeBrowserPagePaintAllowed()
        || !hostPageActive()
        || isNativeBrowserOverlayActive()
        || !!directoryPathRef.current
        || url === 'about:blank'
      ) {
        void api.setBounds(browserId, { x: 0, y: 0, width: 0, height: 0 }, false);
        return;
      }
      const rect = el.getBoundingClientRect();
      void api.setBounds(browserId, {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }, rect.width > 2 && rect.height > 2);
    };

    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    window.addEventListener('markus:embedded-browser-resync', sync);
    window.addEventListener('markus:native-browser-overlay', sync);
    window.addEventListener('markus:native-browser-page', sync);

    const poll = setInterval(() => {
      if (!alive) return;
      void api.getState(browserId).then(s => {
        if (!alive || !s.ok) return;
        const dir = s.directoryPath ?? null;
        setDirectoryPath(dir);
        if (s.url && document.activeElement !== addressRef.current) {
          // Keep showing the folder file:// URL while in directory mode.
          if (dir || s.url !== 'about:blank') {
            setAddress(s.url === 'about:blank' ? '' : s.url);
          }
        }
        setCanGoBack(!!s.canGoBack);
        setCanGoForward(!!s.canGoForward);
        setIsLoading(!!s.isLoading);
        if (s.loadError !== undefined) setLoadError(dir ? null : (s.loadError ?? null));
      });
    }, 800);

    // Hard refresh can tear down the renderer before React effect cleanups run;
    // hide this view immediately so it doesn't linger over the reloaded UI.
    const onPageHide = () => {
      void api.setBounds(browserId, { x: 0, y: 0, width: 0, height: 0 }, false);
    };
    window.addEventListener('pagehide', onPageHide);

    return () => {
      alive = false;
      ro.disconnect();
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
      window.removeEventListener('markus:embedded-browser-resync', sync);
      window.removeEventListener('markus:native-browser-overlay', sync);
      window.removeEventListener('markus:native-browser-page', sync);
      window.removeEventListener('pagehide', onPageHide);
      clearInterval(poll);
      void api.setBounds(browserId, { x: 0, y: 0, width: 0, height: 0 }, false);
    };
  }, [api, browserId, url]);

  // Re-sync bounds whenever folder mode toggles (hide/show native view).
  useEffect(() => {
    window.dispatchEvent(new Event('markus:embedded-browser-resync'));
  }, [directoryPath, url]);

  if (!api) {
    return (
      <div className={`space-y-3 ${className ?? ''}`}>
        <p className="text-sm text-fg-secondary break-all">{url}</p>
        <button
          onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
          className="px-3 py-2 text-xs rounded-lg bg-brand-600/20 text-brand-500 hover:bg-brand-600/30 transition-colors"
        >
          {t('openInBrowser')}
        </button>
      </div>
    );
  }

  return (
    <div className={`flex flex-col h-full min-h-0 min-w-0 w-full ${className ?? ''}`}>
      <div className="shrink-0 relative mb-2">
        <div className="flex items-center gap-1 px-2 py-1.5 border border-border-default rounded-lg bg-surface-elevated">
          <button
            disabled={!canGoBack}
            onClick={() => void api.action(browserId, 'back')}
            className="w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:bg-surface-overlay disabled:opacity-30"
            title={t('back')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="15 18 9 12 15 6" /></svg>
          </button>
          <button
            disabled={!canGoForward}
            onClick={() => void api.action(browserId, 'forward')}
            className="w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:bg-surface-overlay disabled:opacity-30"
            title={t('forward')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="9 18 15 12 9 6" /></svg>
          </button>
          <button
            onClick={() => {
              if (isLoading) void api.action(browserId, 'stop');
              else void api.action(browserId, 'reload');
            }}
            className="w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:bg-surface-overlay"
            title={isLoading ? 'Stop' : 'Reload'}
          >
            {isLoading ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="animate-spin">
                <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" /></svg>
            )}
          </button>
          <form
            className="flex-1 min-w-0 relative flex items-center gap-1"
            onSubmit={e => {
              e.preventDefault();
              // Non-URL input (keywords) is routed to the configured search engine.
              navigateTo(address);
            }}
          >
            <input
              ref={addressRef}
              value={address}
              onChange={e => {
                setAddress(e.target.value);
                openHistory(e.target.value);
              }}
              onFocus={() => openHistory(addressRef.current?.value ?? '')}
              onBlur={() => { window.setTimeout(closeHistory, 120); }}
              onKeyDown={e => {
                // ↑/↓ (and the Emacs-style Ctrl+P / Ctrl+N aliases) walk the
                // history list, Enter opens the highlighted row, Escape closes
                // the list (a second Escape leaves the field).
                const modifierNav = historyNavFromModifierKey(e);
                const nav =
                  e.key === 'ArrowDown' ? 'next'
                    : e.key === 'ArrowUp' ? 'prev'
                      : modifierNav;
                if (nav) {
                  e.preventDefault();
                  if (!historyItems.length) { openHistory(address); return; }
                  setHistoryOpen(true);
                  setHistoryIndex(i => stepHistoryIndex(i, historyItems.length, nav));
                  return;
                }
                if (e.key === 'Enter') {
                  const picked = historyOpen && historyIndex >= 0 ? historyItems[historyIndex] : undefined;
                  if (picked) {
                    e.preventDefault();
                    pickHistory(picked);
                  }
                  return;
                }
                if (e.key === 'Escape') {
                  // Swallow this Escape so the panel itself is not collapsed.
                  if (historyOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    closeHistory();
                    return;
                  }
                  addressRef.current?.blur();
                }
              }}
              placeholder={t('browserUrlPlaceholder')}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              autoFocus={autoFocusOnOpen && url === 'about:blank'}
              className="flex-1 min-w-0 px-2 py-1 text-xs bg-surface-primary border border-border-default rounded-md text-fg-primary outline-none focus:border-brand-500"
            />
            <select
              value={searchEngine}
              onChange={e => {
                const id = e.target.value as SearchEngineId;
                setSearchEngine(id);
                setSearchEngineIdState(id);
              }}
              title={t('browserSearchEngineLabel')}
              aria-label={t('browserSearchEngineLabel')}
              className="shrink-0 text-[10px] bg-surface-primary border border-border-default rounded-md text-fg-tertiary outline-none"
            >
              {SEARCH_ENGINE_IDS.map(id => (
                <option key={id} value={id}>{SEARCH_ENGINES[id].name}</option>
              ))}
            </select>
            {historyOpen && (
              <BrowserHistoryMenu
                items={historyItems}
                query={address}
                activeIndex={historyIndex}
                onHover={setHistoryIndex}
                onPick={pickHistory}
                onRemove={entry => setHistoryItems(removeHistoryEntry(historyEntryKey(entry)))}
                onClear={() => { clearBrowserHistory(); closeHistory(); }}
              />
            )}
          </form>
          {isLoading && (
            <span className="shrink-0 text-[10px] text-fg-tertiary px-1 select-none">{t('browserLoading')}</span>
          )}
          {api.openDevTools && (
            <button
              type="button"
              onClick={() => void api.openDevTools?.(browserId)}
              className="w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:bg-surface-overlay shrink-0"
              title={t('browserGuestDevTools')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
            </button>
          )}
        </div>
        {/* Indeterminate progress while the native view loads */}
        <div
          className={`absolute left-2 right-2 bottom-0 h-0.5 overflow-hidden rounded-full transition-opacity ${
            isLoading ? 'opacity-100' : 'opacity-0'
          }`}
          aria-hidden={!isLoading}
        >
          <div className="h-full w-1/3 bg-brand-500 animate-[browser-load_1.1s_ease-in-out_infinite]" />
        </div>
      </div>
      {loadError && !isLoading && !directoryPath && (
        <div className="shrink-0 mb-2 px-2.5 py-1.5 text-[11px] text-amber-600 dark:text-amber-400 bg-amber-500/10 border border-amber-500/20 rounded-lg">
          {loadError}
        </div>
      )}
      {/* Native WebContentsView paints over this host (hidden while showing folder prompt).
          不画框、不上底色：空白 tab 也是右栏主体的一部分，与终端同一口径
          （右栏只有左侧那一条竖直分隔线 — Owner 2026-11-28）。 */}
      <div
        ref={hostRef}
        data-browser-host
        className="flex-1 min-h-0 min-w-0 w-full overflow-hidden"
      >
        {directoryPath && (
          <div className="h-full w-full flex flex-col items-center justify-center gap-4 px-6 text-center">
            <div className="w-12 h-12 rounded-2xl bg-surface-elevated border border-border-default flex items-center justify-center text-fg-secondary">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" strokeLinejoin="round" />
              </svg>
            </div>
            <div className="space-y-1.5 max-w-md">
              <p className="text-sm font-medium text-fg-primary">
                {t('browserFolderTitle')}
              </p>
              <p className="text-xs text-fg-tertiary break-all">{directoryPath}</p>
            </div>
            <button
              type="button"
              disabled={openingFolder}
              onClick={() => {
                setOpeningFolder(true);
                void httpApi.system.openPath(directoryPath)
                  .catch(() => httpApi.files.reveal(directoryPath))
                  .finally(() => setOpeningFolder(false));
              }}
              className="px-3.5 py-2 text-xs rounded-lg bg-brand-600 hover:bg-brand-500 disabled:opacity-50 text-on-brand transition-colors"
            >
              {openingFolder ? t('browserFolderOpening') : t('browserFolderOpen', { app: folderAppLabel })}
            </button>
          </div>
        )}
      </div>
      <style>{`
        @keyframes browser-load {
          0% { transform: translateX(-120%); }
          100% { transform: translateX(360%); }
        }
      `}</style>
    </div>
  );
}
