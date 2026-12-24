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
  const [loading, setLoading] = useState(true);
  const [caps, setCaps] = useState<ComputerUseCapabilitiesResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [openMessage, setOpenMessage] = useState<string | null>(null);
  const [requestNotice, setRequestNotice] = useState<string | null>(null);
  const [requestingPane, setRequestingPane] = useState<PermissionKey | null>(null);

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    setStatusError(null);
    try {
      setStatus(await api.settings.getComputerUseStatus());
    } catch (error) {
      setStatusError(errorMessage(error));
    } finally {
      setLoading(false);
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

  const requestPane = useCallback(async (pane: 'accessibility' | 'screen-recording') => {
    setOpenMessage(null);
    setRequestNotice(null);
    setRequestingPane(pane === 'accessibility' ? 'accessibility' : 'screenRecording');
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
  const isWin = status?.platform === 'win32';
  const busy = loading || checking;
  const permissionValue = (key: PermissionKey): boolean | undefined =>
    caps?.ok ? caps[key] : undefined;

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

      <Section
        title={t('computerUse.statusTitle')}
        description={t('computerUse.statusDesc')}
        action={
          <button
            type="button"
            className={BTN_SECONDARY}
            disabled={busy}
            onClick={refreshAll}
          >
            {busy ? t('computerUse.checking') : t('computerUse.refresh')}
          </button>
        }
      >
        {status ? (
          <div className={`${CARD} divide-y divide-border-default/40`}>
            <SettingRow label={t('computerUse.platformLabel')}>
              <span className={`${TYPE.label} ${FG.strong}`}>{status.platformLabel}</span>
              <Badge tone={status.platformSupported ? 'ok' : 'warn'}>
                {t(status.platformSupported ? 'computerUse.supported' : 'computerUse.unsupported')}
              </Badge>
            </SettingRow>
            <SettingRow
              label={t('computerUse.dshLabel')}
              hint={status.dsh.available ? status.dsh.path : t('computerUse.dshMissingHint')}
            >
              {status.dsh.available ? (
                <Badge tone="ok">
                  {t(status.dsh.source === 'bundled' ? 'computerUse.dshBundled' : 'computerUse.dshInstalled')}
                  {status.dsh.version ? ` · v${status.dsh.version}` : ''}
                </Badge>
              ) : (
                <Badge tone="danger">{t('computerUse.dshMissing')}</Badge>
              )}
            </SettingRow>
            <SettingRow label={t('computerUse.profileLabel')}>
              <Badge tone={status.profile.exists ? 'ok' : 'neutral'}>
                {t(status.profile.exists ? 'computerUse.profileReady' : 'computerUse.profileAuto')}
              </Badge>
            </SettingRow>
            <SettingRow label={t('computerUse.skillLabel')}>
              <Badge tone={status.skillAvailable ? 'ok' : 'danger'}>
                {t(status.skillAvailable ? 'computerUse.skillBundled' : 'computerUse.skillMissing')}
              </Badge>
            </SettingRow>
            <SettingRow
              label={t('computerUse.assignedLabel')}
              hint={status.assignedAgents.length === 0 ? t('computerUse.noAssigned') : undefined}
            >
              {status.assignedAgents.length > 0 && (
                <span className={`${TYPE.body} ${FG.strong}`}>
                  {status.assignedAgents.map((agent) => agent.name).join(', ')}
                </span>
              )}
            </SettingRow>
          </div>
        ) : (
          <div className={`${CARD} p-5 ${TYPE.hint} ${FG.desc}`}>
            {loading ? t('computerUse.checking') : '—'}
          </div>
        )}
      </Section>

      {status && !status.platformSupported && (
        <div className={`${CARD} p-5 ${TYPE.body} ${FG.desc}`}>
          {t('computerUse.unsupportedNote')}
        </div>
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
              onClick={() => void checkPermissions()}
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
          <div className={`${CARD} divide-y divide-border-default/40`}>
            {(['accessibility', 'screenRecording'] as const).map((key) => {
              const granted = permissionValue(key);
              return (
                <SettingRow
                  key={key}
                  label={t(permissionLabelKey(key))}
                  hint={t(permissionDescKey(key))}
                >
                  <Badge tone={granted === true ? 'ok' : granted === false ? 'warn' : 'neutral'}>
                    {t(granted === true
                      ? 'computerUse.granted'
                      : granted === false
                        ? 'computerUse.notGranted'
                        : 'computerUse.unknown')}
                  </Badge>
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
                </SettingRow>
              );
            })}
          </div>
          {openMessage && (
            <p role="alert" className={`${TYPE.hint} ${FG.danger}`}>{openMessage}</p>
          )}
          {requestNotice && (
            <p role="status" className={`${TYPE.hint} ${FG.desc}`}>{requestNotice}</p>
          )}
          {caps?.helperAppPath && (
            <div className={`${CARD} space-y-1.5 p-4`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className={`${TYPE.label} ${FG.strong}`}>{t('computerUse.helperApp')}</span>
                <button
                  type="button"
                  className={BTN_SECONDARY}
                  onClick={() => void revealHelper()}
                >
                  {t('computerUse.revealHelper')}
                </button>
              </div>
              <code className="block break-all text-[11px] leading-relaxed text-fg-tertiary">
                {caps.helperAppPath}
              </code>
              <p className={`${TYPE.hint} ${FG.desc}`}>{t('computerUse.helperAppHint')}</p>
            </div>
          )}
          {caps?.ok && caps.sessionLocked === true && (
            <p className={`${TYPE.hint} ${FG.warn}`}>{t('computerUse.sessionLocked')}</p>
          )}
          <p className={`${TYPE.hint} ${FG.desc}`}>{t('computerUse.permissionsHint')}</p>
        </Section>
      )}

      {status?.platformSupported && isWin && (
        <Section
          title={t('computerUse.permissionsTitle')}
          description={t('computerUse.permissionsDesc')}
        >
          <div className={`${CARD} p-5 ${TYPE.body} ${FG.desc}`}>
            {t('computerUse.windowsPermissions')}
          </div>
        </Section>
      )}

      <Section title={t('computerUse.setupTitle')}>
        <ol className={`${CARD} list-decimal space-y-2 p-5 pl-8 ${TYPE.body} ${FG.desc}`}>
          <li>{t('computerUse.setupStep1')}</li>
          <li>{t('computerUse.setupStep2')}</li>
          <li>{t('computerUse.setupStep3')}</li>
        </ol>
      </Section>

      <Section title={t('computerUse.securityTitle')}>
        <div className={`${CARD} space-y-2 p-5 ${TYPE.body} ${FG.desc}`}>
          <p>• {t('computerUse.securityAssignment')}</p>
          <p>• {t('computerUse.securityConsent')}</p>
          <p>• {t('computerUse.securityLock')}</p>
          <p>• {t('computerUse.securitySecrets')}</p>
        </div>
      </Section>
    </div>
  );
}
