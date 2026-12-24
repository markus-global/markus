import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  type AutomationActivityResponse,
  type AutomationBrowserPage,
  type AutomationCuaSession,
} from '../api.ts';
import { useTheme } from '../hooks/useTheme.ts';

function readAgentId(): string {
  const query = window.location.hash.split('?')[1];
  return query ? new URLSearchParams(query).get('agentId') ?? '' : '';
}

function pageLabel(page: AutomationBrowserPage): string {
  const url = page.url;
  if (!url) return `Page ${page.pageId}`;
  try {
    const parsed = new URL(url);
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    return `${parsed.hostname}${path}`;
  } catch {
    return url;
  }
}

interface SessionGroup {
  key: string;
  sessionId?: string;
  browser: AutomationBrowserPage[];
  cua?: AutomationCuaSession;
}

/** Polls the same activity endpoint as the main window and tells the desktop
 * host which agents currently have browser or CUA activity. */
export function AgentActivityBridge() {
  useEffect(() => {
    const bridge = window.markusDesktop?.activityOverlay;
    if (!bridge) return;
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const syncNow = async () => {
      try {
        const activity = await api.automation.activity();
        if (stopped) return;
        const ids = new Set<string>();
        for (const page of activity.browserPages) ids.add(page.agentId);
        for (const session of activity.cuaSessions) ids.add(session.agentId);
        bridge.sync([...ids]);
      } catch {
        // Keep the previous overlay windows; the next tick retries.
      }
    };
    void syncNow();
    timer = setInterval(() => { void syncNow(); }, 2000);
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
      bridge.sync([]);
    };
  }, []);
  return null;
}

/** Small always-on-top window rendered in its own BrowserWindow. */
export function AgentActivityOverlay() {
  const { t } = useTranslation('common');
  useTheme();
  const [agentId] = useState(readAgentId);
  const [data, setData] = useState<AutomationActivityResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const next = await api.automation.activity();
        if (!stopped) {
          setData(next);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);

  const browserPages = (data?.browserPages ?? []).filter((page) => page.agentId === agentId);
  const cuaSessions = (data?.cuaSessions ?? []).filter((session) => session.agentId === agentId);
  const agentName = browserPages[0]?.agentName ?? cuaSessions[0]?.agentName ?? '';
  const groups = new Map<string, SessionGroup>();
  for (const page of browserPages) {
    const key = page.sessionId ?? '__default__';
    let group = groups.get(key);
    if (!group) {
      group = { key, sessionId: page.sessionId, browser: [] };
      groups.set(key, group);
    }
    group.browser.push(page);
  }
  for (const session of cuaSessions) {
    const key = session.sessionId ?? '__default__';
    let group = groups.get(key);
    if (!group) {
      group = { key, sessionId: session.sessionId, browser: [] };
      groups.set(key, group);
    }
    group.cua = session;
  }
  const sessionGroups = [...groups.values()];
  for (const group of sessionGroups) {
    group.browser.sort((a, b) => Number(b.current) - Number(a.current));
  }
  sessionGroups.sort((a, b) => (b.cua?.updatedAt ?? 0) - (a.cua?.updatedAt ?? 0));
  const hasActivity = sessionGroups.length > 0;
  const multipleSessions = sessionGroups.length > 1;

  useEffect(() => {
    const name = agentName ? `${agentName} · ${t('agentActivity.title')}` : t('agentActivity.title');
    document.title = name;
  }, [agentName, t]);

  const toggleCollapsed = async () => {
    const next = !collapsed;
    setCollapsed(next);
    await window.markusDesktop?.activityOverlay?.setCollapsed(next);
  };

  return (
    <div className="h-full w-full bg-transparent p-1">
      <div className="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-xl border border-border-default bg-surface-primary text-fg-primary shadow-xl">
        <div className="agent-activity-drag flex h-10 shrink-0 items-center gap-2 border-b border-border-default/50 px-2.5">
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${hasActivity ? 'bg-emerald-500' : 'bg-fg-tertiary'}`} />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
            {agentName || t('agentActivity.title')}
          </span>
          {collapsed && hasActivity && (
            <span className="max-w-28 shrink-0 truncate text-[10px] text-fg-tertiary">
              {browserPages[0] ? pageLabel(browserPages[0]) : cuaSessions[0]?.apps[0]?.appName}
            </span>
          )}
          <button
            type="button"
            aria-label={t(collapsed ? 'agentActivity.expand' : 'agentActivity.collapse')}
            title={t(collapsed ? 'agentActivity.expand' : 'agentActivity.collapse')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-tertiary hover:bg-surface-elevated hover:text-fg-primary"
            onClick={() => void toggleCollapsed()}
          >
            <span aria-hidden="true" className="text-sm leading-none">{collapsed ? '▢' : '—'}</span>
          </button>
        </div>
        {!collapsed && (
          <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2 text-[11px]">
            {failed && !data && (
              <p className="px-1 text-fg-tertiary">{t('agentActivity.loadFailed')}</p>
            )}
            {!hasActivity && (
              <p className="px-1 text-fg-tertiary">{t('agentActivity.empty')}</p>
            )}
            {sessionGroups.map((group) => (
              <div key={group.key} className="space-y-1">
                {multipleSessions && (
                  <div className="px-1 text-[10px] text-fg-tertiary">
                    {t('agentActivity.session')} {group.sessionId ? group.sessionId.slice(0, 8) : '—'}
                  </div>
                )}
                {group.browser.length > 0 && (
                  <div>
                    <div className="px-1 text-[10px] font-medium text-fg-tertiary">{t('agentActivity.browser')}</div>
                    {group.browser.map((page) => (
                      <div key={page.pageId} className="flex items-center gap-1.5 rounded px-1 py-[2px]">
                        <span aria-hidden="true" className="shrink-0 text-fg-tertiary">◉</span>
                        <span className="min-w-0 flex-1 truncate" title={page.url}>{pageLabel(page)}</span>
                        {page.current && (
                          <span className="shrink-0 text-[10px] text-brand-500">{t('agentActivity.current')}</span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {group.cua && group.cua.apps.length > 0 && (
                  <div>
                    <div className="px-1 text-[10px] font-medium text-fg-tertiary">{t('agentActivity.cua')}</div>
                    {group.cua.apps.map((app) => (
                      <div key={app.appName} className="flex items-center gap-1.5 rounded px-1 py-[2px]">
                        <span aria-hidden="true" className="shrink-0 text-fg-tertiary">▣</span>
                        <span className="min-w-0 flex-1 truncate">{app.appName}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
