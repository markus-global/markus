import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  type ComputerUseCapabilitiesResponse,
  type ComputerUseStatusResponse,
} from '../api.ts';
import {
  Badge,
  BTN_SECONDARY,
  CARD,
  FG,
  Section,
  SettingRow,
  TYPE,
} from '../lib/settings-primitives.tsx';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

  const refreshStatus = useCallback(async () => {
    setStatusError(null);
    try {
      setStatus(await api.settings.getComputerUseStatus());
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

  const refreshAll = useCallback(() => {
    setOpenMessage(null);
    void refreshStatus();
    void checkPermissions();
  }, [refreshStatus, checkPermissions]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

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

  const isMac = status?.platform === 'darwin';
  const permissions: readonly PermissionKey[] = ['accessibility', 'screenRecording'];
  const missingPermissions = caps?.ok ? permissions.filter((key) => caps[key] !== true) : [];
  const hasStatusIssues = !!status && (
    !status.dsh.available || !status.skillAvailable || status.assignedAgents.length === 0
  );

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
            {status.assignedAgents.length === 0 && (
              <SettingRow label={t('computerUse.assignedLabel')}>
                <span className={`${TYPE.hint} ${FG.desc}`}>{t('computerUse.noAssigned')}</span>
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
