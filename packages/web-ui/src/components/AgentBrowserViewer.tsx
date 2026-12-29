import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { EmbeddedBrowser } from './EmbeddedBrowser.tsx';
import {
  acceptAgentBrowserInvite,
  alwaysShowAgentFor,
  closeAgentBrowserView,
  dismissAgentBrowserInvite,
  setAgentBrowserPaneSize,
  useAgentBrowserState,
} from '../lib/agentBrowser.ts';

/**
 * Invitations + standalone viewer pane for agent-owned browser pages.
 *
 *  - Invites (`present_page` → store) are non-blocking cards: view / dismiss /
 *    "always show this agent". Nothing opens or steals focus by itself.
 *  - The viewer pane is INDEPENDENT of the right panel: its own position and
 *    (draggable) size, stored separately. Closing it only unbinds the view —
 *    the agent's page keeps running.
 */
export function AgentBrowserViewer({
  onPinPage,
}: {
  /** Explicit "add to conversation" — the ONLY way a page becomes context. */
  onPinPage?: (page: { browserId: string; url: string; title: string }) => void;
}) {
  const { t } = useTranslation(['common']);
  const state = useAgentBrowserState();
  const invites = Object.values(state.invites).sort((a, b) => a.at - b.at);
  const viewing = state.viewingId ? (state.pages[state.viewingId] ?? null) : null;

  const dragRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const onResizeStart = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { x: e.clientX, y: e.clientY, w: state.pane.width, h: state.pane.height };
    const move = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      // Pane is anchored right/top: dragging the bottom-left handle widens it
      // leftwards (startX - clientX) and grows it downwards.
      setAgentBrowserPaneSize(d.w + (d.x - ev.clientX), d.h + (ev.clientY - d.y));
    };
    const up = () => {
      dragRef.current = null;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, [state.pane.width, state.pane.height]);

  return (
    <>
      {invites.length > 0 && (
        <div className="fixed bottom-24 right-4 z-40 w-80 space-y-1.5" data-agent-browser-invites>
          {invites.map(inv => {
            const page = state.pages[inv.browserId];
            const name = page?.agentName || page?.agentId || t('common:agentBrowserUnknown');
            return (
              <div
                key={inv.browserId}
                className="rounded-xl border border-border-default bg-surface-elevated shadow-xl px-3 py-2.5 space-y-1.5"
                data-agent-browser-invite={inv.browserId}
              >
                <div className="text-xs text-fg-primary break-words">
                  {t('common:agentBrowserInvite', { name, title: inv.title || inv.url })}
                </div>
                {inv.reason && <div className="text-[11px] text-fg-tertiary break-words">{inv.reason}</div>}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => acceptAgentBrowserInvite(inv.browserId)}
                    className="px-2 py-1 rounded-md text-[11px] bg-brand-500/15 text-brand-500 hover:bg-brand-500/25"
                  >
                    {t('common:agentBrowserView')}
                  </button>
                  <button
                    type="button"
                    onClick={() => dismissAgentBrowserInvite(inv.browserId)}
                    className="px-2 py-1 rounded-md text-[11px] text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay"
                  >
                    {t('common:agentBrowserDismiss')}
                  </button>
                  <button
                    type="button"
                    onClick={() => alwaysShowAgentFor(inv.browserId)}
                    className="px-2 py-1 rounded-md text-[11px] text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay"
                  >
                    {t('common:agentBrowserAlwaysShow')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {viewing && (
        <div
          data-agent-browser-pane={viewing.browserId}
          className="fixed right-4 top-16 z-40 flex flex-col rounded-xl border border-border-default bg-surface-primary shadow-2xl overflow-hidden"
          style={{ width: state.pane.width, height: state.pane.height }}
        >
          <div className="shrink-0 flex items-center gap-1.5 px-2.5 h-9 border-b border-border-default bg-surface-elevated">
            <span className="shrink-0 text-[10px] font-semibold px-1 py-px rounded bg-brand-500/20 text-brand-500 truncate max-w-[120px]">
              {viewing.agentName || viewing.agentId || t('common:agentBrowserUnknown')}
            </span>
            <span className="flex-1 min-w-0 truncate text-xs font-medium text-fg-primary">
              {viewing.title || viewing.url}
            </span>
            {onPinPage && (
              <button
                type="button"
                onClick={() => onPinPage({ browserId: viewing.browserId, url: viewing.url, title: viewing.title })}
                title={t('common:addToChatShort')}
                aria-label={t('common:addToChatShort')}
                className="shrink-0 p-1 rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </button>
            )}
            <button
              type="button"
              onClick={closeAgentBrowserView}
              title={t('common:agentBrowserStopViewing')}
              aria-label={t('common:agentBrowserStopViewing')}
              className="shrink-0 p-1 rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
          <div className="flex-1 min-h-0 min-w-0">
            <EmbeddedBrowser browserId={viewing.browserId} url={viewing.url} autoFocusOnOpen={false} />
          </div>
          <div
            role="separator"
            aria-label={t('common:agentBrowserResize')}
            onPointerDown={onResizeStart}
            className="absolute left-0 bottom-0 w-4 h-4 cursor-nwse-resize"
            data-agent-browser-resize
          >
            <svg width="12" height="12" viewBox="0 0 12 12" className="text-fg-tertiary/60" aria-hidden>
              <path d="M1 11 L11 1 M5 11 L11 5" stroke="currentColor" strokeWidth="1.2" fill="none" />
            </svg>
          </div>
        </div>
      )}
    </>
  );
}
