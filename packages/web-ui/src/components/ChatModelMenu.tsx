import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { fetchLlmSettings, invalidateLlmSettings } from '../lib/llmSettingsCache';
import { notifyAgentModelChanged } from '../lib/agentModelSignals';
import { isChatCapableModel } from '../lib/modelCapabilities';
import { floatingPaneBounds, placeAnchoredPopup, placeAnchoredPopupVertical } from '../lib/floatingPaneBounds.ts';
import { Switch } from './Switch';

export interface ChatModelSelection {
  provider: string;
  model: string;
}

interface ProviderModels {
  provider: string;
  displayName: string;
  models: Array<{
    id: string;
    name?: string;
    mode?: string;
    capabilities?: string[];
    /** Levels the model advertises (catalog truth) — empty = no effort knob. */
    reasoningEffortLevels?: string[];
    /** Level the model uses when the user picks the default. */
    defaultReasoningEffort?: string;
  }>;
}

/**
 * W15(RI-9)：每个 provider 一次最多显示 80 个模型（markus 目录可达 739 个）。
 * 截断发生在过滤之后；被隐藏的条数在列表尾部如实提示，不再静默。
 */
const MODEL_DISPLAY_LIMIT = 80;

/** 模型浮窗的首选宽度（px）；实际宽度 = min(它, 可用屏幕宽度)。 */
const MODEL_MENU_WIDTH = 300;

/** 模型浮窗的首选最大高度（px）；软键盘弹起后按可见视口收窄。 */
const MODEL_MENU_MAX_HEIGHT = 360;

/**
 * Media-only endpoints must never reach this picker: binding one (e.g. the local
 * `qwen-image-2.1`, which serves `POST /v1/images/generations` but has no chat
 * route) made EVERY later turn die at the upstream API with
 * `404 not found: /v1/chat/completions`. The rule lives in lib/modelCapabilities
 * so the composer, Settings routing, and the server agree on one definition.
 */

interface ChatModelMenuProps {
  value: ChatModelSelection | null;
  onSelect: (sel: ChatModelSelection, scope: 'global' | 'agent') => void;
  /** Agent to bind a per-agent model selection to (scope 'agent'). */
  agentId?: string;
  disabled?: boolean;
  /** The agent's own reasoning-effort level (llmConfig.reasoningEffort), if any. */
  reasoningEffort?: string | null;
  /** Persist a reasoning-effort pick at the chosen scope (null = clear). */
  onSelectReasoningEffort?: (level: string | null, scope: 'global' | 'agent') => void;
}

/**
 * Compact model picker for the chat composer.
 * Two mutually-exclusive scopes:
 *   - 'agent'   (default ON) — switching updates ONLY the current agent's
 *     default model; enabling it turns off 'global' automatically.
 *   - 'global'  — switching the model updates global routing; when an agent is
 *     selected, the current agent is ALSO reset to follow global, so the shown
 *     model equals both the global default and the agent's actual model.
 * The per-agent scope is the default: picking a model writes the current
 * agent's per-agent default — a model is bound to the AGENT (or to global
 * routing), never to a single conversation/session.
 *
 * READ PATH NEVER WRITES. This menu mounts on every Team chat visit, and the
 * catalog it loads is eventually-consistent: at boot it can be cold or partial
 * (a Hub refresh mid-window returned 66 of 739 models on 2026-11-22). The old
 * "catalog repair" treated a bound model missing from that snapshot as a dead
 * binding and persistently reset the agent to follow-global ON MOUNT — eating
 * the user's setting whenever Team chat was the first page opened after a
 * restart (Settings force-refreshes the shared cache, which masked the window).
 * Now: the label shows the authoritative binding (`value`, from GET
 * /api/agents/:id effectiveModel) regardless of catalog membership; catalog
 * gaps never write. A genuinely dead model degrades at call time via the
 * router's existing upstream-failure fallback — user intent is never destroyed
 * by a read. Global-routing healing against the catalog is owned by the
 * backend GET /api/settings/llm (healMarkusRoutingAgainstCatalog) — one writer.
 */
export function ChatModelMenu({
  value,
  onSelect,
  agentId,
  disabled,
  reasoningEffort,
  onSelectReasoningEffort,
}: ChatModelMenuProps) {
  const { t } = useTranslation('team');
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<'global' | 'agent'>('agent');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [providers, setProviders] = useState<ProviderModels[]>([]);
  // W15(RI-9)：加载失败是独立事实，不再折叠进桌面「没有模型」的空态。
  const [error, setError] = useState(false);
  const [globalDefault, setGlobalDefault] = useState<ChatModelSelection | null>(null);
  const [globalEffort, setGlobalEffort] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /**
   * 浮窗几何（fixed 定位）。
   *
   * 不用 `absolute right-0 w-[300px]`：移动端输入框右侧有 `pr-10` 预留，按钮右缘
   * 距视口右缘约 87px，390 屏上左缘只剩 3px、360 屏落到 -27px —— 弹窗左侧文字
   * 被裁掉（Owner 2027-01-01）。这里按屏幕 bounds 两侧夹：left >= 8 且
   * left + width <= 右界（右栏开着时右界 = 右栏左缘）。见 lib/floatingPaneBounds.ts。
   */
  const [menuPos, setMenuPos] = useState<{ left: number; width: number; bottom: number; maxHeight: number } | null>(null);

  const positionMenu = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const { left, width } = placeAnchoredPopup(rect.right, MODEL_MENU_WIDTH, floatingPaneBounds());
    // 垂直方向按**可见视口**摆放：软键盘弹起后 visual viewport 缩小、触发按钮被
    // 盖住时浮窗改贴键盘上沿（连同顶部搜索框一起可见），不再被键盘压住看不清输入。
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const { bottom, maxHeight } = placeAnchoredPopupVertical({
      anchorTop: rect.top,
      layoutHeight: window.innerHeight,
      visibleTop: vv?.offsetTop ?? 0,
      visibleBottom: vv ? vv.offsetTop + vv.height : window.innerHeight,
      preferredMaxHeight: MODEL_MENU_MAX_HEIGHT,
    });
    return { left, width, bottom, maxHeight };
  }, []);

  const toggleOpen = () => {
    if (open) { setOpen(false); return; }
    setMenuPos(positionMenu());
    setOpen(true);
  };

  // 打开期间重新定位：窗口尺寸/方向变了（横竖屏），或软键盘弹起/收起/页面被可视
  // 视口平移（visualViewport resize/scroll）—— 浮窗始终整块留在可见区域里。
  useEffect(() => {
    if (!open) return;
    const onMove = () => {
      const next = positionMenu();
      if (!next) return;
      setMenuPos(prev => (prev
        && prev.left === next.left && prev.width === next.width
        && prev.bottom === next.bottom && prev.maxHeight === next.maxHeight ? prev : next));
    };
    window.addEventListener('resize', onMove);
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    vv?.addEventListener('resize', onMove);
    vv?.addEventListener('scroll', onMove);
    return () => {
      window.removeEventListener('resize', onMove);
      vv?.removeEventListener('resize', onMove);
      vv?.removeEventListener('scroll', onMove);
    };
  }, [open, positionMenu]);

  const loadModels = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      // Shared TTL cache + in-flight dedupe: this menu loads on mount AND on
      // every open, and the Settings page / boot check read the same document.
      // Without it, opening the menu twice fired four identical requests.
      const data = await fetchLlmSettings() as {
        defaultProvider?: string;
        routingDefaultModel?: { provider: string; model: string } | null;
        routingDefaultReasoningEffort?: string | null;
        providers?: Record<string, {
          displayName?: string;
          enabled?: boolean;
          configured?: boolean;
          model?: string;
          models?: Array<{
            id: string;
            name?: string;
            mode?: string;
            capabilities?: string[];
            reasoningEffortLevels?: string[];
            defaultReasoningEffort?: string;
          }>;
        }>;
      };

      // If Markus is configured but catalog is still empty, force a Hub refresh.
      const markusInfo = data.providers?.['markus'];
      if (markusInfo?.configured && markusInfo.enabled !== false
          && (!markusInfo.models || markusInfo.models.length === 0)) {
        try {
          const live = await fetch('/api/models/live/markus', { credentials: 'include' });
          if (live.ok) {
            const body = await live.json() as { models?: Array<{ id: string; name?: string }> };
            if (body.models?.length) {
              markusInfo.models = body.models;
            }
          }
        } catch {
          /* non-fatal — keep empty catalog */
        }
      }

      const list: ProviderModels[] = [];
      for (const [name, info] of Object.entries(data.providers ?? {})) {
        // Only providers that are configured and switched on (same rule as Settings routing).
        if (!info.configured || info.enabled === false) continue;
        // ...and only models that can actually serve chat — media-only endpoints
        // (image/speech/video) belong to capability routing, not to the composer.
        const models = (info.models ?? [])
          .filter(isChatCapableModel)
          .map(m => ({ id: m.id, name: m.name, reasoningEffortLevels: m.reasoningEffortLevels, defaultReasoningEffort: m.defaultReasoningEffort }));
        if (models.length === 0) continue;
        list.push({
          provider: name,
          displayName: info.displayName ?? name,
          models,
        });
      }
      list.sort((a, b) => a.displayName.localeCompare(b.displayName));
      setProviders(list);

      // Prefer explicit routing default; else default provider's active model.
      // No healing here: a sticky default missing from this (possibly cold or
      // partial) snapshot is healed by the backend GET /api/settings/llm
      // against the warm catalog — the read path must not rewrite routing.
      let nextGlobal: ChatModelSelection | null = null;
      if (data.routingDefaultModel?.provider && data.routingDefaultModel?.model) {
        nextGlobal = {
          provider: data.routingDefaultModel.provider,
          model: data.routingDefaultModel.model,
        };
      } else if (data.defaultProvider) {
        const p = data.providers?.[data.defaultProvider];
        if (p?.model) {
          nextGlobal = { provider: data.defaultProvider, model: p.model };
        }
      }

      setGlobalDefault(nextGlobal);
      setGlobalEffort(data.routingDefaultReasoningEffort ?? null);
    } catch {
      setProviders([]);
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  // Load once so the trigger shows the real current model without opening the menu.
  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  useEffect(() => {
    if (!open) return;
    setScope('agent');
    setQuery('');
    void loadModels();
  }, [open, loadModels]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);

  // W15(RI-9)：截断发生在「过滤之后」——先按查询收窄，再对结果截断（原先 slice 在
  // 每渲染都执行一次，query 命中 >80 条时同样被截，搜索救不回来）。隐藏条数一并算出，
  // 列表尾部如实提示「还有 N 个，搜索以缩小」。
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return providers
      .map(p => {
        const matched = q
          ? p.models.filter(m =>
              m.id.toLowerCase().includes(q)
              || (m.name?.toLowerCase().includes(q) ?? false)
              || p.displayName.toLowerCase().includes(q)
              || p.provider.toLowerCase().includes(q))
          : p.models;
        return {
          ...p,
          models: matched.slice(0, MODEL_DISPLAY_LIMIT),
          hiddenCount: Math.max(0, matched.length - MODEL_DISPLAY_LIMIT),
        };
      })
      .filter(p => p.models.length > 0);
  }, [providers, query]);

  // The binding is the fact (GET /api/agents/:id effectiveModel); the catalog
  // is an eventually-consistent opinion. Show the binding even when the current
  // snapshot lacks it — a cold/partial catalog must never change what the user
  // sees as their setting, and must never write (see header contract).
  const effective = value ?? globalDefault;
  // Trigger shows a short model id (agent binding, else global default).
  const shortModel = effective?.model
    ? (effective.model.includes('/') ? effective.model.split('/').pop()! : effective.model)
    : '';
  const label = shortModel || t('chatModel.title', { defaultValue: 'Model' });

  // Reasoning level (only when the effective model advertises levels — catalog
  // truth; a model without the knob gets no row rather than a no-op switch).
  const effortLevels = useMemo(() => {
    if (!effective) return [] as string[];
    const p = providers.find(x => x.provider === effective.provider);
    return p?.models.find(m => m.id === effective.model)?.reasoningEffortLevels ?? [];
  }, [providers, effective?.provider, effective?.model]);
  // The concrete level "default" stands for (catalog default) — never a bare "Default".
  const defaultEffort = useMemo(() => {
    if (!effective) return null as string | null;
    const p = providers.find(x => x.provider === effective.provider);
    return p?.models.find(m => m.id === effective.model)?.defaultReasoningEffort ?? null;
  }, [providers, effective?.provider, effective?.model]);
  const effectiveEffort = (reasoningEffort ?? globalEffort) || null;

  // W13/RI-10: arrow keys walk the model list (role=listbox options) — before this
  // the list was Tab/click only, i.e. effectively unreachable for keyboard users.
  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const opts = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    if (!opts.length) return;
    e.preventDefault();
    const i = opts.indexOf(document.activeElement as HTMLElement);
    if (i === -1) { opts[e.key === 'ArrowDown' ? 0 : opts.length - 1]!.focus(); return; }
    const next = e.key === 'ArrowDown' ? Math.min(opts.length - 1, i + 1) : Math.max(0, i - 1);
    opts[next]!.focus();
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        onClick={toggleOpen}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="max-w-[110px] md:max-w-[180px] px-1.5 py-1 text-[12px] text-fg-secondary hover:text-fg-primary disabled:opacity-40 rounded-md hover:bg-surface-elevated transition-colors flex items-center gap-1"
        title={effective ? `${effective.provider}: ${effective.model}` : t('chatModel.title', { defaultValue: 'Model' })}
      >
        <span className="truncate">{label}</span>
        <svg className="w-3 h-3 shrink-0 opacity-60" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && menuPos && (
        <div
          onKeyDown={onMenuKeyDown}
          data-model-menu
          style={{ left: menuPos.left, width: menuPos.width, bottom: menuPos.bottom, maxHeight: menuPos.maxHeight }}
          className="fixed flex flex-col rounded-xl border border-border-default bg-surface-elevated shadow-xl z-50 overflow-hidden"
        >
          <div className="p-2 border-b border-border-default/60 space-y-2">
            <input
              autoFocus
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('chatModel.search', { defaultValue: 'Search models' })}
              className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-surface-primary border border-border-default/50 outline-none focus:border-brand-500/50"
            />
            <label className="flex items-center justify-between gap-2 px-0.5 text-xs text-fg-secondary cursor-pointer select-none">
              <span>{t('chatModel.applyGlobal', { defaultValue: 'Apply to global' })}</span>
              <Switch
              checked={scope === 'global'}
              onChange={() => setScope('global')}
              label={t('chatModel.applyGlobal', { defaultValue: 'Apply to global' })}
              size="sm"
              disabled={!agentId}
            />
          </label>
          <label className="flex items-center justify-between gap-2 px-0.5 text-xs text-fg-secondary cursor-pointer select-none">
            <span>{t('chatModel.applyAgent', { defaultValue: 'Apply to current agent' })}</span>
            <Switch
              checked={scope === 'agent'}
              onChange={() => setScope('agent')}
              label={t('chatModel.applyAgent', { defaultValue: 'Apply to current agent' })}
              size="sm"
              disabled={!agentId}
            />
          </label>
            {!agentId && (
              <div className="px-0.5 text-[10px] text-fg-tertiary">
                {t('chatModel.noAgent', { defaultValue: 'Select an agent to apply per-agent' })}
              </div>
            )}
            {effortLevels.length > 0 && onSelectReasoningEffort && (
              <div className="pt-1 border-t border-border-default/40">
                <div className="px-0.5 pb-1 text-[10px] text-fg-tertiary">
                  {t('chatModel.reasoningTitle', { defaultValue: 'Reasoning effort' })}
                </div>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    aria-pressed={effectiveEffort === null}
                    onClick={() => {
                      onSelectReasoningEffort(null, scope);
                      if (scope === 'global') setGlobalEffort(null);
                    }}
                    className={`px-1.5 py-0.5 text-[11px] rounded border transition-colors ${
                      effectiveEffort === null
                        ? 'border-brand-500 text-fg-primary'
                        : 'border-border-default text-fg-secondary hover:bg-surface-primary'
                    }`}
                  >
                    {defaultEffort
                      ? t('chatModel.reasoningDefaultWithLevel', { level: defaultEffort, defaultValue: `Default (${defaultEffort})` })
                      : t('chatModel.reasoningDefault', { defaultValue: 'Default' })}
                  </button>
                  {effortLevels.map(level => (
                    <button
                      key={level}
                      type="button"
                      aria-pressed={effectiveEffort === level}
                      onClick={() => {
                        onSelectReasoningEffort(level, scope);
                        if (scope === 'global') setGlobalEffort(level);
                      }}
                      className={`px-1.5 py-0.5 text-[11px] rounded border transition-colors ${
                        effectiveEffort === level
                          ? 'border-brand-500 text-fg-primary'
                          : 'border-border-default text-fg-secondary hover:bg-surface-primary'
                      }`}
                    >
                      {level}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div role="listbox" aria-label={label} className="flex-1 overflow-y-auto py-1">
            {loading && (
              <div className="px-3 py-4 text-xs text-fg-tertiary">{t('common:loading', { defaultValue: 'Loading…' })}</div>
            )}
            {!loading && error && (
              <div className="px-3 py-4 text-xs text-fg-tertiary flex items-center gap-2">
                <span>{t('chatModel.loadFailed', { defaultValue: 'Failed to load models' })}</span>
                <button
                  type="button"
                  onClick={() => void loadModels()}
                  className="px-1.5 py-0.5 rounded border border-border-default hover:bg-surface-primary transition-colors"
                >
                  {t('common:retry', { defaultValue: 'Retry' })}
                </button>
              </div>
            )}
            {!loading && !error && filtered.length === 0 && (
              <div className="px-3 py-4 text-xs text-fg-tertiary">
                {t('chatModel.empty', { defaultValue: 'No enabled providers / models' })}
              </div>
            )}
            {!loading && filtered.length > 0 && (
              <div className="px-3 pb-1 text-[10px] text-fg-tertiary">
                {t('chatModel.chatOnlyHint', { defaultValue: 'Only models with a chat interface are listed' })}
              </div>
            )}
            {!loading && filtered.map(p => (
              <div key={p.provider} className="mb-1">
                <div className="px-3 py-1 text-[10px] uppercase tracking-wide text-fg-tertiary">
                  {p.displayName}
                </div>
                {p.models.map(m => {
                  const selected = effective?.provider === p.provider && effective?.model === m.id;
                  return (
                    <button
                      key={`${p.provider}:${m.id}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onClick={() => {
                        onSelect({ provider: p.provider, model: m.id }, scope);
                        if (scope === 'global') {
                          setGlobalDefault({ provider: p.provider, model: m.id });
                        }
                        setOpen(false);
                      }}
                      className={`w-full text-left px-3 py-1.5 text-xs flex items-center gap-2 hover:bg-surface-primary transition-colors ${selected ? 'text-fg-primary' : 'text-fg-secondary'}`}
                    >
                      <span className="truncate flex-1">{m.id}</span>
                      {selected && (
                        <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                          <path d="M5 12l5 5L20 7" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      )}
                    </button>
                  );
                })}
                {p.hiddenCount > 0 && (
                  <div className="px-3 py-1 text-[10px] text-fg-tertiary">
                    {t('chatModel.truncated', { count: p.hiddenCount, defaultValue: '…+{{count}} more — search to narrow' })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Persist a model selection at the requested scope.
 *
 * There is deliberately NO session scope: a model belongs to the AGENT (or to
 * global routing), never to a single conversation. The removed session-scoped
 * override let two tabs of the same agent show — and actually use — different
 * models, and made the composer label lag until the tab was re-entered.
 *
 * - scope 'global': update global LLM routing. When agentId is given, ALSO
 *   reset that agent's per-agent binding to "follow global", so the composer's
 *   shown model matches the agent's actual model and the global default.
 * - scope 'agent' : update ONLY the given agent's per-agent default model
 *                   (llmConfig.modelMode='custom', primary=provider,
 *                   defaultModel=model).
 */
export async function applyChatModelSelection(
  sel: ChatModelSelection,
  scope: 'global' | 'agent',
  agentId?: string,
): Promise<void> {
  if (scope === 'agent') {
    if (!agentId) return;
    await api.agents.updateConfig(agentId, {
      llmConfig: {
        modelMode: 'custom',
        primary: sel.provider,
        defaultModel: sel.model,
      },
    });
    notifyAgentModelChanged(agentId);
    return;
  }
  // global scope
  // An EXPLICIT user pick of a global model while an agent is selected also
  // resets that agent to "follow global" — otherwise the composer shows the
  // global pick but the agent still uses its own bound model (ambiguous).
  // This is the only reset path left: it fires on user action, never on mount.
  if (agentId) {
    // `null` clears the key server-side; `undefined` would be dropped by
    // JSON.stringify and leave the old model on the row.
    await api.agents.updateConfig(agentId, {
      llmConfig: { modelMode: 'default', primary: '', defaultModel: null },
    }).then(() => notifyAgentModelChanged(agentId)).catch(() => { /* best-effort */ });
  }
  await api.settings.updateRouting({
    defaultProvider: sel.provider,
    routingDefaultModel: { provider: sel.provider, model: sel.model },
  });
  // Routing just changed on the server: the shared settings snapshot is now
  // stale, and the next menu open must not repaint the old default.
  invalidateLlmSettings();
}

/**
 * Persist a reasoning-effort pick at the chosen scope (null = clear → default).
 * Same single-writer rule as the model pick: agent scope writes the agent's
 * llmConfig.reasoningEffort, global scope writes the org-wide routing default.
 */
export async function applyChatReasoningEffortSelection(
  level: string | null,
  scope: 'global' | 'agent',
  agentId?: string,
): Promise<void> {
  if (scope === 'agent') {
    if (!agentId) return;
    await api.agents.updateConfig(agentId, { llmConfig: { reasoningEffort: level } });
    notifyAgentModelChanged(agentId);
    return;
  }
  await api.settings.updateRouting({ routingDefaultReasoningEffort: level });
  invalidateLlmSettings();
}
