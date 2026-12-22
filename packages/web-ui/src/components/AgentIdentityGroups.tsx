import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type AgentDetail } from '../api.ts';
import { fetchLlmSettings } from '../lib/llmSettingsCache.ts';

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

/** Owner 12-22 第四轮：卡片不要边框（靠底色分层）；浮窗不要灰底（overlay 在浅色
 *  模式是一团脏灰）——改白底 + 细边 + 阴影，与聊天浮层同一视觉语言。 */
const CARD_CLASS =
  'group relative flex-1 min-w-[220px] text-left rounded-lg bg-surface-elevated px-3 py-2 transition-colors hover:bg-surface-overlay/60 cursor-pointer';
/** Owner 12-22：浮窗内容要能选中复制 → select-text（卡片本体仍不可选，避免
 *  点卡开合时选中一片文字）。 */
const POPOVER_CLASS =
  'fixed z-50 w-[min(340px,calc(100vw-16px))] rounded-xl border border-border-default bg-surface-elevated shadow-lg px-3.5 py-3 select-text';
/** Owner 12-22 第五轮：值靠右对齐；不同内容字体有区别——ID / 模型名 = 等宽
 *  小字号（机器标识），人名 / 角色 / 日期 = 常规正文色（人类内容）。 */
/** Owner 12-22 第十轮：浮窗字体统一 12px 正文级——label 弱色、值正文色；
 *  只有机器标识（Agent ID / 模型名）用等宽，其余一律常规字体。 */
const DL_CLASS = 'grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs leading-5 items-baseline';
const DT_CLASS = 'text-fg-tertiary whitespace-nowrap';
const DD_CLASS = 'text-right text-fg-secondary break-words';
const DD_MONO_CLASS = 'text-right font-mono text-fg-secondary break-words';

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
  /** 全局默认模型名：agent 详情只给 `effectiveModel.source='global'` 不给名字。
   *  解析链（Owner 12-22 真机实证：global 路由下 agent 的 llmConfig.primary 为
   *  空串，provider catalog 解析不出来）：
   *  ① llmConfig.primary 非空 → provider catalog[primary].defaultModel；
   *  ② 否则 → 全局路由 `/api/settings/llm` 的 routingDefaultModel.model
   *    （缺 model 时回落 defaultProvider → catalog）。
   *  走 llmSettingsCache（TTL + in-flight 去重），不新造第二个事实源。 */
  const [globalModel, setGlobalModel] = useState<string | null>(null);
  /** 模型提供商：浮窗要显示「提供商 · 模型」。global 路由下提供商来自
   *  settings 路由的 defaultProvider / routingDefaultModel.provider；
   *  per-agent 绑定下来自 llmConfig.primary。 */
  const [globalProvider, setGlobalProvider] = useState<string | null>(null);
  /** provider id → catalog label（浮窗显示提供商展示名）。 */
  const [providerCatalogLabel, setProviderCatalogLabel] = useState<Record<string, string>>({});

  useEffect(() => {
    if (globalModel !== null || agent.effectiveModel?.model) return;
    const labelMap = (cs: { providers?: Array<{ id: string; label?: string; defaultModel: string }> }) => {
      const m: Record<string, string> = {};
      for (const p of cs.providers ?? []) if (p.label) m[p.id] = p.label;
      return m;
    };
    const primary = agent.config?.llmConfig?.primary;
    if (primary) {
      setGlobalProvider(primary);
      api.modelCatalog.providerCatalog()
        .then(c => {
          setProviderCatalogLabel(labelMap(c));
          setGlobalModel(c.providers?.find(p => p.id === primary)?.defaultModel ?? null);
        })
        .catch(() => setGlobalModel(null));
      return;
    }
    fetchLlmSettings()
      .then(s => {
        const rd = s.routingDefaultModel;
        const provider = rd?.provider ?? s.defaultProvider ?? null;
        setGlobalProvider(provider);
        // settings payload 自带 provider 展示名（displayName）——rd.model 分支
        // 不再拉 catalog 也能显示提供商名（Owner 12-22 真机：曾显示裸 id）。
        if (provider && s.providers?.[provider]?.displayName) {
          setProviderCatalogLabel({ [provider]: s.providers[provider].displayName! });
        }
        if (rd?.model) { setGlobalModel(rd.model); return; }
        if (!provider) { setGlobalModel(null); return; }
        return api.modelCatalog.providerCatalog()
          .then(c => {
            setProviderCatalogLabel(labelMap(c));
            setGlobalModel(c.providers?.find(p => p.id === provider)?.defaultModel ?? null);
          });
      })
      .catch(() => setGlobalModel(null));
  }, [agent.effectiveModel?.model, agent.config?.llmConfig?.primary, globalModel]);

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
  /** 模型浮窗里的具体模型：详情缺名字时回落 catalog 解析（globalModel）。
   *  括号说明来源：全局默认 / agent 自定义 / 会话覆盖。 */
  const modelName = agent.effectiveModel?.model ?? globalModel;
  const isCustom = agent.config?.llmConfig?.modelMode === 'custom' && agent.effectiveModel?.source !== 'override';
  const isOverride = agent.effectiveModel?.source === 'override';
  const isGlobalSource = !isCustom && !isOverride;
  const modelSourceLabel = isCustom
    ? t('agent:profilePage.overview.labels.badgeAgentModel')
    : isOverride
      ? t('agent:profilePage.overview.labels.badgeSessionModel')
      : t('agent:profilePage.overview.labels.badgeGlobalModel');
  /** 提供商展示名：catalog 的 label 优先，缺了回落 provider id。 */
  const providerLabel = globalProvider
    ? (providerCatalogLabel?.[globalProvider] ?? globalProvider)
    : null;
  const modelDetailNode = modelName ? (
    <span className="inline-flex items-center gap-1.5 flex-wrap justify-end">
      {providerLabel && <span>{providerLabel}</span>}
      <span className="font-mono">{modelName}</span>
      <span className="text-fg-tertiary">（{modelSourceLabel}）</span>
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
              <dd className={DD_MONO_CLASS}>{agent.id}</dd>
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
        {/* Owner 12-22 第九轮：折叠态只显示 token 用量；模型名与来源档都进浮窗
            （浮窗 = 模型名 + 括号来源 + token）。 */}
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
              <dd className={DD_CLASS}>{modelDetailNode}</dd>
              <dt className={DT_CLASS}>{t('agent:profilePage.overview.labels.tokensToday')}</dt>
              <dd className={DD_CLASS}>{tokensTodayText}</dd>
            </dl>
          </span>
        )}
      </button>
    </div>
  );
}