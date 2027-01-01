/**
 * 组织标识 + 订阅账户信息。
 *
 * ## slug 只在 Hub 有意义
 *
 * slug 的唯一用途是 markus.global 上的**全局唯一命名空间**——`hub_organizations.slug`
 * 上有 `CREATE UNIQUE INDEX idx_orgs_slug`，唯一性由数据库层保证，唯一权威在 Hub。
 *
 * 因此本机不做任何编辑入口：
 *  - 未连接 Hub：没有全局命名空间，slug 是个无处可用的字符串，这一行不渲染。
 *  - 已连接 Hub：显示 Hub 镜像下来的值，修改在 Hub 侧完成。
 *
 * 历史教训（改造前）：本地 `PUT /api/orgs/:id/slug` 只写本地库，而登录时
 * `syncHubOrgIdentity` 会拿 Hub 的值覆盖本地 —— 用户改了个 Hub 不知道的名字，
 * 下次登录被静默回滚，且完全不知道为什么。任何"本地可编辑"的方案都会重演这个问题。
 */
import { Icon } from './Icon.tsx';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, hubApi, getHubUser, getHubToken, ensureHubAuth } from '../api';
import type { AuthUser } from '../api';

interface OrgIdentityState {
  orgSlug: string | null;
  hubOrgId: string | null;
}

/**
 * 组织标识 —— 订阅账户表格里的一行，只读镜像。
 *
 * 未绑定 Hub 时返回 null：没有 Hub 身份就没有全局命名空间，显示一个空标识行
 * 只会让人以为"我该填点什么"。
 */
function OrgSlugRow({ orgId }: { orgId?: string }) {
  const { t } = useTranslation('settings');
  const [state, setState] = useState<OrgIdentityState | null>(null);

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    fetch(`/api/orgs/${orgId}/slug`, { credentials: 'include' })
      .then((res) => (res.ok ? (res.json() as Promise<OrgIdentityState>) : null))
      .then((data) => {
        if (!cancelled && data) setState(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  // 没有 Hub 身份 = 没有全局命名空间 = 这一行不成立。
  if (!state?.hubOrgId) return null;

  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-brand-500/25 bg-brand-600/[0.06] px-3 py-2">
      <span className="shrink-0 text-xs text-fg-tertiary">{t('orgIdentity.label')}</span>
      <div className="flex min-w-0 items-center gap-2">
        <code className="truncate font-mono text-xs text-fg-primary">
          {state.orgSlug || t('orgIdentity.unset')}
        </code>
        <span className="shrink-0 rounded bg-green-500/15 px-1.5 py-0.5 text-[10px] text-green-600">
          {t('orgIdentity.synced')}
        </span>
      </div>
    </div>
  );
}

/**
 * Markus 订阅账户 —— 套餐 / 额度 / 成员 / 邀请。
 *
 * 只读：本地没有成员管理 API（`/api/orgs/*` 只有 GET、POST 和 slug），改成员、换套餐
 * 都在 markus.global 完成。这里让用户看清自己是什么状态，并给出去处。
 */
/**
 * Loading placeholder for a single value.
 *
 * The row — label and layout — is already on screen; only the value is pending. Without
 * this the whole block used to collapse to one "loading" line and then expand once the
 * data arrived, so the page height jumped under the user's cursor.
 */
function ValueSkeleton({ w = 'w-16' }: { w?: string }) {
  return <span className={`inline-block h-3 ${w} animate-pulse rounded bg-surface-skeleton`} aria-hidden="true" />;
}

export function OrgSummarySection({ authUser }: { authUser?: AuthUser }) {
  const { t } = useTranslation(['settings', 'common']);
  const [planInfo, setPlanInfo] = useState<{
    orgId?: string | null;
    planType: string;
    monthlyQuotaCu: number;
    cuUsed: number;
    bonusCu: number;
    purchasedCu?: number;
    totalConsumedThisPeriod?: number;
    creditsBudgetCu?: number;
    memberCuLimit?: number | null;
    memberCuUsed?: number;
  } | null>(null);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; slug: string; role: string; memberCount: number }>>([]);
  const [invitations, setInvitations] = useState<Array<{ orgId: string; orgName: string; invitedBy: string }>>([]);
  // Three states, not two. "Not connected to Hub" is NOT "connected with no org":
  // the first means we have no idea which orgs exist, the second means we asked and
  // there are none. Collapsing them into one `loading` boolean made a signed-out
  // user read 「未加入任何组织」 — an assertion about data we never fetched, with no
  // way left on the page to connect and find out.
  const [view, setView] = useState<'not-connected' | 'loading' | 'ready'>(
    () => (getHubUser() || getHubToken()) ? 'loading' : 'not-connected',
  );
  const loading = view === 'loading';
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [connecting, setConnecting] = useState(false);

  const loadOrgs = useCallback(() => {
    api.hubOrgs
      .mine()
      .catch((e) => {
        setMsg({ type: 'err', text: e instanceof Error ? e.message : t('org.loadFailed') });
        return { orgs: [] as Array<{ id: string; name: string; slug: string; role: string; memberCount: number }> };
      })
      .then((o) => {
        setOrgs(o.orgs);
        api.hubOrgs.invitations().then((inv) => setInvitations(inv.invitations)).catch(() => {});
      });
  }, [t]);

  // 首次进入「已连接」与连接成功后的重载走同一条路径：只有一个实现点。
  const loadConnected = useCallback(() => {
    loadOrgs();
    hubApi.user
      .plan()
      .then((p) => setPlanInfo(p as typeof planInfo))
      .catch(() => {})
      .finally(() => setView('ready'));
  }, [loadOrgs]);

  useEffect(() => {
    if (!getHubUser() && !getHubToken()) {
      setView('not-connected');
      return;
    }
    loadConnected();
  }, [loadConnected]);

  // A cached token that gets cleared mid-flight (any Hub 401 → hubRequest
  // calls clearHubAuth and emits this event) must land on the connect state:
  // otherwise a stale token left the page on an empty "ready" view with no
  // way to sign back in.
  useEffect(() => {
    const onHubAuth = () => {
      if (!getHubToken() && !getHubUser()) {
        setView('not-connected');
        setMsg(null);
      }
    };
    window.addEventListener('markus:hub-auth', onHubAuth);
    return () => window.removeEventListener('markus:hub-auth', onHubAuth);
  }, []);

  /**
   * 「连接 Markus Hub」——唯一一条 Hub 登录通道。
   *
   * `ensureHubAuth` 负责建 connect session、用系统浏览器打开
   * `{HUB}/auth/connect?session=…&redirect=markus://auth`，并轮询
   * `/auth/connect-status` 取回 token（桌面端还有 markus://auth 深链加速）。
   *
   * 不要自己拼 Hub 页面 URL：Hub 的登录页是 SPA 路由 `/login`，`/auth/login`
   * 在 Hub 上**不存在**——`/auth/*` 被 Vercel 重写到 serverless 函数，而函数包里
   * 没有 SPA build，于是生产上直接回 503「Client build is missing on this
   * deployment.」（2026-11-30 事故：Windows 桌面「账户」页的连接按钮打开了这个
   * 不存在的地址，浏览器停在 503 纯文本页）。
   */
  const handleConnect = async () => {
    if (connecting) return;
    setConnecting(true);
    setMsg(null);
    try {
      await ensureHubAuth({ force: true });
      setView('loading');
      loadConnected();
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      // 用户主动取消不是错误：静默收起，不报红。
      if (message.includes('cancelled')) return;
      setMsg({ type: 'err', text: message || t('org.connectFailed') });
    } finally {
      setConnecting(false);
    }
  };

  const handleAcceptInvite = async (orgId: string) => {
    try {
      await api.hubOrgs.acceptInvitation(orgId);
      setInvitations((prev) => prev.filter((i) => i.orgId !== orgId));
      loadOrgs();
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : 'Failed' });
    }
  };

  const primaryOrg = orgs.find((o) => o.id === planInfo?.orgId) ?? orgs[0];
  const totalCredits = planInfo
    ? (planInfo.creditsBudgetCu ??
      (planInfo.monthlyQuotaCu ?? 0) + (planInfo.bonusCu ?? 0) + (planInfo.purchasedCu ?? 0))
    : 0;
  // 个人额度只对有上限的非 owner/admin 成员有意义；owner 看的是整期预算。
  const showPersonalLimit = !!(
    planInfo?.memberCuLimit != null &&
    planInfo.memberCuLimit > 0 &&
    primaryOrg &&
    primaryOrg.role !== 'owner' &&
    primaryOrg.role !== 'admin' &&
    primaryOrg.memberCount > 1
  );
  const creditsUsed = showPersonalLimit
    ? Math.round(planInfo?.memberCuUsed ?? 0)
    : Math.round(planInfo?.totalConsumedThisPeriod ?? planInfo?.cuUsed ?? 0);
  const creditsTotal = showPersonalLimit ? (planInfo?.memberCuLimit ?? 0) : totalCredits;

  // While loading, hold the row too: showing it only once the number exists would add a
  // row after the fact and jump the layout a second time.
  const showCreditsRow = loading || creditsTotal > 0;
  // Three distinct states, each with its own honest rendering: pending (skeleton),
  // resolved with an org (values), resolved without one (empty state).
  const orgRowsVisible = loading || !!primaryOrg;

  return (
    <div className="space-y-3">
      {msg && (
        <div
          className={`flex items-center gap-2 rounded-lg px-4 py-3 text-sm ${
            msg.type === 'ok'
              ? 'border border-green-500/20 bg-green-500/10 text-green-600'
              : 'border border-red-500/20 bg-red-500/10 text-red-500'
          }`}
        >
          <span>{msg.type === 'ok' ? <Icon name="check" size={12} /> : <Icon name="x" size={12} />}</span>
          <span>{msg.text}</span>
        </div>
      )}

      {invitations.length > 0 && (
        <div className="space-y-2">
          {invitations.map((inv) => (
            <div
              key={inv.orgId}
              className="flex items-center justify-between rounded-lg border border-amber-500/20 bg-amber-500/5 px-4 py-3"
            >
              <div className="text-sm">
                <span className="font-medium text-fg-primary">{inv.orgName}</span>
                <span className="ml-1 text-fg-tertiary">
                  — {t('org.invitedBy')} {inv.invitedBy}
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleAcceptInvite(inv.orgId)}
                className="rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-medium text-on-brand transition-colors hover:bg-brand-500"
              >
                {t('org.accept')}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 表格：组织标识（特殊配色）在前，订阅事实在后。 */}
      <div className="space-y-2">
        <OrgSlugRow orgId={authUser?.orgId} />

        <div className="space-y-3 rounded-lg border border-border-default px-5 py-4">
          {view === 'not-connected' ? (
            <div className="space-y-3">
              <div className="text-sm font-medium text-fg-primary">{t('orgSummary.notConnectedTitle')}</div>
              <p className="text-xs leading-relaxed text-fg-tertiary">{t('orgSummary.notConnectedDesc')}</p>
              <button
                type="button"
                onClick={() => void handleConnect()}
                disabled={connecting}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-xs font-medium text-on-brand transition-colors hover:bg-brand-500 disabled:opacity-60"
              >
                {connecting ? t('org.connecting') : t('orgSummary.connectHub')}
              </button>
            </div>
          ) : (
          <>
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="text-fg-tertiary">{t('orgSummary.plan')}</span>
            {loading ? (
              <ValueSkeleton w="w-14" />
            ) : (
              <span className="rounded border border-brand-500/15 bg-brand-600/10 px-2 py-0.5 text-xs font-semibold capitalize text-brand-500">
                {planInfo?.planType ?? t('orgSummary.planUnknown')}
              </span>
            )}
          </div>
          {showCreditsRow && (
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-fg-tertiary">
                {showPersonalLimit ? t('account.personalLimit') : t('account.credits')}
              </span>
              <span className="font-medium tabular-nums text-fg-primary">
                {loading ? <ValueSkeleton w="w-24" /> : <>{creditsUsed.toLocaleString()} / {creditsTotal.toLocaleString()}</>}
              </span>
            </div>
          )}
          {orgRowsVisible ? (
            <>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-fg-tertiary">{t('org.nameLabel')}</span>
                {loading ? (
                  <ValueSkeleton w="w-28" />
                ) : (
                  <span className="font-medium text-fg-primary">{primaryOrg?.name}</span>
                )}
              </div>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-fg-tertiary">{t('account.memberCount')}</span>
                {loading ? (
                  <ValueSkeleton w="w-6" />
                ) : (
                  <span className="font-medium text-fg-primary">{primaryOrg?.memberCount}</span>
                )}
              </div>
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="text-fg-tertiary">{t('org.orgId')}</span>
                {loading ? (
                  <ValueSkeleton w="w-40" />
                ) : (
                  <code className="rounded bg-surface-elevated px-1.5 py-0.5 text-[11px] text-fg-secondary">
                    {primaryOrg?.id}
                  </code>
                )}
              </div>
            </>
          ) : (
            <p className="text-xs text-fg-tertiary">{t('account.noOrg')}</p>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            <a
              href={`${hubApi.getUrl()}/settings?tab=billing`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-4 py-2 text-xs font-medium text-on-brand no-underline transition-colors hover:bg-brand-500"
            >
              {t('orgSummary.manageBilling')}
            </a>
            <a
              href={`${hubApi.getUrl()}/settings?tab=organization`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-border-default px-4 py-2 text-xs font-medium text-fg-secondary no-underline transition-colors hover:bg-surface-elevated"
            >
              {t('orgSummary.manageMembers')}
            </a>
          </div>
          </>
          )}
        </div>
      </div>
    </div>
  );
}
