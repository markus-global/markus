import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useLayout } from '../contexts/LayoutContext.tsx';
import {
  acceptAgentBrowserInvite,
  agentPageToPanelPayload,
  dismissAgentBrowserInvite,
  useAgentBrowserState,
} from '../lib/agentBrowser.ts';

/**
 * Non-blocking invites from `present_page`.
 *
 * Viewing reuses the right-panel browser tab — accepting an invite just opens
 * that tab bound to the agent page (closing it unbinds, the page keeps running).
 * There is NO "always auto-open" switch: every open is a user click, so an agent
 * can never take over the panel on its own (Owner 2026-12-30).
 */
export function AgentBrowserInvites() {
  const { t } = useTranslation(['common']);
  const layout = useLayout();
  const state = useAgentBrowserState();
  const invites = Object.values(state.invites).sort((a, b) => a.at - b.at);

  const pagesRef = useRef(state.pages);
  pagesRef.current = state.pages;
  const openInPanel = useCallback((browserId: string) => {
    const page = pagesRef.current[browserId];
    if (!page) return;
    layout?.openRightPanel(agentPageToPanelPayload(page));
  }, [layout]);

  if (invites.length === 0) return null;

  return (
    <div className="pointer-events-none absolute bottom-24 right-4 z-40 w-80 max-w-[calc(100%-2rem)] space-y-1.5" data-agent-browser-invites>
      {invites.map(inv => {
        const page = state.pages[inv.browserId];
        const name = page?.agentName || page?.agentId || t('common:agentBrowserUnknown');
        return (
          <div
            key={inv.browserId}
            className="pointer-events-auto rounded-xl border border-border-default bg-surface-elevated shadow-xl px-3 py-2.5 space-y-1.5"
            data-agent-browser-invite={inv.browserId}
          >
            <div className="text-xs text-fg-primary break-words">
              {t('common:agentBrowserInvite', { name, title: inv.title || inv.url })}
            </div>
            {inv.reason && <div className="text-[11px] text-fg-tertiary break-words">{inv.reason}</div>}
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => { acceptAgentBrowserInvite(inv.browserId); openInPanel(inv.browserId); }}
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
            </div>
          </div>
        );
      })}
    </div>
  );
}
