import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentDetail } from '../api.ts';

/**
 * Owner 12-22 第三轮：身份行「显示效果很差劲，应该分类——身份相关的、模型相关的；
 * 点击显示小浮窗，展示更完整的信息，类似聊天输入框底部的会话统计」。
 *
 * 设计：
 *  · 折叠态 = 两张分类卡（身份 / 模型与用量），每张 = 类别标签 + 一行人类可读摘要；
 *    摘要只放**最有人味的字段**（角色 / 角色类型 / 创建日期；模型 / 今日 token），
 *    完整字段（全 ID、组织、完整时间戳）进浮窗。
 *  · 浮窗 = 与 SessionUsageFooter 同一交互模式：定位卡片、Escape / 外部点击关闭、
 *    再次点击触发器收起。
 *  · 不造第二事实源：所有值直接读 `agent` 与调用方解析好的 token 文本。
 */

type GroupKind = 'identity' | 'model';

const CARD_CLASS =
  'group relative flex-1 min-w-[220px] text-left rounded-lg border border-border-subtle bg-surface-elevated px-3 py-2 transition-colors hover:border-brand-500/40 hover:bg-surface-overlay/60 cursor-pointer';
const POPOVER_CLASS =
  'fixed z-50 w-[min(340px,calc(100vw-16px))] rounded-xl border border-border-subtle bg-surface-overlay shadow-lg px-3.5 py-3';
const DL_CLASS = 'grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-[11px] leading-5';
const DT_CLASS = 'text-fg-tertiary whitespace-nowrap';
const DD_CLASS = 'text-fg-secondary break-words';

export function AgentIdentityGroups({
  agent,
  tokensTodayText,
}: {
  agent: AgentDetail;
  /** 调用方解析好的「今日 token」文本（fmtNum(resolveTokensToday(...))），不在此重算。 */
  tokensTodayText: string;
}) {
  const { t } = useTranslation(['agent']);
  const [open, setOpen] = useState<GroupKind | null>(null);
  const [pos, setPos] = useState<{ left: number; bottom?: number; top?: number }>({ left: 8, bottom: 8 });
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      setOpen(null);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open]);

  function toggle(kind: GroupKind, e: React.MouseEvent<HTMLButtonElement>) {
    if (open === kind) {
      setOpen(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const width = Math.min(340, Math.max(200, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    // 与 SessionUsageFooter 同款兜底：浮窗默认锚在卡片上方；上方放不下（贴顶 /
    // 页面已滚动）时改锚下方，避免被视口裁掉。
    const POPOVER_H = 320;
    const place =
      rect.top - POPOVER_H - 8 < 0
        ? { left, top: rect.bottom + 6 }
        : { left, bottom: Math.max(8, window.innerHeight - rect.top + 6) };
    setPos(place);
    setOpen(kind);
  }

  const roleDisplay =
    agent.agentRole === 'manager'
      ? t('agent:profilePage.roles.managerDisplay')
      : t('agent:profilePage.roles.workerDisplay');
  const createdDate = agent.config?.createdAt
    ? new Date(agent.config.createdAt).toLocaleDateString()
    : t('agent:profilePage.emDash');
  const modelNode = agent.effectiveModel?.model ? (
    <span className="inline-flex items-center gap-1.5">
      <span className="font-mono">{agent.effectiveModel.model}</span>
      {agent.config?.llmConfig?.modelMode === 'custom' && agent.effectiveModel.source !== 'override' ? (
        <span className="px-1.5 py-0.5 text-[10px] bg-brand-500/15 text-brand-500 rounded font-medium">
          {t('agent:profilePage.overview.labels.badgeAgentModel')}
        </span>
      ) : agent.effectiveModel.source === 'override' ? (
        <span className="px-1.5 py-0.5 text-[10px] bg-amber-500/15 text-amber-600 rounded font-medium">
          {t('agent:profilePage.overview.labels.badgeSessionModel')}
        </span>
      ) : null}
    </span>
  ) : (
    <span className="text-fg-tertiary">{t('agent:profilePage.overview.labels.followsGlobal')}</span>
  );

  return (
    <div ref={rootRef} className="flex flex-wrap gap-2" data-agent-identity-groups>
      {/* ── 身份卡 ─────────────────────────────────────────────── */}
      <button type="button" className={CARD_CLASS} onClick={e => toggle('identity', e)} data-identity-group="identity" aria-expanded={open === 'identity'}>
        <span className="block text-[10px] font-medium uppercase tracking-wider text-fg-tertiary">
          {t('agent:profilePage.overview.identity')}
        </span>
        <span className="mt-0.5 block text-xs text-fg-secondary truncate">
          {agent.role} · {roleDisplay} · {t('agent:profilePage.overview.labels.created')} {createdDate}
        </span>
        {open === 'identity' && (
          <span className={POPOVER_CLASS} style={{ left: pos.left, bottom: pos.bottom, top: pos.top }} onClick={e => e.stopPropagation()}>
            <span className="block text-xs font-medium text-fg-primary mb-2">
              {t('agent:profilePage.overview.identity')}
            </span>
            <dl className={DL_CLASS} data-identity-details>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.name')}</dt>
              <dd className={DD_CLASS}>{agent.name}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.roleTemplate')}</dt>
              <dd className={DD_CLASS}>{agent.role}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.agentRole')}</dt>
              <dd className={DD_CLASS}>{roleDisplay}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.markusAgentId')}</dt>
              <dd className={`${DD_CLASS} font-mono text-[10px]`}>{agent.id}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.organization')}</dt>
              <dd className={DD_CLASS}>{agent.config?.orgId ?? 'default'}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.created')}</dt>
              <dd className={DD_CLASS}>{agent.config?.createdAt ? new Date(agent.config.createdAt).toLocaleString() : t('agent:profilePage.emDash')}</dd>
            </dl>
          </span>
        )}
      </button>

      {/* ── 模型与用量卡 ───────────────────────────────────────── */}
      <button type="button" className={CARD_CLASS} onClick={e => toggle('model', e)} data-identity-group="model" aria-expanded={open === 'model'}>
        <span className="block text-[10px] font-medium uppercase tracking-wider text-fg-tertiary">
          {t('agent:profilePage.overview.modelUsageTitle')}
        </span>
        <span className="mt-0.5 block text-xs text-fg-secondary truncate">{modelNode}</span>
        <span className="mt-0.5 block text-[10px] text-fg-tertiary">
          {t('agent:profilePage.overview.labels.tokensToday')} {tokensTodayText}
        </span>
        {open === 'model' && (
          <span className={POPOVER_CLASS} style={{ left: pos.left, bottom: pos.bottom, top: pos.top }} onClick={e => e.stopPropagation()}>
            <span className="block text-xs font-medium text-fg-primary mb-2">
              {t('agent:profilePage.overview.modelUsageTitle')}
            </span>
            <dl className={DL_CLASS} data-model-details>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.model')}</dt>
              <dd className={DD_CLASS}>{modelNode}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.tokensToday')}</dt>
              <dd className={DD_CLASS}>{tokensTodayText}</dd>
            </dl>
          </span>
        )}
      </button>
    </div>
  );
}