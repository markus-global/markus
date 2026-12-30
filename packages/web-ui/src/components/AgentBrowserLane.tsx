import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, wsClient } from '../api.ts';
import { navBus } from '../navBus.ts';
import { PAGE } from '../routes.ts';
import { useLayout } from '../contexts/LayoutContext.tsx';
import {
  agentPageToPanelPayload,
  applyAgentBrowserOwnership,
  forgetAgentBrowserPage,
  markAgentBrowserSeen,
  useAgentBrowserState,
} from '../lib/agentBrowser.ts';

/**
 * "Agent browser" lane — the user's entry point to agent-owned native pages.
 *
 * It is deliberately NOT part of the right-panel tab strip: an agent opening or
 * navigating a page only updates this lane (and marks unseen activity), never
 * the surface the user is reading. Clicking 查看 opens the page as a normal
 * right-panel browser tab (the existing right-panel browser IS the viewer);
 * closing that tab only unbinds — the explicit end-page button destroys it.
 */
export function AgentBrowserLane() {
  const { t } = useTranslation(['common']);
  const layout = useLayout();
  const state = useAgentBrowserState();
  const [open, setOpen] = useState(false);
  /** Row awaiting destruction confirmation — "End this page" is irreversible. */
  const [confirmEndId, setConfirmEndId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // pageId → owner (same fact/source as the right-panel owner badge: one
  // endpoint + one ws stream, no second source of truth).
  useEffect(() => {
    let cancelled = false;
    const refreshOwnership = () => {
      void api.browser.tabOwnership().then(res => {
        if (cancelled) return;
        for (const row of res.ownership ?? []) {
          applyAgentBrowserOwnership({ action: 'claimed', pageId: row.pageId, agentId: row.agentId, agentName: row.agentName });
        }
      }).catch(() => { /* endpoint may be unavailable in preview */ });
    };
    refreshOwnership();
    const unsub = wsClient.on('ui:browser_ownership', (event) => {
      const p = event.payload as {
        action?: 'claimed' | 'released';
        pageId?: number;
        agentId?: string | null;
        agentName?: string | null;
      };
      if (typeof p.pageId !== 'number') return;
      applyAgentBrowserOwnership({
        action: p.action === 'released' ? 'released' : 'claimed',
        pageId: p.pageId,
        agentId: p.agentId,
        agentName: p.agentName,
      });
    });
    // Reconnect: ownership events emitted while the socket was down are lost —
    // re-pull the snapshot so owner badges do not stay missing until a page event.
    const offState = wsClient.onStateChange((connected) => { if (connected) refreshOwnership(); });
    return () => { cancelled = true; unsub(); offState(); };
  }, []);

  const pages = Object.values(state.pages).sort((a, b) => b.updatedAt - a.updatedAt);
  if (pages.length === 0) return null;

  const openInPanel = (browserId: string) => {
    const page = state.pages[browserId];
    if (!page) return;
    markAgentBrowserSeen(browserId);
    // Reuse the right-panel browser: one stable tab per browserId (dedupe key).
    layout?.openRightPanel(agentPageToPanelPayload(page));
    setOpen(false);
  };

  const endPage = (browserId: string) => {
    // Explicit, confirmed user action: end the agent's page (the only UI path
    // that destroys an agent-owned view). One click was too easy to hit by
    // mistake next to "View" — the row asks first (Owner 2026-12-30).
    void window.markusDesktop?.browser?.destroy?.(browserId);
    forgetAgentBrowserPage(browserId);
    setConfirmEndId(null);
  };

  return (
    <div className="relative shrink-0" data-agent-browser-lane>
      <button
        type="button"
        ref={triggerRef}
        onClick={() => setOpen(v => !v)}
        title={t('common:agentBrowserTitle')}
        aria-label={t('common:agentBrowserTitle')}
        aria-expanded={open}
        className={`relative h-8 px-2 rounded-lg flex items-center gap-1 transition-colors text-xs ${
          open ? 'bg-surface-overlay text-fg-primary' : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'
        }`}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <rect x="3" y="4" width="18" height="14" rx="2" />
          <path d="M8 21h8M12 18v3" />
        </svg>
        <span className="tabular-nums">{t('common:agentBrowserCount', { count: pages.length })}</span>
        {pages.some(p => p.unseen) && (
          <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-brand-500" aria-hidden />
        )}
      </button>
      {open && (
        <div
          role="menu"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
              setConfirmEndId(null);
              triggerRef.current?.focus();
              return;
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
              if (items.length === 0) return;
              const idx = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = e.key === 'ArrowDown'
                ? (idx + 1) % items.length
                : (idx <= 0 ? items.length - 1 : idx - 1);
              e.preventDefault();
              items[next]!.focus();
            }
          }}
          className="absolute right-0 top-full mt-1 z-40 w-80 max-h-96 overflow-y-auto rounded-xl border border-border-default bg-surface-elevated shadow-xl p-1.5"
        >
          {pages.map(page => {
            const viewing = state.viewingId === page.browserId;
            const owner = page.agentName || page.agentId || t('common:agentBrowserUnknown');
            return (
              <div key={page.browserId} className="rounded-lg px-2 py-1.5 hover:bg-surface-overlay/70">
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      {page.agentId ? (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            navBus.navigate(PAGE.TEAM, { agentId: page.agentId! });
                            setOpen(false);
                          }}
                          title={t('common:agentBrowserOpenAgentChat')}
                          className="shrink-0 text-[10px] font-semibold px-1 py-px rounded bg-brand-500/15 text-brand-500 hover:bg-brand-500/25 truncate max-w-[96px]"
                        >
                          {owner}
                        </button>
                      ) : (
                        <span className="shrink-0 text-[10px] font-semibold px-1 py-px rounded bg-brand-500/15 text-brand-500 truncate max-w-[96px]">
                          {owner}
                        </span>
                      )}
                      {page.unseen && <span className="w-1.5 h-1.5 rounded-full bg-brand-500 shrink-0" aria-hidden />}
                      <span className="text-xs font-medium text-fg-primary truncate">{page.title || page.url}</span>
                    </div>
                    <div className="text-[10px] text-fg-tertiary truncate">{page.url}</div>
                  </div>
                  {confirmEndId !== page.browserId && (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={viewing}
                        onClick={() => openInPanel(page.browserId)}
                        className="shrink-0 px-2 py-1 rounded-md text-[11px] bg-brand-500/15 text-brand-500 hover:bg-brand-500/25 disabled:opacity-60"
                      >
                        {viewing ? t('common:agentBrowserViewing') : t('common:agentBrowserView')}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => setConfirmEndId(page.browserId)}
                        title={t('common:agentBrowserEndPage')}
                        aria-label={t('common:agentBrowserEndPage')}
                        className="shrink-0 p-1 rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay"
                      >
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden>
                          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                        </svg>
                      </button>
                    </>
                  )}
                </div>
                {confirmEndId === page.browserId && (
                  <div
                    className="mt-1.5 rounded-md border border-status-danger/30 bg-status-danger/5 px-2 py-1.5 space-y-1.5"
                    data-agent-browser-end-confirm={page.browserId}
                  >
                    <div className="text-[11px] text-fg-secondary break-words">{t('common:agentBrowserEndConfirm')}</div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => endPage(page.browserId)}
                        className="px-2 py-1 rounded-md text-[11px] bg-status-danger text-white hover:bg-status-danger/90"
                      >
                        {t('common:agentBrowserEndConfirmYes')}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmEndId(null)}
                        className="px-2 py-1 rounded-md text-[11px] text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay"
                      >
                        {t('common:agentBrowserCancel')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
