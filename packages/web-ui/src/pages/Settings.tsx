import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import { api, type StorageInfo, type OrphanInfo, type AuthUser, type HumanUserInfo, type CatalogModel, hubApi, getHubUser, getHubToken, ensureHubAuth } from '../api.ts';
import { THEME_OPTIONS, type ThemeMode } from '../hooks/useTheme.ts';
import { ListLoading } from '../components/AsyncState.tsx';
import { SUPPORTED_LANGUAGES } from '../i18n/index.ts';
import { navBus } from '../navBus.ts';
import { PAGE } from '../routes.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { usePageActive } from '../hooks/usePageActive.ts';
import { useLayout } from '../contexts/LayoutContext.tsx';
import { isEditableTarget } from '../lib/keyboard-shortcuts.ts';
import { proxyFailureMessage } from '../lib/proxyFailure.ts';
import {
  CARD, TYPE, FG, FIELD_INPUT, BTN_PRIMARY, BTN_SECONDARY,
  Badge, SettingRow, Section, CollapsibleSection,
} from '../lib/settings-primitives.tsx';
import { isElectron } from '../hooks/useElectron.ts';
import { BrowserTestPanel } from '../components/BrowserTestPanel.tsx';
import { ModelPicker } from '../components/ModelPicker.tsx';
import { ModelRoutingSection } from '../components/ModelRoutingSection.tsx';
import { OrgSummarySection } from '../components/OrgAccountSection.tsx';
import { PerAgentModelSection } from '../components/PerAgentModelSection.tsx';
import { useProviderCatalog } from '../constants/providers.ts';
import { InstancesSection } from '../components/integrations/InstancesSection.tsx';
import { RemoteAccessSection } from '../components/RemoteAccessSection.tsx';
import { ExternalSourcesSection } from '../components/ExternalSourcesSection.tsx';
import { FilterableSelect } from '../components/FilterableSelect.tsx';
// import { CodingToolsSettings } from './CodingToolsSettings.tsx'; // TEMP-HIDDEN (2026-08)
import { WebSearchSettings } from './WebSearchSettings.tsx';
import { ComputerUseSettings } from './ComputerUseSettings.tsx';
import { ConfirmModal } from '../components/ConfirmModal.tsx';
import { Switch } from '../components/Switch.tsx';
import { NotificationSoundSettings } from '../components/NotificationSoundSettings.tsx';
import { useAutoSave } from '../hooks/useAutoSave.ts';
import { readProviderCatalog } from '../lib/providerCatalogRead.ts';
import { fetchLlmSettings } from '../lib/llmSettingsCache.ts';
import { errorMessage } from '../lib/resourceState.ts';
import { ReadErrorNotice } from '../components/ListState.tsx';

interface ModelCost { input: number; output: number; cacheRead?: number; cacheWrite?: number }
interface ModelDef { id: string; name: string; provider: string; contextWindow: number; maxOutputTokens: number; cost: ModelCost; reasoning?: boolean; inputTypes?: string[]; tier?: string; source?: 'custom' | 'live' | 'builtin' }
interface ProviderInfo {
  name: string; displayName?: string; model: string; baseUrl?: string; configured: boolean; enabled: boolean;
  apiKeyPreview?: string; apiKeySource?: 'config' | 'env' | 'oauth';
  contextWindow?: number; maxOutputTokens?: number; cost?: ModelCost; models?: ModelDef[];
  authType?: string; oauthConnected?: boolean; oauthAccountId?: string;
  probe?: { ok: boolean; at: number; error?: string };
}
interface LLMSettings { defaultProvider: string; autoFallback?: boolean; providers: Record<string, ProviderInfo> }
interface OAuthProvider { name: string; displayName: string }
interface AuthProfileSafe {
  id: string; provider: string; authType: string; label?: string;
  createdAt: number; updatedAt: number;
  hasApiKey: boolean; hasOAuth: boolean; oauthExpired?: boolean; accountId?: string;
}
interface OllamaModelInfo { name: string; size?: number; parameterSize?: string; family?: string }
interface EnvModelDetected {
  provider: string; displayName: string; apiKeySet: boolean; apiKeyPreview: string;
  model: string; baseUrl?: string; envVars: Record<string, string>;
  ollamaModels?: OllamaModelInfo[];
}
interface EnvModelsResponse { detected: EnvModelDetected[]; timeoutMs?: number }
interface OllamaDetectResult {
  found: boolean; baseUrl?: string; error?: string;
  models?: Array<{ name: string; fullName: string; size?: number; modifiedAt?: string; parameterSize?: string; family?: string; quantization?: string }>;
}

type SettingsTab = 'appearance' | 'providers' | 'execution' | 'browser' | 'computer-use' | 'search' | 'coding-tools' | 'storage' | 'facts' | 'users' | 'organization' | 'account' | 'remote' | 'network' | 'integrations' | 'external-sources' | 'license';

interface SettingsTabDef {
  id: SettingsTab;
  labelKey: string;
  adminOnly?: boolean;
  /**
   * Only exposed by a development build (`import.meta.env.DEV`).
   *
   * C10-F（Owner 2026-11-26）：外部信号暂时不在正式发版里开放。这个字段是那道门的
   * **唯一声明点** —— 侧边栏、L1 键盘顺序与深链归一化全读它，所以“隐藏”不会因为
   * 某个调用点忘了判而漏掉一条路（深链就是第二条路）。
   */
  devOnly?: boolean;
}

/** Module-scoped — used by Settings page and CollapsibleAvailableModels. */
export const SETTINGS_TABS: SettingsTabDef[] = [
  { id: 'appearance', labelKey: 'nav.appearance' },
  { id: 'providers', labelKey: 'nav.providers', adminOnly: true },
  { id: 'execution', labelKey: 'nav.execution', adminOnly: true },
  { id: 'browser', labelKey: 'nav.browser', adminOnly: true },
  { id: 'computer-use', labelKey: 'nav.computerUse', adminOnly: true },
  // { id: 'coding-tools', labelKey: 'nav.codingTools', adminOnly: true },
  { id: 'search', labelKey: 'nav.search', adminOnly: true },
  { id: 'integrations', labelKey: 'nav.integrations', adminOnly: true },
  // C10-F: whether the platform accepts input from outside at all, and what an
  // accepted signal may do. Admin-only like the other connection surfaces — it
  // is an access decision, not a preference.
  //
  // 暂不在正式发版开放（Owner 2026-11-26）：只在 dev 构建 / 8057 开发实例出现。
  // 后端入口仍在，但组织级总闸默认 `off` —— 见 external-source-service 的
  // `ingressPolicy ?? 'off'`（失败关闭），所以“没入口”不等于“无门禁”。
  { id: 'external-sources', labelKey: 'nav.externalSignals', adminOnly: true, devOnly: true },
  { id: 'network', labelKey: 'nav.network', adminOnly: true },
  { id: 'account', labelKey: 'nav.account' },
  { id: 'storage', labelKey: 'nav.storage', adminOnly: true },
];

export const SETTINGS_TAB_GROUPS: Array<{ labelKey: string; tabs: SettingsTab[] }> = [
  { labelKey: 'nav.group.general', tabs: ['appearance'] },
  // 「AI」组包含模型与执行策略：两者回答同一个问题——Agent 用什么脑子、按什么规矩动手。
  { labelKey: 'nav.group.aiConfig', tabs: ['providers', 'execution'] },
  { labelKey: 'nav.group.tools', tabs: ['browser', 'computer-use', 'search'] },
  { labelKey: 'nav.group.connections', tabs: ['integrations', 'external-sources', 'network'] },
  // Owner 2026-12-21：账号（头像 / 用户名 / 邮箱）独立成组，放数据与审计之前——
  // 「我是谁」是个人层，「平台存了什么」是诊断层。
  { labelKey: 'nav.group.account', tabs: ['account'] },
  // 数据与审计放最后：这两个页面回答"平台存了什么、凭什么这么判断"，
  // 属于诊断/取证，不该夹在日常偏好设置中间（Owner 2026-11-15）。
  { labelKey: 'nav.group.data', tabs: ['storage'] },
];

/** The build's own dev signal — the same single source `InstancesSection` reads. */
export const DEV_BUILD: boolean = import.meta.env.DEV;

/**
 * Which tabs this build/role exposes. Pure, and the only place that decides.
 *
 * The rail, the keyboard order and the deep-link normaliser all read this one
 * answer; asking the question twice is how "hidden" grows a second door.
 */
export function visibleSettingsTabs(opts: { dev: boolean; canManageOrg: boolean }): SettingsTabDef[] {
  return SETTINGS_TABS.filter(
    (tab) => (!tab.adminOnly || opts.canManageOrg) && (!tab.devOnly || opts.dev),
  );
}

/** Data each settings tab needs the first time it is opened (pure, testable). */
export type SettingsLoadKey = 'llm' | 'network' | 'oauth' | 'authProfiles' | 'agent' | 'browser' | 'storage';

/**
 * The single list of loaders a tab depends on. Kept pure and exported because
 * the failure mode it prevents is invisible: a tab that renders state nobody
 * loads looks "empty until you press Save" (the network/proxy panel did exactly
 * that — no `network` branch existed, so the tab opened blank and only filled in
 * after an unrelated action called the same loader).
 */
export function settingsTabLoads(tab: SettingsTab): SettingsLoadKey[] {
  switch (tab) {
    // The 模型配置 tab shows the LLM providers AND the network/egress status.
    case 'providers': return ['llm', 'network', 'oauth', 'authProfiles'];
    // 网络与访问 renders the proxy + access-scope panels from network state only.
    case 'network': return ['network'];
    case 'execution': return ['agent'];
    case 'browser': return ['browser'];
    case 'storage': return ['storage'];
    default: return [];
  }
}

/** Maps API breakdown `name` → i18n key under dataStorage.items.* */
const STORAGE_ITEM_KEYS: Record<string, string> = {
  Database: 'database',
  Agents: 'agents',
  Skills: 'skills',
  'LLM Logs': 'llmLogs',
  'Builder Artifacts': 'builderArtifacts',
  Teams: 'teams',
  Shared: 'shared',
  Knowledge: 'knowledge',
};

/** safe = free to clear; keep = app/workspace data (no delete CTA); caution = back up first */
const STORAGE_SAFETY_LEVEL: Record<string, 'safe' | 'caution' | 'keep'> = {
  Database: 'keep',
  Agents: 'keep',
  Skills: 'caution',
  'LLM Logs': 'safe',
  'Builder Artifacts': 'caution',
  Teams: 'keep',
  Shared: 'caution',
  Knowledge: 'caution',
};

// Leading icons for the settings nav (stroke-based lucide paths, one or more subpaths).
// Exported so the "every registered tab is fully described" guard can assert that
// a tab has its own mark — a missing entry silently falls back to `_default` (a
// dot), which is the visual equivalent of the raw-i18n-key bug: the item renders,
// so nothing looks broken enough to report.
export const SETTINGS_TAB_ICONS: Record<string, string> = {
  appearance: 'M21 4H14 M10 4H3 M21 12H12 M8 12H3 M21 20H16 M12 20H3 M14 2v4 M8 10v4 M16 18v4',
  storage: 'M12 8c4.418 0 8-1.343 8-3s-3.582-3-8-3-8 1.343-8 3 3.582 3 8 3Z M4 5v6c0 1.657 3.582 3 8 3s8-1.343 8-3V5 M4 11v6c0 1.657 3.582 3 8 3s8-1.343 8-3v-6',
  providers: 'M9 2v3 M15 2v3 M9 19v3 M15 19v3 M2 9h3 M2 15h3 M19 9h3 M19 15h3 M6 6h12v12H6z M9 9h6v6H9z',
  execution: 'M12 8V4H8 M4 8h16a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z M2 14h2 M20 14h2 M15 13v2 M9 13v2',
  browser: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z',
  'computer-use': 'M3 4h18v12H3z M8 20h8 M12 16v4',
  'coding-tools': 'M16 18l6-6-6-6 M8 6l-6 6 6 6',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.3-4.3',
  integrations: 'M9 17H7A5 5 0 0 1 7 7h2 M15 7h2a5 5 0 1 1 0 10h-2 M8 12h8',
  // 外部信号：朝向天空的接收碟 + 两道入站波弧。刻意不复用 wifi 弧线——那已经是「网络与
  // 访问」与「远程访问」的记号；两只碟+两弧在 16px 下与它们可区分。
  'external-sources': 'M4 10a7.31 7.31 0 0 0 10 10Z M9 15l3-3 M17 13a6 6 0 0 0-6-6 M21 13A10 10 0 0 0 11 3',
  remote: 'M2 8.5a15 15 0 0 1 20 0 M5 12a10 10 0 0 1 14 0 M8.5 15.5a5 5 0 0 1 7 0 M12 19h.01',
  network: 'M2 8.5a15 15 0 0 1 20 0 M5 12a10 10 0 0 1 14 0 M8.5 15.5a5 5 0 0 1 7 0 M12 19h.01',
  account: 'M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2 M12 7a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  _default: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
};

function SettingsTabIcon({ id, className }: { id: string; className?: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className ?? ''}`}>
      <path d={SETTINGS_TAB_ICONS[id] ?? SETTINGS_TAB_ICONS._default} />
    </svg>
  );
}

const LEGACY_TAB_ALIASES: Record<string, SettingsTab> = { users: 'account', organization: 'account', license: 'account', orgIdentity: 'account', remote: 'network' };

/**
 * Pure hash → tab resolver. `hash` may carry a leading `#` (as `window.location.hash`
 * does) — the shell is stripped here so tests can call it without a DOM.
 */
export function resolveSettingsTab(hash: string): SettingsTab | null {
  const clean = hash.startsWith('#') ? hash.slice(1) : hash;
  const parts = clean.split('/');
  if (parts[0] === 'settings' && parts[1]) {
    const raw = parts[1] as string;
    const mapped = LEGACY_TAB_ALIASES[raw] ?? raw;
    const tab = mapped as SettingsTab;
    if (SETTINGS_TABS.some(t => t.id === tab)) return tab;
  }
  return null;
}

/**
 * A tab that this build does not expose must not be reachable by URL either.
 *
 * `resolveSettingsTab` answers "which tab does this URL name"; this answers "is
 * that name open in this build". Keeping them separate means the hash parser
 * stays a registry question and a dev-only surface cannot be entered by typing
 * `#settings/external-sources` into a production build.
 */
export function normalizeSettingsTab(
  tab: SettingsTab | null,
  dev: boolean = DEV_BUILD,
): SettingsTab | null {
  if (!tab) return null;
  const def = SETTINGS_TABS.find((t) => t.id === tab);
  return def?.devOnly && !dev ? null : tab;
}

function getSettingsTab(): SettingsTab | null {
  return normalizeSettingsTab(resolveSettingsTab(window.location.hash));
}

export function Settings({ theme, onThemeChange, authUser, onLogout, onUserUpdated }: { theme?: ThemeMode; onThemeChange?: (m: ThemeMode) => void; authUser?: AuthUser; onLogout?: () => void; onUserUpdated?: (u: AuthUser) => void } = {}) {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const isMobile = useIsMobile();
  const isActive = usePageActive(PAGE.SETTINGS);
  const layout = useLayout();
  const keyboardPane = layout?.keyboardPane ?? 'content';
  const [activeTab, setActiveTab] = useState<SettingsTab | null>(getSettingsTab);
  // Mobile-only: sign-out lives at the bottom of the settings group list, where
  // the desktop rail has its own entry via the account popover.
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    const onHashChange = () => setActiveTab(getSettingsTab());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigateTab = useCallback((tab: SettingsTab) => {
    setActiveTab(tab);
    history.pushState(null, '', `#settings/${tab}`);
  }, []);

  const navigateBackToList = useCallback(() => {
    setActiveTab(null);
    history.pushState(null, '', '#settings');
  }, []);

  // On desktop, always show a tab (default to appearance). On mobile, null means show the list.
  const resolvedTab: SettingsTab | null = activeTab ?? (isMobile ? null : 'appearance');

  // Launch-at-login (Electron desktop only). Reflects the OS-level setting.
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  const [launchAtLoginBusy, setLaunchAtLoginBusy] = useState(false);
  useEffect(() => {
    if (!isElectron() || !window.markusDesktop?.getLoginItemSettings) return;
    window.markusDesktop.getLoginItemSettings()
      .then(s => setLaunchAtLogin(!!s.openAtLogin))
      .catch(() => {});
  }, []);
  const toggleLaunchAtLogin = useCallback(async () => {
    if (!window.markusDesktop?.setLoginItemSettings || launchAtLoginBusy) return;
    const next = !launchAtLogin;
    setLaunchAtLoginBusy(true);
    setLaunchAtLogin(next); // optimistic
    try {
      const res = await window.markusDesktop.setLoginItemSettings(next);
      setLaunchAtLogin(!!res.openAtLogin);
    } catch {
      setLaunchAtLogin(!next); // revert on failure
    } finally {
      setLaunchAtLoginBusy(false);
    }
  }, [launchAtLogin, launchAtLoginBusy]);

  const [health, setHealth] = useState<{ status: string; version: string; agents: number } | null>(null);
  const [llm, setLlm] = useState<LLMSettings | null>(null);
  const [selectedProvider, setSelectedProvider] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  const [togglingProvider, setTogglingProvider] = useState<string | null>(null);
  const [providerCatalogModels, setProviderCatalogModels] = useState<Record<string, CatalogModel[]>>({});
  const [providerCatalogLoading, setProviderCatalogLoading] = useState<string | null>(null);
  const [markusCatalogError, setMarkusCatalogError] = useState<string | null>(null);
  const [fetchingModels, setFetchingModels] = useState<string | null>(null);

  // Environment variable model detection state
  const [envModels, setEnvModels] = useState<EnvModelsResponse | null>(null);
  const [envLoading, setEnvLoading] = useState(false);
  const [envMsg, setEnvMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [envSelected, setEnvSelected] = useState<Record<string, boolean>>({});
  const [envApplying, setEnvApplying] = useState(false);

  // Ollama auto-detect state
  const [ollamaDetect, setOllamaDetect] = useState<OllamaDetectResult | null>(null);
  const [ollamaLoading, setOllamaLoading] = useState(false);
  const [ollamaSelectedModel, setOllamaSelectedModel] = useState('');
  const [ollamaApplying, setOllamaApplying] = useState(false);
  const [ollamaMsg, setOllamaMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Network / Proxy state
  const [proxyUrl, setProxyUrl] = useState('');
  const [proxyEnabled, setProxyEnabled] = useState(true);
  // Egress: bypass list, resolved source, and the last probe result.
  const [noProxyList, setNoProxyList] = useState<string[]>([]);
  const [noProxyEntry, setNoProxyEntry] = useState('');
  const [egressSource, setEgressSource] = useState<'config' | 'env' | 'system' | 'none' | 'disabled'>('none');
  const [egressError, setEgressError] = useState<string | null>(null);
  const [egressTesting, setEgressTesting] = useState(false);
  const [egressTest, setEgressTest] = useState<{ ok: boolean; text: string } | null>(null);
  // Access scope: which interface the API binds to, and whether that was decided.
  const [bindHostValue, setBindHostValue] = useState('0.0.0.0');
  const [bindHostEffective, setBindHostEffective] = useState('0.0.0.0');
  const [bindHostFromEnv, setBindHostFromEnv] = useState(false);
  /**
   * 绑定主机操作的提示。**语气随状态一起存**，不从文案反推。
   *
   * 旧写法是 `bindHostNotice.includes('重启')` 来决定颜色 —— 把本地化文案当结构用：
   * 文案一旦走 i18n（en/es 下不含「重启」二字），判断就永久失效，提示会静默变成灰色。
   * 现在 warn 由**设置提示的那一处**声明，文案只负责给人看。
   */
  const [bindHostNotice, setBindHostNotice] = useState<{ text: string; warn: boolean } | null>(null);
  const [bindHostApplying, setBindHostApplying] = useState(false);
  /**
   * 用户选的是「哪种访问方式」，不是某个 IP 字面量。
   *
   * 以前界面上只有「仅本机 / 局域网」两档，而「远程访问」是另一张永远显示的卡片
   * —— 三者本来互斥、平级，却分住在两个地方，选「仅本机」的人照样被塞一整块
   * 隧道向导。local/lan 驱动监听地址；remote 只切展示（隧道连的是 127.0.0.1，
   * 不靠开放监听地址生效）。
   */
  const [accessMode, setAccessMode] = useState<'local' | 'lan' | 'remote'>(() => {
    // 「访问方式」是用户的意图，无法从监听地址反推：远程访问的监听地址同样是
    // 127.0.0.1，与「仅本机」完全一样。不持久化的话，用户点完「远程访问」一刷新
    // 就掉回「仅本机」，会以为自己的选择根本没保存。
    try {
      const saved = localStorage.getItem('markus.settings.accessMode');
      if (saved === 'local' || saved === 'lan' || saved === 'remote') return saved;
    } catch { /* 隐私模式下 localStorage 会抛，忽略即可 */ }
    return 'lan';
  });
  /** 记住用户显式选的访问方式（存意图，不存监听地址）。 */
  const chooseAccessMode = (mode: 'local' | 'lan' | 'remote') => {
    setAccessMode(mode);
    try { localStorage.setItem('markus.settings.accessMode', mode); } catch { /* ignore */ }
  };
  /**
   * 切换即生效：一次点击 = 写配置 + 重绑定 + 等它回来。
   *
   * 以前是两步（「保存」写配置、「立即生效」才重绑），而用户点完保存看到的仍是
   * 旧监听地址 —— 两个按钮描述的其实是同一个意图，中间那一步只是实现细节泄露
   * 到了界面上。
   *
   * 代价是真实的：重绑定要关闭监听 socket，当前连接会断几秒。所以不能等 HTTP
   * 响应（很可能永远等不到），而是轮询 /api/health 直到服务回来。
   */
  const applyAccessMode = async (mode: 'local' | 'lan') => {
    if (bindHostFromEnv || bindHostApplying || authUser?.role !== 'owner') return;
    const host = mode === 'local' ? '127.0.0.1' : '0.0.0.0';
    chooseAccessMode(mode);
    setBindHostValue(host);
    if (host === bindHostEffective) {
      // 已经是这个地址：只切 UI，不必重绑（重绑会白断一次连接）。
      setBindHostNotice(null);
      return;
    }
    setBindHostApplying(true);
    setBindHostNotice({ text: t('accessScope.applying'), warn: true });
    try {
      const res = await fetch('/api/settings/network', {
        method: 'POST', headers: authHeaders(), body: JSON.stringify({ host }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      setBindHostApplying(false);
      setBindHostNotice({ text: t('accessScope.saveFailed'), warn: true });
      return;
    }
    // 重绑定会杀掉当前连接：不等响应，靠健康检查判断它什么时候回来。
    void fetch('/api/settings/network/apply', {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({}),
    }).catch(() => { /* 连接被断开是预期行为 */ });

    let retries = 0;
    const poll = setInterval(async () => {
      retries++;
      try {
        const r = await fetch('/api/health', { signal: AbortSignal.timeout(1500) });
        if (r.ok) {
          clearInterval(poll);
          setBindHostApplying(false);
          setBindHostNotice({ text: t('accessScope.applied'), warn: false });
          loadNetworkSettings();
          return;
        }
      } catch { /* still down */ }
      if (retries > 20) { // ~8s 超时（400ms * 20）
        clearInterval(poll);
        setBindHostApplying(false);
        setBindHostNotice({ text: t('accessScope.applyFailed'), warn: true });
      }
    }, 400);
  };
  const [proxyEffective, setProxyEffective] = useState<{ proxy: string | null; source: string } | null>(null);
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyMsg, setProxyMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // OAuth state
  const [oauthProviders, setOauthProviders] = useState<OAuthProvider[]>([]);
  const [authProfiles, setAuthProfiles] = useState<AuthProfileSafe[]>([]);
  const [oauthLoading, setOauthLoading] = useState<string | null>(null);
  const [oauthMsg, setOauthMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [manualCallbackUrl, setManualCallbackUrl] = useState('');
  const [pendingOAuthProvider, setPendingOAuthProvider] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<{ userCode: string; verificationUri: string; provider: string } | null>(null);
  const oauthPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Track whether we already triggered auto-detect for first-run
  const autoDetectDone = useRef(false);
  // Track whether the local Ollama provider panel already auto-detected (integrated into the Ollama provider)
  const ollamaPanelAutoRef = useRef(false);

  // Agent settings
  const [agentMaxIter, setAgentMaxIter] = useState(200);
  const [agentMaxPending, setAgentMaxPending] = useState(20);
  // 待审需求提案上限：与任务上限同属「每 agent 待办队列」策略类，默认值与
  // RequirementService.DEFAULT_MAX_PENDING_PROPOSALS_PER_AGENT 保持一致（10）。
  const [agentMaxReqProps, setAgentMaxReqProps] = useState(10);
  // Concurrent Processing settings
  const [concEnabled, setConcEnabled] = useState(false);
  const [concMaxWorkers, setConcMaxWorkers] = useState(3);
  const [concConflictPolicy, setConcConflictPolicy] = useState<'auto' | 'report'>('auto');

  // 两组策略值改为**自动保存**（Owner 2026-11-27）：两个区块各带一个保存按钮，
  // 改完上面再改下面、只点了一个必然发生。字段一变就提交，UI 只显示结果。
  const saveAgentGroup = useCallback(async (v: {
    maxToolIterations: number;
    maxPendingTasksPerAgent: number;
    maxPendingRequirementProposals: number;
  }) => {
    const d = await api.settings.updateAgent(v);
    setAgentMaxIter(d.maxToolIterations);
    setAgentMaxPending(d.maxPendingTasksPerAgent);
    setAgentMaxReqProps(d.maxPendingRequirementProposals);
  }, []);
  const agentAuto = useAutoSave(saveAgentGroup);

  const saveConcGroup = useCallback(async (v: {
    enabled: boolean;
    maxWorkers: number;
    conflictPolicy: 'auto' | 'report';
  }) => {
    const d = await api.settings.updateAgent({ concurrent: v });
    setConcEnabled(d.concurrent.enabled);
    setConcMaxWorkers(d.concurrent.maxWorkers ?? 1);
    setConcConflictPolicy(d.concurrent.conflictPolicy ?? 'auto');
  }, []);
  const concAuto = useAutoSave(saveConcGroup);

  // Browser automation settings
  const [browserMode, setBrowserMode] = useState<'embedded' | 'system-chrome'>('embedded');
  const [browserElementSelection, setBrowserElementSelection] = useState<'direct' | 'jev'>('direct');
  const [browserBringToFront, setBrowserBringToFront] = useState(false);
  const [browserRemotePort, setBrowserRemotePort] = useState(0);
  const [browserAutoClose, setBrowserAutoClose] = useState(true);
  const [browserAutoClickAllow, setBrowserAutoClickAllow] = useState(false);
  const [browserExtensionConnected, setBrowserExtensionConnected] = useState(false);
  const [browserExtensionPort, setBrowserExtensionPort] = useState(9333);
  const [browserSaving, setBrowserSaving] = useState(false);
  const [browserMsg, setBrowserMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Search API key settings

  // Storage transparency
  const [storageInfo, setStorageInfo] = useState<StorageInfo | null>(null);
  const [storageLoading, setStorageLoading] = useState(false);
  const [orphanInfo, setOrphanInfo] = useState<OrphanInfo | null>(null);
  const [orphanLoading, setOrphanLoading] = useState(false);

  const authHeaders = (): Record<string, string> => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${localStorage.getItem('markus_token') ?? ''}`,
  });

  const tabLoadedRef = useRef<Set<string>>(new Set());

  const loadHealth = useCallback(() => {
    api.health().then(setHealth).catch(() => {});
  }, []);

  // This page OWNS provider mutations, so it reads fresh (`force`): a cache hit
  // right after a save would repaint the settings the user just changed away
  // from. The read-only surfaces (composer model menu, boot check) use the
  // shared TTL cache in lib/llmSettingsCache.
  const loadLlmSettings = useCallback(() => {
    return fetchLlmSettings({ force: true })
      .then(d => {
        if (d && typeof d === 'object' && 'providers' in d) {
          setLlm(d as unknown as LLMSettings);
          setSelectedProvider(d.defaultProvider ?? '');
          return true;
        }
        return false;
      })
      .catch(() => false);
  }, []);

  const loadNetworkSettings = useCallback(() => {
    return fetch('/api/settings/network')
      .then(r => r.ok ? r.json() as Promise<{ network: { proxy?: string; proxyEnabled?: boolean }; effective: { proxy: string | null; source: string }; server?: { host?: string; effectiveHost?: string; source?: string; pendingRestart?: boolean } }> : Promise.reject(r.status))
      .then(d => {
        setProxyUrl(d.network?.proxy ?? '');
        setProxyEnabled(d.network?.proxyEnabled !== false);
        setProxyEffective(d.effective);
        const egress = (d as { egress?: { noProxy?: string[]; source?: 'config' | 'env' | 'system' | 'none' | 'disabled'; error?: string | null } }).egress;
        if (egress) {
          setNoProxyList(egress.noProxy ?? []);
          setEgressSource(egress.source ?? 'none');
          setEgressError(egress.error ?? null);
        }
        const host = d.server?.host ?? '0.0.0.0';
        setBindHostValue(host);
        // 只在用户从未显式选过时才按实际监听地址归位；选过就以他的选择为准。
        setAccessMode(prev => {
          try { if (localStorage.getItem('markus.settings.accessMode')) return prev; } catch { /* ignore */ }
          return host === '0.0.0.0' ? 'lan' : 'local';
        });
        setBindHostEffective(d.server?.effectiveHost ?? '0.0.0.0');
        setBindHostFromEnv(d.server?.source === 'env');
        return true;
      })
      .catch(() => false);
  }, []);

  const loadOAuthProviders = useCallback(() => {
    return fetch('/api/settings/oauth/providers')
      .then(r => r.ok ? r.json() as Promise<{ providers: OAuthProvider[] }> : Promise.reject(r.status))
      .then(d => { setOauthProviders(d.providers ?? []); return true; })
      .catch(() => false);
  }, []);

  const loadAuthProfiles = useCallback((validate = false) => {
    const qs = validate ? '?validate=1' : '';
    return fetch(`/api/settings/oauth/profiles${qs}`, { headers: authHeaders() })
      .then(r => r.ok ? r.json() as Promise<{ profiles: AuthProfileSafe[] }> : Promise.reject(r.status))
      .then(d => { setAuthProfiles(d.profiles ?? []); return true; })
      .catch(() => false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadAgentSettings = useCallback(() => {
    return api.settings.getAgent()
      .then(d => {
        if (d && typeof d.maxToolIterations === 'number') setAgentMaxIter(d.maxToolIterations);
        if (d && typeof d.maxPendingTasksPerAgent === 'number') setAgentMaxPending(d.maxPendingTasksPerAgent);
        if (d && typeof d.maxPendingRequirementProposals === 'number') setAgentMaxReqProps(d.maxPendingRequirementProposals);
        if (d?.concurrent) {
          setConcEnabled(d.concurrent.enabled ?? true);
          // 后端回显的是**生效值**（未配置时已算好默认）。这里的 1 只是防御性兜底：
          // 以前写 `?? 3` 等于在前端又立了一份「默认值」，改后端默认时它不会跟着变。
          setConcMaxWorkers(d.concurrent.maxWorkers ?? 1);
          setConcConflictPolicy(d.concurrent.conflictPolicy ?? 'auto');
        }
        return true;
      })
      .catch(() => false);
  }, []);

  const loadBrowserSettings = useCallback(() => {
    return api.settings.getBrowser()
      .then(d => {
        if (d) {
          setBrowserMode(d.mode ?? 'embedded');
          setBrowserElementSelection(d.elementSelection ?? 'direct');
          setBrowserBringToFront(d.bringToFront ?? false);
          setBrowserRemotePort(d.remoteDebuggingPort ?? 0);
          setBrowserAutoClose(d.autoCloseTabs ?? true);
          setBrowserAutoClickAllow(d.autoClickAllowDialog ?? false);
          setBrowserExtensionConnected(d.extensionConnected ?? false);
          setBrowserExtensionPort(d.extensionBridgePort ?? 9333);
        }
        return true;
      })
      .catch(() => false);
  }, []);


  const loadStorage = useCallback(() => {
    setStorageLoading(true);
    const main = api.system.storage()
      .then(setStorageInfo)
      .then(() => true)
      .catch(() => false)
      .finally(() => setStorageLoading(false));
    api.system.orphans().then(setOrphanInfo).catch(() => {});
    return main;
  }, []);

  // Global: only health check on mount
  useEffect(() => { loadHealth(); }, [loadHealth]);

  // Per-tab lazy loading.
  //
  // A tab is recorded as loaded ONLY once its data actually arrived. It used to
  // be marked loaded up-front, before the fetches resolved, so a single failed
  // read (auth cookie not ready during boot, a 401, a dropped connection) left
  // that tab permanently blank — the panel rendered its `useState` defaults and
  // nothing would ever retry, until an unrelated action (pressing Save) happened
  // to call the same loader again. That is the "opened blank, needed to update a
  // setting to make it appear" symptom, and it hid behind a `.catch(() => {})`.
  const [loadRetryTick, setLoadRetryTick] = useState(0);
  useEffect(() => {
    if (!resolvedTab) return;
    if (tabLoadedRef.current.has(resolvedTab)) return;

    const loads = settingsTabLoads(resolvedTab);
    const tasks: Array<Promise<boolean>> = [];
    if (loads.includes('llm')) tasks.push(loadLlmSettings());
    if (loads.includes('network')) tasks.push(loadNetworkSettings());
    if (loads.includes('oauth')) tasks.push(loadOAuthProviders());
    if (loads.includes('authProfiles')) tasks.push(loadAuthProfiles(true));
    if (loads.includes('agent')) tasks.push(loadAgentSettings());
    if (loads.includes('browser')) tasks.push(loadBrowserSettings());
    if (loads.includes('storage')) tasks.push(loadStorage());

    if (tasks.length === 0) {
      tabLoadedRef.current.add(resolvedTab);
      return;
    }

    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    void Promise.all(tasks).then(results => {
      if (cancelled) return;
      if (results.every(Boolean)) {
        tabLoadedRef.current.add(resolvedTab);
        return;
      }
      // Stay unloaded and try again shortly — the usual cause is a transient
      // API/auth hiccup at boot, not a permanent condition.
      retryTimer = setTimeout(() => setLoadRetryTick(t => t + 1), 1500);
    });

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [resolvedTab, loadRetryTick, loadLlmSettings, loadNetworkSettings, loadOAuthProviders, loadAuthProfiles, loadAgentSettings, loadBrowserSettings, loadStorage]);

  useEffect(() => {
    const handler = () => loadStorage();
    window.addEventListener('markus:data-changed', handler);
    return () => window.removeEventListener('markus:data-changed', handler);
  }, [loadStorage]);

  // 「获取可用模型」: explicit, user-triggered. No listing is shown (and none is
  // fetched) until the user asks the provider what it actually serves — a
  // hardcoded bootstrap seed is never presented as an available model.
  const fetchAvailableModels = async (providerName: string) => {
    setFetchingModels(providerName);
    try {
      const res = await fetch(`/api/settings/llm/providers/${providerName}/models/refresh`, {
        method: 'POST', headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
      }
    } catch { /* ignore */ }
    finally { setFetchingModels(null); }
  };

  const detectEnvModels = useCallback(async () => {
    setEnvLoading(true); setEnvMsg(null); setEnvModels(null); setEnvSelected({});
    try {
      const res = await fetch('/api/settings/env-models', { headers: authHeaders() });
      if (!res.ok) {
        setEnvMsg({ type: 'err', text: t('envConfig.detectionFailedHttp', { status: res.status }) });
        return;
      }
      const data = await res.json() as EnvModelsResponse;
      setEnvModels(data);
      if (data.detected.length === 0) {
        setEnvMsg({ type: 'err', text: t('envConfig.noKeysFound') });
      } else {
        const sel: Record<string, boolean> = {};
        for (const d of data.detected) sel[d.provider] = true;
        setEnvSelected(sel);
      }
    } catch { setEnvMsg({ type: 'err', text: t('envConfig.failedToDetect') }); }
    finally { setEnvLoading(false); }
  }, [t]);

  const detectOllama = useCallback(async () => {
    setOllamaLoading(true); setOllamaMsg(null); setOllamaDetect(null);
    try {
      const res = await fetch('/api/settings/detect-ollama', { headers: authHeaders() });
      if (!res.ok) {
        setOllamaMsg({ type: 'err', text: t('ollama.detectFailed') });
        return;
      }
      const data = await res.json() as OllamaDetectResult;
      setOllamaDetect(data);
      if (data.found && data.models && data.models.length > 0) {
        setOllamaSelectedModel(data.models[0]!.name);
      } else if (!data.found) {
        setOllamaMsg({ type: 'err', text: data.error || t('ollama.notRunning') });
      }
    } catch { setOllamaMsg({ type: 'err', text: t('ollama.detectFailed') }); }
    finally { setOllamaLoading(false); }
  }, [t]);

  // Auto-detect env vars + local Ollama on first load when no providers are configured
  const hasConfiguredProviders = llm
    ? Object.values(llm.providers).some(p => p.configured)
    : false;

  useEffect(() => {
    if (llm && !hasConfiguredProviders && !autoDetectDone.current) {
      autoDetectDone.current = true;
      void detectEnvModels();
      void detectOllama();
    }
  }, [llm, hasConfiguredProviders, detectEnvModels, detectOllama]);

  // Auto-detect local Ollama when its provider panel is expanded — the detection
  // is integrated directly into the Ollama provider card (no separate section).
  useEffect(() => {
    if (expandedProvider === 'ollama' && !ollamaDetect && !ollamaLoading && !ollamaPanelAutoRef.current) {
      ollamaPanelAutoRef.current = true;
      void detectOllama();
    }
  }, [expandedProvider, ollamaDetect, ollamaLoading, detectOllama]);

  const saveLLM = async () => {
    if (!selectedProvider || selectedProvider === llm?.defaultProvider) return;
    setSaving(true); setSaveMsg(null);
    try {
      const res = await fetch('/api/settings/llm', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ defaultProvider: selectedProvider }),
      });
      const data = await res.json() as LLMSettings;
      if (res.ok) { setLlm(data); setSaveMsg({ type: 'ok', text: t('defaultProvider.updated', { name: data.defaultProvider }) }); }
      else { setSaveMsg({ type: 'err', text: ((data as unknown as { error: string }).error ?? t('modelProviders.saveFailed')) }); }
    } catch { setSaveMsg({ type: 'err', text: t('common:networkError') }); }
    finally { setSaving(false); }
  };

  const toggleProvider = async (providerName: string, enabled: boolean) => {
    setTogglingProvider(providerName);
    try {
      const res = await fetch(`/api/settings/llm/providers/${providerName}/toggle`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ enabled }),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
      }
    } catch { /* ignore */ }
    finally { setTogglingProvider(null); }
  };

  const applyEnvModels = async () => {
    if (!envModels) return;
    const selected = envModels.detected.filter(d => envSelected[d.provider]);
    if (selected.length === 0) {
      setEnvMsg({ type: 'err', text: t('envConfig.selectAtLeastOne') });
      return;
    }
    setEnvApplying(true); setEnvMsg(null);
    try {
      const res = await fetch('/api/settings/env-models', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({
          providers: selected.map(d => ({
            provider: d.provider,
            model: d.model,
            baseUrl: d.baseUrl,
            enabled: true,
          })),
        }),
      });
      if (!res.ok) {
        setEnvMsg({ type: 'err', text: t('envConfig.applyFailed', { status: res.status }) });
        return;
      }
      const data = await res.json() as { applied: string[]; message: string };
      setEnvMsg({ type: 'ok', text: data.message });
      setEnvModels(null); setEnvSelected({});
      loadLlmSettings();
    } catch { setEnvMsg({ type: 'err', text: t('envConfig.failedToApply') }); }
    finally { setEnvApplying(false); }
  };

  const applyOllama = async () => {
    if (!ollamaDetect?.found || !ollamaSelectedModel) return;
    setOllamaApplying(true); setOllamaMsg(null);
    try {
      const res = await fetch('/api/settings/llm/providers', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({
          name: 'ollama',
          model: ollamaSelectedModel,
          baseUrl: ollamaDetect.baseUrl || 'http://localhost:11434',
        }),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
        setOllamaMsg({ type: 'ok', text: t('ollama.configured', { model: ollamaSelectedModel }) });
      } else {
        const err = await res.json() as { error?: string };
        setOllamaMsg({ type: 'err', text: err.error || t('ollama.applyFailed') });
      }
    } catch { setOllamaMsg({ type: 'err', text: t('ollama.applyFailed') }); }
    finally { setOllamaApplying(false); }
  };

  const startOAuthLogin = async (provider: string) => {
    setOauthLoading(provider); setOauthMsg(null);
    try {
      const res = await fetch('/api/settings/oauth/login', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ provider }),
      });
      const data = await res.json() as { authorizeUrl?: string; error?: string };
      if (!res.ok || data.error) {
        setOauthMsg({ type: 'err', text: data.error ?? t('oauth.loginFailed') });
        return;
      }
      if (data.authorizeUrl) {
        window.open(data.authorizeUrl, '_blank', 'noopener');
        setPendingOAuthProvider(provider);
        setOauthMsg({ type: 'ok', text: t('browserOpened') });
        // Start polling for completion
        if (oauthPollRef.current) clearInterval(oauthPollRef.current);
        oauthPollRef.current = setInterval(async () => {
          try {
            const statusRes = await fetch(`/api/settings/oauth/status?provider=${provider}`, { headers: authHeaders() });
            const statusData = await statusRes.json() as { pending: boolean; profiles: AuthProfileSafe[] };
            if (!statusData.pending && statusData.profiles.some(p => p.provider === provider && p.hasOAuth)) {
              if (oauthPollRef.current) clearInterval(oauthPollRef.current);
              oauthPollRef.current = null;
              setPendingOAuthProvider(null);
              setAuthProfiles(statusData.profiles);
              setOauthMsg({ type: 'ok', text: t('oauthConnected', { provider }) });
              loadLlmSettings();
            }
          } catch { /* continue polling */ }
        }, 2000);
      }
    } catch { setOauthMsg({ type: 'err', text: t('oauth.networkErrorDuringLogin') }); }
    finally { setOauthLoading(null); }
  };

  const startDeviceCodeLogin = async (provider: string) => {
    setOauthLoading(provider); setOauthMsg(null); setDeviceCode(null);
    try {
      const res = await fetch('/api/settings/oauth/device-code', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ provider }),
      });
      const data = await res.json() as { userCode?: string; verificationUri?: string; error?: string };
      if (!res.ok || data.error) {
        setOauthMsg({ type: 'err', text: data.error ?? t('oauthAuth.deviceCodeFailed') });
        return;
      }
      if (data.userCode && data.verificationUri) {
        setDeviceCode({ userCode: data.userCode, verificationUri: data.verificationUri, provider });
        setPendingOAuthProvider(provider);
        setOauthMsg({ type: 'ok', text: t('oauthAuth.deviceInstructions') });
        // Start polling for completion
        if (oauthPollRef.current) clearInterval(oauthPollRef.current);
        oauthPollRef.current = setInterval(async () => {
          try {
            const statusRes = await fetch(`/api/settings/oauth/status?provider=${provider}`, { headers: authHeaders() });
            const statusData = await statusRes.json() as { pending: boolean; profiles: AuthProfileSafe[] };
            if (!statusData.pending && statusData.profiles.some(p => p.provider === provider && p.hasOAuth)) {
              if (oauthPollRef.current) clearInterval(oauthPollRef.current);
              oauthPollRef.current = null;
              setPendingOAuthProvider(null); setDeviceCode(null);
              setAuthProfiles(statusData.profiles);
              setOauthMsg({ type: 'ok', text: t('oauthConnected', { provider }) });
              loadLlmSettings();
            }
          } catch { /* continue polling */ }
        }, 3000);
      }
    } catch { setOauthMsg({ type: 'err', text: t('oauth.networkErrorDuringLogin') }); }
    finally { setOauthLoading(null); }
  };

  const handleManualCallback = async () => {
    if (!manualCallbackUrl.trim()) return;
    setOauthLoading('manual'); setOauthMsg(null);
    try {
      const res = await fetch('/api/settings/oauth/callback', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ callbackUrl: manualCallbackUrl }),
      });
      const data = await res.json() as { profile?: { id: string; provider: string }; error?: string };
      if (!res.ok || data.error) {
        setOauthMsg({ type: 'err', text: data.error ?? t('oauth.callbackFailed') });
        return;
      }
      setOauthMsg({ type: 'ok', text: t('oauthConnected', { provider: data.profile?.provider ?? t('common:unknown') }) });
      setManualCallbackUrl('');
      setPendingOAuthProvider(null);
      if (oauthPollRef.current) { clearInterval(oauthPollRef.current); oauthPollRef.current = null; }
      loadAuthProfiles(); loadLlmSettings();
    } catch { setOauthMsg({ type: 'err', text: t('common:networkError') }); }
    finally { setOauthLoading(null); }
  };

  const deleteAuthProfile = async (profileId: string) => {
    try {
      const res = await fetch(`/api/settings/oauth/profiles/${encodeURIComponent(profileId)}`, {
        method: 'DELETE', headers: authHeaders(),
      });
      if (res.ok) {
        loadAuthProfiles(); loadLlmSettings();
        setOauthMsg({ type: 'ok', text: t('authProfileDeleted') });
      }
    } catch { /* ignore */ }
  };

  // Cleanup polling on unmount
  useEffect(() => () => {
    if (oauthPollRef.current) clearInterval(oauthPollRef.current);
  }, []);

  // Poll extension connection status when browser tab is active and not yet connected
  useEffect(() => {
    if (resolvedTab !== 'browser' || browserExtensionConnected) return;
    const poll = setInterval(async () => {
      try {
        const d = await api.settings.getBrowser();
        if (d.extensionConnected) {
          setBrowserExtensionConnected(true);
          clearInterval(poll);
        }
      } catch { /* ignore */ }
    }, 5000);
    return () => clearInterval(poll);
  }, [resolvedTab, browserExtensionConnected]);

  // Add/Edit/Delete provider state
  const [showAddProvider, setShowAddProvider] = useState(false);
  const [addProviderForm, setAddProviderForm] = useState({ name: '', apiKey: '', baseUrl: '', model: '', contextWindow: 128000, maxOutputTokens: 16384, costInput: 1, costOutput: 5 });
  const [addProviderSaving, setAddProviderSaving] = useState(false);
  const [addProviderMsg, setAddProviderMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [addProviderCatalogModels, setAddProviderCatalogModels] = useState<CatalogModel[]>([]);
  /** 模型目录的**读取失败**（R14）：与「该 provider 没有模型」分开存。 */
  const [addProviderCatalogError, setAddProviderCatalogError] = useState<string | null>(null);
  const [addProviderValidating, setAddProviderValidating] = useState(false);
  const [editingProvider, setEditingProvider] = useState<string | null>(null);
  const [editProviderForm, setEditProviderForm] = useState({ apiKey: '', baseUrl: '', model: '', contextWindow: 0, maxOutputTokens: 0, costInput: 0, costOutput: 0 });
  const [editProviderSaving, setEditProviderSaving] = useState(false);
  const [deletingProvider, setDeletingProvider] = useState<string | null>(null);
  const [providerDeleteTarget, setProviderDeleteTarget] = useState<{ name: string; label: string } | null>(null);

  // Quick setup state (for unconfigured known providers — just enter API key)
  const [quickSetupKey, setQuickSetupKey] = useState('');
  const [quickSetupSaving, setQuickSetupSaving] = useState(false);
  const [quickSetupMsg, setQuickSetupMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Add custom model state
  const [addingModelProvider, setAddingModelProvider] = useState<string | null>(null);
  const providerOptions = useProviderCatalog();
  const [addModelForm, setAddModelForm] = useState({ id: '', name: '', contextWindow: 128000, maxOutputTokens: 16384, costInput: 1, costOutput: 5, reasoning: false, vision: false });
  const [addModelSaving, setAddModelSaving] = useState(false);

  const loadCatalogForNewProvider = async (providerName: string, apiKey?: string) => {
    if (!providerName || providerName === '__custom__') return;
    setAddProviderValidating(true);
    setQuickSetupMsg(null);
    setAddProviderCatalogError(null);
    const po = providerOptions.find(p => p.id === providerName);
    const baseUrl = addProviderForm.baseUrl || po?.baseUrl;
    try {
      if (apiKey) {
        const result = await api.modelCatalog.validateKey(providerName, apiKey, baseUrl || undefined);
        if (!result.valid && result.error) {
          setQuickSetupMsg({ type: 'err', text: result.error });
        }
        setAddProviderCatalogModels(result.models);
      } else {
        // 读目录的**唯一实现**（与 AddModelWithCatalog 同一处，R14/R15）。
        const r = await readProviderCatalog(providerName);
        setAddProviderCatalogModels(r.state === 'ok' ? [...r.items] : []);
        if (r.state === 'error') setAddProviderCatalogError(r.error ?? t('common:readFailed'));
      }
    } catch (err) {
      // 读失败 ≠ 没有模型（R14）
      setAddProviderCatalogModels([]);
      setAddProviderCatalogError(errorMessage(err));
    } finally {
      setAddProviderValidating(false);
    }
  };

  const addProvider = async () => {
    if (!addProviderForm.name || !addProviderForm.model) return;
    setAddProviderSaving(true); setAddProviderMsg(null); setQuickSetupMsg(null);
    try {
      const res = await fetch('/api/settings/llm/providers', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({
          name: addProviderForm.name,
          apiKey: addProviderForm.apiKey || undefined,
          baseUrl: addProviderForm.baseUrl || undefined,
          model: addProviderForm.model,
          contextWindow: addProviderForm.contextWindow || undefined,
          maxOutputTokens: addProviderForm.maxOutputTokens || undefined,
          cost: (addProviderForm.costInput || addProviderForm.costOutput)
            ? { input: addProviderForm.costInput, output: addProviderForm.costOutput }
            : undefined,
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setLlm(data as LLMSettings);
        setShowAddProvider(false);
        setQuickSetupKey('');
        setAddProviderCatalogModels([]);
        setAddProviderForm({ name: '', apiKey: '', baseUrl: '', model: '', contextWindow: 128000, maxOutputTokens: 16384, costInput: 1, costOutput: 5 });
        setQuickSetupMsg({ type: 'ok', text: t('modelProviders.providerAdded', { name: addProviderForm.name }) });
      } else {
        setQuickSetupMsg({ type: 'err', text: (data as { error: string }).error ?? t('modelProviders.failedToAdd') });
      }
    } catch { setQuickSetupMsg({ type: 'err', text: t('common:networkError') }); }
    finally { setAddProviderSaving(false); }
  };

  const quickSetupProvider = async (providerName: string, _info: ProviderInfo) => {
    if (!quickSetupKey.trim()) return;
    setQuickSetupSaving(true); setQuickSetupMsg(null);
    const po = providerOptions.find(p => p.id === providerName);
    const baseUrl = po?.baseUrl;
    // Ask the provider which model it actually serves instead of trusting the
    // registry's bootstrap id, which drifts as new generations ship — saving a
    // retired id leaves the freshly configured provider failing on first use.
    let defaultModel = po?.defaultModel ?? providerName;
    try {
      const live = await api.modelCatalog.getLive(providerName);
      if (live?.recommended) defaultModel = live.recommended;
    } catch { /* keep the bootstrap id */ }
    try {
      const res = await fetch('/api/settings/llm/providers', {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ name: providerName, apiKey: quickSetupKey.trim(), model: defaultModel, baseUrl }),
      });
      const data = await res.json();
      if (res.ok) {
        setLlm(data as LLMSettings);
        setQuickSetupKey('');
        setAddProviderCatalogModels([]);
        setQuickSetupMsg({ type: 'ok', text: t('modelProviders.quickSetupSuccess', { name: po?.label ?? providerName }) });
      } else {
        setQuickSetupMsg({ type: 'err', text: (data as { error: string }).error ?? t('modelProviders.failedToAdd') });
      }
    } catch { setQuickSetupMsg({ type: 'err', text: t('common:networkError') }); }
    finally { setQuickSetupSaving(false); }
  };

  const startEditProvider = (name: string, info: ProviderInfo) => {
    setEditingProvider(name);
    setEditProviderForm({
      apiKey: '', baseUrl: info.baseUrl ?? '', model: info.model,
      contextWindow: info.contextWindow ?? 0,
      maxOutputTokens: info.maxOutputTokens ?? 0,
      costInput: info.cost?.input ?? 0,
      costOutput: info.cost?.output ?? 0,
    });
  };

  const saveEditProvider = async (name: string) => {
    setEditProviderSaving(true);
    try {
      const body: Record<string, unknown> = {};
      if (editProviderForm.apiKey) body.apiKey = editProviderForm.apiKey;
      if (editProviderForm.baseUrl !== undefined) body.baseUrl = editProviderForm.baseUrl;
      if (editProviderForm.model) body.model = editProviderForm.model;
      if (editProviderForm.contextWindow) body.contextWindow = editProviderForm.contextWindow;
      if (editProviderForm.maxOutputTokens) body.maxOutputTokens = editProviderForm.maxOutputTokens;
      if (editProviderForm.costInput || editProviderForm.costOutput) {
        body.cost = { input: editProviderForm.costInput, output: editProviderForm.costOutput };
      }
      const res = await fetch(`/api/settings/llm/providers/${name}`, {
        method: 'PUT', headers: authHeaders(),
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
        setEditingProvider(null);
      }
    } catch { /* ignore */ }
    finally { setEditProviderSaving(false); }
  };

  const deleteProvider = async (name: string) => {
    setDeletingProvider(name);
    try {
      const res = await fetch(`/api/settings/llm/providers/${name}`, {
        method: 'DELETE', headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
        setSelectedProvider(data.defaultProvider);
      }
    } catch { /* ignore */ }
    finally { setDeletingProvider(null); }
  };

  const addCustomModel = async (providerName: string) => {
    if (!addModelForm.id || !addModelForm.name) return;
    setAddModelSaving(true);
    try {
      const res = await fetch(`/api/settings/llm/providers/${providerName}/models`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({
          id: addModelForm.id,
          name: addModelForm.name,
          contextWindow: addModelForm.contextWindow,
          maxOutputTokens: addModelForm.maxOutputTokens,
          cost: { input: addModelForm.costInput, output: addModelForm.costOutput },
          reasoning: addModelForm.reasoning || undefined,
          inputTypes: addModelForm.vision ? ['text', 'image'] : ['text'],
        }),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
        setAddingModelProvider(null);
        setAddModelForm({ id: '', name: '', contextWindow: 128000, maxOutputTokens: 16384, costInput: 1, costOutput: 5, reasoning: false, vision: false });
      }
    } catch { /* ignore */ }
    finally { setAddModelSaving(false); }
  };

  const deleteCustomModel = async (providerName: string, modelId: string) => {
    try {
      const res = await fetch(`/api/settings/llm/providers/${providerName}/models/${encodeURIComponent(modelId)}`, {
        method: 'DELETE', headers: authHeaders(),
      });
      if (res.ok) {
        const data = await res.json() as LLMSettings;
        setLlm(data);
      }
    } catch { /* ignore */ }
  };

  // Provider connectivity test state
  const [testingProvider, setTestingProvider] = useState<string | null>(null);
  const [testModelFor, setTestModelFor] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; error?: string; errorCode?: number; code?: string; durationMs?: number; reply?: string; model?: string; usage?: Record<string, number>; requestUrl?: string; requestBody?: unknown }>>({});

  const testProvider = async (providerName: string) => {
    setTestingProvider(providerName);
    setTestResults(prev => { const n = { ...prev }; delete n[providerName]; return n; });
    try {
      const res = await fetch(`/api/settings/llm/providers/${providerName}/test`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ model: testModelFor[providerName] || undefined }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({})) as { error?: string; code?: string };
        setTestResults(prev => ({ ...prev, [providerName]: { ok: false, error: errData.error ?? `HTTP ${res.status}`, errorCode: res.status, code: errData.code } }));
        return;
      }
      const data = await res.json() as { ok: boolean; error?: string; errorCode?: number; code?: string; durationMs?: number; reply?: string; model?: string; usage?: Record<string, number>; requestUrl?: string; requestBody?: unknown };
      setTestResults(prev => ({ ...prev, [providerName]: data }));
    } catch {
      setTestResults(prev => ({ ...prev, [providerName]: { ok: false, error: t('common:networkError') } }));
    } finally {
      setTestingProvider(null);
    }
  };

  // Localize a provider-test failure: prefer structured error code → i18n,
  // fall back to the raw backend message.
  const providerTestErrorText = (r: { ok: boolean; error?: string; errorCode?: number; code?: string }): string => {
    if (r.code === 'PROVIDER_DISABLED') return t('modelProviders.testDisabled');
    if (r.code === 'PROVIDER_NOT_FOUND') return t('modelProviders.testNotFound');
    return r.error ?? (r.errorCode ? t('modelProviders.testFailedCode', { code: r.errorCode }) : t('modelProviders.testFailed'));
  };

  // Gather the models available to test for a provider: its configured/default
  // model, the live/catalog list loaded when expanded, and (for ollama) the
  // locally detected models. De-duplicated, ordering: default first.
  const getTestableModels = (providerName: string): string[] => {
    const set = new Set<string>();
    const info = llm?.providers?.[providerName];
    if (info?.model) set.add(info.model);
    const catalog = providerCatalogModels[providerName];
    if (catalog) for (const m of catalog) if (m.id) set.add(String(m.id));
    if (info?.models) for (const m of info.models) if (m.id) set.add(m.id);
    if (providerName === 'ollama' && ollamaDetect?.models) {
      for (const m of ollamaDetect.models) if (m.name) set.add(m.name);
    }
    return [...set];
  };


  const enabledProviders = llm?.providers
    ? Object.entries(llm.providers).filter(([, v]) => v.configured && v.enabled).map(([k]) => k) : [];

  const canManageOrgSettings = authUser?.role === 'owner' || authUser?.role === 'admin';

  const visibleTabs = visibleSettingsTabs({ dev: DEV_BUILD, canManageOrg: canManageOrgSettings });
  /** Flat tab order matching the L1 sidebar visual order (grouped). */
  const navigableTabs = useMemo(() => {
    const out: SettingsTabDef[] = [];
    for (const group of SETTINGS_TAB_GROUPS) {
      for (const id of group.tabs) {
        const tab = visibleTabs.find(vt => vt.id === id);
        if (tab) out.push(tab);
      }
    }
    return out;
  }, [visibleTabs]);
  const navigableTabsRef = useRef(navigableTabs);
  navigableTabsRef.current = navigableTabs;
  const resolvedTabRef = useRef(resolvedTab);
  resolvedTabRef.current = resolvedTab;
  const l1Focused = !isMobile && isActive && keyboardPane === 'l1';

  // Settings L1: j/k switch tabs (H to leave is handled in App).
  useEffect(() => {
    if (isMobile || !isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (layout?.keyboardPane === 'l0') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      const bare = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      // H / ← leave Settings — owned by App
      if (bare === 'h' || bare === 'ArrowLeft') return;

      const move = bare === 'j' || bare === 'ArrowDown' ? 1
        : bare === 'k' || bare === 'ArrowUp' ? -1
        : 0;
      if (!move) return;
      e.preventDefault();
      e.stopPropagation();
      layout?.setKeyboardPane('l1');
      const tabs = navigableTabsRef.current;
      if (tabs.length === 0) return;
      const curId = resolvedTabRef.current;
      let idx = curId ? tabs.findIndex(t => t.id === curId) : -1;
      if (idx < 0) idx = move > 0 ? -1 : 0;
      const nextIdx = Math.max(0, Math.min(tabs.length - 1, idx + move));
      const next = tabs[nextIdx]!;
      navigateTab(next.id);
      requestAnimationFrame(() => {
        document.querySelector(`[data-settings-tab-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
      });
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [isMobile, isActive, layout, navigateTab]);

  return (
    <div className="flex-1 flex overflow-hidden">
      {/* Settings Sidebar — on macOS Electron this is the window edge (main app
          sidebar is hidden), so the header must clear traffic lights. */}
      {/* scrollbar-thin：导航侧栏与主页 L0 侧栏同一口径——平时隐形、hover 才显。
          Owner 2026-12-23 Windows 截图里的两条丑滚动条之一就是这里。 */}
      <aside data-keyboard-pane="l1" className={`hidden md:flex flex-col w-56 shrink-0 border-r border-border-default bg-surface-secondary overflow-y-auto scrollbar-thin ${l1Focused ? 'ring-1 ring-inset ring-brand-500/30' : ''}`}>
        {/* Owner 2026-12-21：统一顶部留白口径——electron-mac-top-safe + pt-3/pb-3（行高单点在 index.css），
            与主页/工作/设置/各侧栏同一节奏（原来只有 pt-4/pb-2，且无最小高度）。 */}
        <div data-electron-drag className="electron-mac-top-safe px-3 pt-3 pb-3">
          <button
            data-no-drag
            onClick={() => { navBus.leaveSettings(); }}
            className="flex items-center gap-2 px-2 py-1.5 rounded-lg text-sm text-fg-secondary hover:text-fg-primary hover:bg-surface-overlay transition-colors"
            title={`${t('common:back', { defaultValue: 'Back' })} (H)`}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5" /><polyline points="12 19 5 12 12 5" /></svg>
            {t('common:back', { defaultValue: 'Back' })}
          </button>
        </div>
        <div className="px-5 pb-4">
          <h2 className="text-base font-semibold text-fg-primary">{t('title')}</h2>
        </div>
        <nav className="flex-1 px-3 pb-4 space-y-3">
          {SETTINGS_TAB_GROUPS.map(group => {
            const groupTabs = group.tabs
              .map(id => visibleTabs.find(vt => vt.id === id))
              .filter((vt): vt is SettingsTabDef => !!vt);
            if (groupTabs.length === 0) return null;
            return (
              <div key={group.labelKey}>
                <div className="px-3 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-fg-tertiary">{t(`settings:${group.labelKey}`)}</div>
                <div className="space-y-0.5">
                  {groupTabs.map(tab => (
                    <button
                      key={tab.id}
                      data-settings-tab-id={tab.id}
                      onClick={() => {
                        navigateTab(tab.id);
                        layout?.setKeyboardPane('l1');
                      }}
                      className={`w-full flex items-center gap-2.5 text-left px-3 py-2 rounded-lg text-sm font-medium transition-colors text-fg-primary ${
                        resolvedTab === tab.id
                          ? (l1Focused
                            ? 'bg-brand-500/25 ring-1 ring-inset ring-brand-500/40'
                            : 'bg-surface-overlay')
                          : 'hover:bg-surface-overlay/60'
                      }`}
                    >
                      <SettingsTabIcon id={tab.id} className={resolvedTab === tab.id ? 'text-fg-secondary' : 'text-fg-tertiary'} />
                      <span className="truncate">{t(`settings:${tab.labelKey}`)}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </nav>
      </aside>

      {/* Content Panel */}
      <div className="flex-1 overflow-y-auto">
      {/* Mobile: settings list (when no sub-tab selected) */}
      {isMobile && resolvedTab === null && (
        <div className="flex flex-col h-full">
          <div className="flex items-center gap-3 px-4 py-3 border-b border-border-default bg-surface-secondary">
            <button
              onClick={() => navBus.leaveSettings()}
              className="p-1.5 rounded-lg hover:bg-surface-overlay transition-colors"
              title={`${t('common:back', { defaultValue: 'Back' })} (H)`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5" /><polyline points="12 19 5 12 12 5" /></svg>
            </button>
            <h2 className="text-base font-semibold text-fg-primary">{t('title')}</h2>
          </div>
          <nav className="flex-1 overflow-y-auto py-2 px-3">
            {SETTINGS_TAB_GROUPS.map((group, gi) => {
              const groupTabs = group.tabs
                .map(id => visibleTabs.find(vt => vt.id === id))
                .filter((vt): vt is SettingsTabDef => !!vt);
              if (groupTabs.length === 0) return null;
              return (
                <div key={group.labelKey}>
                  {gi > 0 && <div className="border-t border-border-default my-2 mx-2" />}
                  <div className="px-4 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-tertiary">{t(`settings:${group.labelKey}`)}</div>
                  {groupTabs.map(tab => (
                    <button
                      key={tab.id}
                      onClick={() => navigateTab(tab.id)}
                      className="w-full flex items-center gap-3 px-4 py-3 rounded-lg text-sm text-fg-primary hover:bg-surface-overlay transition-colors"
                    >
                      <SettingsTabIcon id={tab.id} className="text-fg-tertiary" />
                      <span className="flex-1 text-left">{t(`settings:${tab.labelKey}`)}</span>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-fg-tertiary"><polyline points="9 18 15 12 9 6" /></svg>
                    </button>
                  ))}
                </div>
              );
            })}
            {onLogout && (
              <>
                <div className="border-t border-border-default my-2 mx-2" />
                <button
                  onClick={() => setConfirmLogout(true)}
                  className="w-full flex items-center gap-3 px-4 py-3 rounded-lg text-sm text-red-500 hover:bg-red-500/10 transition-colors"
                >
                  <span className="w-4 h-4 flex items-center justify-center shrink-0">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg>
                  </span>
                  <span className="flex-1 text-left">{t('common:signOut')}</span>
                </button>
              </>
            )}
          </nav>
        </div>
      )}
      {/* Mobile: sub-page header with back button */}
      {isMobile && resolvedTab !== null && (
        <div className="flex items-center gap-3 px-4 py-3 border-b border-border-default bg-surface-secondary sticky top-0 z-10">
          <button
            onClick={navigateBackToList}
            className="p-1.5 rounded-lg hover:bg-surface-overlay transition-colors"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 12H5" /><polyline points="12 19 5 12 12 5" /></svg>
          </button>
          <h2 className="text-base font-semibold text-fg-primary">{t(`settings:${visibleTabs.find(tb => tb.id === resolvedTab)?.labelKey || 'title'}`)}</h2>
        </div>
      )}
      {resolvedTab !== null && <div className="p-4 md:p-8 space-y-8 max-w-4xl mx-auto w-full">
        <PageHeader tab={resolvedTab} />

        {/* ───── General: system status + appearance ───── */}
        {resolvedTab === 'appearance' && <>
        <Section title={t('systemStatus.title')}>
          {health ? (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 md:gap-4">
              <InfoCard label={t('systemStatus.status')} value={health.status === 'ok' ? t('systemStatus.healthy') : health.status} color="green" />
              <InfoCard label={t('systemStatus.version')} value={health.version} color="indigo" />
              <InfoCard label={t('systemStatus.activeAgents')} value={String(health.agents)} color="purple" />
            </div>
          ) : <div className="text-sm text-fg-tertiary">{t('common:loading')}</div>}
        </Section>

        <div className={`${CARD} divide-y divide-border-default/40`}>
          <SettingRow label={t('appearance.theme')} hint={t('appearance.themeDesc')}>
            <div className="flex flex-wrap gap-1 bg-surface-secondary/60 rounded-lg p-0.5">
              {THEME_OPTIONS.map(({ value }) => (
                <button
                  key={value}
                  onClick={() => onThemeChange?.(value)}
                  className={`px-3 py-1.5 text-[11px] rounded-md transition-colors ${
                    theme === value ? 'bg-brand-600 text-on-brand shadow-sm' : 'text-fg-secondary hover:text-fg-primary'
                  }`}
                >
                  {t(`appearance.modes.${value}`)}
                </button>
              ))}
            </div>
          </SettingRow>
          <SettingRow label={t('appearance.language')} hint={t('appearance.languageDesc')}>
            <div className="flex flex-wrap gap-1 bg-surface-secondary/60 rounded-lg p-0.5">
              {SUPPORTED_LANGUAGES.map(({ code, label }) => (
                <button
                  key={code}
                  onClick={() => {
                    void i18n.changeLanguage(code);
                    // Mirror the choice to the desktop shell: the splash, menu and
                    // OS notifications are rendered by the main process, which
                    // cannot read the renderer's i18n state.
                    void window.markusDesktop?.setUiLocale?.(code);
                    // Persist so the agent picks the matching default Markus search provider.
                    void api.settings.updateSearch({ language: code }).catch(() => {});
                  }}
                  className={`px-3 py-1.5 text-[11px] rounded-md transition-colors ${
                    i18n.language === code || (code === 'en' && !SUPPORTED_LANGUAGES.some(l => l.code === i18n.language))
                      ? 'bg-brand-600 text-on-brand shadow-sm' : 'text-fg-secondary hover:text-fg-primary'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </SettingRow>
          {isElectron() && (
            <SettingRow label={t('appearance.launchAtLogin')} hint={t('appearance.launchAtLoginDesc')}>
              <Switch
                checked={launchAtLogin}
                onChange={() => void toggleLaunchAtLogin()}
                label={t('appearance.launchAtLogin')}
                disabled={launchAtLoginBusy}
              />
            </SettingRow>
          )}
        </div>

        {/* 提示音：事件清单与音色目录见 lib/notificationSounds.ts（单一事实源）。 */}
        <NotificationSoundSettings />
        </>}

        {canManageOrgSettings && (
        <>
        {resolvedTab === 'providers' && <>
        {/* ───── Model Providers ───── */}
        {llm && (() => {
          const allProviderEntries: Array<[string, ProviderInfo]> = [];
          const seen = new Set<string>();
          const configuredEntries: Array<[string, ProviderInfo]> = [];
          const unconfiguredEntries: Array<[string, ProviderInfo]> = [];
          for (const [name, info] of Object.entries(llm.providers)) {
            if (info.configured) {
              configuredEntries.push([name, info]);
            } else if (name !== 'markus') {
              unconfiguredEntries.push([name, info]);
            }
            seen.add(name);
          }
          for (const po of providerOptions) {
            if (!seen.has(po.id) && po.id !== 'markus') {
              unconfiguredEntries.push([po.id, {
                name: po.id,
                displayName: po.label,
                model: po.defaultModel,
                configured: false,
                enabled: false,
              }]);
              seen.add(po.id);
            }
          }
          // Configured: enabled first, then disabled
          configuredEntries.sort((a, b) => (b[1].enabled ? 1 : 0) - (a[1].enabled ? 1 : 0));
          allProviderEntries.push(...configuredEntries, ...unconfiguredEntries);
          const hasConfigured = configuredEntries.length > 0;
          // Markus Cloud AI — show pinned section if not yet configured
          const markusInBackend = llm.providers['markus'];
          const markusConfigured = markusInBackend?.configured ?? false;
          return (
            <>
            {/* Markus Cloud AI — pinned at top when not configured */}
            {!markusConfigured && (
            <Section title="Markus Cloud AI">
              <div className="bg-surface-secondary border border-brand-500/30 rounded-xl overflow-hidden transition-colors hover:border-brand-500/50">
                <div className="flex items-center justify-between gap-3 px-4 py-4 md:px-5 cursor-pointer" onClick={() => { setExpandedProvider(expandedProvider === 'markus' ? null : 'markus'); setQuickSetupKey(''); setQuickSetupMsg(null); }}>
                  <div className="flex items-center gap-3 min-w-0">
                    <span className="w-2.5 h-2.5 shrink-0 rounded-full bg-brand-500 shadow-[0_0_6px_rgba(99,102,241,0.4)]" />
                    <div className="min-w-0">
                      <span className="text-sm font-medium">Markus Cloud AI</span>
                      <div className="text-xs text-fg-tertiary mt-0.5">{t('modelProviders.markusHint')}</div>
                    </div>
                  </div>
                  <svg className={`w-4 h-4 shrink-0 text-fg-tertiary transition-transform ${expandedProvider === 'markus' ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
                </div>
                {expandedProvider === 'markus' && (
                  <div className="px-4 md:px-5 pb-5 space-y-3 border-t border-border-default/50">
                    <p className="text-xs text-fg-tertiary pt-3">{t('modelProviders.markusSetupLogin')}</p>
                    <button onClick={() => navBus.navigate(PAGE.SETTINGS, { tab: 'account' })}
                      className="px-4 py-2 bg-brand-600 hover:bg-brand-500 text-on-brand text-sm rounded-lg transition-colors">
                      {t('modelProviders.goToAccount')}
                    </button>
                  </div>
                )}
              </div>
            </Section>
            )}

            <ProviderSection
              title={t('modelProviders.title')}
              defaultCollapsed={hasConfigured}
              configuredProviders={configuredEntries}
              t={t}
              onBadgeClick={(providerName) => {
                setExpandedProvider(providerName);
                setQuickSetupKey(''); setQuickSetupMsg(null);
                setTimeout(() => {
                  const el = document.querySelector(`[data-provider-id="${providerName}"]`);
                  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }, 80);
              }}
            >
              <div className="space-y-3">
                {hasConfigured && (
                  <div className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider px-1">
                    {t('modelProviders.groupConfigured', { count: configuredEntries.length })}
                  </div>
                )}
                {allProviderEntries.map(([name, info]) => {
                  // Unconfigured providers are collapsed into the one dropdown below:
                  // only the provider just picked there renders its setup card.
                  if (!info.configured && expandedProvider !== name) return null;
                  return (
                    <div key={name} data-provider-id={name}>
                      <div className={`bg-surface-secondary border rounded-xl overflow-hidden transition-colors ${info.configured ? 'border-border-default hover:border-gray-600' : 'border-border-default/50 hover:border-brand-500/30'}`}>
                <div className="flex items-center justify-between gap-3 px-4 py-4 md:px-5 cursor-pointer" onClick={() => { setExpandedProvider(expandedProvider === name ? null : name); setQuickSetupKey(''); setQuickSetupMsg(null); setAddProviderCatalogModels([]); setAddProviderForm(f => ({ ...f, name: '', model: '' })); }}>
                  <div className="flex items-center gap-3 min-w-0">
                    <span className={`w-2 h-2 shrink-0 rounded-full ${info.configured && info.enabled ? 'bg-green-400' : info.configured ? 'bg-amber-400' : 'bg-gray-600'}`} />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-medium">{info.displayName ?? name}</span>
                        {name === llm.defaultProvider && <Badge tone="brand">{t('modelProviders.badgeDefault')}</Badge>}
                        {info.configured && !info.enabled && <Badge tone="warn">{t('modelProviders.disabled')}</Badge>}
                        {info.oauthConnected && <Badge tone="ok">{t('modelProviders.badgeOAuth')}</Badge>}
                        {testResults[name]?.ok === true && <Badge tone="ok">{t('modelProviders.testOk', { ms: testResults[name].durationMs })}</Badge>}
                        {testResults[name]?.ok === false && (
                          <Badge tone="danger" title={testResults[name].error}>
                            {testResults[name].errorCode
                              ? t('modelProviders.testFailedCode', { code: testResults[name].errorCode })
                              : testResults[name].code === 'PROVIDER_DISABLED'
                                ? t('modelProviders.testDisabled')
                                : t('modelProviders.testFailed')}
                          </Badge>
                        )}
                      </div>
                      <div className="text-xs text-fg-tertiary mt-0.5">
                        {info.configured ? (
                          <>{info.models && info.models.length > 0 ? t('modelProviders.modelsAvailable', { count: info.models.length }) : ''}{name !== 'markus' && info.apiKeyPreview && <> · <code className="text-fg-secondary">{info.apiKeyPreview}</code></>}</>
                        ) : t('modelProviders.notConfigured')}
                      </div>
                      {info.probe && !info.probe.ok && (
                        <div className="text-xs text-amber-500 mt-0.5" title={info.probe.error}>
                          {t('modelProviders.probeFailed', { time: new Date(info.probe.at).toLocaleTimeString(), url: info.baseUrl ?? name })}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-4">
                    {info.configured && (
                      <button
                        onClick={e => { e.stopPropagation(); void toggleProvider(name, !info.enabled); }}
                        disabled={togglingProvider === name}
                        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${info.enabled ? 'bg-green-500' : 'bg-gray-600'} ${togglingProvider === name ? 'opacity-50' : ''}`}
                        title={info.enabled ? t('modelProviders.clickToDisable') : t('modelProviders.clickToEnable')}
                      >
                        <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${info.enabled ? 'translate-x-4' : 'translate-x-1'}`} />
                      </button>
                    )}
                    {info.configured && name !== 'markus' && (
                      <button
                        onClick={e => { e.stopPropagation(); setProviderDeleteTarget({ name, label: info.displayName ?? name }); }}
                        disabled={deletingProvider === name}
                        title={t('common:delete')}
                        aria-label={t('common:delete')}
                        className="text-fg-tertiary hover:text-red-400 transition-colors disabled:opacity-40"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3M4 7h16" /></svg>
                      </button>
                    )}
                    <span className="text-fg-tertiary text-xs">{expandedProvider === name ? '▲' : '▼'}</span>
                  </div>
                </div>

                {expandedProvider === name && (
                  <div className="px-4 md:px-5 pb-4 border-t border-border-default pt-4 space-y-4">
                    {name === 'ollama' && (
                      <div className="bg-surface-elevated/40 rounded-lg p-4 space-y-3">
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] text-fg-secondary uppercase tracking-wider shrink-0">{t('ollama.title')}</span>
                          <button onClick={() => void detectOllama()} disabled={ollamaLoading}
                            className="px-3 py-1 border border-border-default hover:bg-surface-elevated disabled:opacity-40 text-fg-tertiary text-xs rounded-md transition-colors flex items-center gap-1.5">
                            <svg className={`w-3.5 h-3.5 ${ollamaLoading ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
                            {ollamaLoading ? t('common:detecting') : t('ollama.detect')}
                          </button>
                        </div>
                        <p className="text-xs text-fg-tertiary">{t('ollama.description')}</p>
                        {ollamaDetect?.found && ollamaDetect.models && ollamaDetect.models.length > 0 && (
                          <div className="space-y-2">
                            <div className="text-xs text-green-600">{t('ollama.foundModels', { count: ollamaDetect.models.length, url: ollamaDetect.baseUrl })}</div>
                            <div className="max-h-48 overflow-y-auto space-y-1 pr-1">
                              {ollamaDetect.models.map(m => (
                                <label key={m.name} className={`flex items-center rounded-lg px-3 py-2 cursor-pointer transition-colors ${ollamaSelectedModel === m.name ? 'bg-brand-500/15 border border-brand-500/40' : 'bg-surface-elevated/30 hover:bg-surface-elevated/50'}`}>
                                  <div className="flex items-center gap-3">
                                    <input type="radio" name="ollama-model-panel" value={m.name} checked={ollamaSelectedModel === m.name}
                                      onChange={() => setOllamaSelectedModel(m.name)}
                                      className="w-4 h-4 text-brand-500 focus:ring-brand-500" />
                                    <div>
                                      <div className="text-sm text-fg-primary font-medium">{m.name}</div>
                                      <div className="text-xs text-fg-tertiary mt-0.5">
                                        {m.parameterSize && <span>{m.parameterSize}</span>}
                                        {m.family && <span className="ml-2">{m.family}</span>}
                                        {m.quantization && <span className="ml-2">{m.quantization}</span>}
                                        {m.size && <span className="ml-2">{formatBytes(m.size)}</span>}
                                      </div>
                                    </div>
                                  </div>
                                </label>
                              ))}
                            </div>
                            <button onClick={() => void applyOllama()} disabled={ollamaApplying || !ollamaSelectedModel}
                              className={`px-4 py-2 text-sm rounded-lg transition-colors disabled:opacity-40 ${info.configured
                                ? 'border border-brand-500/40 text-brand-500 hover:bg-brand-500/10'
                                : 'bg-brand-600 hover:bg-brand-500 text-on-brand'}`}>
                              {ollamaApplying ? t('common:applying') : (info.configured ? t('ollama.switchModel') : t('ollama.useModel', { model: ollamaSelectedModel }))}
                            </button>
                            {ollamaMsg && <Msg type={ollamaMsg.type} text={ollamaMsg.text} />}
                          </div>
                        )}
                        {ollamaDetect && !ollamaDetect.found && (
                          <div className="text-xs text-fg-tertiary">{ollamaDetect.error || t('ollama.notRunning')}</div>
                        )}
                      </div>
                    )}
                    {info.configured && (
                      <>
                        {/* Edit / Delete provider actions */}
                        {editingProvider === name ? (
                          <div className="bg-surface-elevated/40 rounded-lg p-4 space-y-3">
                            <div className="text-[10px] text-fg-tertiary uppercase tracking-wider">{t('modelProviders.editProvider')}</div>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              <div>
                                <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.apiKey')}</label>
                                <input type="password" value={editProviderForm.apiKey}
                                  onChange={e => setEditProviderForm({ ...editProviderForm, apiKey: e.target.value })}
                                  placeholder={t('modelProviders.apiKeyPlaceholder')}
                                  className="w-full px-3 py-1.5 text-xs bg-surface-primary border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
                              </div>
                              <div>
                                <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.baseUrl')}</label>
                                <input type="text" value={editProviderForm.baseUrl}
                                  onChange={e => setEditProviderForm({ ...editProviderForm, baseUrl: e.target.value })}
                                  placeholder={t('modelProviders.baseUrlDisplayDefault')}
                                  className="w-full px-3 py-1.5 text-xs bg-surface-primary border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              <button onClick={() => void saveEditProvider(name)} disabled={editProviderSaving}
                                className="px-3 py-1.5 text-xs bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand rounded-lg transition-colors whitespace-nowrap">
                                {editProviderSaving ? t('common:saving') : t('common:save')}
                              </button>
                              <button onClick={() => setEditingProvider(null)}
                                className="px-3 py-1.5 text-xs border border-border-default text-fg-secondary hover:bg-surface-elevated rounded-lg transition-colors whitespace-nowrap">
                                {t('common:cancel')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[10px] text-fg-tertiary uppercase tracking-wider shrink-0">{t('modelProviders.testModel')}</span>
                            <FilterableSelect
                              value={testModelFor[name] ?? ''}
                              options={getTestableModels(name)}
                              onChange={v => setTestModelFor(prev => ({ ...prev, [name]: v }))}
                              placeholder={t('modelProviders.testDefaultModel')}
                              filterPlaceholder={t('modelPicker.filterPlaceholder')}
                              emptyText={t('modelPicker.empty')}
                              customHint={t('modelPicker.useTyped')}
                              ariaLabel={t('modelProviders.testModel')}
                              className="w-full min-w-0 md:w-[260px]"
                            />
                          </div>
                          <div className="flex flex-wrap gap-2 mt-2">
                            <button onClick={e => { e.stopPropagation(); void testProvider(name); }}
                              disabled={testingProvider === name}
                              className="px-3 py-1.5 text-xs border border-green-500/30 text-green-500 hover:bg-green-500/10 rounded-lg transition-colors disabled:opacity-40 flex items-center gap-1.5 whitespace-nowrap">
                              {testingProvider === name ? (
                                <><svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" /><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" /></svg>{t('modelProviders.testing')}</>
                              ) : t('modelProviders.test')}
                            </button>
                            {/* Markus Cloud AI is managed via account sign-in — no manual
                                base URL / key editing (and its upstream must not be surfaced). */}
                            {name !== 'markus' && (
                              <button onClick={e => { e.stopPropagation(); startEditProvider(name, info); }}
                                className="px-3 py-1.5 text-xs border border-border-default text-fg-secondary hover:bg-surface-elevated rounded-lg transition-colors whitespace-nowrap">
                                {t('common:edit')}
                              </button>
                            )}
                            {name !== 'markus' && (
                              <button onClick={e => { e.stopPropagation(); setProviderDeleteTarget({ name, label: info.displayName ?? name }); }}
                                disabled={deletingProvider === name}
                                className="px-3 py-1.5 text-xs border border-red-500/30 text-red-400 hover:bg-red-500/10 rounded-lg transition-colors disabled:opacity-40 whitespace-nowrap">
                                {deletingProvider === name ? t('common:deleting') : t('common:delete')}
                              </button>
                            )}
                          </div>
                          </>
                        )}

                        {/* Test result detail */}
                        {testResults[name] && (
                          <details className={`text-xs rounded-lg border ${testResults[name].ok
                            ? 'bg-green-500/10 border-green-500/30'
                            : 'bg-red-500/10 border-red-500/30'}`}>
                            <summary className={`px-3 py-2 cursor-pointer select-none ${testResults[name].ok ? 'text-green-600' : 'text-red-500'}`}>
                              {testResults[name].ok
                                ? t('modelProviders.testSuccess', { ms: testResults[name].durationMs, reply: testResults[name].reply })
                                : providerTestErrorText(testResults[name])}
                            </summary>
                            <div className="px-3 pb-2 pt-1 space-y-1 text-[11px] text-fg-muted border-t border-current/10">
                              {name !== 'markus' && testResults[name].requestUrl && (
                                <div><span className="text-fg-secondary">{t('modelProviders.testDetail.requestUrl')}:</span> <code className="font-mono text-fg-primary">{testResults[name].requestUrl}</code></div>
                              )}
                              <div><span className="text-fg-secondary">{t('modelProviders.testDetail.model')}:</span> <code className="font-mono text-fg-primary">{testResults[name].model ?? info.model}</code></div>
                              {!!testResults[name].requestBody && (
                                <div>
                                  <span className="text-fg-secondary">{t('modelProviders.testDetail.requestBody')}:</span>
                                  <pre className="mt-0.5 p-1.5 rounded bg-surface-primary/50 font-mono overflow-x-auto whitespace-pre-wrap">{JSON.stringify(testResults[name].requestBody, null, 2)}</pre>
                                </div>
                              )}
                              {testResults[name].ok && testResults[name].reply && (
                                <div><span className="text-fg-secondary">{t('modelProviders.testDetail.response')}:</span> {testResults[name].reply}</div>
                              )}
                              {testResults[name].usage && (
                                <div><span className="text-fg-secondary">{t('modelProviders.testDetail.tokens')}:</span> {t('modelProviders.testDetail.inputTokens')} {testResults[name].usage.inputTokens ?? testResults[name].usage.prompt_tokens ?? '-'} / {t('modelProviders.testDetail.outputTokens')} {testResults[name].usage.outputTokens ?? testResults[name].usage.completion_tokens ?? '-'}</div>
                              )}
                              {testResults[name].durationMs != null && (
                                <div><span className="text-fg-secondary">{t('modelProviders.testDetail.duration')}:</span> {testResults[name].durationMs}ms</div>
                              )}
                            </div>
                          </details>
                        )}
                      </>
                    )}

                    {/* ───── Markus Cloud AI — Connected status ───── */}
                    {name === 'markus' && info.configured && (
                      <div className="bg-green-500/5 border border-green-500/20 rounded-lg p-4">
                        <div className="flex items-center gap-2">
                          <span className="w-2 h-2 rounded-full bg-green-400 shadow-[0_0_4px_rgba(74,222,128,0.4)]" />
                          <span className="text-sm font-medium text-green-400">{t('modelProviders.markusConnected')}</span>
                        </div>
                        <p className="text-xs text-fg-tertiary mt-2">{t('modelProviders.markusConnectedHint')}</p>
                      </div>
                    )}

                    {/* Available Models (collapsed by default when the list is long) */}
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <div className="text-[10px] text-fg-tertiary uppercase tracking-wider">{t('modelProviders.availableModels')}</div>
                        <div className="flex items-center gap-3">
                          {info.configured && (
                            <button onClick={() => void fetchAvailableModels(name)} disabled={fetchingModels === name}
                              className="text-[10px] text-brand-500 hover:text-brand-400 transition-colors disabled:opacity-40">
                              {fetchingModels === name ? t('modelProviders.fetchingModels') : t('modelProviders.fetchModels')}
                            </button>
                          )}
                          {info.configured && name !== 'markus' && addingModelProvider !== name && (
                            <button onClick={() => { setAddingModelProvider(name); setAddModelForm({ id: '', name: '', contextWindow: 128000, maxOutputTokens: 16384, costInput: 1, costOutput: 5, reasoning: false, vision: false }); }}
                              className="text-[10px] text-brand-500 hover:text-brand-400 transition-colors">
                              {t('modelProviders.addModel')}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Add model form */}
                      {addingModelProvider === name && (
                        <div className="bg-surface-elevated/40 rounded-lg p-3 mb-2 space-y-2">
                          <AddModelWithCatalog
                            providerName={name}
                            addModelForm={addModelForm}
                            setAddModelForm={setAddModelForm}
                            addModelSaving={addModelSaving}
                            onAdd={() => void addCustomModel(name)}
                            onCancel={() => setAddingModelProvider(null)}
                            t={t}
                          />
                        </div>
                      )}

                      {name === 'markus' && info.configured && (!info.models || info.models.length === 0) && (
                        providerCatalogLoading === name ? (
                          <div className="flex items-center gap-2 mt-1 text-xs text-fg-tertiary">
                            <div className="w-3 h-3 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" />
                            {t('modelProviders.loadingHubCatalog')}
                          </div>
                        ) : (
                          <div className="mt-1 text-xs text-amber-400/90">
                            {markusCatalogError
                              ? t('modelProviders.hubCatalogError', { error: markusCatalogError })
                              : t('modelProviders.hubCatalogEmpty')}
                          </div>
                        )
                      )}

                      {(() => {
                        // Only a real listing counts as "available models": the
                        // builtin bootstrap seed is a hardcoded guess.
                        const availableModels = (info.models ?? []).filter(m => m.source !== 'builtin');
                        if (availableModels.length === 0) {
                          return info.configured ? (
                            <div className="text-xs text-fg-tertiary px-1">{t('modelProviders.noModelsYet')}</div>
                          ) : null;
                        }
                        return (
                          <CollapsibleAvailableModels
                            models={availableModels}
                            providerName={name}
                            activeModelId={info.model}
                            t={t}
                            onDeleteCustom={(modelId) => void deleteCustomModel(name, modelId)}
                          />
                        );
                      })()}

                      {info.configured && providerCatalogLoading === name && (
                        <div className="flex items-center gap-2 mt-2 text-xs text-fg-tertiary">
                          <div className="w-3 h-3 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" />
                          {t('modelProviders.loadingCatalog')}
                        </div>
                      )}
                      {info.configured && providerCatalogModels[name] && providerCatalogModels[name].length > 0 && (() => {
                        const existingIds = new Set(info.models?.map(m => m.id) ?? []);
                        const extraModels = providerCatalogModels[name].filter(cm => !existingIds.has(String(cm.id ?? '')));
                        if (extraModels.length === 0) return null;
                        return (
                          <ExpandableCatalogModels
                            models={extraModels}
                            providerName={name}
                            t={t}
                            onAdd={(modelId) => {
                              const m = extraModels.find(x => String(x.id ?? '') === modelId);
                              if (m) {
                                setAddingModelProvider(name);
                                setAddModelForm({
                                  id: String(m.id ?? ''),
                                  name: String(m.id ?? ''),
                                  contextWindow: (m as any).maxInputTokens ?? 128000,
                                  maxOutputTokens: (m as any).maxOutputTokens ?? 16384,
                                  costInput: (m as any).inputCostPer1MTokens ?? 1,
                                  costOutput: (m as any).outputCostPer1MTokens ?? 5,
                                  reasoning: (m as any).capabilities?.reasoning ?? false,
                                  vision: (m as any).capabilities?.vision ?? false,
                                });
                              }
                            }}
                          />
                        );
                      })()}
                    </div>

                    {!info.configured && (
                      <div className="space-y-3">
                        <div className="text-xs text-fg-secondary">{t('modelProviders.quickSetupHint')}</div>
                        {name === 'markus' && (
                          <div className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-brand-600/8 border border-brand-500/15 text-xs text-fg-secondary">
                            <svg className="w-4 h-4 shrink-0 text-brand-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                            <span>{t('modelProviders.markusKeyHint')}{' '}
                              <a href={`${hubApi.getUrl()}/settings`} target="_blank" rel="noopener noreferrer" className="text-brand-500 hover:text-brand-400 underline underline-offset-2">{t('modelProviders.markusKeyLink')}</a>
                            </span>
                          </div>
                        )}
                        <div>
                          <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.apiKey')}</label>
                          <input
                            type="password"
                            value={expandedProvider === name ? quickSetupKey : ''}
                            onChange={e => setQuickSetupKey(e.target.value)}
                            placeholder={t('modelProviders.quickSetupPlaceholder')}
                            className="w-full px-3 py-2 text-sm bg-surface-elevated border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none"
                            onBlur={() => {
                              if (quickSetupKey.trim().length >= 8 && expandedProvider === name) {
                                void loadCatalogForNewProvider(name, quickSetupKey.trim());
                              }
                            }}
                            onKeyDown={e => {
                              if (e.key === 'Enter' && quickSetupKey.trim().length >= 8) {
                                void loadCatalogForNewProvider(name, quickSetupKey.trim());
                              }
                            }}
                          />
                          {addProviderValidating && expandedProvider === name && (
                            <div className="flex items-center gap-2 mt-1.5 text-xs text-fg-tertiary">
                              <div className="w-3 h-3 border-2 border-brand-500 border-t-transparent rounded-full animate-spin" />
                              {t('modelProviders.validatingKey')}
                            </div>
                          )}
                        </div>

                        {/* Model selection after key validation */}
                        {expandedProvider === name && addProviderCatalogError && (
                          <ReadErrorNotice
                            variant="inline"
                            subject={t('settings:modelCatalog.subject')}
                            error={addProviderCatalogError}
                            notEquals={t('settings:modelCatalog.noModels')}
                            hint={t('settings:modelCatalog.retryHint')}
                          />
                        )}
                        {expandedProvider === name && addProviderCatalogModels.length > 0 && (
                          <div>
                            <label className="text-[10px] text-fg-tertiary uppercase block mb-2">{t('modelProviders.selectModel')}</label>
                            <ModelPicker
                              provider={name}
                              models={addProviderCatalogModels}
                              selectedModel={addProviderForm.model}
                              showTiers
                              onSelect={(modelId) => {
                                const m = addProviderCatalogModels.find(x => x.id === modelId);
                                setAddProviderForm(f => ({
                                  ...f,
                                  name,
                                  model: modelId,
                                  apiKey: quickSetupKey.trim(),
                                  baseUrl: providerOptions.find(p => p.id === name)?.baseUrl ?? '',
                                  contextWindow: m?.maxInputTokens ?? f.contextWindow,
                                  maxOutputTokens: m?.maxOutputTokens ?? f.maxOutputTokens,
                                  costInput: m?.inputCostPer1MTokens ?? f.costInput,
                                  costOutput: m?.outputCostPer1MTokens ?? f.costOutput,
                                }));
                              }}
                              compact
                              maxVisible={8}
                            />
                          </div>
                        )}

                        {/* Configure button */}
                        {expandedProvider === name && quickSetupKey.trim() && (
                          <button
                            onClick={() => {
                              if (addProviderForm.model && addProviderForm.name === name) {
                                void addProvider();
                              } else {
                                void quickSetupProvider(name, info);
                              }
                            }}
                            disabled={quickSetupSaving || addProviderSaving}
                            className={BTN_PRIMARY}
                          >
                            {(quickSetupSaving || addProviderSaving) ? t('modelProviders.quickSetupSaving') : t('modelProviders.quickSetupSubmit')}
                          </button>
                        )}
                        {quickSetupMsg && expandedProvider === name && <Msg type={quickSetupMsg.type} text={quickSetupMsg.text} />}
                      </div>
                    )}
                  </div>
                )}
                      </div>
                    </div>
                  );
                })}
                {unconfiguredEntries.length > 0 && (() => {
                  const picked = expandedProvider && unconfiguredEntries.some(([n]) => n === expandedProvider)
                    ? expandedProvider
                    : '';
                  return (
                    <div className="pt-3">
                      <label className="text-[10px] font-semibold text-fg-tertiary uppercase tracking-wider px-1 block mb-1.5">
                        {t('modelProviders.groupUnconfigured')} ({unconfiguredEntries.length})
                      </label>
                      <select
                        aria-label={t('modelProviders.selectProvider')}
                        value={picked}
                        onChange={e => {
                          const name = e.target.value;
                          setExpandedProvider(name || null);
                          setQuickSetupKey('');
                          setQuickSetupMsg(null);
                          setAddProviderCatalogModels([]);
                          setAddProviderForm(f => ({ ...f, name: '', model: '' }));
                          if (name) {
                            setTimeout(() => {
                              const el = document.querySelector(`[data-provider-id="${name}"]`);
                              el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            }, 80);
                          }
                        }}
                        className="w-full px-3 py-2 text-xs bg-surface-secondary border border-border-default rounded-xl text-fg-primary focus:border-brand-500 outline-none"
                      >
                        <option value="">{t('modelProviders.selectProvider')}</option>
                        {unconfiguredEntries.map(([name, info]) => (
                          <option key={name} value={name}>{info.displayName ?? name}</option>
                        ))}
                      </select>
                    </div>
                  );
                })()}
              </div>

              {/* Custom Provider (OpenAI-compatible) */}
          {!showAddProvider ? (
            <button onClick={() => setShowAddProvider(true)}
              className="w-full mt-3 px-4 py-2.5 border border-dashed border-border-default hover:border-brand-500/50 hover:bg-brand-500/5 rounded-xl text-xs text-fg-tertiary hover:text-brand-500 transition-colors">
              + {t('modelProviders.customProvider')}
            </button>
          ) : (
            <div className="mt-3 bg-surface-secondary border border-brand-500/30 rounded-xl p-4 space-y-3">
              <div className="text-xs font-medium text-fg-primary">{t('modelProviders.customProvider')}</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.providerName')}</label>
                  <input type="text" value={addProviderForm.name === '__custom__' ? '' : addProviderForm.name}
                    onChange={e => setAddProviderForm(f => ({ ...f, name: e.target.value || '__custom__' }))}
                    placeholder="my-provider"
                    className="w-full px-3 py-2 text-sm bg-surface-elevated border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
                </div>
                <div>
                  <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.baseUrl')}</label>
                  <input type="text" value={addProviderForm.baseUrl}
                    onChange={e => setAddProviderForm({ ...addProviderForm, baseUrl: e.target.value })}
                    placeholder="https://api.example.com/v1"
                    className="w-full px-3 py-2 text-sm bg-surface-elevated border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.apiKey')}</label>
                  <input type="password" value={addProviderForm.apiKey}
                    onChange={e => setAddProviderForm({ ...addProviderForm, apiKey: e.target.value })}
                    placeholder={t('modelProviders.placeholderApiKeySk')}
                    className="w-full px-3 py-2 text-sm bg-surface-elevated border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
                </div>
                <div>
                  <label className="text-[10px] text-fg-tertiary uppercase block mb-1">{t('modelProviders.defaultModel')}</label>
                  <input type="text" value={addProviderForm.model}
                    onChange={e => setAddProviderForm({ ...addProviderForm, model: e.target.value })}
                    placeholder="gpt-4o"
                    className="w-full px-3 py-2 text-sm bg-surface-elevated border border-border-default rounded-lg text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button onClick={() => void addProvider()} disabled={addProviderSaving || !addProviderForm.name || addProviderForm.name === '__custom__' || !addProviderForm.model}
                  className="px-4 py-2 text-sm bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand rounded-lg transition-colors whitespace-nowrap">
                  {addProviderSaving ? t('modelProviders.adding') : t('modelProviders.addProviderSubmit')}
                </button>
                <button onClick={() => { setShowAddProvider(false); setAddProviderMsg(null); setAddProviderCatalogModels([]); setAddProviderForm({ name: '', apiKey: '', baseUrl: '', model: '', contextWindow: 128000, maxOutputTokens: 16384, costInput: 1, costOutput: 5 }); }}
                  className="px-4 py-2 text-sm border border-border-default text-fg-secondary hover:bg-surface-elevated rounded-lg transition-colors whitespace-nowrap">
                  {t('common:cancel')}
                </button>
              </div>
              {addProviderMsg && <Msg type={addProviderMsg.type} text={addProviderMsg.text} />}
            </div>
              )}
            </ProviderSection>
            </>
          );
        })()}

        {/* ───── Auto-detect & Import ───── */}
        <CollapsibleSection title={t('autoDetect.title')} defaultOpen={false}>
          <div className={`${CARD} p-5 space-y-5`}>
            <div className="text-sm text-fg-secondary">{t('autoDetect.description')}</div>

            {/* — Environment Variables — */}
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <h4 className="text-xs font-semibold text-fg-secondary uppercase tracking-wider">{t('envConfig.title')}</h4>
                <button onClick={() => void detectEnvModels()} disabled={envLoading}
                  className="px-3 py-1 border border-border-default hover:bg-surface-elevated disabled:opacity-40 text-fg-tertiary text-xs rounded-md transition-colors flex items-center gap-1.5">
                  <svg className={`w-3.5 h-3.5 ${envLoading ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                  {envLoading ? t('common:detecting') : t('envConfig.refreshEnv')}
                </button>
              </div>
              {envModels && envModels.detected.length > 0 && (
                <div className="space-y-2">
                  {envModels.detected.map(d => (
                    <label key={d.provider} className="flex items-center justify-between gap-3 bg-surface-elevated/30 rounded-lg px-4 py-3 cursor-pointer hover:bg-surface-elevated/50 transition-colors">
                      <div className="flex min-w-0 items-center gap-3">
                        <input type="checkbox" checked={envSelected[d.provider] ?? false}
                          onChange={e => setEnvSelected({ ...envSelected, [d.provider]: e.target.checked })}
                          className="w-4 h-4 rounded bg-surface-overlay border-gray-600 text-brand-500 focus:ring-brand-500" />
                        <div>
                          <div className="text-sm text-fg-primary font-medium">{d.displayName}</div>
                          <div className="text-xs text-fg-tertiary mt-0.5">
                            {t('envConfig.keyLabel')} <code className="text-fg-secondary">{d.apiKeyPreview}</code>
                            {' / '}{t('envConfig.modelLabel')} <code className="text-fg-secondary">{d.model}</code>
                            {d.baseUrl && <>{' / '}{t('envConfig.urlLabel')} <code className="text-fg-secondary">{d.baseUrl}</code></>}
                          </div>
                        </div>
                      </div>
                      <div className="shrink-0 text-right text-xs text-fg-tertiary">
                        {Object.keys(d.envVars).map(k => <div key={k}><code>{k}</code></div>)}
                      </div>
                    </label>
                  ))}
                  {envModels.timeoutMs && (
                    <div className="text-xs text-fg-tertiary">{t('envConfig.llmTimeout', { ms: envModels.timeoutMs })}</div>
                  )}
                  <button onClick={() => void applyEnvModels()} disabled={envApplying || Object.values(envSelected).filter(Boolean).length === 0}
                    className="px-4 py-2 bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand text-sm rounded-lg transition-colors">
                    {envApplying ? t('common:applying') : t('envConfig.applyToConfig', { count: Object.values(envSelected).filter(Boolean).length })}
                  </button>
                </div>
              )}
              {envMsg && <Msg type={envMsg.type} text={envMsg.text} />}
            </div>

          </div>
        </CollapsibleSection>

        {/* ───── OAuth Authentication ───── */}
        <CollapsibleSection title={t('oauthAuth.title')} defaultOpen={false}>
          <div className={`${CARD} p-5 space-y-4`}>
            <p className="text-xs text-fg-tertiary">
              {t('oauthAuth.description')}
            </p>

            {/* OAuth provider login buttons */}
            <div className="flex flex-wrap gap-2">
              {oauthProviders.map(p => (
                <div key={p.name} className="flex">
                  <button
                    onClick={() => startOAuthLogin(p.name)}
                    disabled={!!oauthLoading}
                    className="px-3 py-2 text-xs bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand rounded-l-lg transition-colors"
                  >
                    {oauthLoading === p.name ? t('oauthAuth.connecting') : t('oauthAuth.signInWith', { name: p.displayName })}
                  </button>
                  <button
                    onClick={() => startDeviceCodeLogin(p.name)}
                    disabled={!!oauthLoading}
                    title={t('oauthAuth.deviceTitle')}
                    className="px-2.5 py-2 text-xs bg-surface-secondary text-fg-secondary border border-border-default border-l-0 rounded-r-lg hover:bg-surface-elevated disabled:opacity-40 transition-colors"
                  >
                    {t('oauthAuth.device')}
                  </button>
                </div>
              ))}
              {oauthProviders.length === 0 && (
                <span className="text-xs text-fg-tertiary">{t('oauthAuth.noProviders')}</span>
              )}
            </div>

            {/* Device Code display */}
            {deviceCode && (
              <div className="p-4 rounded-lg bg-surface-secondary border border-border-default space-y-2">
                <p className="text-xs text-fg-primary font-medium">{t('oauthAuth.deviceCodeTitle')}</p>
                <p className="text-xs text-fg-tertiary">
                  {t('oauthAuth.deviceInstructions')}
                </p>
                <div className="flex items-center gap-3">
                  <a href={deviceCode.verificationUri} target="_blank" rel="noopener noreferrer" className="text-xs text-brand-500 underline hover:text-brand-400">
                    {deviceCode.verificationUri}
                  </a>
                  <code className="px-2.5 py-1 text-sm font-mono font-bold bg-surface-elevated border border-border-default rounded-lg text-fg-primary select-all">
                    {deviceCode.userCode}
                  </code>
                </div>
                <p className="text-[10px] text-fg-muted">{t('oauthAuth.deviceWaiting')}</p>
              </div>
            )}

            {/* Manual callback URL input for headless/remote scenarios */}
            {pendingOAuthProvider && !deviceCode && (
              <div className="p-4 rounded-lg bg-surface-secondary border border-border-default space-y-2">
                <p className="text-xs text-fg-tertiary">
                  {t('oauthAuth.manualCallbackHint')}
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={manualCallbackUrl}
                    onChange={e => setManualCallbackUrl(e.target.value)}
                    placeholder={t('oauthAuth.manualPlaceholder')}
                    className="flex-1 px-3 py-2 text-xs bg-surface-elevated border border-border-default rounded-lg text-fg-primary placeholder:text-fg-muted/50 focus:border-brand-500 outline-none"
                  />
                  <button
                    onClick={handleManualCallback}
                    disabled={!manualCallbackUrl.trim() || oauthLoading === 'manual'}
                    className="px-3 py-2 text-xs bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand rounded-lg transition-colors"
                  >
                    {t('oauthAuth.submit')}
                  </button>
                </div>
              </div>
            )}

            {/* Status message */}
            {oauthMsg && <Msg type={oauthMsg.type} text={oauthMsg.text} />}

            {/* Connected profiles */}
            {authProfiles.filter(p => p.hasOAuth).length > 0 && (
              <div className="space-y-2 border-t border-border-default pt-4">
                <span className="text-xs font-medium text-fg-secondary">{t('oauthAuth.connectedAccounts')}</span>
                {authProfiles.filter(p => p.hasOAuth).map(profile => (
                  <div key={profile.id} className={`flex items-center justify-between gap-3 px-4 py-3 rounded-lg border ${
                    profile.oauthExpired ? 'bg-amber-500/5 border-amber-500/20' : 'bg-surface-secondary border-border-default'
                  }`}>
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className={`w-2 h-2 rounded-full ${profile.oauthExpired ? 'bg-amber-400' : 'bg-green-400'}`} />
                      <span className="text-xs text-fg-primary font-medium">{profile.label ?? profile.provider}</span>
                      {profile.accountId && <span className="text-[10px] text-fg-muted">({profile.accountId.slice(0, 12)}...)</span>}
                      {profile.oauthExpired && <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-600 font-medium">{t('oauthAuth.expired')}</span>}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {profile.oauthExpired && (
                        <button
                          onClick={() => startOAuthLogin(profile.provider)}
                          disabled={!!oauthLoading}
                          className="text-[10px] px-2 py-1 rounded-md text-brand-500 hover:text-brand-400 hover:bg-brand-500/10 transition-colors"
                        >
                          {t('oauthAuth.reconnect')}
                        </button>
                      )}
                      <button
                        onClick={() => deleteAuthProfile(profile.id)}
                        className="text-[10px] px-2 py-1 rounded-md text-red-400 hover:text-red-300 hover:bg-red-500/10 transition-colors"
                      >
                        {t('oauthAuth.disconnect')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CollapsibleSection>

        {/* ───── Default Provider ───── */}
        <Section title={t('defaultProvider.title')}>
          <div className={`${CARD} p-5 space-y-4`}>
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="text-sm font-medium">{t('defaultProvider.primaryProvider')}</div>
                <div className="text-xs text-fg-tertiary mt-0.5">{t('defaultProvider.primaryProviderDesc')}</div>
              </div>
              <div className="flex items-center gap-3 min-w-0">
                {llm ? (
                  <select value={selectedProvider} onChange={e => { setSelectedProvider(e.target.value); setSaveMsg(null); }}
                    className="px-3 py-1.5 bg-surface-elevated border border-border-default rounded-lg text-sm w-full min-w-0 md:w-48 focus:border-brand-500 outline-none">
                    {enabledProviders.length > 0 ? enabledProviders.map(p => <option key={p} value={p}>{llm.providers[p]?.displayName ?? p}</option>) : <option value="">{t('defaultProvider.noProviders')}</option>}
                  </select>
                ) : <div className="text-xs text-fg-tertiary">{t('common:loading')}</div>}
                {selectedProvider !== llm?.defaultProvider && (
                  <button onClick={() => void saveLLM()} disabled={saving}
                    className="px-3 py-1.5 text-xs bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand rounded-lg transition-colors shrink-0 whitespace-nowrap">
                    {saving ? t('common:saving') : t('common:save')}
                  </button>
                )}
              </div>
            </div>
            {saveMsg && <Msg type={saveMsg.type} text={saveMsg.text} />}

            <div className="flex flex-col gap-3 border-t border-border-default pt-4 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="text-sm font-medium text-fg-primary">{t('defaultProvider.autoFallback')}</div>
                <div className="text-xs text-fg-tertiary mt-0.5">{t('defaultProvider.autoFallbackDesc')}</div>
              </div>
              <button
                onClick={async () => {
                  const newVal = !(llm?.autoFallback ?? false);
                  try {
                    const res = await fetch('/api/settings/llm', {
                      method: 'POST', headers: authHeaders(),
                      body: JSON.stringify({ autoFallback: newVal }),
                    });
                    if (res.ok) {
                      const data = await res.json() as LLMSettings;
                      setLlm(data);
                    }
                  } catch { /* ignore */ }
                }}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${(llm?.autoFallback ?? false) ? 'bg-green-500' : 'bg-gray-600'}`}
              >
                <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${(llm?.autoFallback ?? false) ? 'translate-x-4' : 'translate-x-1'}`} />
              </button>
            </div>
          </div>
        </Section>

        {/* ───── Model Routing ───── */}
        <Section title={t('modelRouting.title')}>
          <ModelRoutingSection
            // Remount when the default provider changes so the "Default Model"
            // picker re-fetches and reflects the model the backend synced to the
            // new provider (switching provider retargets routingDefaultModel).
            key={llm?.defaultProvider ?? 'no-default'}
            configuredProviders={
              Object.entries(llm?.providers ?? {})
                .filter(([, p]) => p.configured && p.enabled)
                .map(([name, p]) => ({
                  name,
                  displayName: p.displayName,
                  model: p.model,
                  models: p.models?.map(m => ({ id: m.id, name: m.name })),
                }))
            }
            onSave={async (data) => {
              const res = await fetch('/api/settings/llm', {
                method: 'POST',
                headers: authHeaders(),
                body: JSON.stringify(data),
              });
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
            }}
          />
        </Section>

        {/* ───── Per-agent default model ───── */}
        <Section title={t('perAgentModel.section', { defaultValue: 'Agent Default Models' })}>
          <PerAgentModelSection
            configuredProviders={(() => {
              try {
                return Object.entries(llm?.providers ?? {})
                  .filter(([, p]) => p.configured && p.enabled)
                  .map(([name, p]) => ({
                    name,
                    displayName: p.displayName,
                    model: p.model,
                    models: p.models?.map(m => ({ id: m.id, name: m.name })),
                  }));
              } catch {
                return [];
              }
            })()}
          />
        </Section>

        </>}

        {resolvedTab === 'network' && <>
        {/* ───── Access scope (bind host) ───── */}



        {/* ───── Network / Proxy ───── */}
        <Section title={t('networkProxy.title')} description={t('networkProxy.description')}>
          <div className={`${CARD} divide-y divide-border-default/40`}>

            {/* ① Row: description + toggle */}
            <SettingRow label={t('networkProxy.enabledLabel')}>
              <button
                onClick={async () => {
                  const newVal = !proxyEnabled;
                  setProxyEnabled(newVal);
                  try {
                    await fetch('/api/settings/network', {
                      method: 'POST', headers: authHeaders(),
                      body: JSON.stringify({ proxyEnabled: newVal }),
                    });
                    loadNetworkSettings();
                  } catch { setProxyEnabled(!newVal); }
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${proxyEnabled ? 'bg-green-500' : 'bg-fg-muted/30'}`}
              >
                <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${proxyEnabled ? 'translate-x-[22px]' : 'translate-x-1'}`} />
              </button>
            </SettingRow>

            {/* ② 代理地址 — one fact, one row.
                This was two rows: 「当前生效」 (the resolved value) and 「代理地址」 (the
                input that produces it). The same fact stated twice, with the input one
                row away from the status it creates — answering "is it on, and is it the
                URL I typed?" meant crossing the card twice. State is now a footnote
                under the input, and the test action sits beside the address it actually
                tests instead of inside the unrelated bypass list. */}
            <SettingRow
              label={t('networkProxy.addressLabel')}
              hint={
                <div className="space-y-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${proxyEnabled && proxyEffective?.proxy ? 'bg-emerald-500' : 'bg-fg-muted'}`} />
                    <span>
                      {!proxyEnabled ? t('networkProxy.disabled')
                        : proxyEffective?.proxy ? t('networkProxy.active')
                        : t('networkProxy.noProxy')}
                    </span>
                    {proxyEnabled && proxyEffective && proxyEffective.source !== 'none' && proxyEffective.source !== 'disabled' && (
                      <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                        proxyEffective.source === 'env'
                          ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                          : 'bg-brand-500/10 text-brand-600 dark:text-brand-400'
                      }`}>
                        {proxyEffective.source === 'config' ? t('networkProxy.sourceConfig')
                          : proxyEffective.source === 'env' ? t('networkProxy.sourceEnv')
                          : t('networkProxy.sourceSystem')}
                      </span>
                    )}
                    <button
                      onClick={() => loadNetworkSettings()}
                      className="inline-flex items-center gap-1 text-[11px] text-fg-tertiary transition-colors hover:text-fg-secondary"
                      title={t('networkProxy.refresh')}
                    >
                      <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                      {t('networkProxy.refresh')}
                    </button>
                  </span>
                  {egressTest && (
                    <div className={egressTest.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}>
                      {egressTest.text}
                    </div>
                  )}
                  {proxyMsg && (
                    <div className={proxyMsg.type === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}>
                      {proxyMsg.text}
                    </div>
                  )}
                </div>
              }
            >
              <div className={`flex w-full flex-wrap items-center gap-2 transition-opacity sm:w-auto ${!proxyEnabled ? 'pointer-events-none opacity-40' : ''}`}>
                <input
                  type="text"
                  value={proxyUrl}
                  onChange={e => setProxyUrl(e.target.value)}
                  placeholder={t('networkProxy.placeholder')}
                  className="w-full min-w-0 px-3 py-1.5 text-[13px] bg-surface-secondary/70 border border-border-default rounded-lg text-fg-primary placeholder:text-fg-muted/40 focus:border-brand-500 focus:bg-transparent outline-none transition-colors sm:w-[250px]"
                />
                <button
                  onClick={async () => {
                    setProxySaving(true); setProxyMsg(null);
                    try {
                      const res = await fetch('/api/settings/network', {
                        method: 'POST', headers: authHeaders(),
                        body: JSON.stringify({ proxy: proxyUrl.trim() }),
                      });
                      if (res.ok) {
                        setProxyMsg({ type: 'ok', text: t('networkProxy.saved') });
                        loadNetworkSettings();
                      } else {
                        const d = await res.json() as { error?: string };
                        setProxyMsg({ type: 'err', text: d.error ?? t('networkProxy.saveFailed') });
                      }
                    } catch { setProxyMsg({ type: 'err', text: t('networkProxy.networkError') }); }
                    finally { setProxySaving(false); }
                  }}
                  disabled={proxySaving}
                  className={`${BTN_PRIMARY} min-w-[72px] shrink-0`}
                >
                  {proxySaving ? t('networkProxy.saving') : t('networkProxy.save')}
                </button>
                <button
                  onClick={() => {
                    setEgressTesting(true); setEgressTest(null);
                    fetch('/api/settings/network/test', { method: 'POST', headers: authHeaders(), body: JSON.stringify({}) })
                      .then(async res => {
                        const d = await res.json() as {
                          ok?: boolean; exitIp?: string | null; latencyMs?: number; proxied?: boolean;
                          failure?: { code?: string | null; detail?: string | null } | null;
                        };
                        if (!res.ok) throw new Error(`HTTP ${res.status}`);
                        if (d.ok) {
                          setEgressTest({
                            ok: true,
                            text: t('networkProxy.testResult', { ip: d.exitIp ?? '—', ms: d.latencyMs ?? 0, route: d.proxied ? t('networkProxy.viaProxy') : t('networkProxy.direct') }),
                          });
                        } else {
                          // The server already classified the failure into a code; render
                          // the remedy it names. Never echo the raw exception here —
                          // `TypeError: fetch failed` told the user nothing.
                          const m = proxyFailureMessage(d.failure);
                          setEgressTest({ ok: false, text: t(m.key, m.params) });
                        }
                      })
                      // Reaching this catch means the settings API itself was unreachable
                      // — a different failure from "the proxy is down", so it says so.
                      .catch(err => setEgressTest({ ok: false, text: t('networkProxy.failClient', { detail: err instanceof Error ? err.message : String(err) }) }))
                      .finally(() => setEgressTesting(false));
                  }}
                  disabled={egressTesting}
                  className={`${BTN_SECONDARY} shrink-0`}
                  title={t('networkProxy.testHint')}
                >
                  {egressTesting ? (
                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
                    </svg>
                  )}
                  {egressTesting ? t('networkProxy.testing') : t('networkProxy.test')}
                </button>
              </div>
            </SettingRow>

            {/* ③ 不走代理的地址 — a pure list now. The test action moved up to the
                address row: it verifies that address, so it belongs beside it, and the
                bypass list has nothing to do with whether the chain works. */}
            <div className="px-5 py-3.5">
            <ProxyBypassSection
              noProxyList={noProxyList}
              setNoProxyList={setNoProxyList}
              noProxyEntry={noProxyEntry}
              setNoProxyEntry={setNoProxyEntry}
              authHeaders={authHeaders}
              loadNetworkSettings={loadNetworkSettings}
              t={t}
            />
            </div>

          </div>
        </Section>
        {/* 远程访问的详细设置只在选中它时出现：以前它是一张常驻卡片，
            选「仅本机」的人也照样被塞一整块隐道向导。 */}
        {/* ───── Access scope ─────
            一道单选题：先选「谁能访问」，再显示该方式需要的设置。
            以前「仅本机/局域网」是一张卡、「远程访问」是另一张常驻卡 ——
            三者互斥、平级，却分住两地，选「仅本机」的人也照样被塞一整块隐道向导。
            排在网络代理之后：先确保自己能出去，再决定别人怎么进来。 */}
        <Section title={t('accessScope.title')} description={t('accessScope.description')}>
          <div className={`${CARD} divide-y divide-border-default/40`}>
            <SettingRow
              label={t('accessScope.scopeLabel')}
              hint={
                <>
                  <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle ${accessMode !== 'local' ? 'bg-emerald-500' : 'bg-fg-muted'}`} />
                  {t('accessScope.current', { host: bindHostEffective })}
                  {' · '}
                  <span className={accessMode === 'lan' ? 'text-emerald-600 dark:text-emerald-400' : undefined}>
                    {accessMode === 'local' ? t('accessScope.localOnlyHint')
                      : accessMode === 'lan' ? t('accessScope.lanHint')
                      : t('accessScope.remoteHint')}
                  </span>
                  {bindHostFromEnv && <span className="text-amber-500"> · ⚠ {t('accessScope.envControlled')}</span>}
                </>
              }
            >
              <div className="inline-flex flex-wrap gap-1 rounded-lg bg-surface-secondary/80 p-1">
                <button
                  disabled={bindHostFromEnv || bindHostApplying || authUser?.role !== 'owner'}
                  onClick={() => void applyAccessMode('local')}
                  className={`rounded-md px-3.5 py-1.5 text-[13px] font-medium transition-all ${
                    accessMode === 'local' && !bindHostFromEnv
                      ? 'bg-brand-600 text-on-brand shadow-sm'
                      : 'text-fg-secondary hover:text-fg-primary'
                  } ${bindHostFromEnv || bindHostApplying || authUser?.role !== 'owner' ? 'cursor-not-allowed opacity-40' : ''}`}
                >{t('accessScope.localOnly')}</button>
                <button
                  disabled={bindHostFromEnv || bindHostApplying || authUser?.role !== 'owner'}
                  onClick={() => void applyAccessMode('lan')}
                  className={`rounded-md px-3.5 py-1.5 text-[13px] font-medium transition-all ${
                    accessMode === 'lan' && !bindHostFromEnv
                      ? 'bg-brand-600 text-on-brand shadow-sm'
                      : 'text-fg-secondary hover:text-fg-primary'
                  } ${bindHostFromEnv || bindHostApplying || authUser?.role !== 'owner' ? 'cursor-not-allowed opacity-40' : ''}`}
                >{t('accessScope.lan')}</button>
                {/* 远程访问不受 MARKUS_HOST 控制（隧道连的是 127.0.0.1），
                    所以它的按钮不跟 local/lan 一起置灰。 */}
                <button
                  onClick={() => chooseAccessMode('remote')}
                  className={`rounded-md px-3.5 py-1.5 text-[13px] font-medium transition-all ${
                    accessMode === 'remote'
                      ? 'bg-brand-600 text-on-brand shadow-sm'
                      : 'text-fg-secondary hover:text-fg-primary'
                  }`}
                >{t('accessScope.remote')}</button>
              </div>
            </SettingRow>

            {/* 切换即生效：不再有「保存」+「立即生效」两步。结果就在这里反馈。 */}
            {bindHostNotice && (
              <div className={`px-5 py-3 text-[11px] ${bindHostNotice.warn ? 'text-amber-500' : 'text-emerald-600 dark:text-emerald-400'}`}>
                {bindHostNotice.text}
              </div>
            )}
          </div>
        </Section>

        {accessMode === 'remote' && <RemoteAccessSection />}

        </>}

        {resolvedTab === 'execution' && <>
        <Section title={t('agentExecution.title')}>
          <div className={`${CARD} divide-y divide-border-default/40`}>
            <SettingRow label={t('agentExecution.maxToolIterations')} hint={t('agentExecution.maxToolIterationsDesc')}>
              <input
                type="number"
                min={0}
                value={agentMaxIter}
                onChange={e => {
                  const v = Number(e.target.value);
                  setAgentMaxIter(v);
                  agentAuto.schedule({ maxToolIterations: v, maxPendingTasksPerAgent: agentMaxPending, maxPendingRequirementProposals: agentMaxReqProps });
                }}
                className={`${FIELD_INPUT} w-24 text-right tabular-nums`}
              />
            </SettingRow>
            <SettingRow label={t('agentExecution.maxPendingTasksPerAgent')} hint={t('agentExecution.maxPendingTasksPerAgentDesc')}>
              <input
                type="number"
                min={1}
                value={agentMaxPending}
                onChange={e => {
                  const v = Number(e.target.value);
                  setAgentMaxPending(v);
                  agentAuto.schedule({ maxToolIterations: agentMaxIter, maxPendingTasksPerAgent: v, maxPendingRequirementProposals: agentMaxReqProps });
                }}
                className={`${FIELD_INPUT} w-24 text-right tabular-nums`}
              />
            </SettingRow>
            <SettingRow label={t('agentExecution.maxPendingRequirementProposals')} hint={t('agentExecution.maxPendingRequirementProposalsDesc')}>
              <input
                type="number"
                min={1}
                value={agentMaxReqProps}
                onChange={e => {
                  const v = Number(e.target.value);
                  setAgentMaxReqProps(v);
                  agentAuto.schedule({ maxToolIterations: agentMaxIter, maxPendingTasksPerAgent: agentMaxPending, maxPendingRequirementProposals: v });
                }}
                className={`${FIELD_INPUT} w-24 text-right tabular-nums`}
              />
            </SettingRow>
            {/* 自动保存（Owner 2026-11-27）：字段一变就提交，这里只显示结果。
                原来这一组和一个保存按钮，两组两个按钮 —— 改完上面再改下面、只点一个
                必然发生，而且没用点的那组会静默丢。 */}
            <div className="flex items-center justify-end px-5 py-3.5 min-h-[2.75rem]">
              {agentAuto.state !== 'idle' && (
                <span
                  className={`text-xs ${agentAuto.state === 'error' ? 'text-red-500' : 'text-fg-tertiary'}`}
                  data-testid="agent-autosave-state"
                >
                  {agentAuto.state === 'saving'
                    ? t('common:saving')
                    : agentAuto.state === 'saved'
                      ? t('agentExecution.saved')
                      : t('agentExecution.failedToSave')}
                </span>
              )}
            </div>
          </div>
        </Section>

        {/* ── Concurrent Processing（并发处理） ── */}
        <Section title={t('concurrent.title')} description={t('concurrent.description')}>
          <div className={`${CARD} divide-y divide-border-default/40`}>
            <SettingRow label={t('concurrent.enabled')} hint={t('concurrent.enabledDesc')}>
              <Switch
                checked={concEnabled}
                onChange={(v) => { setConcEnabled(v); concAuto.schedule({ enabled: v, maxWorkers: concMaxWorkers, conflictPolicy: concConflictPolicy }); }}
                label={t('concurrent.enabled')}
              />
            </SettingRow>
            <SettingRow label={t('concurrent.maxWorkers')} hint={t('concurrent.maxWorkersDesc')}>
              <input
                type="number"
                min={1}
                max={10}
                disabled={!concEnabled}
                value={concMaxWorkers}
                onChange={e => {
                  const v = Number(e.target.value);
                  setConcMaxWorkers(v);
                  concAuto.schedule({ enabled: concEnabled, maxWorkers: v, conflictPolicy: concConflictPolicy });
                }}
                className={`${FIELD_INPUT} w-24 text-right tabular-nums disabled:opacity-40`}
              />
            </SettingRow>
            <SettingRow label={t('concurrent.conflictPolicy')} hint={t('concurrent.conflictPolicyDesc')}>
              <select
                value={concConflictPolicy}
                disabled={!concEnabled}
                onChange={e => {
                  const v = e.target.value as 'auto' | 'report';
                  setConcConflictPolicy(v);
                  concAuto.schedule({ enabled: concEnabled, maxWorkers: concMaxWorkers, conflictPolicy: v });
                }}
                className={`${FIELD_INPUT} disabled:opacity-40`}
              >
                <option value="auto">{t('concurrent.policyAuto')}</option>
                <option value="report">{t('concurrent.policyReport')}</option>
              </select>
            </SettingRow>
            <div className="flex items-center justify-end px-5 py-3.5 min-h-[2.75rem]">
              {concAuto.state !== 'idle' && (
                <span
                  className={`text-xs ${concAuto.state === 'error' ? 'text-red-500' : 'text-fg-tertiary'}`}
                  data-testid="conc-autosave-state"
                >
                  {concAuto.state === 'saving'
                    ? t('common:saving')
                    : concAuto.state === 'saved'
                      ? t('concurrent.saved')
                      : t('concurrent.failedToSave')}
                </span>
              )}
            </div>
          </div>
        </Section>
        </>}

        {resolvedTab === 'browser' && <>
        <div className="space-y-3.5">
          {/* ── Backend selector: built-in browser vs system Chrome ── */}
          <div className={`${CARD} p-5 mb-4`}>
            <div className="text-xs font-medium text-fg-secondary uppercase tracking-wider">{t('browserAutomation.backendTitle')}</div>
            <div className="text-xs text-fg-tertiary mt-0.5 mb-3">{t('browserAutomation.backendDesc')}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                onClick={async () => {
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const d = await api.settings.updateBrowser({ mode: 'embedded' });
                    setBrowserMode(d.mode ?? 'embedded');
                    setBrowserMsg({ type: 'ok', text: t('browserAutomation.backendSwitchToEmbedded') });
                  } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className={`text-left p-4 rounded-xl border transition-colors ${browserMode === 'embedded' ? 'border-brand-500/60 bg-brand-500/10' : 'border-border-default bg-surface-primary hover:border-brand-500/40'}`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-fg-primary">{t('browserAutomation.backendEmbedded')}</span>
                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-brand-500/15 text-brand-500">{t('browserAutomation.modeRecommended')}</span>
                  </div>
                  <span className={`w-2.5 h-2.5 rounded-full ${browserMode === 'embedded' ? 'bg-brand-400' : 'bg-gray-500'}`} />
                </div>
                <div className="text-xs text-fg-tertiary mt-1">{t('browserAutomation.backendEmbeddedDesc')}</div>
              </button>
              <button
                onClick={async () => {
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const d = await api.settings.updateBrowser({ mode: 'system-chrome' });
                    setBrowserMode(d.mode ?? 'system-chrome');
                    setBrowserMsg({ type: 'ok', text: t('browserAutomation.backendSwitchToSystemChrome') });
                  } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className={`text-left p-4 rounded-xl border transition-colors ${browserMode === 'system-chrome' ? 'border-brand-500/60 bg-brand-500/10' : 'border-border-default bg-surface-primary hover:border-brand-500/40'}`}
              >
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold text-fg-primary">{t('browserAutomation.backendSystemChrome')}</div>
                  <span className={`w-2.5 h-2.5 rounded-full ${browserMode === 'system-chrome' ? 'bg-brand-400' : 'bg-gray-500'}`} />
                </div>
                <div className="text-xs text-fg-tertiary mt-1">{t('browserAutomation.backendSystemChromeDesc')}</div>
              </button>
            </div>
            </div>

          {/* ── Element selection: HOW the agent picks an element (orthogonal to the backend above) ── */}
          <div className={`${CARD} p-5 mb-4`}>
            <div className="text-xs font-medium text-fg-secondary uppercase tracking-wider">{t('browserAutomation.elementSelectionTitle')}</div>
            <div className="text-xs text-fg-tertiary mt-0.5 mb-3">{t('browserAutomation.elementSelectionDesc')}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                onClick={async () => {
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const d = await api.settings.updateBrowser({ elementSelection: 'direct' });
                    setBrowserElementSelection(d.elementSelection ?? 'direct');
                    setBrowserMsg({ type: 'ok', text: t('browserAutomation.elementSelectionSwitchToDirect') });
                  } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className={`text-left p-4 rounded-xl border transition-colors ${browserElementSelection === 'direct' ? 'border-brand-500/60 bg-brand-500/10' : 'border-border-default bg-surface-primary hover:border-brand-500/40'}`}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-fg-primary">{t('browserAutomation.elementSelectionDirect')}</span>
                    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-brand-500/15 text-brand-500">{t('browserAutomation.modeRecommended')}</span>
                  </div>
                  <span className={`w-2.5 h-2.5 rounded-full ${browserElementSelection === 'direct' ? 'bg-brand-400' : 'bg-gray-500'}`} />
                </div>
                <div className="text-xs text-fg-tertiary mt-1">{t('browserAutomation.elementSelectionDirectDesc')}</div>
              </button>
              <button
                onClick={async () => {
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const d = await api.settings.updateBrowser({ elementSelection: 'jev' });
                    setBrowserElementSelection(d.elementSelection ?? 'jev');
                    setBrowserMsg({ type: 'ok', text: t('browserAutomation.elementSelectionSwitchToJev') });
                  } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className={`text-left p-4 rounded-xl border transition-colors ${browserElementSelection === 'jev' ? 'border-brand-500/60 bg-brand-500/10' : 'border-border-default bg-surface-primary hover:border-brand-500/40'}`}
              >
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold text-fg-primary">{t('browserAutomation.elementSelectionJev')}</div>
                  <span className={`w-2.5 h-2.5 rounded-full ${browserElementSelection === 'jev' ? 'bg-brand-400' : 'bg-gray-500'}`} />
                </div>
                <div className="text-xs text-fg-tertiary mt-1">{t('browserAutomation.elementSelectionJevDesc')}</div>
              </button>
            </div>
          </div>

          {/* ── Mode status: depends on selected backend ── */}
          {browserMode === 'embedded' ? (
            <div className={`${CARD} p-5 mb-4 flex items-start gap-3`}>
              <span className="mt-0.5 w-2 h-2 rounded-full bg-green-400 shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-fg-primary">{t('browserAutomation.embeddedActiveTitle')}</div>
                <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.embeddedActiveDesc')}</div>
              </div>
              <button
                onClick={async () => {
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const r = await api.settings.testConcurrentBrowserQuick();
                    setBrowserMsg({ type: r.connected ? 'ok' : 'err', text: r.connected ? t('browserAutomation.backendVerifyOk') : t('browserAutomation.backendVerifyFail', { error: r.summary || 'backend not reachable' }) });
                  } catch (e: any) { setBrowserMsg({ type: 'err', text: t('browserAutomation.backendVerifyFail', { error: e?.message || e || 'unknown' }) }); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className="px-3 py-1.5 text-xs bg-surface-primary border border-border-default text-fg-primary rounded-lg hover:bg-surface-elevated transition-colors disabled:opacity-40 shrink-0"
              >
                {browserSaving ? t('browserAutomation.backendVerifying') : t('browserAutomation.backendVerify')}
              </button>
            </div>
          ) : (
            <div className={`rounded-xl p-4 md:p-5 mb-4 ${browserExtensionConnected ? 'bg-green-500/5 border border-green-500/20' : 'bg-surface-elevated border border-border-default'}`}>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-sm font-medium text-fg-primary">{t('browserAutomation.extensionStatus')}</span>
                  <span className="text-xs text-fg-tertiary">({t('browserAutomation.backendCurrentTag')})</span>
                </div>
                <span className={`inline-flex shrink-0 items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${browserExtensionConnected ? 'bg-green-500/20 text-green-400' : 'bg-gray-600/20 text-gray-400'}`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${browserExtensionConnected ? 'bg-green-400' : 'bg-gray-400'}`} />
                  {browserExtensionConnected ? t('browserAutomation.extensionConnected') : t('browserAutomation.extensionDisconnected')}
                </span>
              </div>
              <div className="text-xs text-fg-tertiary">{t('browserAutomation.extensionStatusDesc')}</div>

              {browserExtensionConnected ? (
                <div className="mt-3 flex items-center gap-1.5 text-xs text-green-400">
                  <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" /></svg>
                  {t('browserAutomation.extensionActiveNote')}
                </div>
              ) : (
                <>
                  <div className="mt-3 flex items-center gap-1.5 text-xs text-amber-400">
                    <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                    {t('browserAutomation.backendInstallUnmet')}
                  </div>
                  <div className="mt-4 space-y-3">
                    <div className="text-xs font-medium text-fg-secondary uppercase tracking-wider">{t('browserAutomation.extensionSetupTitle')}</div>

                    {/* Step 1: Download */}
                    <div className="flex items-start gap-3 p-3 rounded-lg bg-surface-primary/50">
                      <span className="flex items-center justify-center w-5 h-5 rounded-full bg-brand-500 text-on-brand text-[10px] font-bold shrink-0 mt-0.5">1</span>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.extensionStep1')}</div>
                        <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.extensionStep1Desc')}</div>
                        <button
                          disabled={browserSaving}
                          onClick={async () => {
                            setBrowserSaving(true); setBrowserMsg(null);
                            try {
                              await api.settings.downloadExtensionZip();
                            } catch { setBrowserMsg({ type: 'err', text: t('browserAutomation.extensionDownloadError') }); }
                            setBrowserSaving(false);
                          }}
                          className="mt-2 inline-flex max-w-full items-center gap-1.5 px-3 py-1.5 text-xs text-left break-words bg-brand-500 text-on-brand rounded-lg hover:bg-brand-600 transition-colors disabled:opacity-40"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                          {browserSaving ? t('browserAutomation.extensionStep1Downloading') : t('browserAutomation.extensionStep1Btn')}
                        </button>
                      </div>
                    </div>

                    {/* Step 2: Open extensions page */}
                    <div className="flex items-start gap-3 p-3 rounded-lg bg-surface-primary/50">
                      <span className="flex items-center justify-center w-5 h-5 rounded-full bg-brand-500 text-on-brand text-[10px] font-bold shrink-0 mt-0.5">2</span>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.extensionStep2')}</div>
                        <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.extensionStep2Desc')}</div>
                        {navigator.platform.toUpperCase().includes('WIN') ? (
                          <div className="mt-2 text-xs text-fg-secondary">
                            {t('browserAutomation.extensionStep2Desc')}:
                            <code className="ml-1.5 px-1.5 py-0.5 bg-surface-elevated rounded text-fg-primary font-mono text-[11px] select-all">chrome://extensions</code>
                          </div>
                        ) : (
                          <button
                            onClick={async () => {
                              setBrowserSaving(true); setBrowserMsg(null);
                              try {
                                await api.settings.openExtensionsPage();
                              } catch { setBrowserMsg({ type: 'err', text: t('browserAutomation.extensionOpenError') }); }
                              setBrowserSaving(false);
                            }}
                            className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-surface-primary border border-border-default text-fg-primary rounded-lg hover:bg-surface-elevated transition-colors disabled:opacity-40"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" /></svg>
                            {t('browserAutomation.extensionStep2Btn')}
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Step 3: Load unpacked */}
                    <div className="flex items-start gap-3 p-3 rounded-lg bg-surface-primary/50">
                      <span className="flex items-center justify-center w-5 h-5 rounded-full bg-brand-500 text-on-brand text-[10px] font-bold shrink-0 mt-0.5">3</span>
                      <div className="flex-1 min-w-0">
                        <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.extensionStep3')}</div>
                        <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.extensionStep3Desc')}</div>
                      </div>
                    </div>
                  </div>
                </>
              )}

              <div className="mt-4 pt-4 border-t border-border-default flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                <div className="text-xs text-fg-tertiary mr-4">{t('browserAutomation.backendVerifyDesc')}</div>
                <button
                  onClick={async () => {
                    setBrowserSaving(true); setBrowserMsg(null);
                    try {
                      const r = await api.settings.testConcurrentBrowserQuick();
                      setBrowserMsg({ type: r.connected ? 'ok' : 'err', text: r.connected ? t('browserAutomation.backendVerifyOk') : t('browserAutomation.backendVerifyFail', { error: r.summary || 'backend not reachable' }) });
                    } catch (e: any) { setBrowserMsg({ type: 'err', text: t('browserAutomation.backendVerifyFail', { error: e?.message || e || 'unknown' }) }); }
                    setBrowserSaving(false);
                  }}
                  disabled={browserSaving}
                  className="px-3 py-1.5 text-xs bg-surface-primary border border-border text-fg-primary rounded-lg hover:bg-surface-elevated transition-colors disabled:opacity-40 shrink-0"
                >
                  {browserSaving ? t('browserAutomation.backendVerifying') : t('browserAutomation.backendVerify')}
                </button>
              </div>
            </div>
          )}

          {/* ── General Settings (always visible) ── */}
          <div className={`${CARD} p-5 space-y-4 mb-4`}>
            <div className="text-xs font-medium text-fg-secondary uppercase tracking-wider">{t('browserAutomation.generalSettings')}</div>
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.bringToFront')}</div>
                <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.bringToFrontDesc')}</div>
              </div>
              <button
                onClick={async () => {
                  const newVal = !browserBringToFront;
                  setBrowserBringToFront(newVal);
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const d = await api.settings.updateBrowser({ bringToFront: newVal });
                    setBrowserBringToFront(d.bringToFront);
                    setBrowserMsg({ type: 'ok', text: newVal ? t('browserAutomation.tabsForeground') : t('browserAutomation.tabsBackground') });
                  } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); setBrowserBringToFront(!newVal); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${browserBringToFront ? 'bg-green-500' : 'bg-gray-600'} ${browserSaving ? 'opacity-50' : ''}`}
              >
                <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${browserBringToFront ? 'translate-x-4' : 'translate-x-1'}`} />
              </button>
            </div>
            <div className="flex flex-col gap-3 border-t border-border-default pt-4 md:flex-row md:items-center md:justify-between">
              <div>
                <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.autoCloseTabs')}</div>
                <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.autoCloseTabsDesc')}</div>
              </div>
              <button
                onClick={async () => {
                  const newVal = !browserAutoClose;
                  setBrowserAutoClose(newVal);
                  setBrowserSaving(true); setBrowserMsg(null);
                  try {
                    const d = await api.settings.updateBrowser({ autoCloseTabs: newVal });
                    setBrowserAutoClose(d.autoCloseTabs);
                    setBrowserMsg({ type: 'ok', text: t('agentExecution.saved') });
                  } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); setBrowserAutoClose(!newVal); }
                  setBrowserSaving(false);
                }}
                disabled={browserSaving}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${browserAutoClose ? 'bg-green-500' : 'bg-gray-600'} ${browserSaving ? 'opacity-50' : ''}`}
              >
                <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${browserAutoClose ? 'translate-x-4' : 'translate-x-1'}`} />
              </button>
            </div>
          </div>

          

          {/* ── Advanced: alternative ways to connect System Chrome (only when extension not connected) ── */}
          {browserMode === 'system-chrome' && !browserExtensionConnected && (
            <div className={`${CARD} p-5 mb-4 space-y-4`}>
              <div className="text-xs font-medium text-fg-secondary uppercase tracking-wider">{t('browserAutomation.advancedOptions')}</div>

              {/* Auto-click Chrome Allow Dialog toggle */}
              <div>
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <div className="flex-1 min-w-0 md:mr-4">
                    <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.autoClickAllowDialog')}</div>
                    <div className="text-xs text-fg-tertiary mt-0.5">{t('browserAutomation.autoClickAllowDialogDesc')}</div>
                    <div className="text-xs text-fg-tertiary mt-2 space-y-0.5">
                      <div>{t('browserAutomation.autoClickAllowDialogMacNote')}</div>
                      <div>{t('browserAutomation.autoClickAllowDialogWinNote')}</div>
                      <div>{t('browserAutomation.autoClickAllowDialogLinuxNote')}</div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      disabled={browserSaving}
                      onClick={async () => {
                        setBrowserSaving(true); setBrowserMsg(null);
                        try {
                          const result = await api.settings.testAutoClick();
                          const msgMap: Record<string, { type: 'ok' | 'err'; text: string }> = {
                            success: { type: 'ok', text: t('browserAutomation.autoClickTestSuccess', { title: result.pageTitle || 'example.com' }) },
                            no_permission: { type: 'err', text: t('browserAutomation.autoClickTestNoPermission') },
                            chrome_not_running: { type: 'err', text: t('browserAutomation.autoClickTestChromeNotRunning') },
                            unsupported: { type: 'err', text: t('browserAutomation.autoClickTestUnsupported') },
                            error: { type: 'err', text: t('browserAutomation.autoClickTestError', { error: result.error || 'unknown' }) },
                          };
                          setBrowserMsg(msgMap[result.clickResult] ?? { type: 'err', text: result.clickResult });
                        } catch { setBrowserMsg({ type: 'err', text: t('browserAutomation.autoClickTestError', { error: 'request failed' }) }); }
                        setBrowserSaving(false);
                      }}
                      className="px-3 py-1.5 text-xs bg-surface-primary border border-border-default text-fg-primary rounded-lg hover:bg-surface-elevated transition-colors disabled:opacity-40"
                    >
                      {browserSaving ? t('browserAutomation.autoClickTesting') : t('browserAutomation.autoClickTest')}
                    </button>
                    <button
                      onClick={async () => {
                        const newVal = !browserAutoClickAllow;
                        setBrowserAutoClickAllow(newVal);
                        setBrowserSaving(true); setBrowserMsg(null);
                        try {
                          const d = await api.settings.updateBrowser({ autoClickAllowDialog: newVal });
                          setBrowserAutoClickAllow(d.autoClickAllowDialog);
                          setBrowserMsg({ type: 'ok', text: t('agentExecution.saved') });
                        } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); setBrowserAutoClickAllow(!newVal); }
                        setBrowserSaving(false);
                      }}
                      disabled={browserSaving}
                      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${browserAutoClickAllow ? 'bg-green-500' : 'bg-gray-600'} ${browserSaving ? 'opacity-50' : ''}`}
                    >
                      <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${browserAutoClickAllow ? 'translate-x-4' : 'translate-x-1'}`} />
                    </button>
                  </div>
                </div>
              </div>

              {/* Remote Debugging Port */}
              <div className="border-t border-border-default pt-4">
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                  <div>
                    <div className="text-sm font-medium text-fg-primary">{t('browserAutomation.remoteDebuggingPort')}</div>
                    <div className="text-xs text-fg-tertiary mt-0.5">
                      {t('browserAutomation.remoteDebuggingPortDescLead')}{' '}
                      <code className="text-fg-secondary bg-surface-primary px-1 rounded">--remote-debugging-port=9222</code>{' '}
                      {t('browserAutomation.remoteDebuggingPortDescTail')}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={65535}
                      value={browserRemotePort}
                      onChange={e => { setBrowserRemotePort(Number(e.target.value)); setBrowserMsg(null); }}
                      className="w-24 px-3 py-1.5 text-sm border border-border-default rounded-lg bg-surface-primary text-fg-primary text-right"
                      placeholder="0"
                    />
                    <button
                      disabled={browserSaving}
                      onClick={async () => {
                        setBrowserSaving(true); setBrowserMsg(null);
                        try {
                          const d = await api.settings.updateBrowser({ remoteDebuggingPort: browserRemotePort });
                          setBrowserRemotePort(d.remoteDebuggingPort);
                          setBrowserMsg({
                            type: 'ok',
                            text: d.remoteDebuggingPort > 0
                              ? t('browserAutomation.usingPort', { port: d.remoteDebuggingPort })
                              : t('browserAutomation.usingAutoConnect'),
                          });
                        } catch { setBrowserMsg({ type: 'err', text: t('agentExecution.failedToSave') }); }
                        setBrowserSaving(false);
                      }}
                      className="px-3 py-1.5 text-xs bg-brand-500 text-on-brand rounded-lg hover:bg-brand-600 transition-colors disabled:opacity-40"
                    >
                      {browserSaving ? t('common:saving') : t('common:save')}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {browserMsg && <div className="mt-4"><Msg type={browserMsg.type} text={browserMsg.text} /></div>}
        </div>

        {/* DEV-only: Browser Integration Test Suite */}
        {import.meta.env.DEV && <BrowserTestPanel extensionConnected={browserExtensionConnected} />}
        </>}

        {resolvedTab === 'search' && <WebSearchSettings />}
        {resolvedTab === 'computer-use' && <ComputerUseSettings />}

        {resolvedTab === 'storage' && <>
        <div className="space-y-3.5">
          <div className={`${CARD} p-5 space-y-5`}>
            {storageLoading && !storageInfo && (
              <div className="space-y-5" data-testid="data-storage-skeleton" role="status" aria-busy="true">
                {/* Mirrors the loaded layout row for row: headline + path + two buttons,
                    stacked bar, clearable hint, then the item list. Every placeholder
                    height matches its real counterpart on purpose — a skeleton that is
                    shaped differently from the content it replaces only trades one jerk
                    (empty panel) for another (everything jumps when the scan lands). */}
                <div className="space-y-3">
                  <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                    <div className="min-w-0 space-y-2">
                      <div className="h-8 w-32 animate-pulse rounded bg-surface-secondary" />
                      <div className="h-3 w-64 animate-pulse rounded bg-surface-secondary" />
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <div className="h-8 w-20 animate-pulse rounded-lg bg-surface-secondary" />
                      <div className="h-8 w-24 animate-pulse rounded-lg bg-surface-secondary" />
                    </div>
                  </div>
                  <div className="h-2 w-full animate-pulse rounded-full bg-surface-secondary" />
                  <div className="h-3 w-72 animate-pulse rounded bg-surface-secondary" />
                </div>

                <div className="border-t border-border-default pt-4">
                  <div className="mb-3 flex items-baseline justify-between gap-3">
                    <div className="h-3 w-20 animate-pulse rounded bg-surface-secondary" />
                    <div className="h-3 w-16 animate-pulse rounded bg-surface-secondary" />
                  </div>
                  <div className="divide-y divide-border-default/70 overflow-hidden rounded-xl border border-border-default/70">
                    {[0, 1, 2, 3, 4].map(i => (
                      <div key={i} className="flex items-center gap-3 px-3.5 py-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="h-4 animate-pulse rounded bg-surface-secondary" style={{ width: `${30 + ((i * 13) % 30)}%` }} />
                          <div className="h-3 animate-pulse rounded bg-surface-secondary" style={{ width: `${55 + ((i * 9) % 25)}%` }} />
                        </div>
                        <div className="shrink-0 space-y-1.5 text-right">
                          <div className="ml-auto h-4 w-14 animate-pulse rounded bg-surface-secondary" />
                          <div className="ml-auto h-3 w-8 animate-pulse rounded bg-surface-secondary" />
                        </div>
                        <div className="h-7 w-[4.5rem] shrink-0 animate-pulse rounded-lg bg-surface-secondary" />
                      </div>
                    ))}
                  </div>
                </div>

                {/* Says what is happening and roughly how long it takes. "Scanning…"
                    alone leaves the user unable to tell a 3-second wait from a hung
                    page — which is exactly how this panel was reported. */}
                <div className="flex items-start gap-2 text-xs leading-relaxed text-fg-tertiary">
                  <span className="mt-0.5 inline-block h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-border-default border-t-fg-tertiary" aria-hidden />
                  <span>{t('dataStorage.scanningHint')}</span>
                </div>
              </div>
            )}
            {storageInfo && (() => {
              const rows = [...storageInfo.breakdown]
                .filter(b => b.size > 0)
                .sort((a, b) => b.size - a.size);
              const total = Math.max(storageInfo.totalSize, 1);
              const safeRows = rows.filter(b => STORAGE_SAFETY_LEVEL[b.name] === 'safe');
              const safeBytes = safeRows.reduce((n, b) => n + b.size, 0);
              const barTone = (level: 'safe' | 'caution' | 'keep') =>
                level === 'safe' ? 'bg-fg-secondary/55' : level === 'caution' ? 'bg-fg-tertiary/45' : 'bg-fg-primary/25';
              return (
              <>
                <div className="space-y-3">
                  <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                    <div className="min-w-0">
                      <div className="text-2xl font-semibold tracking-tight text-fg-primary tabular-nums">
                        {formatBytes(storageInfo.totalSize, t)}
                      </div>
                      <div className="text-xs text-fg-tertiary font-mono mt-1 truncate" title={storageInfo.dataDir}>
                        {storageInfo.dataDir}
                      </div>
                    </div>
                    <div className="flex gap-2 shrink-0">
                      <button onClick={() => loadStorage()} disabled={storageLoading}
                        className={BTN_SECONDARY}>
                        {storageLoading ? t('dataStorage.scanning') : t('common:refresh')}
                      </button>
                      <button onClick={() => void api.system.openPath(storageInfo.dataDir)}
                        className={BTN_SECONDARY}>
                        {t('dataStorage.openInFinder')}
                      </button>
                    </div>
                  </div>

                  <div className="h-2 rounded-full bg-surface-primary overflow-hidden flex" aria-hidden>
                    {rows.map(item => {
                      const level = STORAGE_SAFETY_LEVEL[item.name] ?? 'caution';
                      const pct = Math.max((item.size / total) * 100, item.size > 0 ? 0.8 : 0);
                      return (
                        <div
                          key={item.name}
                          className={`h-full ${barTone(level)}`}
                          style={{ width: `${pct}%` }}
                          title={`${item.name}: ${formatBytes(item.size, t)}`}
                        />
                      );
                    })}
                  </div>

                  {safeBytes > 0 && (
                    <p className="text-xs text-fg-tertiary leading-relaxed">
                      {t('dataStorage.clearableHint', {
                        size: formatBytes(safeBytes, t),
                        percent: Math.round((safeBytes / total) * 100),
                      })}
                    </p>
                  )}
                </div>

                <div className="border-t border-border-default pt-4">
                  <div className="flex items-baseline justify-between gap-3 mb-3">
                    <h4 className="text-xs font-semibold text-fg-secondary">{t('dataStorage.storageBreakdown')}</h4>
                    <span className="text-[11px] text-fg-tertiary">{t('dataStorage.sortedBySize')}</span>
                  </div>
                  <div className="divide-y divide-border-default/70 rounded-xl border border-border-default/70 overflow-hidden">
                    {rows.map(item => {
                      const itemKey = STORAGE_ITEM_KEYS[item.name];
                      const level = STORAGE_SAFETY_LEVEL[item.name] ?? 'caution';
                      const label = itemKey ? t(`dataStorage.items.${itemKey}.label`) : item.name;
                      const blurb = itemKey ? t(`dataStorage.items.${itemKey}.blurb`) : item.description;
                      const pct = Math.round((item.size / total) * 100);
                      return (
                        <div key={item.name} className="flex items-center gap-3 px-3.5 py-3 bg-surface-primary/25 hover:bg-surface-primary/45 transition-colors">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-sm font-medium text-fg-primary truncate">{label}</span>
                              {level === 'safe' && (
                                <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded-md bg-surface-elevated text-fg-secondary border border-border-default/80">
                                  {t('dataStorage.safetyLevel.safe')}
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-fg-tertiary mt-0.5 leading-relaxed">{blurb}</div>
                          </div>
                          <div className="shrink-0 text-right">
                            <div className="text-sm font-medium text-fg-primary tabular-nums">{formatBytes(item.size, t)}</div>
                            <div className="text-[11px] text-fg-tertiary tabular-nums mt-0.5">{pct}%</div>
                          </div>
                          <button
                            type="button"
                            onClick={() => void api.system.openPath(item.path)}
                            className="shrink-0 px-2.5 py-1 text-xs border border-border-default hover:bg-surface-elevated rounded-lg text-fg-secondary transition-colors"
                            title={item.path}
                          >
                            {t('dataStorage.openFolder')}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {orphanInfo && (orphanInfo.orphanAgents.length > 0 || orphanInfo.orphanTeams.length > 0) && (
                  <OrphanSection orphanInfo={orphanInfo} dataDir={storageInfo.dataDir} onPurged={loadStorage} formatBytes={(n) => formatBytes(n, t)} />
                )}
              </>
              );
            })()}
          </div>
        </div>

        </>}

        {resolvedTab === 'account' && <AccountSection authUser={authUser} />}

        {resolvedTab === 'integrations' && <InstancesSection />}

        {resolvedTab === 'external-sources' && <ExternalSourcesSection />}

        {/* TEMPORARILY HIDDEN — coding tools integration disabled (2026-08). Re-enable to show config page.
        {resolvedTab === 'coding-tools' && <CodingToolsSettings />}
        */}

        </>
        )}

        <div className="h-8" />
      </div>}
      {providerDeleteTarget && (
        <ConfirmModal
          title={t('common:delete')}
          message={t('modelProviders.deleteConfirm', { name: providerDeleteTarget.label })}
          confirmLabel={t('common:delete')}
          onConfirm={() => {
            const name = providerDeleteTarget.name;
            setProviderDeleteTarget(null);
            void deleteProvider(name);
          }}
          onCancel={() => setProviderDeleteTarget(null)}
        />
      )}
      {confirmLogout && onLogout && (
        <ConfirmModal
          title={t('common:signOutConfirmTitle')}
          message={t('common:signOutConfirmMessage')}
          confirmLabel={t('common:signOut')}
          variant="primary"
          onConfirm={() => { setConfirmLogout(false); onLogout(); }}
          onCancel={() => setConfirmLogout(false)}
        />
      )}
      </div>
    </div>
  );
}

/* ─── User Management ─── */

const ROLE_OPTIONS = ['owner', 'admin', 'member', 'guest'] as const;
const ROLE_COLORS: Record<string, string> = {
  owner: 'bg-amber-500/10 text-amber-600 border-amber-500/30',
  admin: 'bg-brand-500/10 text-brand-500 border-brand-500/30',
  member: 'bg-green-500/10 text-green-600 border-green-500/30',
  guest: 'bg-gray-500/10 text-gray-500 border-gray-500/30',
};

function UserManagementSection({ authUser }: { authUser?: AuthUser }) {
  const { t } = useTranslation(['settings', 'common']);
  const [users, setUsers] = useState<HumanUserInfo[]>([]);
  // `true` until the first fetch settles — the table must not render
  // "no users" before it knows.
  const [usersLoading, setUsersLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editRole, setEditRole] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [resetPwdId, setResetPwdId] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [showAddUser, setShowAddUser] = useState(false);
  const [addName, setAddName] = useState('');
  const [addEmail, setAddEmail] = useState('');
  const [addRole, setAddRole] = useState<string>('member');
  const [addPassword, setAddPassword] = useState('');

  const loadUsers = useCallback(() => {
    api.users.list(authUser?.orgId)
      .then(d => setUsers(d.users))
      .catch(() => {})
      .finally(() => setUsersLoading(false));
  }, [authUser?.orgId]);

  useEffect(() => { loadUsers(); }, [loadUsers]);

  const startEdit = (u: HumanUserInfo) => {
    setEditingId(u.id);
    setEditName(u.name);
    setEditRole(u.role);
    setEditEmail(u.email ?? '');
    setMsg(null);
  };

  const saveEdit = async () => {
    if (!editingId) return;
    try {
      await api.users.update(editingId, { name: editName, role: editRole, email: editEmail || undefined });
      setEditingId(null);
      setMsg({ type: 'ok', text: t('settings:userManagement.updateSuccess') });
      loadUsers();
    } catch (e) {
      setMsg({ type: 'err', text: `${t('settings:userManagement.error')}: ${String(e)}` });
    }
  };

  const resetPassword = async () => {
    if (!resetPwdId || !newPassword) return;
    try {
      await api.users.resetPassword(resetPwdId, newPassword);
      setResetPwdId(null);
      setNewPassword('');
      setMsg({ type: 'ok', text: t('settings:userManagement.resetSuccess') });
    } catch (e) {
      setMsg({ type: 'err', text: `${t('settings:userManagement.error')}: ${String(e)}` });
    }
  };

  const deleteUser = async (userId: string) => {
    if (userId === authUser?.id) {
      setMsg({ type: 'err', text: t('settings:userManagement.cannotDeleteSelf') });
      setConfirmDeleteId(null);
      return;
    }
    const targetUser = users.find(u => u.id === userId);
    if (targetUser?.role === 'owner') {
      setMsg({ type: 'err', text: t('settings:userManagement.cannotDeleteOwner') });
      setConfirmDeleteId(null);
      return;
    }
    try {
      await api.users.remove(userId);
      setConfirmDeleteId(null);
      setMsg({ type: 'ok', text: t('settings:userManagement.deleteSuccess') });
      loadUsers();
    } catch (e) {
      setMsg({ type: 'err', text: `${t('settings:userManagement.error')}: ${String(e)}` });
    }
  };

  const handleAddUser = async () => {
    if (!addName.trim()) return;
    try {
      const result = await api.users.create(addName.trim(), addRole, undefined, addEmail.trim() || undefined, addPassword || undefined);
      setShowAddUser(false);
      setAddName(''); setAddEmail(''); setAddRole('member'); setAddPassword('');
      setMsg({ type: 'ok', text: t('settings:userManagement.addSuccess', { defaultValue: 'User created' }) });
      if (result.inviteToken) {
        setInviteLink(`${window.location.origin}/#invite?token=${result.inviteToken}`);
      }
      loadUsers();
    } catch (e) {
      setMsg({ type: 'err', text: `${t('settings:userManagement.error')}: ${e instanceof Error ? e.message : String(e)}` });
    }
  };

  return (
    <div className="space-y-3">
      {!showAddUser ? (
        <button onClick={() => setShowAddUser(true)}
          className="mb-3 px-4 py-2 bg-brand-600 hover:bg-brand-500 text-on-brand text-xs font-medium rounded-lg transition-colors">
          {t('settings:userManagement.addUser', { defaultValue: 'Add User' })}
        </button>
      ) : (
        <div className="mb-3 p-4 rounded-lg border border-border-default space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] text-fg-tertiary mb-1 block">{t('settings:userManagement.name')}</label>
              <input value={addName} onChange={e => setAddName(e.target.value)} autoFocus
                className="w-full px-3 py-1.5 text-sm bg-surface-elevated border border-border-default rounded-md text-fg-primary" />
            </div>
            <div>
              <label className="text-[11px] text-fg-tertiary mb-1 block">{t('settings:userManagement.email')}</label>
              <input value={addEmail} onChange={e => setAddEmail(e.target.value)} type="email"
                className="w-full px-3 py-1.5 text-sm bg-surface-elevated border border-border-default rounded-md text-fg-primary" />
            </div>
            <div>
              <label className="text-[11px] text-fg-tertiary mb-1 block">{t('settings:userManagement.role')}</label>
              <select value={addRole} onChange={e => setAddRole(e.target.value)}
                className="w-full px-3 py-1.5 text-sm bg-surface-elevated border border-border-default rounded-md text-fg-primary">
                {ROLE_OPTIONS.map(r => <option key={r} value={r}>{t(`settings:userManagement.roles.${r}`)}</option>)}
              </select>
            </div>
            <div>
              <label className="text-[11px] text-fg-tertiary mb-1 block">{t('settings:userManagement.password', { defaultValue: 'Password' })}</label>
              <input value={addPassword} onChange={e => setAddPassword(e.target.value)} type="password"
                className="w-full px-3 py-1.5 text-sm bg-surface-elevated border border-border-default rounded-md text-fg-primary" />
            </div>
          </div>
          <div className="flex gap-2 justify-end">
            <button onClick={() => { setShowAddUser(false); setAddName(''); setAddEmail(''); setAddRole('member'); setAddPassword(''); }}
              className="px-3 py-1.5 text-xs text-fg-tertiary hover:text-fg-secondary">{t('settings:userManagement.cancel')}</button>
            <button onClick={handleAddUser} disabled={!addName.trim()}
              className="px-4 py-1.5 bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand text-xs font-medium rounded-lg">
              {t('settings:userManagement.save')}</button>
          </div>
        </div>
      )}

      <div className="bg-surface-elevated rounded-xl overflow-hidden">
        {msg && (
          <div className={`px-4 py-2 text-xs border-b ${msg.type === 'ok' ? 'bg-green-500/10 text-green-600 border-green-500/20' : 'bg-red-500/10 text-red-500 border-red-500/20'}`}>
            {msg.text}
          </div>
        )}
        {inviteLink && (
          <div className="px-4 py-3 bg-brand-500/5 border-b border-brand-500/20 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-[11px] text-fg-tertiary mb-1">{t('settings:userManagement.copyInviteLink')}</div>
              <code className="text-[10px] text-brand-500 bg-surface-elevated px-2 py-1 rounded block truncate">{inviteLink}</code>
            </div>
            <button onClick={() => { navigator.clipboard.writeText(inviteLink); setMsg({ type: 'ok', text: t('settings:userManagement.linkCopied') }); }}
              className="shrink-0 px-3 py-1.5 text-[11px] bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium">{t('settings:userManagement.copy')}</button>
            <button onClick={() => setInviteLink(null)} className="shrink-0 text-fg-tertiary hover:text-fg-secondary text-sm">×</button>
          </div>
        )}
        <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border-default/60 text-fg-tertiary text-[11px] uppercase tracking-wider">
              <th className="text-left px-4 py-2.5 font-medium">{t('settings:userManagement.name')}</th>
              <th className="text-left px-4 py-2.5 font-medium">{t('settings:userManagement.email')}</th>
              <th className="text-left px-4 py-2.5 font-medium">{t('settings:userManagement.role')}</th>
              <th className="text-right px-4 py-2.5 font-medium">{t('settings:userManagement.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {usersLoading && users.length === 0 && (
              <tr><td colSpan={4} className="px-4 py-6"><ListLoading rows={3} variant="skeleton" /></td></tr>
            )}
            {!usersLoading && users.length === 0 && (
              <tr><td colSpan={4} className="px-4 py-6 text-center text-fg-tertiary text-xs">{t('settings:userManagement.noUsers')}</td></tr>
            )}
            {users.map(u => {
              const isEditing = editingId === u.id;
              const isResetPwd = resetPwdId === u.id;
              const isConfirmDel = confirmDeleteId === u.id;
              const isSelf = u.id === authUser?.id;
              const isPrimaryOwner = u.role === 'owner';
              return (
                <tr key={u.id} className="border-b border-border-default/40 last:border-b-0 hover:bg-surface-elevated/40 transition-colors">
                  <td className="px-4 py-2.5">
                    {isEditing ? (
                      <input value={editName} onChange={e => setEditName(e.target.value)}
                        className="w-full px-2 py-1 text-xs bg-surface-primary border border-border-default rounded-md focus:outline-none focus:ring-1 focus:ring-brand-500/50" />
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-fg-primary font-medium text-xs">{u.name}</span>
                        {isSelf && <span className="text-[9px] px-1.5 py-0.5 rounded-full bg-brand-500/10 text-brand-500">you</span>}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    {isEditing ? (
                      <input value={editEmail} onChange={e => setEditEmail(e.target.value)} placeholder="email@example.com"
                        className="w-full px-2 py-1 text-xs bg-surface-primary border border-border-default rounded-md focus:outline-none focus:ring-1 focus:ring-brand-500/50" />
                    ) : (
                      <span className="text-fg-secondary text-xs">{u.email || '—'}</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    {isEditing ? (
                      <select value={editRole} onChange={e => setEditRole(e.target.value)}
                        className="px-2 py-1 text-xs bg-surface-primary border border-border-default rounded-md focus:outline-none focus:ring-1 focus:ring-brand-500/50">
                        {ROLE_OPTIONS.map(r => (
                          <option key={r} value={r}>{t(`settings:userManagement.roles.${r}`)}</option>
                        ))}
                      </select>
                    ) : (
                      <span className={`inline-block text-[10px] px-2 py-0.5 rounded-full border font-medium ${ROLE_COLORS[u.role] ?? ''}`}>
                        {t(`settings:userManagement.roles.${u.role}`)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {isEditing ? (
                      <div className="flex items-center justify-end gap-2">
                        <button onClick={() => setEditingId(null)} className="text-[11px] text-fg-tertiary hover:text-fg-secondary">{t('settings:userManagement.cancel')}</button>
                        <button onClick={saveEdit} className="text-[11px] text-brand-500 hover:text-brand-400 font-medium">{t('settings:userManagement.save')}</button>
                      </div>
                    ) : isResetPwd ? (
                      <div className="flex items-center justify-end gap-2">
                        <input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)}
                          placeholder={t('settings:userManagement.newPassword')} autoFocus
                          className="w-32 px-2 py-1 text-xs bg-surface-primary border border-border-default rounded-md focus:outline-none focus:ring-1 focus:ring-brand-500/50" />
                        <button onClick={() => { setResetPwdId(null); setNewPassword(''); }} className="text-[11px] text-fg-tertiary hover:text-fg-secondary">{t('settings:userManagement.cancel')}</button>
                        <button onClick={resetPassword} disabled={newPassword.length < 6} className="text-[11px] text-brand-500 hover:text-brand-400 font-medium disabled:opacity-40">{t('settings:userManagement.confirmReset')}</button>
                      </div>
                    ) : isConfirmDel ? (
                      <div className="flex items-center justify-end gap-2">
                        <span className="text-[10px] text-red-500">{t('settings:userManagement.confirmDelete')}</span>
                        <button onClick={() => setConfirmDeleteId(null)} className="text-[11px] text-fg-tertiary hover:text-fg-secondary">{t('settings:userManagement.cancel')}</button>
                        <button onClick={() => deleteUser(u.id)} className="text-[11px] text-red-500 hover:text-red-400 font-medium">{t('settings:userManagement.deleteUser')}</button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-end gap-1.5">
                        <button onClick={() => startEdit(u)} className="text-[11px] text-fg-tertiary hover:text-fg-secondary px-1.5 py-0.5 rounded hover:bg-surface-elevated">{t('settings:userManagement.editUser')}</button>
                        {u.email && (
                          <button onClick={() => { setResetPwdId(u.id); setNewPassword(''); setMsg(null); }} className="text-[11px] text-fg-tertiary hover:text-fg-secondary px-1.5 py-0.5 rounded hover:bg-surface-elevated">{t('settings:userManagement.resetPassword')}</button>
                        )}
                        {u.email && !isPrimaryOwner && !u.hasJoined && (
                          <button onClick={async () => {
                            try {
                              const { inviteToken } = await api.users.reinvite(u.id);
                              const link = `${window.location.origin}/#invite?token=${inviteToken}`;
                              setInviteLink(link);
                              setMsg({ type: 'ok', text: t('settings:userManagement.inviteLinkGenerated') });
                            } catch (e) { setMsg({ type: 'err', text: String(e) }); }
                          }} className="text-[11px] text-brand-400 hover:text-brand-500 px-1.5 py-0.5 rounded hover:bg-brand-500/10">{t('settings:userManagement.inviteLink')}</button>
                        )}
                        {!isPrimaryOwner && !isSelf && (
                          <button onClick={() => { setConfirmDeleteId(u.id); setMsg(null); }} className="text-[11px] text-red-400 hover:text-red-500 px-1.5 py-0.5 rounded hover:bg-red-500/10">{t('settings:userManagement.deleteUser')}</button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      </div>
    </div>
  );
}

/* ─── Expandable catalog models list ─── */

const MODE_BADGE_MAP: Record<string, { label: string; color: string }> = {
  audio_speech: { label: 'TTS', color: 'bg-purple-500/20 text-purple-400' },
  image_generation: { label: 'Image', color: 'bg-blue-500/20 text-blue-400' },
  video_generation: { label: 'Video', color: 'bg-pink-500/20 text-pink-400' },
  audio_transcription: { label: 'STT', color: 'bg-teal-500/20 text-teal-400' },
  ocr: { label: 'OCR', color: 'bg-orange-500/20 text-orange-400' },
};

const MODE_SORT_ORDER: Record<string, number> = {
  chat: 0, image_generation: 1, video_generation: 2,
  audio_speech: 3, audio_transcription: 4, ocr: 5,
};

const AVAILABLE_MODELS_PREVIEW = 5;

function CollapsibleAvailableModels({
  models,
  providerName,
  activeModelId,
  t,
  onDeleteCustom,
}: {
  models: Array<{
    id: string;
    name: string;
    tier?: string;
    reasoning?: boolean;
    inputTypes?: string[];
    contextWindow?: number;
    capabilities?: string[];
    /** Server-decided provenance: `custom` models are user-added. */
    source?: 'custom' | 'live' | 'builtin';
  }>;
  providerName: string;
  activeModelId?: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
  onDeleteCustom: (modelId: string) => void;
}) {
  const longList = models.length > AVAILABLE_MODELS_PREVIEW;
  // Hub catalogs are large — keep collapsed by default.
  const [expanded, setExpanded] = useState(!longList);
  const [filter, setFilter] = useState('');

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(m =>
      m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q),
    );
  }, [models, filter]);

  const visible = expanded ? filtered : filtered.slice(0, AVAILABLE_MODELS_PREVIEW);

  return (
    <div className="space-y-1">
      {longList && (
        <div className="flex items-center justify-between gap-2 px-1 mb-1">
          <button
            type="button"
            onClick={() => setExpanded(e => !e)}
            className="flex items-center gap-1.5 text-[10px] text-fg-tertiary hover:text-fg-secondary transition-colors"
          >
            <svg className={`w-3 h-3 transition-transform ${expanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
            {expanded
              ? t('modelProviders.collapseModels')
              : t('modelProviders.showAllModels', { count: models.length })}
          </button>
          {expanded && (
            <input
              value={filter}
              onChange={e => setFilter(e.target.value)}
              placeholder={t('modelProviders.filterModels')}
              className="flex-1 min-w-0 max-w-[220px] px-2 py-1 text-[10px] rounded-md bg-surface-overlay/50 border border-border-default text-fg-secondary placeholder:text-fg-tertiary"
            />
          )}
        </div>
      )}
      <div className={expanded && longList ? 'max-h-64 overflow-y-auto space-y-1 pr-0.5' : 'space-y-1'}>
        {visible.map(m => {
          // `custom` = the user added this model themselves. Previously this
          // compared against a hard-coded id list, which mislabelled every
          // freshly discovered model as custom and offered to delete it.
          const isCustom = m.source === 'custom';
          const caps = m.capabilities ?? [];
          const isActive = activeModelId === m.id;
          return (
            <div
              key={m.id}
              className={`flex items-center justify-between px-3 py-1.5 rounded-lg text-xs ${
                isActive ? 'bg-brand-500/10 border border-brand-500/20' : 'bg-surface-elevated/30'
              }`}
            >
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <span className="text-fg-secondary truncate">{m.name}</span>
                {isActive && (
                  <span className="text-[9px] bg-brand-500/15 text-brand-500 px-1 py-0.5 rounded shrink-0">
                    {t('modelProviders.badgeDefault')}
                  </span>
                )}
                <InlineTierBadge modelId={m.id} tier={m.tier} />
                {m.reasoning && <span className="text-[9px] bg-amber-500/15 text-amber-600 px-1 py-0.5 rounded">{t('modelProviders.reasoning')}</span>}
                {(m.inputTypes?.includes('image') || caps.includes('vision')) && <span className="text-[9px] bg-blue-500/15 text-blue-600 px-1 py-0.5 rounded">{t('modelProviders.vision')}</span>}
                {caps.includes('imageGeneration') && <span className="text-[9px] bg-cyan-500/15 text-cyan-600 px-1 py-0.5 rounded">{t('modelProviders.capImageGen')}</span>}
                {(caps.includes('tts') || caps.includes('audioOutput')) && <span className="text-[9px] bg-emerald-500/15 text-emerald-600 px-1 py-0.5 rounded">{t('modelProviders.capTts')}</span>}
                {(caps.includes('stt') || caps.includes('audioInput')) && <span className="text-[9px] bg-teal-500/15 text-teal-600 px-1 py-0.5 rounded">{t('modelProviders.capStt')}</span>}
                {caps.includes('videoGeneration') && <span className="text-[9px] bg-orange-500/15 text-orange-600 px-1 py-0.5 rounded">{t('modelProviders.capVideo')}</span>}
                {isCustom && providerName !== 'markus' && <span className="text-[9px] bg-purple-500/15 text-purple-400 px-1 py-0.5 rounded">{t('modelProviders.custom')}</span>}
              </div>
              <div className="flex items-center gap-3 text-fg-tertiary shrink-0">
                {(m.contextWindow ?? 0) > 0 && <span>{t('modelProviders.ctxTokens', { size: ((m.contextWindow ?? 0) / 1000).toFixed(0) })}</span>}
                {isCustom && providerName !== 'markus' && (
                  <button
                    onClick={e => { e.stopPropagation(); onDeleteCustom(m.id); }}
                    className="text-red-400 hover:text-red-300 transition-colors"
                    title={t('modelProviders.deleteCustomModelTitle')}
                  >
                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {longList && !expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="w-full text-[10px] text-fg-tertiary hover:text-brand-500 transition-colors py-1.5"
        >
          {t('modelProviders.showAllModels', { count: models.length })}
        </button>
      )}
      {expanded && filter && filtered.length === 0 && (
        <div className="text-[10px] text-fg-tertiary px-1 py-2">{t('modelProviders.noFilterMatches')}</div>
      )}
    </div>
  );
}

function ExpandableCatalogModels({ models, providerName, t, onAdd }: {
  models: Array<{ id?: string; mode?: string }>;
  providerName: string;
  t: (key: string, opts?: Record<string, unknown>) => string;
  onAdd: (modelId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const sorted = useMemo(() => {
    return [...models].sort((a, b) => {
      const orderA = MODE_SORT_ORDER[a.mode ?? 'chat'] ?? 99;
      const orderB = MODE_SORT_ORDER[b.mode ?? 'chat'] ?? 99;
      if (orderA !== orderB) return orderA - orderB;
      return String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
  }, [models]);

  return (
    <div className="mt-2">
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-1.5 text-[10px] text-fg-tertiary hover:text-fg-secondary transition-colors px-1"
      >
        <svg className={`w-3 h-3 transition-transform ${expanded ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
        </svg>
        {t('modelProviders.catalogModelsAvailable', { count: models.length })}
      </button>
      {expanded && (
        <div className="mt-1 space-y-0.5 pl-1 max-h-64 overflow-y-auto">
          {sorted.map(m => {
            const id = String(m.id ?? '');
            const mode = m.mode ?? 'chat';
            const badge = MODE_BADGE_MAP[mode];
            return (
              <div key={id} className="flex items-center gap-2 px-2 py-1 rounded hover:bg-surface-overlay/60 group">
                <span className="text-[11px] text-fg-secondary flex-1 truncate">{id}</span>
                {badge && (
                  <span className={`text-[9px] px-1.5 py-0.5 rounded-full shrink-0 ${badge.color}`}>
                    {badge.label}
                  </span>
                )}
                <button
                  onClick={() => onAdd(id)}
                  className="text-[9px] text-brand-500 hover:text-brand-400 opacity-100 md:opacity-0 md:group-hover:opacity-100 transition-opacity shrink-0"
                >
                  {t('modelProviders.addModel')}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ─── Add Model with Catalog Browse ─── */

function AddModelWithCatalog({ providerName, addModelForm, setAddModelForm, addModelSaving, onAdd, onCancel, t }: {
  providerName: string;
  addModelForm: { id: string; name: string; contextWindow: number; maxOutputTokens: number; costInput: number; costOutput: number; reasoning: boolean; vision: boolean };
  setAddModelForm: (f: typeof addModelForm | ((prev: typeof addModelForm) => typeof addModelForm)) => void;
  addModelSaving: boolean;
  onAdd: () => void;
  onCancel: () => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [catalogModels, setCatalogModels] = useState<CatalogModel[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  /** 模型目录的**读取失败**（R15）：与「该 provider 没有模型」分开存。 */
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [showCatalog, setShowCatalog] = useState(false);

  const loadCatalog = async () => {
    setCatalogLoading(true);
    setCatalogError(null);
    // 与新增 provider 表单共用同一取数实现（R14/R15 合为一处）。
    const r = await readProviderCatalog(providerName);
    setCatalogModels(r.state === 'ok' ? [...r.items] : []);
    if (r.state === 'error') setCatalogError(r.error ?? t('common:readFailed'));
    setShowCatalog(r.state === 'ok');
    setCatalogLoading(false);
  };

  return (
    <>
      <div className="flex items-center gap-2 mb-2">
        <span className="text-[10px] text-fg-secondary">{t('modelProviders.addModelTitle')}</span>
        <button
          onClick={() => void loadCatalog()}
          disabled={catalogLoading}
          className="text-[10px] text-brand-500 hover:text-brand-400 disabled:opacity-40 transition-colors"
        >
          {catalogLoading ? '...' : t('modelProviders.browseFromCatalog')}
        </button>
      </div>

      {catalogError && (
        <ReadErrorNotice
          variant="inline"
          subject={t('settings:modelCatalog.subject')}
          error={catalogError}
          notEquals={t('settings:modelCatalog.noModels')}
          onRetry={() => void loadCatalog()}
        />
      )}
      {showCatalog && catalogModels.length > 0 && (
        <div className="border border-border-default rounded-lg p-2 mb-2">
          <ModelPicker
            provider={providerName}
            models={catalogModels}
            selectedModel={addModelForm.id}
            showTiers
            onSelect={(modelId) => {
              const m = catalogModels.find(x => x.id === modelId);
              if (m) {
                setAddModelForm(prev => ({
                  ...prev,
                  id: m.id,
                  name: m.id,
                  contextWindow: m.maxInputTokens,
                  maxOutputTokens: m.maxOutputTokens,
                  costInput: m.inputCostPer1MTokens,
                  costOutput: m.outputCostPer1MTokens,
                  reasoning: m.capabilities.reasoning,
                  vision: m.capabilities.vision,
                }));
              }
            }}
            compact
            maxVisible={5}
          />
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
        <input type="text" placeholder={t('modelProviders.modelId')} value={addModelForm.id}
          onChange={e => setAddModelForm({ ...addModelForm, id: e.target.value })}
          className="px-2 py-1 text-xs bg-surface-primary border border-border-default rounded text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
        <input type="text" placeholder={t('modelProviders.displayName')} value={addModelForm.name}
          onChange={e => setAddModelForm({ ...addModelForm, name: e.target.value })}
          className="px-2 py-1 text-xs bg-surface-primary border border-border-default rounded text-fg-primary placeholder-fg-tertiary focus:border-brand-500 outline-none" />
        <input type="number" placeholder={t('modelProviders.placeholderContextTokens')} value={addModelForm.contextWindow}
          onChange={e => setAddModelForm({ ...addModelForm, contextWindow: Number(e.target.value) })}
          className="px-2 py-1 text-xs bg-surface-primary border border-border-default rounded text-fg-primary focus:border-brand-500 outline-none" />
        <input type="number" placeholder={t('modelProviders.maxOutput')} value={addModelForm.maxOutputTokens}
          onChange={e => setAddModelForm({ ...addModelForm, maxOutputTokens: Number(e.target.value) })}
          className="px-2 py-1 text-xs bg-surface-primary border border-border-default rounded text-fg-primary focus:border-brand-500 outline-none" />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex items-center gap-1">
          <span className="text-[10px] text-fg-tertiary">{t('modelProviders.costPerMillionIn')}</span>
          <input type="number" step="0.01" value={addModelForm.costInput}
            onChange={e => setAddModelForm({ ...addModelForm, costInput: Number(e.target.value) })}
            className="w-16 px-2 py-1 text-xs bg-surface-primary border border-border-default rounded text-fg-primary focus:border-brand-500 outline-none" />
        </div>
        <div className="flex items-center gap-1">
          <span className="text-[10px] text-fg-tertiary">{t('modelProviders.costPerMillionOut')}</span>
          <input type="number" step="0.01" value={addModelForm.costOutput}
            onChange={e => setAddModelForm({ ...addModelForm, costOutput: Number(e.target.value) })}
            className="w-16 px-2 py-1 text-xs bg-surface-primary border border-border-default rounded text-fg-primary focus:border-brand-500 outline-none" />
        </div>
        <label className="flex items-center gap-1 text-[10px] text-fg-tertiary cursor-pointer">
          <input type="checkbox" checked={addModelForm.reasoning}
            onChange={e => setAddModelForm({ ...addModelForm, reasoning: e.target.checked })} className="rounded" />
          {t('modelProviders.reasoning')}
        </label>
        <label className="flex items-center gap-1 text-[10px] text-fg-tertiary cursor-pointer">
          <input type="checkbox" checked={addModelForm.vision}
            onChange={e => setAddModelForm({ ...addModelForm, vision: e.target.checked })} className="rounded" />
          {t('modelProviders.vision')}
        </label>
        <div className="flex-1" />
        <button onClick={onAdd} disabled={addModelSaving || !addModelForm.id || !addModelForm.name}
          className="px-2 py-1 text-[10px] bg-brand-600 hover:bg-brand-500 disabled:opacity-40 text-on-brand rounded transition-colors whitespace-nowrap">
          {addModelSaving ? t('modelProviders.adding') : t('common:create')}
        </button>
        <button onClick={onCancel}
          className="px-2 py-1 text-[10px] border border-border-default text-fg-secondary hover:bg-surface-elevated rounded transition-colors whitespace-nowrap">
          {t('common:cancel')}
        </button>
      </div>
    </>
  );
}

/* ─── Shared components ─── */


function Msg({ type, text }: { type: 'ok' | 'err'; text: string }) {
  return (
    <div className={`text-xs px-3 py-2 rounded-lg ${type === 'ok' ? 'bg-green-500/10 text-green-600 border border-green-500/30' : 'bg-red-500/10 text-red-500 border border-red-500/30'}`}>
      {text}
    </div>
  );
}

function ProviderSection({ title, defaultCollapsed, configuredProviders, t, children, onBadgeClick }: {
  title: string;
  defaultCollapsed: boolean;
  configuredProviders: Array<[string, { displayName?: string; enabled: boolean }]>;
  t: (key: string) => string;
  children: React.ReactNode;
  onBadgeClick?: (providerName: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  return (
    <section>
      <button
        type="button"
        onClick={() => setCollapsed(!collapsed)}
        className="flex items-center justify-between w-full group mb-4"
      >
        <div className="flex items-center gap-3">
          <h3 className="text-[13px] font-semibold text-fg-primary">{title}</h3>
          {collapsed && configuredProviders.length > 0 && (
            <span className="text-xs text-fg-tertiary">
              ({configuredProviders.length} {t('modelProviders.configuredCount')})
            </span>
          )}
        </div>
        <span className={`text-fg-tertiary text-xs transition-transform group-hover:text-fg-secondary ${collapsed ? '-rotate-90' : ''}`}>
          ▼
        </span>
      </button>
      {collapsed && configuredProviders.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 mb-2">
          {configuredProviders.map(([name, info]) => (
            <button
              key={name}
              type="button"
              onClick={(e) => { e.stopPropagation(); setCollapsed(false); onBadgeClick?.(name); }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-lg border cursor-pointer transition-colors ${
                info.enabled
                  ? 'bg-green-500/10 border-green-500/30 text-green-400 hover:bg-green-500/20'
                  : 'bg-surface-elevated border-border-default text-fg-tertiary hover:border-gray-500'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${info.enabled ? 'bg-green-400' : 'bg-gray-500'}`} />
              {info.displayName ?? name}
            </button>
          ))}
          {/* Prominent CTA: expand the full provider list so a new provider can be added
              without having to discover that the section title itself is clickable. */}
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            title={t('modelProviders.manageProvidersHint')}
            aria-label={t('modelProviders.addProviderCta')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-brand-500/50 bg-brand-500/10 text-brand-500 hover:bg-brand-500/20 hover:border-brand-500 transition-colors"
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
            {t('modelProviders.addProviderCta')}
          </button>
        </div>
      )}
      {!collapsed && <div className="space-y-4">{children}</div>}
    </section>
  );
}

/* ─── Design primitives ───
 * Single source of truth for the Settings visual language. Every tab composes
 * from these so spacing, radius, surface and control styling cannot drift.
 * (Rule: if you find yourself hand-writing `bg-surface-elevated rounded-xl`
 *  or a primary button, use one of these instead.) */

/* 纯样式与排版原语（CARD / TYPE / FG / FIELD_INPUT / BTN_* / Badge /
 * SettingRow / Section / CollapsibleSection）已抽到
 * `../lib/settings-primitives.tsx`，其余 tab 可直接 import。
 * PageHeader 依赖本页的 tab 目录，因此留在下方。 */

/* ── 排版与颜色 token ──────────────────────────────────────────────────
 * 设置界面只允许这六档字号、四种文字颜色。页面里**不写魔法值**。
 *
 * 为什么要有这层：这页曾经同时存在 21 种「字号/字重/颜色」组合，原因不是
 * 谁写错了，而是每个块都自己写一句 `text-[13px] text-fg-muted` —— 没人看得见
 * 漂移，也没人拦得住下一个人写出第 22 种。token 把可选值收窄到枚举，
 * 要让字号多一档，必须先改这里，这就是拦截点。
 *
 * 层级只三级（页面 → 组 → 项）：pageTitle / groupTitle+groupDesc / label+hint。
 */
/* token / 按钮 / 输入框样式定义见 `../lib/settings-primitives.tsx` */

/** Per-tab page header — the anchor every Settings panel was missing. */
function PageHeader({ tab }: { tab: SettingsTab }) {
  const { t } = useTranslation(['settings', 'common']);
  const def = SETTINGS_TABS.find(x => x.id === tab);
  const title = def ? t(`settings:${def.labelKey}`) : t('settings:title');
  const desc = t(`settings:tabDesc.${tab}`, { defaultValue: '' });
  return (
    <header className="flex items-center gap-3 pb-1">
      <span className="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-brand-500/10 text-brand-500 shrink-0">
        <SettingsTabIcon id={tab} className="w-[18px] h-[18px]" />
      </span>
      <div className="min-w-0">
        <h1 className={`${TYPE.pageTitle} ${FG.strong} tracking-tight leading-tight`}>{title}</h1>
        {desc && <p className={`mt-0.5 ${TYPE.groupDesc} ${FG.desc} leading-snug`}>{desc}</p>}
      </div>
    </header>
  );
}

function InfoCard({ label, value, color }: { label: string; value: string; color: string }) {
  const bg = color === 'green' ? 'bg-green-500/10 text-green-600' : 'bg-brand-500/10 text-brand-500';
  return (
    <div className={`rounded-xl border border-border-default/40 px-5 py-4 ${bg}`}>
      <div className="text-2xl font-bold tabular-nums">{value}</div>
      <div className="text-xs mt-1 opacity-70">{label}</div>
    </div>
  );
}

function formatBytes(bytes: number, t?: (key: string) => string): string {
  if (bytes === 0) return t ? t('dataStorage.bytesZero') : '0 B';
  const units = t ? [t('dataStorage.unitB'), t('dataStorage.unitKB'), t('dataStorage.unitMB'), t('dataStorage.unitGB')] : ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val < 10 ? val.toFixed(1) : Math.round(val)} ${units[i]}`;
}

function OrphanSection({ orphanInfo, dataDir, onPurged, formatBytes: formatBytesLocal }: { orphanInfo: OrphanInfo; dataDir: string; onPurged: () => void; formatBytes: (n: number) => string }) {
  const { t } = useTranslation(['settings', 'common']);
  const allItems = [
    ...orphanInfo.orphanAgents.map(o => ({ ...o, kind: 'agent' as const })),
    ...orphanInfo.orphanTeams.map(o => ({ ...o, kind: 'team' as const })),
  ];
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [purging, setPurging] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const toggle = (id: string) => setSelected(prev => {
    const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n;
  });
  const allSelected = selected.size === allItems.length && allItems.length > 0;
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(allItems.map(o => o.id)));

  const selectedSize = allItems.filter(o => selected.has(o.id)).reduce((s, o) => s + o.size, 0);

  const doPurge = async (ids?: string[]) => {
    setPurging(true); setResult(null);
    try {
      const r = await api.system.purgeOrphans(ids);
      const count = r.purgedAgents.length + r.purgedTeams.length;
      const base = t('dataStorage.cleaned', { count, size: formatBytesLocal(r.freedBytes) });
      setResult(r.failures.length ? t('dataStorage.cleanedWithFailureNote', { base, count: r.failures.length }) : base);
      setSelected(new Set());
      onPurged();
    } catch { setResult(t('dataStorage.cleanupFailed')); }
    finally { setPurging(false); }
  };

  return (
    <div className="border-t border-border-default pt-4">
      <h4 className="text-xs font-semibold text-amber-500 mb-2">{t('dataStorage.orphanedDirectories')}</h4>
      <p className="text-xs text-fg-tertiary mb-3">
        {t('dataStorage.orphanedDesc')}{' '}
        {t('dataStorage.orphanedTotal', { size: formatBytesLocal(orphanInfo.totalOrphanSize), count: allItems.length })}
      </p>

      {/* Select all */}
      <div className="flex items-center gap-2 mb-2 px-1">
        <label className="flex items-center gap-1.5 text-[10px] text-fg-tertiary cursor-pointer select-none">
          <input type="checkbox" checked={allSelected} onChange={toggleAll} className="rounded" />
          {t('common:selectAll')}
        </label>
        {selected.size > 0 && (
          <span className="text-[10px] text-fg-secondary">{t('dataStorage.selectedWithSize', { count: selected.size, size: formatBytesLocal(selectedSize) })}</span>
        )}
      </div>

      {/* List */}
      <div className="space-y-0.5 mb-3 max-h-52 overflow-y-auto">
        {allItems.map(o => (
          <div key={o.id} className={`flex items-center gap-2 text-xs py-1.5 px-2 rounded transition-colors ${selected.has(o.id) ? 'bg-amber-500/10' : 'bg-surface-elevated/30 hover:bg-surface-elevated/50'}`}>
            <input type="checkbox" checked={selected.has(o.id)} onChange={() => toggle(o.id)} className="rounded shrink-0" />
            {o.kind === 'team' && <span className="text-[10px] text-fg-tertiary shrink-0">{t('dataStorage.teamKind')}</span>}
            <span className="text-fg-tertiary font-mono truncate min-w-0 flex-1">{o.id}</span>
            <span className="text-fg-secondary tabular-nums shrink-0">{formatBytesLocal(o.size)}</span>
            <button onClick={() => void api.system.openPath(o.path)}
              className="text-[10px] text-fg-tertiary hover:text-fg-secondary shrink-0 underline">
              {t('common:open')}
            </button>
          </div>
        ))}
      </div>

      {/* Actions */}
      <div className="flex gap-2 items-center flex-wrap">
        {selected.size > 0 && (
          <button disabled={purging} onClick={() => void doPurge([...selected])}
            className="px-3 py-1.5 text-xs bg-amber-600 hover:bg-amber-500 text-white rounded-lg transition-colors disabled:opacity-50">
            {purging ? t('dataStorage.cleaning') : t('dataStorage.cleanSelected', { size: formatBytesLocal(selectedSize) })}
          </button>
        )}
        <button disabled={purging} onClick={() => void doPurge()}
          className="px-3 py-1.5 text-xs border border-amber-600/50 hover:bg-amber-600/10 text-amber-500 rounded-lg transition-colors disabled:opacity-50">
          {purging ? t('dataStorage.cleaning') : t('dataStorage.cleanAll', { size: formatBytesLocal(orphanInfo.totalOrphanSize) })}
        </button>
      </div>
      {result && <div className="text-xs text-fg-tertiary mt-2">{result}</div>}
    </div>
  );
}

/* ─── Remote Access ───
 * The tunnel-based onboarding wizard lives in
 * `components/RemoteAccessSection.tsx` (T9). Logic + state machine:
 * `lib/remoteAccess.ts`. */

/* ─── Account ───
 * 一页回答「我是谁、我有什么」：本地账户（本机 user 表）+ Markus 订阅账户（Hub 侧套餐/成员）。
 * 两块数据源不同、写者不同，所以分板块呈现，但用户不必在两个页面之间跳。 */

function AccountSection({ authUser }: { authUser?: AuthUser }) {
  const { t } = useTranslation('settings');
  // `Section` renders an h3 at 13px. These two blocks used to be h2 at text-lg,
  // which is the same size as the page h1 — so "账户" and "本地账户" looked like
  // peers and the page read as three unrelated top-level screens. Grouping titles
  // now match every other settings tab instead of each inventing its own size.
  return (
    <div className="space-y-6">
      <Section title={t('account.localTitle')} description={t('account.localDesc')}>
        <UserManagementSection authUser={authUser} />
      </Section>

      <Section title={t('account.subscriptionTitle')} description={t('account.subscriptionDesc')}>
        <OrgSummarySection authUser={authUser} />
      </Section>
    </div>
  );
}

function InlineTierBadge({ modelId, tier: serverTier }: { modelId: string; tier?: string }) {
  const { t } = useTranslation('settings');
  let tier: 'max' | 'pro' | 'base';
  if (serverTier === 'max' || serverTier === 'pro' || serverTier === 'base') {
    tier = serverTier;
  } else {
    const id = modelId.toLowerCase();
    const maxPat = /opus|5\.4|o3-(?!mini)|o1-(?!mini)|gemini.*ultra|sonnet-4-20/;
    const basePat = /haiku|flash|nano|lite|small|fast|free|8b|7b|1b|3b/;
    const proReasoningPat = /o4-mini|o3-mini|o1-mini|gpt-4o-mini/;
    if (proReasoningPat.test(id)) tier = 'pro';
    else if (maxPat.test(id)) tier = 'max';
    else if (basePat.test(id)) tier = 'base';
    else tier = 'pro';
  }
  const colors = { max: 'bg-purple-500/15 text-purple-400', pro: 'bg-blue-500/15 text-blue-400', base: 'bg-gray-500/15 text-gray-400' };
  return <span className={`text-[9px] px-1 py-0.5 rounded font-semibold uppercase ${colors[tier]}`}>{t(`modelRouting.tier.${tier}`)}</span>;
}

/* ── Proxy Bypass Section (collapsible, reduces visual noise) ─── */
function ProxyBypassSection({
  noProxyList, setNoProxyList, noProxyEntry, setNoProxyEntry,
  authHeaders, loadNetworkSettings, t,
}: {
  noProxyList: string[]; setNoProxyList: (v: string[]) => void;
  noProxyEntry: string; setNoProxyEntry: (v: string) => void;
  authHeaders: () => Record<string, string>;
  loadNetworkSettings: () => void;
  t: (key: string) => string;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="space-y-2">
      {/* Header row: title + count + expand toggle.
          The test button used to live here. It verifies the proxy ADDRESS, so hanging
          it off a list of hosts that bypass the proxy made two unrelated settings look
          like one control — and the result appeared under the bypass header. Both moved
          to the address row, which is what the test actually measures. */}
      <button
        onClick={() => setExpanded(!expanded)}
        className="flex items-center gap-2 text-[13px] font-medium text-fg-primary hover:text-fg-secondary transition-colors"
      >
        <span className={`transition-transform ${expanded ? 'rotate-90' : ''}`}>▸</span>
        {t('networkProxy.noProxyTitle')}
        <span className="text-[11px] tabular-nums text-fg-tertiary bg-surface-secondary px-1.5 py-0.5 rounded">{noProxyList.length}</span>
      </button>

      {/* Collapsible content */}
      {expanded && (
        <div className="space-y-2 pl-4 border-l-2 border-border-default/30">
          {/* Tag cloud */}
          {noProxyList.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {noProxyList.map(entry => (
                <span key={entry} className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded bg-surface-secondary border border-border-default/50 text-[11px] font-mono text-fg-secondary">
                  {entry}
                  <button
                    onClick={() => {
                      const next = noProxyList.filter(item => item !== entry);
                      setNoProxyList(next);
                      fetch('/api/settings/network', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ noProxy: next }) })
                        .then(() => loadNetworkSettings()).catch(() => {});
                    }}
                    className="w-3.5 h-3.5 rounded flex items-center justify-center text-fg-muted/50 hover:text-red-400 hover:bg-red-500/10 transition-all text-[10px]"
                    title={t('networkProxy.remove')}
                  >×</button>
                </span>
              ))}
            </div>
          )}

          {noProxyList.length === 0 && (
            <p className="text-[11px] text-fg-tertiary italic">{t('networkProxy.noProxyEmpty')}</p>
          )}

          {/* Add entry input */}
          <input
            type="text"
            value={noProxyEntry}
            onChange={e => setNoProxyEntry(e.target.value)}
            onKeyDown={e => {
              if (e.key !== 'Enter' || !noProxyEntry.trim()) return;
              const next = [...new Set([...noProxyList, noProxyEntry.trim()])];
              setNoProxyList(next); setNoProxyEntry('');
              fetch('/api/settings/network', { method: 'POST', headers: authHeaders(), body: JSON.stringify({ noProxy: next }) })
                .then(() => loadNetworkSettings()).catch(() => {});
            }}
            placeholder={t('networkProxy.noProxyPlaceholder')}
            className="w-full px-3 py-1.5 text-[13px] font-mono bg-surface-secondary/50 border border-border-default/50 rounded-lg text-fg-primary placeholder:text-fg-muted/40 focus:border-brand-500 outline-none transition-colors"
          />

          <p className="text-[11px] text-fg-tertiary leading-relaxed">{t('networkProxy.noProxyHint')}</p>
        </div>
      )}
    </div>
  );
}
