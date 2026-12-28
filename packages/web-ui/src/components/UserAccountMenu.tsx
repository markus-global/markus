import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { type AuthUser, hubApi, ensureHubAuth } from '../api.ts';
import { useHubAccount } from '../hooks/useHubAccount.ts';
import { hasDesktopUpdater, useDesktopUpdateState } from '../hooks/useDesktopUpdateState.ts';
import { openExternal } from '../hooks/useElectron.ts';
import { PAGE, PAGE_ICONS } from '../routes.ts';
import { navBus } from '../navBus.ts';
import { Avatar, resolveUserAvatarSrc } from './Avatar.tsx';
import { ConfirmModal } from './ConfirmModal.tsx';
import { FeedbackModal } from './FeedbackModal.tsx';
import { GrowthAmbassadorModal } from './GrowthAmbassadorModal.tsx';

interface Props {
  authUser?: AuthUser;
  onLogout?: () => void;
  onEditProfile?: () => void;
  /** Show "Settings" entry (main sidebar). Off on Settings page itself. */
  showSettingsLink?: boolean;
  collapsed?: boolean;
  showVersion?: boolean;
}

function MenuIcon({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d={d} />
    </svg>
  );
}

const PANEL_WIDTH = 200;

/**
 * Compact user avatar with Hub status dot. Opens a popover for account info,
 * Hub connection, Settings, and sign-out.
 */
export function UserAccountMenu({
  authUser,
  onLogout,
  onEditProfile,
  showSettingsLink = false,
  collapsed = false,
  showVersion = false,
}: Props) {
  const { t } = useTranslation(['nav', 'common']);
  // Same state the top banner renders (single subscription, single owner in the
  // main process) — this entry is a second *view*, never a second source.
  const { state: updateState, install: installUpdate, check: checkForUpdate } = useDesktopUpdateState();
  // "The updater will never run on this device/build" is a fact owned by the
  // main process (update-policy). When it is set, the entry must SAY so:
  // an enabled "Check for updates" whose click silently does nothing read as
  // a dead button (Owner, 0.12.8-rc.3 run outside /Applications, 2026-12-24).
  const unsupportedReason = updateState?.unsupportedReason ?? null;
  const updateHintKey = unsupportedReason === 'not-installed'
    ? 'common:update.whyNotInstalled'
    : unsupportedReason === 'unpackaged'
      ? 'common:update.whyUnpackaged'
      : 'common:update.whyGeneric';
  const [open, setOpen] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [showFeedback, setShowFeedback] = useState(false);
  const [showAmbassador, setShowAmbassador] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Shared with the mobile drawer. Previously this popover summed the
  // monthly+bonus+purchased column while the overview bar used creditsBudgetCu,
  // so the same account showed two different balances — see lib/hubCredits.ts.
  const { connected: hubConnected, user: hubUser, credits, refresh: refreshHub } = useHubAccount(open);

  const reposition = useCallback(() => {
    if (!btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const panelH = panelRef.current?.offsetHeight ?? 220;

    // Prefer opening to the right of the trigger so collapsed sidebar still has room.
    let left = rect.right + 8;
    if (left + PANEL_WIDTH > vw - 8) {
      left = Math.max(8, rect.left - PANEL_WIDTH - 8);
    }
    // Anchor above the avatar; clamp into the viewport.
    let top = rect.top - panelH - 8;
    if (top < 8) top = Math.min(rect.bottom + 8, vh - panelH - 8);
    setPos({ top: Math.max(8, top), left });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    // Re-measure after paint so panel height is accurate for upward placement.
    const id = requestAnimationFrame(() => reposition());
    return () => cancelAnimationFrame(id);
  }, [open, reposition, collapsed]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onReposition = () => reposition();
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, reposition]);

  // 构建期注入的客户端版本（vite define）。守卫与 errorFeedback 的取值口径一致：
  // 非 vite 构建 / 测试环境里常量不存在，回落为 null 而不是抛 ReferenceError。
  const appVersion = typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : null;

  const displayName =
    authUser?.name
    || hubUser?.displayName
    || hubUser?.username
    || t('common:userPlaceholder');
  const displayEmail = authUser?.email || hubUser?.email || '';
  const avatarUrl = resolveUserAvatarSrc(authUser?.avatarUrl, hubUser?.avatarUrl);

  const statusColor = hubConnected ? 'bg-emerald-500' : 'bg-fg-muted';
  // Credits / plan follow the Hub JWT identity — not the local Markus profile card.
  const statusTitle = !hubConnected
    ? t('sidebar.hubDisconnected')
    : hubUser?.username
      ? t('sidebar.hubConnectedAs', { username: hubUser.username })
      : t('sidebar.hubConnected');
  const hubMismatch = !!(
    hubConnected && hubUser?.username && authUser?.name
    && hubUser.username.toLowerCase() !== authUser.name.toLowerCase()
    && hubUser.email?.toLowerCase() !== authUser.email?.toLowerCase()
  );

  const goAccountSettings = () => {
    setOpen(false);
    // Signed out: the row reads "Sign in to Markus Hub" — it must sign in, not
    // drop the user on a settings page that needs a second click. `force` drops
    // a stale cached token (expired JWT / orphaned user) before re-authing.
    if (!hubConnected) {
      void ensureHubAuth({ force: true }).catch(() => {});
      return;
    }
    // Re-validate when the user inspects Hub status — keeps the dot honest.
    refreshHub({ validate: true });
    navBus.navigate(PAGE.SETTINGS, { tab: 'account' });
  };

  const panel = open && createPortal(
    <div
      ref={panelRef}
      className="fixed bg-surface-elevated border border-border-default rounded-xl shadow-xl z-[9999] overflow-hidden"
      style={{ top: pos.top, left: pos.left, width: PANEL_WIDTH }}
    >
      <div className="px-3.5 py-3 border-b border-border-default flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-fg-primary truncate">{displayName}</div>
          {displayEmail && (
            <div className="text-xs text-fg-tertiary mt-0.5 truncate">{displayEmail}</div>
          )}
          {credits !== null && (
            // 积分数字本身也是入口：点一下去 Hub 设置页看明细（与其下几项同一 tab）。
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                openExternal(`${hubApi.getUrl().replace(/\/$/, '')}/settings?tab=billing`);
              }}
              title={t('common:creditBalanceOpenHub')}
              className="text-xs text-fg-secondary mt-0.5 -mx-1 px-1 max-w-full flex items-center gap-1 rounded transition-colors hover:text-brand-500 hover:bg-surface-overlay"
            >
              {/* 票券 = 可用额度。轮廓（带两侧凹口）+ 一条虚线做票据打孔，
                  12px 下只剩「一个框 + 一条虚线」两个特征，不会糊。 */}
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
                <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
                <path d="M12.5 5.5v13" strokeDasharray="2 2.5" />
              </svg>
              <span className="truncate">{t('common:creditBalance')}: {credits.remaining.toLocaleString()}</span>
            </button>
          )}
        </div>
        {onEditProfile && (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onEditProfile();
            }}
            title={t('common:profile.editProfile')}
            className="shrink-0 mt-0.5 p-1.5 rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-overlay transition-colors"
          >
            <MenuIcon d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" size={14} />
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={goAccountSettings}
        className="w-full px-3.5 py-2.5 border-b border-border-default flex items-center gap-2 hover:bg-surface-overlay transition-colors text-left"
      >
        <span className={`w-2 h-2 rounded-full shrink-0 ${statusColor}`} />
        <span className="min-w-0 flex-1">
          <span className="text-xs text-fg-secondary block truncate">{statusTitle}</span>
          {hubMismatch && hubUser?.username && (
            <span className="text-[10px] text-amber-500/90 block truncate mt-0.5">
              {t('sidebar.hubAccountMismatch', { username: hubUser.username })}
            </span>
          )}
        </span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-fg-muted shrink-0">
          <path d="m9 18 6-6-6-6" />
        </svg>
      </button>

      <div className="py-1">
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setShowFeedback(true);
          }}
          className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm text-fg-secondary hover:bg-surface-overlay transition-colors"
        >
          <MenuIcon d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z" />
          {t('common:feedback.entry')}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setShowAmbassador(true);
          }}
          className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm text-fg-secondary hover:bg-surface-overlay transition-colors"
        >
          <MenuIcon d="M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7ZM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7Z" />
          {t('common:ambassador.entry')}
        </button>
        {showSettingsLink && (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              navBus.navigate(PAGE.SETTINGS);
            }}
            className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm text-fg-secondary hover:bg-surface-overlay transition-colors"
          >
            <MenuIcon d={PAGE_ICONS[PAGE.SETTINGS] ?? ''} />
            {t('settings')}
          </button>
        )}
        {/* Update entry: one control that follows the real update state.
            Replaces the old "open in browser" row — the desktop window already
            IS the product, so that link earned its space only when there was
            nothing better to put there. */}
        {hasDesktopUpdater() && (
          <button
            type="button"
            disabled={updateState?.phase === 'downloading' || updateState?.phase === 'checking' || unsupportedReason !== null}
            title={unsupportedReason ? t(updateHintKey) : undefined}
            onClick={() => {
              if (updateState?.phase === 'ready') {
                setOpen(false);
                void installUpdate();
                return;
              }
              void checkForUpdate();
            }}
            className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm text-fg-secondary hover:bg-surface-overlay transition-colors disabled:opacity-60 disabled:cursor-default"
          >
            <MenuIcon d={updateState?.phase === 'ready'
              ? 'M21 12a9 9 0 1 1-3-6.7M21 3v6h-6'
              : 'M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5'} />
            {unsupportedReason
              // Disabled + a reason label + a tooltip: the popover must never
              // offer a click that cannot do anything.
              ? t('common:update.unavailable')
              : updateState?.phase === 'ready'
                ? t('common:update.restartApp')
                : updateState?.phase === 'checking'
                  // Immediate feedback: the click must visibly do something before
                  // the (network-bound) answer arrives, or it reads as a dead button.
                  ? t('common:update.checking')
                  : updateState?.phase === 'downloading'
                    ? t('common:update.downloadingShort', { percent: updateState.percent ?? 0 })
                    : updateState?.phase === 'up-to-date'
                      ? t('common:update.upToDate')
                      : updateState?.phase === 'error'
                        // A failed check must say so; falling through to "Check for
                        // updates" made the click look like it did nothing.
                        ? t('common:update.checkFailed')
                        : t('common:update.check')}
          </button>
        )}
        {onLogout && (
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              setConfirmLogout(true);
            }}
            className="w-full flex items-center gap-2.5 px-3.5 py-2 text-sm text-fg-secondary hover:bg-surface-overlay transition-colors"
          >
            <MenuIcon d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
            {t('common:signOut')}
          </button>
        )}
      </div>

      {/* 版本号是这一层的「页脚」：菜单最底部、永远存在（折叠侧栏也能看到），
          不再依赖侧栏那一行要不要显示 —— 客户端版本只有构建期常量这一个来源。 */}
      <div
        data-account-version
        className="px-3.5 py-1.5 border-t border-border-default flex items-center justify-between gap-2 text-[10px] text-fg-muted select-none"
      >
        <span className="truncate">Markus</span>
        <span className="tabular-nums shrink-0">{appVersion ? `v${appVersion}` : '—'}</span>
      </div>
    </div>,
    document.body,
  );

  return (
    <div
      className={`relative ${collapsed ? 'flex justify-center' : 'flex items-center justify-between gap-2 w-full'}`}
    >
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen(v => !v)}
        title={displayName}
        className={`relative inline-flex items-center justify-center rounded-full transition-opacity hover:opacity-90 ${collapsed ? 'p-0.5' : ''}`}
      >
        <Avatar name={displayName} avatarUrl={avatarUrl} size={collapsed ? 28 : 32} fallback="icon" />
        <span
          className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-surface-secondary ${statusColor}`}
          title={statusTitle}
        />
      </button>

      {showVersion && !collapsed && (
        <span className="text-[10px] text-fg-muted select-none shrink-0">v{__APP_VERSION__}</span>
      )}

      {panel}

      {showFeedback && (
        <FeedbackModal defaultContact={displayEmail} onClose={() => setShowFeedback(false)} />
      )}

      {showAmbassador && (
        <GrowthAmbassadorModal onClose={() => setShowAmbassador(false)} />
      )}

      {confirmLogout && onLogout && (
        <ConfirmModal
          title={t('common:signOutConfirmTitle')}
          message={t('common:signOutConfirmMessage')}
          confirmLabel={t('common:signOut')}
          variant="primary"
          onConfirm={() => {
            setConfirmLogout(false);
            onLogout();
          }}
          onCancel={() => setConfirmLogout(false)}
        />
      )}
    </div>
  );
}
