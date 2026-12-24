import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  type AgentInfo,
  type ComputerUseCapabilitiesResponse,
  type ComputerUseStatusResponse,
} from '../api.ts';
import {
  Badge,
  BTN_SECONDARY,
  CARD,
  FIELD_INPUT,
  FG,
  Section,
  SettingRow,
  TYPE,
} from '../lib/settings-primitives.tsx';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 把单个 agent 加/移出本地 assignedAgents（乐观更新用；name 取 agents 列表，缺失时回落 id）。 */
function withAssignment(
  current: ComputerUseStatusResponse | null,
  agentId: string,
  agentName: string,
  assigned: boolean,
): ComputerUseStatusResponse | null {
  if (!current) return current;
  const rest = current.assignedAgents.filter((item) => item.id !== agentId);
  return {
    ...current,
    assignedAgents: assigned
      ? [...rest, { id: agentId, name: agentName }]
      : rest,
  };
}

type PermissionKey = 'accessibility' | 'screenRecording';

function permissionLabelKey(key: PermissionKey): string {
  return key === 'accessibility' ? 'computerUse.accessibility' : 'computerUse.screenRecording';
}

function permissionDescKey(key: PermissionKey): string {
  return key === 'accessibility'
    ? 'computerUse.accessibilityDesc'
    : 'computerUse.screenRecordingDesc';
}

/**
 * Settings → Computer Use.
 *
 * Two separate data sources on purpose:
 * - GET /api/settings/computer-use is cheap (no helper, no desktop access).
 * - POST /api/settings/computer-use/check starts the same MCP server agents use
 *   and reads cua.getCapabilities(), on demand and behind an explicit button.
 */
export function ComputerUseSettings() {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const [status, setStatus] = useState<ComputerUseStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [caps, setCaps] = useState<ComputerUseCapabilitiesResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [openMessage, setOpenMessage] = useState<string | null>(null);
  const [requestNotice, setRequestNotice] = useState<string | null>(null);
  const [requestingPane, setRequestingPane] = useState<PermissionKey | null>(null);
  const [awaitingPermission, setAwaitingPermission] = useState<PermissionKey | null>(null);
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [agentQuery, setAgentQuery] = useState('');
  const [agentSavingId, setAgentSavingId] = useState<string | null>(null);
  const [agentSaveError, setAgentSaveError] = useState<string | null>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);
  const agentSearchRef = useRef<HTMLInputElement>(null);

  // mutation 后的 refresh 必须 fresh：api.ts 的 GET 去重缓存（3s TTL）会被
  // mutation 前的响应占据，非 fresh 的 refresh 会拿到陈旧载荷覆盖乐观更新。
  const refreshStatus = useCallback(async (fresh = false) => {
    setStatusError(null);
    try {
      setStatus(await api.settings.getComputerUseStatus(fresh));
    } catch (error) {
      setStatusError(errorMessage(error));
    }
  }, []);

  const checkPermissions = useCallback(async () => {
    setChecking(true);
    try {
      setCaps(await api.settings.checkComputerUsePermissions());
    } catch (error) {
      setCaps({ ok: false, error: errorMessage(error) });
    } finally {
      setChecking(false);
    }
  }, []);

  const loadAgents = useCallback(async () => {
    setAgentsError(null);
    try {
      setAgents((await api.agents.list({ lean: true })).agents);
    } catch (error) {
      setAgentsError(errorMessage(error));
    }
  }, []);

  const refreshAll = useCallback(() => {
    setOpenMessage(null);
    void refreshStatus();
    void checkPermissions();
    void loadAgents();
  }, [refreshStatus, checkPermissions, loadAgents]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!agentMenuOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (!agentMenuRef.current?.contains(event.target as Node)) setAgentMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAgentMenuOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [agentMenuOpen]);

  useEffect(() => {
    if (agentMenuOpen) agentSearchRef.current?.focus();
  }, [agentMenuOpen]);

  // After a permission request, poll only until the requested permission is
  // granted. The backend restarts the helper once the grant is observed, so
  // macOS Screen Recording permissions take effect without restarting Markus.
  useEffect(() => {
    if (!awaitingPermission) return;
    let cancelled = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      attempts += 1;
      try {
        const next = await api.settings.checkComputerUsePermissions();
        if (cancelled) return;
        setCaps(next);
        const granted = next.ok && (awaitingPermission === 'accessibility'
          ? next.accessibility === true
          : next.screenRecording === true);
        if (granted) {
          setAwaitingPermission(null);
          setRequestNotice(null);
          return;
        }
      } catch {
        // Keep waiting; the user may still be in System Settings.
      }
      if (attempts < 200) timer = setTimeout(() => { void tick(); }, 3000);
      else setAwaitingPermission(null);
    };
    timer = setTimeout(() => { void tick(); }, 1200);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [awaitingPermission]);

  const requestPane = useCallback(async (pane: 'accessibility' | 'screen-recording') => {
    setOpenMessage(null);
    setRequestNotice(null);
    setAwaitingPermission(null);
    const paneKey: PermissionKey = pane === 'accessibility' ? 'accessibility' : 'screenRecording';
    setRequestingPane(paneKey);
    try {
      const result = await api.settings.requestComputerUsePermission(pane, i18n.language || 'en');
      if (!result.ok) {
        setOpenMessage(t('computerUse.openFailed', { error: result.error || 'unknown' }));
      } else {
        setCaps((current) => current ? {
          ...current,
          accessibility: result.accessibility === true,
          screenRecording: result.screenRecording === true,
        } : current);
        const granted = paneKey === 'accessibility'
          ? result.accessibility === true
          : result.screenRecording === true;
        if (!granted) setAwaitingPermission(paneKey);
        setRequestNotice(t('computerUse.requestOpened'));
      }
    } catch (error) {
      setOpenMessage(t('computerUse.openFailed', { error: errorMessage(error) }));
    } finally {
      setRequestingPane(null);
    }
  }, [t, i18n.language]);

  const revealHelper = useCallback(async () => {
    setOpenMessage(null);
    try {
      const result = await api.settings.revealComputerUseHelper();
      if (!result.ok) {
        setOpenMessage(t('computerUse.openFailed', { error: result.error || 'unknown' }));
      }
    } catch (error) {
      setOpenMessage(t('computerUse.openFailed', { error: errorMessage(error) }));
    }
  }, [t]);

  const applyLocalAssignment = useCallback((agentId: string, assigned: boolean) => {
    setStatus((current) => withAssignment(
      current,
      agentId,
      (agents ?? []).find((agent) => agent.id === agentId)?.name ?? agentId,
      assigned,
    ));
  }, [agents]);

  const toggleAgent = useCallback(async (agent: AgentInfo) => {
    if (!status) return;
    const assigned = status.assignedAgents.some((item) => item.id === agent.id);
    setAgentSaveError(null);
    setAgentSavingId(agent.id);
    // 乐观更新：立刻把该 agent 加/移出本地 assignedAgents，勾选状态即时反映；
    // 请求失败时回滚（见 catch）。
    applyLocalAssignment(agent.id, !assigned);
    try {
      if (assigned) await api.agents.removeSkill(agent.id, 'computer-use');
      else await api.agents.addSkill(agent.id, 'computer-use');
      await refreshStatus(true);
    } catch (error) {
      applyLocalAssignment(agent.id, assigned);
      setAgentSaveError(t('computerUse.agentsUpdateFailed', { error: errorMessage(error) }));
    } finally {
      setAgentSavingId(null);
    }
  }, [status, refreshStatus, applyLocalAssignment, t]);

  const selectAllAgents = useCallback(async () => {
    if (!status || !agents || agents.length === 0) return;
    const assignedIds = new Set(status.assignedAgents.map((item) => item.id));
    const unassigned = agents.filter((agent) => !assignedIds.has(agent.id));
    const assigned = agents.filter((agent) => assignedIds.has(agent.id));
    // 全选 / 取消全选共用一个按钮：已全选时移除所有已分配的 agent。
    const targets = unassigned.length > 0 ? unassigned : assigned;
    if (targets.length === 0) return;
    const adding = unassigned.length > 0;
    setAgentSaveError(null);
    setAgentSavingId('__all__');
    for (const agent of targets) applyLocalAssignment(agent.id, adding);
    try {
      await Promise.all(targets.map((agent) => (
        adding
          ? api.agents.addSkill(agent.id, 'computer-use')
          : api.agents.removeSkill(agent.id, 'computer-use')
      )));
      await refreshStatus(true);
    } catch (error) {
      for (const agent of targets) applyLocalAssignment(agent.id, !adding);
      setAgentSaveError(t('computerUse.agentsUpdateFailed', { error: errorMessage(error) }));
    } finally {
      setAgentSavingId(null);
    }
  }, [status, agents, refreshStatus, applyLocalAssignment, t]);

  const isMac = status?.platform === 'darwin';
  const permissions: readonly PermissionKey[] = ['accessibility', 'screenRecording'];
  const missingPermissions = caps?.ok ? permissions.filter((key) => caps[key] !== true) : [];
  const hasStatusIssues = !!status && (
    !status.dsh.available || !status.skillAvailable
  );
  const selectedAgents = status?.assignedAgents ?? [];
  const selectedAgentsLabel = selectedAgents.length === 0
    ? t('computerUse.agentsPlaceholder')
    : selectedAgents.length === 1
      ? selectedAgents[0].name
      : t('computerUse.agentsSelected', { count: selectedAgents.length });
  const filteredAgents = (agents ?? []).filter((agent) =>
    agent.name.toLocaleLowerCase().includes(agentQuery.trim().toLocaleLowerCase()),
  );
  const allAgentsSelected = agents !== null && agents.length > 0
    && agents.every((agent) => selectedAgents.some((item) => item.id === agent.id));

  return (
    <div className="space-y-6">
      <p className={`${TYPE.body} ${FG.desc} leading-relaxed`}>{t('computerUse.intro')}</p>

      {statusError && (
        <div
          role="alert"
          className="rounded-xl border border-red-500/30 bg-red-500/5 px-4 py-3 text-xs text-red-500"
        >
          {t('computerUse.loadFailed', { error: statusError })}
        </div>
      )}

      {status && !status.platformSupported && (
        <div className={`${CARD} p-5 ${TYPE.body} ${FG.desc}`}>
          {t('computerUse.unsupportedNote')}
        </div>
      )}

      {status?.platformSupported && (
        <Section
          title={t('computerUse.agentsTitle')}
          description={t('computerUse.agentsDesc')}
        >
          <div className="relative w-full max-w-md" ref={agentMenuRef}>
            <button
              type="button"
              aria-haspopup="listbox"
              aria-expanded={agentMenuOpen}
              className={`${FIELD_INPUT} flex w-full items-center justify-between gap-2 text-left`}
              disabled={agents === null}
              onClick={() => {
                if (!agentMenuOpen) setAgentQuery('');
                setAgentMenuOpen(!agentMenuOpen);
              }}
            >
              <span className={selectedAgents.length === 0 ? FG.desc : FG.strong}>
                {selectedAgentsLabel}
              </span>
              <span aria-hidden="true" className="text-fg-tertiary">▾</span>
            </button>
            {agentMenuOpen && agents !== null && (
              <div
                className="absolute z-30 mt-1 w-full rounded-xl border border-border-default bg-surface-secondary p-2 shadow-xl"
              >
                <div className="mb-1 flex items-center justify-between gap-2 px-1">
                  <span className={`${TYPE.hint} ${FG.desc}`}>
                    {t('computerUse.agentsSelected', { count: selectedAgents.length })}
                  </span>
                  <button
                    type="button"
                    className={`${TYPE.hint} ${FG.brand} disabled:opacity-40`}
                    disabled={agentSavingId !== null || (allAgentsSelected && selectedAgents.length === 0)}
                    onClick={() => void selectAllAgents()}
                  >
                    {allAgentsSelected
                      ? t('computerUse.agentsClearAll')
                      : t('computerUse.agentsSelectAll')}
                  </button>
                </div>
                <input
                  ref={agentSearchRef}
                  type="search"
                  value={agentQuery}
                  onChange={(event) => setAgentQuery(event.target.value)}
                  placeholder={t('computerUse.agentsSearchPlaceholder')}
                  aria-label={t('computerUse.agentsSearchPlaceholder')}
                  className={`${FIELD_INPUT} w-full`}
                />
                <div
                  role="listbox"
                  aria-multiselectable="true"
                  className="mt-1 max-h-56 overflow-y-auto"
                >
                  {agents.length === 0 ? (
                    <p className={`px-2 py-1.5 ${TYPE.hint} ${FG.desc}`}>{t('computerUse.agentsEmpty')}</p>
                  ) : filteredAgents.length === 0 ? (
                    <p className={`px-2 py-1.5 ${TYPE.hint} ${FG.desc}`}>{t('computerUse.agentsNoMatch')}</p>
                  ) : filteredAgents.map((agent) => (
                    <label
                      key={agent.id}
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-elevated"
                    >
                      <input
                        type="checkbox"
                        checked={selectedAgents.some((item) => item.id === agent.id)}
                        disabled={agentSavingId !== null}
                        onChange={() => void toggleAgent(agent)}
                        className="rounded"
                      />
                      <span className={`${TYPE.body} ${FG.strong}`}>{agent.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
          {agentsError && (
            <p role="alert" className={`${TYPE.hint} ${FG.danger}`}>
              {t('computerUse.agentsLoadFailed', { error: agentsError })}
            </p>
          )}
          {agentSaveError && (
            <p role="alert" className={`${TYPE.hint} ${FG.danger}`}>{agentSaveError}</p>
          )}
        </Section>
      )}

      {status?.platformSupported && hasStatusIssues && (
        <Section title={t('computerUse.statusTitle')}>
          <div className={`${CARD} divide-y divide-border-default/40`}>
            {!status.dsh.available && (
              <SettingRow label={t('computerUse.dshLabel')} hint={t('computerUse.dshMissingHint')}>
                <Badge tone="danger">{t('computerUse.dshMissing')}</Badge>
              </SettingRow>
            )}
            {!status.skillAvailable && (
              <SettingRow label={t('computerUse.skillLabel')}>
                <Badge tone="danger">{t('computerUse.skillMissing')}</Badge>
              </SettingRow>
            )}
          </div>
        </Section>
      )}

      {status?.platformSupported && isMac && (
        <Section
          title={t('computerUse.permissionsTitle')}
          description={t('computerUse.permissionsDesc')}
          action={
            <button
              type="button"
              className={BTN_SECONDARY}
              disabled={checking}
              onClick={() => void refreshAll()}
            >
              {checking ? t('computerUse.checking') : t('computerUse.checkButton')}
            </button>
          }
        >
          {caps && !caps.ok && (
            <div
              role="alert"
              className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-xs text-amber-600 dark:text-amber-400"
            >
              {t('computerUse.checkFailed', { error: caps.error || 'unknown' })}
            </div>
          )}
          {caps?.ok && (
            <div className={`${CARD} divide-y divide-border-default/40`}>
              {permissions.map((key) => {
                const granted = caps[key] === true;
                return (
                  <SettingRow
                    key={key}
                    label={t(permissionLabelKey(key))}
                    hint={t(permissionDescKey(key))}
                  >
                    <Badge tone={granted ? 'ok' : 'warn'}>
                      {t(granted ? 'computerUse.granted' : 'computerUse.notGranted')}
                    </Badge>
                    {!granted && (
                      <button
                        type="button"
                        className={BTN_SECONDARY}
                        disabled={requestingPane !== null}
                        onClick={() => void requestPane(key === 'accessibility' ? 'accessibility' : 'screen-recording')}
                      >
                        {t(key === 'accessibility'
                          ? 'computerUse.openAccessibility'
                          : 'computerUse.openScreenRecording')}
                      </button>
                    )}
                  </SettingRow>
                );
              })}
            </div>
          )}
          {caps?.ok && missingPermissions.length > 0 && (
            <button
              type="button"
              className={`${TYPE.hint} ${FG.desc} self-start underline underline-offset-2`}
              onClick={() => void revealHelper()}
            >
              {t('computerUse.revealHelper')}
            </button>
          )}
          {requestNotice && (
            <p role="status" className={`${TYPE.hint} ${FG.desc}`}>{requestNotice}</p>
          )}
          {openMessage && (
            <p role="alert" className={`${TYPE.hint} ${FG.danger}`}>{openMessage}</p>
          )}
          {caps?.ok && caps.sessionLocked === true && (
            <p className={`${TYPE.hint} ${FG.warn}`}>{t('computerUse.sessionLocked')}</p>
          )}
        </Section>
      )}
    </div>
  );
}
