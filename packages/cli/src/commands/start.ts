import type { Command } from 'commander';
import type { BackendInstance } from '../backend.js';
import { resolve, join, dirname, delimiter } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { allTemplateDirs, resolveTemplatesDir, resolveWebUiDir } from '../paths.js';
import {
  loadConfig,
  saveConfig,
  getDefaultConfigPath,
  createLogger,
  closeRuntimeLogger,
  checkForUpdate,
  generateId,
  installCrashGuard,
  markRunStarted,
  markCleanShutdown,
  memoryWatermarkWatchdog,
  detectUncleanShutdown,
  getCrashLogPath,
  APP_VERSION,
  userId,
  PROVIDERS,
  resolveJwtSecret,
  resolveGatewaySecret,
  type LLMProviderConfig,
  type DecisionType,
  type MarkusConfig,
  type ReasoningEffortLevel,
  pickOrgSecretary,
  setEnvValue,
  resolveActionSecret,
  resolveHostLocale,
  installEgress,
  catchAllTargetOf,
} from '@markus/shared';
import {
  AgentManager,
  LLMRouter,
  LLMLogger,
  ModelCatalogService,
  type LLMLogEntry,
  RoleLoader,
  createDefaultSkillRegistry,
  ExternalAgentGateway,
  type GatewayStore,
  type ExternalAgentRegistration,
  proxyFetch,
  rehydrateStructuredFields,
} from '@markus/core';
import {
  OrganizationService,
  TaskService,
  APIServer,
  HITLService,
  ApprovalApplier,
  routeRecordedDecision,
  type NotificationPriority,
  BillingService,
  LicenseService,
  TelemetryService,
  AuditService,
  ProjectService,
  RequirementService,
  MilestoneService,
  KnowledgeService,
  FileKnowledgeStore,
  DeliverableService,
  KnowledgeSyncService,
  ReportService,
  TrustService,
  ArchiveService,
  StaleDetector,
  ScheduledTaskRunner,
  initStorage,
  searchRegistries,
  installSkill,
  importSkillFromDirectory,
  WorkflowService,
  WorkflowRunner,
  WorkflowScheduler,
  loadPlatformBindings,
  type PlatformStoreDeps,
  type AuditEventType,
  readStoredPlatformConfig,
  isAnswerableByTap,
  type StoredPlatformConfig,
  type PlatformIntegrationStoreDeps,
  recordInstanceVerification,
  type InstanceStoreDeps,
  ExternalSourceService,
} from '@markus/org-manager';
import { MessageRouter, PLATFORM_MANIFESTS, setHttpFetch, getManifest, RepoBindingLookup, MAIN_CONVERSATION_KEY, resolveCardActionValue, ConnectionTestRegistry, type PlatformField, type PlatformManifest } from '@markus/comms';
import { setupOutboundDispatch } from './outbound.js';
import { buildImInboundOrigin, buildImInboundWorkUnitRef } from './im-inbound-origin.js';
import { buildApprovalCardResolution, cardActorFields, scheduleCardRewrite } from './approval-card.js';
import { initStartupLogger, startupLog, startupBlank, startupSection, closeStartupLogger, getStartupLogFile } from '../utils/logger.js';
import { openBrowserAfterHealthCheck } from '../utils/browser.js';
import { scheduleBackgroundMaintenance } from '../background-maintenance.js';
import { StartupProgress } from '../utils/startupProgress.js';

const log = createLogger('cli');

// ─── Manifest-driven platform startup (issue #340) ────────────────────────────
//
// `markus start` no longer branches per platform: it walks `PLATFORM_MANIFESTS`
// (`@markus/comms`), resolves each platform's config and connects whatever is
// enabled. Adding a platform is a data change in the registry — never an edit
// here; `test/commands-start-platforms.test.ts` pins that invariant.
// Design write-up: docs/architecture/messaging-gateway.md §4.3.

/** One platform's connection outcome — drives startup logs and the progress text. */
export interface PlatformStartupResult {
  id: string;
  label: string;
  connected: boolean;
  error?: string;
}

export interface ConnectPlatformsOptions {
  router: MessageRouter;
  manifests: readonly PlatformManifest[];
  config: MarkusConfig;
  /**
   * Config values computed at runtime, keyed by platform id. Only platforms whose
   * config cannot be static need an entry; a newly added platform needs none.
   */
  runtimeConfig?: Record<string, Record<string, unknown>>;
  /**
   * Persisted bot instances for this org (`platform_instances` rows). When a
   * platform has any, **they** define its connections — one adapter per row, each
   * on its own credentials; the legacy path below is skipped for that platform.
   * This is the "iterate instances, not platforms" traversal (G2, design §4.2).
   */
  instances?: readonly PersistedBotInstance[];
  /**
   * Persisted (Settings-API) config per platform, keyed by platform id — the
   * **legacy** `integrations` fallback, consulted only for a platform that has no
   * instance row. When a value is present here the platform was configured
   * through the UI, and it must win over the read-only `markus.json` bootstrap —
   * otherwise "saved in Settings" and "running" would drift apart. `enabled` is
   * the row's toggle; `undefined` means "no stored row", i.e. fall back to
   * field-based enablement.
   */
  storedConfig?: (platformId: string) => StoredPlatformConfig | undefined;
}

/**
 * Minimal shape of a persisted bot instance (`platform_instances` row) as startup
 * needs it. Structural, so a storage row is assignable without a cast.
 */
export interface PersistedBotInstance {
  id: string;
  platform: string;
  label: string;
  /** Raw stored config (credentials); merged with file/env/runtime at resolution. */
  config?: unknown;
  enabled?: boolean;
}

/** Env var for a platform field: (feishu, appId) → FEISHU_APP_ID. */
function manifestEnvKey(platformId: string, fieldKey: string): string {
  const snake = fieldKey.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  return `${platformId.toUpperCase()}_${snake}`;
}

/** Coerce a raw config value to the field's declared type; empty ⇒ undefined. */
function coerceFieldValue(field: PlatformField, raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') return undefined;
  switch (field.type) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      return ['true', '1', 'yes', 'on'].includes(String(raw).toLowerCase());
    default:
      return typeof raw === 'string' ? raw : String(raw);
  }
}

/**
 * Resolve one platform's config from the config file (`integrations[<id>]`) and the
 * environment, then overlay runtime-computed values. Manifest `field.default` is
 * intentionally NOT applied — it is the settings *form* default, while the adapter
 * owns its own runtime defaults (see the design doc §3).
 */
function resolveManifestConfig(
  manifest: PlatformManifest,
  sections: Record<string, unknown>,
  runtime: Record<string, unknown> | undefined,
  stored: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const section = sections[manifest.id];
  const fromFile = section && typeof section === 'object' ? (section as Record<string, unknown>) : {};
  const fromStore = stored ?? {};
  const resolved: Record<string, unknown> = {};
  for (const field of manifest.fields) {
    const raw = fromStore[field.key] ?? fromFile[field.key] ?? process.env[manifestEnvKey(manifest.id, field.key)];
    const value = coerceFieldValue(field, raw);
    if (value !== undefined) resolved[field.key] = value;
  }
  return runtime ? { ...resolved, ...runtime } : resolved;
}

/**
 * A platform is on when it is default-on, or it was actually configured: every
 * required field resolved. When a platform declares no required field (all knobs
 * optional) it stays off until at least one value is provided — never silently on.
 *
 * Only fields that are *needed to connect* count. A routing field (`agentId`)
 * cannot be a connection credential, so it must not gate the transport: a bot
 * whose credentials are configured has to connect even if nobody has picked its
 * answering agent yet — otherwise making that field required would silently take
 * an existing install offline.
 */
function isManifestEnabled(manifest: PlatformManifest, resolved: Record<string, unknown>): boolean {
  if (manifest.defaultEnabled) return true;
  const required = manifest.fields.filter((f) => f.required && f.type !== 'agent');
  if (required.length === 0) return Object.keys(resolved).length > 0;
  return required.every((f) => resolved[f.key] !== undefined);
}

/**
 * Display label for a bot: the manifest name, disambiguated by the instance label
 * when there is one. The implicit legacy bot (`label === 'default'`) keeps the
 * bare manifest name, so pre-G2 logs and progress text are unchanged.
 */
function botLabel(manifest: PlatformManifest, instanceLabel: string): string {
  return !instanceLabel || instanceLabel === 'default'
    ? manifest.label
    : `${manifest.label} (${instanceLabel})`;
}

/**
 * The one "make this bot match its persisted config" operation.
 *
 * Startup and the Settings API both funnel through here, so a bot that existed
 * at boot and a bot saved afterwards cannot take different code paths — the
 * structural fix for "a newly configured bot needs a restart before it works".
 *
 * Registers the adapter on first use (setup only ever registered at boot, which
 * is why a bot created later had no adapter to connect), then connects it; when
 * the bot is off or unconfigured it is dropped instead, so a disabled or deleted
 * bot cannot keep a live socket.
 */
async function applyInstanceConfig(
  router: MessageRouter,
  manifest: PlatformManifest,
  instanceId: string,
  resolved: Record<string, unknown>,
  enabled: boolean,
): Promise<boolean> {
  if (!enabled) {
    await router.unregisterInstance(instanceId);
    return false;
  }
  if (!router.hasInstance(instanceId)) {
    router.registerAdapter(manifest.createAdapter(), instanceId);
  }
  return router.connectInstance(instanceId, { platform: manifest.id, ...resolved, instanceId });
}

/**
 * Structural view of the persisted bot rows the reconciler needs (`platform_instances`).
 * Narrow on purpose: a storage row is assignable without a cast, and tests can
 * pass a literal.
 */
export interface ReconcilableInstanceRepo {
  findById(id: string): PersistedBotInstance | undefined;
  listByPlatform(orgId: string, platform: string): PersistedBotInstance[];
}

export interface CreateInstanceReconcilerOptions {
  router: MessageRouter;
  /**
   * The manifests to reconcile against — the **same list** startup is given, so
   * the two paths can never disagree about a platform's fields. Falls back to the
   * global registry only when omitted.
   */
  manifests?: readonly PlatformManifest[];
  /** Desired state: the persisted bot rows. Absent ⇒ nothing can be reconciled. */
  instanceRepo?: ReconcilableInstanceRepo;
  orgId: string;
  /** `markus.json` `integrations` section — the read-only bootstrap fallback. */
  sections?: Record<string, unknown>;
  /** Persisted platform-level (legacy) values, when the caller has just saved some. */
  storedPlatformValues?: (platformId: string) => Record<string, unknown> | undefined;
}

/**
 * Runtime reconciliation of a bot's live adapter against its persisted config.
 *
 * The adapter set is *derived* state — it must equal what the instance rows say.
 * Startup derives it once; these two entry points re-derive it after a change, so
 * saving Settings takes effect immediately instead of at the next restart. Keep
 * the mapping 1:1 — one method per way the desired state can change.
 */
export interface InstanceReconciler {
  /** Re-derive one bot from its row (or drop it when the row is gone/disabled). */
  syncInstance(instanceId: string): Promise<void>;
  /** Re-derive a platform: every instance of it, or the legacy implicit bot. */
  syncPlatform(platform: string, overrides?: Record<string, unknown>): Promise<void>;
}

/**
 * Build the runtime reconciler. It reads the same inputs startup does
 * (`sections` = markus.json bootstrap, row config = stored credentials), so the
 * two can never disagree about what a bot's config *is*.
 */
export function createInstanceReconciler(opts: CreateInstanceReconcilerOptions): InstanceReconciler {
  const { router, instanceRepo, orgId } = opts;
  const sections = opts.sections ?? {};
  // Same resolution order as startup: the injected list first, registry second.
  const manifestIndex = new Map((opts.manifests ?? []).map((manifest) => [manifest.id, manifest]));
  const manifestOf = (platformId: string): PlatformManifest | undefined =>
    manifestIndex.get(platformId) ?? getManifest(platformId);

  const configOf = (row: PersistedBotInstance | undefined): Record<string, unknown> =>
    row?.config && typeof row.config === 'object' ? (row.config as Record<string, unknown>) : {};

  const syncInstance = async (instanceId: string): Promise<void> => {
    const row = instanceRepo?.findById(instanceId);
    const manifest = row ? manifestOf(row.platform) : undefined;
    // Deleted row or unknown platform ⇒ the live adapter must go too, or a
    // removed bot keeps a socket and a stale entry in `getInstances`.
    if (!row || !manifest) {
      await router.unregisterInstance(instanceId);
      return;
    }
    const resolved = resolveManifestConfig(manifest, sections, undefined, configOf(row));
    const enabled = row.enabled !== false && isManifestEnabled(manifest, resolved);
    await applyInstanceConfig(router, manifest, instanceId, resolved, enabled);
  };

  const syncPlatform = async (platform: string, overrides?: Record<string, unknown>): Promise<void> => {
    const rows = instanceRepo?.listByPlatform(orgId, platform) ?? [];
    if (rows.length > 0) {
      // Instances define this platform's connections (design §4.2) — re-derive
      // each one rather than patching a platform-level adapter that no longer
      // owns the connection.
      for (const row of rows) await syncInstance(row.id);
      return;
    }
    // Legacy fallback: no instance row ⇒ the implicit bot whose id is the
    // platform id. Freshly saved values ride in as an overlay (they win over the
    // bootstrap file), matching the old reconnect-the-platform behaviour.
    const manifest = manifestOf(platform);
    if (!manifest) {
      await router.unregisterInstance(platform);
      return;
    }
    const stored = opts.storedPlatformValues?.(platform);
    const resolved = resolveManifestConfig(manifest, sections, overrides, stored);
    await applyInstanceConfig(router, manifest, platform, resolved, isManifestEnabled(manifest, resolved));
  };

  return { syncInstance, syncPlatform };
}

/**
 * Build, register and connect every enabled bot in `manifests`.
 *
 * A **platform** is a manifest; a **bot** is one instance of it. This walks the
 * persisted instances first — one adapter per row, each on its own credentials —
 * and only falls back to the legacy platform path (the `integrations` row +
 * `markus.json` + env) for a platform that has no instance row. The legacy
 * fallback registers a single implicit instance whose id is the platform id,
 * which is byte-for-byte the pre-instance behaviour (design §4.2, §5.2 step 4).
 *
 * One bot failing never blocks the rest (issue #340 degradation rules).
 */
export async function connectConfiguredPlatforms(opts: ConnectPlatformsOptions): Promise<PlatformStartupResult[]> {
  const { router, manifests, config, runtimeConfig, storedConfig, instances } = opts;
  const sections = (config.integrations ?? {}) as Record<string, unknown>;
  const results: PlatformStartupResult[] = [];

  // Persisted instances grouped by platform, so each manifest sees only its own.
  const byPlatform = new Map<string, PersistedBotInstance[]>();
  for (const instance of instances ?? []) {
    const list = byPlatform.get(instance.platform);
    if (list) list.push(instance);
    else byPlatform.set(instance.platform, [instance]);
  }

  const connectOne = async (
    manifest: PlatformManifest,
    instanceId: string,
    label: string,
    resolved: Record<string, unknown>,
  ): Promise<void> => {
    try {
      // `connectOne` is only ever called for a bot that should be up, so the
      // enablement decision is already made by the caller.
      const connected = await applyInstanceConfig(router, manifest, instanceId, resolved, true);
      results.push({ id: instanceId, label, connected });
    } catch (error) {
      results.push({ id: instanceId, label, connected: false, error: String(error) });
    }
  };

  for (const manifest of manifests) {
    const rows = byPlatform.get(manifest.id) ?? [];

    if (rows.length > 0) {
      for (const row of rows) {
        const rowConfig =
          row.config && typeof row.config === 'object' ? (row.config as Record<string, unknown>) : {};
        const resolved = resolveManifestConfig(manifest, sections, runtimeConfig?.[manifest.id], rowConfig);
        // A row switched off, or one whose required fields do not resolve, is
        // skipped — never connected half-configured.
        if (row.enabled === false || !isManifestEnabled(manifest, resolved)) continue;
        await connectOne(manifest, row.id, botLabel(manifest, row.label), resolved);
      }
      continue;
    }

    // Legacy fallback: no instance row ⇒ the implicit single bot, id = platform id.
    const stored = storedConfig?.(manifest.id);
    const resolved = resolveManifestConfig(manifest, sections, runtimeConfig?.[manifest.id], stored?.values);
    if (!isManifestEnabled(manifest, resolved) || stored?.enabled === false) continue;
    await connectOne(manifest, manifest.id, manifest.label, resolved);
  }

  return results;
}

export interface ApplyBindingsOptions {
  router: MessageRouter;
  /** Persisted integrations repo. Structural typing keeps this storage-agnostic. */
  repo?: PlatformStoreDeps['repo'];
  orgId: string;
  /** Read-only legacy fallback, forwarded to `loadPlatformBindings`. */
  bootstrap?: (platform: string) => Record<string, unknown>;
}

/**
 * Apply the persisted platform→agent bindings to the router at startup.
 *
 * Runs right after {@link connectConfiguredPlatforms} so the router is bound in
 * the same window the adapters come up — before the first inbound message can be
 * routed. Returns the number of bindings applied (0 is a valid, quiet outcome:
 * a fresh install binds nothing and inbound stays a loud no-op until configured).
 */
export function applyPersistedPlatformBindings(opts: ApplyBindingsOptions): number {
  const bindings = loadPlatformBindings({
    orgId: opts.orgId,
    repo: opts.repo,
    bootstrap: opts.bootstrap,
  });
  for (const binding of bindings) {
    opts.router.bindPlatformAgent(binding.agentId, binding.platform);
  }
  if (bindings.length > 0) {
    log.info(`Bound ${bindings.length} platform(s) to agents at startup`, {
      bindings: bindings.map((b) => `${b.platform}→${b.agentId}`).join(', '),
    });
  }
  return bindings.length;
}

export function registerStartCommand(program: Command) {
  program
    .command('start')
    .description('Start the Markus server (auto-initializes on first run)')
    .option('--setup', 'Force re-run the interactive setup wizard before starting')
    .action(async (opts) => {
      const globalOpts = program.optsWithGlobals();
      const configPath = globalOpts.config ?? getDefaultConfigPath();

      // Auto-detect first run: no config file → run setup wizard (non-interactive
      // so it won't hang when stdin isn't available, e.g. under concurrently/CI).
      if (opts.setup || !existsSync(configPath)) {
        if (!existsSync(configPath)) {
          console.log('  No configuration found — auto-configuring from environment...\n');
        }
        const { quickInit } = await import('./init.js');
        await quickInit({ nonInteractive: true });
      }

      const config = loadConfig(globalOpts.config);
      await startServer(config, { port: globalOpts.port, config: globalOpts.config });
    });
}

export async function createServices(config: ReturnType<typeof loadConfig>) {
  const templateDirs = allTemplateDirs('roles');
  if (templateDirs.length === 0) templateDirs.push(resolveTemplatesDir('roles'));
  const roleLoader = new RoleLoader(templateDirs);

  const providerConfigs: Record<string, LLMProviderConfig> = {};
  let defaultProvider = config.llm.defaultProvider;
  const llmTimeoutMs = Number(process.env['LLM_TIMEOUT_MS']) || config.llm.timeoutMs || undefined;
  const llmStreamTimeoutMs = Number(process.env['LLM_STREAM_TIMEOUT_MS']) || undefined;
  const providerMeta = new Map(PROVIDERS.map((p) => [p.id, p]));
  const envPrefix = (id: string) => id.toUpperCase().replace(/-/g, '_');

  // Markus Cloud — OpenRouter member key only (chat + search). The key lives in
  // the canonical secret store (~/.markus/.env); config keeps only a reference.
  const markusCfg = config.llm.providers['markus'] ?? {};
  const legacyMarkusKey = markusCfg.apiKey?.startsWith('sk-or-')
    ? markusCfg.apiKey
    : (markusCfg.apiKey && !/^markus[_-]/i.test(markusCfg.apiKey) ? markusCfg.apiKey : '');
  const markusOrKey = process.env['MARKUS_OPENROUTER_KEY'] || legacyMarkusKey;
  if (markusOrKey) {
    const cfgBaseUrl = markusCfg.baseUrl ?? '';
    const markusOrBase =
      (cfgBaseUrl && !/localhost:8787|127\.0\.0\.1:8787|workers\.dev|markus-proxy/i.test(cfgBaseUrl))
        ? cfgBaseUrl
        : 'https://openrouter.ai/api/v1';

    let markusModelsUrl = markusCfg.modelsUrl ?? process.env['MARKUS_MODELS_URL'] ?? '';
    // Prefer www — apex markus.global 307-redirects and Node fetch drops Authorization.
    const hubBase = (config.hub?.url || process.env['MARKUS_HUB_URL'] || 'https://www.markus.global')
      .replace(/\/+$/, '')
      .replace(/^https?:\/\/markus\.global$/i, 'https://www.markus.global');
    if (!markusModelsUrl && hubBase) {
      markusModelsUrl = `${hubBase}/api/models/live/markus`;
    }
    if (markusModelsUrl) {
      try {
        const mu = new URL(markusModelsUrl);
        if (mu.hostname === 'markus.global') {
          mu.hostname = 'www.markus.global';
          markusModelsUrl = mu.toString().replace(/\/$/, '');
        }
        const hu = new URL(hubBase.includes('://') ? hubBase : `https://${hubBase}`);
        if (mu.host !== hu.host) {
          markusModelsUrl = `${hubBase}/api/models/live/markus`;
        }
      } catch { /* keep */ }
    }

    const prev = markusCfg;
    const needPersist =
      (markusModelsUrl && markusModelsUrl !== (prev.modelsUrl ?? ''))
      || (markusOrBase && markusOrBase !== (prev.baseUrl ?? ''))
      || !!prev.apiKey            // legacy plaintext on disk → migrate to the store
      || !prev.apiKeyEnv          // or the env reference is missing
      || !!(prev.subscriptionKey || prev.proxyUrl);
    if (needPersist) {
      try {
        // Secret → canonical store; config keeps only the reference.
        setEnvValue('MARKUS_OPENROUTER_KEY', markusOrKey);
        saveConfig({
          llm: {
            providers: {
              markus: {
                apiKey: null, // never persist plaintext
                apiKeyEnv: 'MARKUS_OPENROUTER_KEY',
                baseUrl: markusOrBase,
                ...(markusModelsUrl ? { modelsUrl: markusModelsUrl } : {}),
                ...(prev.model ? { model: prev.model } : {}),
              },
            },
          },
        } as any);
        log.info('Persisted Markus OpenRouter credentials', {
          modelsUrl: markusModelsUrl,
          baseUrl: markusOrBase,
          hasOrKey: true,
        });
      } catch (err) {
        log.warn('Failed to persist Markus config', { error: String(err) });
      }
    }

    process.env['MARKUS_OPENROUTER_KEY'] = markusOrKey;
    process.env['MARKUS_OPENROUTER_BASE'] = markusOrBase;
    delete process.env['MARKUS_SUBSCRIPTION_KEY'];
    delete process.env['MARKUS_PROXY_URL'];
    delete process.env['MARKUS_SEARCH_URL'];
    if (markusModelsUrl && !process.env['MARKUS_MODELS_URL']) {
      process.env['MARKUS_MODELS_URL'] = markusModelsUrl;
    }

    // Hub JWT + canonical www origin — required for POST /api/user/cu/sync.
    // modelsUrl often uses apex markus.global which 307→www and drops Authorization.
    const hubTokenPath = join(homedir(), '.markus', 'hub-token');
    const hubToken = existsSync(hubTokenPath)
      ? readFileSync(hubTokenPath, 'utf-8').trim()
      : (process.env['MARKUS_HUB_TOKEN'] || '');
    const hubUrl = (config.hub?.url || process.env['MARKUS_HUB_URL'] || 'https://www.markus.global')
      .replace(/\/+$/, '');

    providerConfigs['markus'] = {
      provider: 'markus',
      model: markusCfg.model ?? '',
      apiKey: markusOrKey,
      baseUrl: markusOrBase,
      ...(markusModelsUrl ? { modelsUrl: markusModelsUrl } : {}),
      hubUrl,
      ...(hubToken ? { hubToken } : {}),
      timeoutMs: llmTimeoutMs,
      ...(llmStreamTimeoutMs ? { streamTimeoutMs: llmStreamTimeoutMs } : {}),
    };
  } else if (config.llm.defaultProvider === 'markus') {
    log.warn(
      'Markus Cloud AI is set as the default provider but no OpenRouter member key is configured. ' +
      'Sign in to Markus Hub to obtain credentials.',
    );
  }

  // Load every provider from markus.json (+ env fallbacks). Previously only a
  // hardcoded subset was wired on boot, so Google/Ollama/DashScope/custom
  // providers saved via Settings vanished after restart (#244).
  const candidateNames = new Set<string>([
    ...Object.keys(config.llm.providers ?? {}),
    ...PROVIDERS.map((p) => p.id),
  ]);
  candidateNames.delete('markus');

  for (const name of candidateNames) {
    const cfg = config.llm.providers[name] ?? {};
    const meta = providerMeta.get(name);
    const prefix = envPrefix(name);

    if (name === 'ollama') {
      // Ollama has no API key: the only evidence that the user set it up is an
      // explicit baseUrl/model in markus.json or an OLLAMA_* env var. The
      // registry default (http://localhost:11434) is a fallback *address*, not
      // intent — using it as the wiring condition registers a phantom provider
      // on every boot and makes Settings report ollama as configured on
      // machines that never installed it. OllamaProvider itself falls back to
      // that address, so it must not be needed here.
      const envBaseUrl = process.env['OLLAMA_BASE_URL'];
      const envModel = process.env['OLLAMA_MODEL'];
      const baseUrl = cfg.baseUrl ?? envBaseUrl;
      const model =
        cfg.model
        ?? envModel
        ?? meta?.defaultModel
        ?? 'llama3';
      if (baseUrl || cfg.model || envModel) {
        providerConfigs['ollama'] = {
          provider: 'ollama',
          model,
          ...(baseUrl ? { baseUrl } : {}),
          timeoutMs: llmTimeoutMs,
          ...(llmStreamTimeoutMs ? { streamTimeoutMs: llmStreamTimeoutMs } : {}),
        };
      }
      continue;
    }

    // Secret precedence — uniform across the platform: an env value (process
    // env, incl. the canonical `~/.markus/.env`) wins, then the config's
    // `apiKeyEnv` indirection, then — LEGACY, read-only — a raw `apiKey` stored
    // in markus.json by older clients. Writes always go to `~/.markus/.env`
    // (referenced by name); plaintext config keys are never written again.
    const apiKey =
      (cfg.apiKeyEnv ? process.env[cfg.apiKeyEnv] : undefined)
      ?? (meta ? process.env[meta.envKey] : undefined)
      ?? process.env[`${prefix}_API_KEY`]
      ?? cfg.apiKey;
    if (!apiKey) continue;
    if (cfg.apiKey && !cfg.apiKeyEnv) {
      log.warn(
        'Provider apiKey read from markus.json (legacy plaintext). Move it to ~/.markus/.env; the config value is read-only from now on.',
        { provider: name },
      );
    }

    const model =
      cfg.model
      ?? process.env[`${prefix}_MODEL`]
      ?? meta?.defaultModel
      ?? (name === 'anthropic' ? config.llm.defaultModel : undefined)
      ?? '';
    const baseUrl =
      cfg.baseUrl
      ?? process.env[`${prefix}_BASE_URL`]
      ?? meta?.baseUrl;

    providerConfigs[name] = {
      // Name may be a known LLMProvider or a custom OpenAI-compatible id.
      provider: name as LLMProviderConfig['provider'],
      model,
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      timeoutMs: llmTimeoutMs,
      ...(llmStreamTimeoutMs ? { streamTimeoutMs: llmStreamTimeoutMs } : {}),
    };
  }

  // Do NOT let a merely env-detected provider hijack the default. The configured
  // default is the user's intent (factory default = markus); when it has no
  // usable config yet the router transparently falls back to any available
  // provider at call time. We only auto-pick when nothing was configured at all,
  // and prefer Markus Cloud over an arbitrary env provider.
  if (!providerConfigs[defaultProvider] && !defaultProvider) {
    defaultProvider = providerConfigs['markus'] ? 'markus' : Object.keys(providerConfigs)[0];
  }

  const llmRouter = LLMRouter.createDefault(providerConfigs, defaultProvider);

  // Apply enabled/disabled state from config
  for (const [name, provCfg] of Object.entries(config.llm.providers)) {
    if (provCfg.enabled === false) {
      llmRouter.setProviderEnabled(name, false);
    }
  }

  // Apply auto-fallback setting (router defaults to off — fail loud)
  if (typeof config.llm.autoFallback === 'boolean') {
    llmRouter.setAutoFallback(config.llm.autoFallback);
  }

  // Apply capability routing config
  if (config.llm.capabilityRouting) {
    llmRouter.setCapabilityRouting(config.llm.capabilityRouting);
  }
  if (config.llm.routingDefaultModel) {
    llmRouter.setRoutingDefaultModel(config.llm.routingDefaultModel);
  }
  if (config.llm.routingDefaultReasoningEffort) {
    llmRouter.setRoutingDefaultReasoningEffort(
      config.llm.routingDefaultReasoningEffort as ReasoningEffortLevel,
    );
  }

  // Load custom models from config
  if (config.llm.customModels) {
    for (const [providerName, models] of Object.entries(config.llm.customModels)) {
      for (const model of models) {
        llmRouter.addCustomModel(providerName, model as any);
      }
    }
  }

  // Wire LLM audit logging
  const llmLogger = new LLMLogger();
  llmRouter.setLogCallback((entry: LLMLogEntry) => llmLogger.log(entry));

  const skillDirs = allTemplateDirs('skills');
  const skillRegistry = await createDefaultSkillRegistry({
    extraSkillDirs: skillDirs,
  });

  const storage = await initStorage(config.database?.url);

  const markusDataDir = join(homedir(), '.markus');
  const sharedDataDir = join(markusDataDir, 'shared');

  const taskService = new TaskService();
  taskService.setSharedDataDir(sharedDataDir);
  if (storage) {
    taskService.setTaskRepo(storage.taskRepo);
    taskService.setTaskLogRepo(storage.taskLogRepo);
    if (storage.executionStreamRepo) {
      taskService.setExecutionStreamRepo(storage.executionStreamRepo);
    }
    if (storage.taskCommentRepo) {
      taskService.setTaskCommentRepo(storage.taskCommentRepo);
    }
    if (storage.requirementCommentRepo) {
      taskService.setRequirementCommentRepo(storage.requirementCommentRepo);
    }
    if (storage.statusTransitionRepo) {
      taskService.setStatusTransitionRepo(storage.statusTransitionRepo);
    }
    taskService.setUserNameLookup((userId: string) => {
      try {
        const user = storage!.userRepo.findById(userId);
        return user?.name ?? user?.email ?? null;
      } catch { return null; }
    });
    await taskService.loadFromDB('default');
    taskService.startTimeoutChecker();
  }

  // Inject Feishu MCP server whenever credentials are available
  const mcpServers = { ...config.mcpServers };
  const feishuIntegration = config.integrations?.feishu;
  const feishuAppId = feishuIntegration?.appId ?? process.env['FEISHU_APP_ID'];
  const feishuAppSecret = feishuIntegration?.appSecret ?? process.env['FEISHU_APP_SECRET'];
  if (feishuAppId && feishuAppSecret) {
    const presets = feishuIntegration?.mcp?.presets ?? ['preset.default', 'preset.calendar.default', 'preset.task.default', 'preset.im.default', 'preset.base.batch'];
    let larkMcpBin: string;
    try {
      const esmRequire = createRequire(import.meta.url);
      const pkgPath = esmRequire.resolve('@larksuiteoapi/lark-mcp/package.json');
      larkMcpBin = join(dirname(pkgPath), 'dist', 'cli.js');
    } catch {
      larkMcpBin = '';
    }
    const baseArgs = [
      'mcp',
      '-a', feishuAppId,
      '-s', feishuAppSecret,
      '-t', presets.join(','),
      '--token-mode', 'tenant_access_token',
    ];
    if (larkMcpBin && existsSync(larkMcpBin)) {
      mcpServers['feishu-lark'] = {
        command: 'node',
        args: [larkMcpBin, ...baseArgs],
      };
    } else {
      mcpServers['feishu-lark'] = {
        command: 'npx',
        args: ['-y', '@larksuiteoapi/lark-mcp', ...baseArgs],
      };
    }
    log.info('Feishu MCP server configured', { presets, localBin: !!larkMcpBin });
  }

  // The Feishu tool's default destination is a *notification-related* field, so
  // it reads the same single source as the outbound dispatcher: the DB
  // `platform_instances.config` that Settings writes. The legacy `markus.json`
  // `integrations.feishu.notifyChatId` / `notifyOpenId` read is gone (R2), so
  // the file no longer shadows the DB for this fact.
  const feishuNotifyConfig = (storage?.platformInstanceRepo?.listByOrg('default') ?? []).find(
    (instance: { platform: string; config?: Record<string, unknown> | null }) => instance.platform === 'feishu',
  )?.config;
  const feishuToolsConfig = (feishuAppId && feishuAppSecret)
    ? {
        appId: feishuAppId,
        appSecret: feishuAppSecret,
        domain: feishuIntegration?.domain,
        defaultChatId:
          typeof feishuNotifyConfig?.['notifyChatId'] === 'string'
            ? (feishuNotifyConfig['notifyChatId'] as string)
            : undefined,
        defaultOpenId:
          typeof feishuNotifyConfig?.['notifyOpenId'] === 'string'
            ? (feishuNotifyConfig['notifyOpenId'] as string)
            : undefined,
      }
    : undefined;

  const agentManager = new AgentManager({
    llmRouter,
    roleLoader,
    dataDir: join(markusDataDir, 'agents'),
    sharedDataDir,
    skillRegistry,
    taskService,
    mcpServers,
    feishuToolsConfig,
  });

  if (config.agent?.maxToolIterations) {
    agentManager.maxToolIterations = config.agent.maxToolIterations;
  }
  // 并发处理配置：从 markus.json 读回 → AgentManager 单一事实源。
  // 必须在 orgService.loadFromDB 之前设置：恢复的 agent 会以
  // row.concurrent ?? manager._concurrentConfig 取值（agent-manager L2350），
  // 故此处赋值即可让「重启后仍按设置值并发」成立（修复「改了没用/重启即丢」）。
  if (config.agent?.concurrent) {
    agentManager.concurrentConfig = config.agent.concurrent;
  }
  // 每个 agent 的任务上限（智能体设置 → 任务上限）：从 markus.json 读回 →
  // AgentManager 单一事实源。TaskService.checkTaskLimits 读取该值，未设置时回退
  // 治理策略默认值。赋值必须早于任何任务创建；与并发配置同处启动早期。
  if (typeof config.agent?.maxPendingTasksPerAgent === 'number') {
    agentManager.maxPendingTasksPerAgent = config.agent.maxPendingTasksPerAgent;
  }
  // 每个 agent 的待审需求提案上限（同一个「每 agent 待办队列」策略族）。
  // 必须读回，否则设置页存了 markus.json 但重启后失效 —— 「改了没用」类缺陷。
  if (typeof config.agent?.maxPendingRequirementProposals === 'number') {
    agentManager.maxPendingRequirementProposals = config.agent.maxPendingRequirementProposals;
  }
  if (config.codingTools) {
    agentManager.setCodingToolsConfig(config.codingTools);
  }
  if (config.browser?.bringToFront !== undefined) {
    agentManager.setBrowserBringToFront(config.browser.bringToFront);
  }
  if (config.browser?.autoCloseTabs !== undefined) {
    agentManager.setBrowserAutoCloseTabs(config.browser.autoCloseTabs);
  }
  if (config.browser?.remoteDebuggingPort) {
    agentManager.setBrowserRemoteDebuggingPort(config.browser.remoteDebuggingPort);
  }
  if (config.browser?.autoClickAllowDialog) {
    agentManager.setBrowserAutoClickAllowDialog(true);
  }
  if (config.browser?.mode === 'embedded' || config.browser?.mode === 'system-chrome') {
    agentManager.setBrowserMode(config.browser.mode);
  }
  agentManager.startBrowserBridge(config.browser?.extensionBridgePort);

  taskService.setAgentManager(agentManager);

  const orgService = new OrganizationService(agentManager, roleLoader, storage ?? undefined);
  taskService.setOrgService(orgService);

  const bootstrapOwnerId = userId();
  await orgService.createOrganization(config.org.name, bootstrapOwnerId, 'default');

  orgService.addHumanUser('default', 'Owner', 'owner', { id: bootstrapOwnerId });

  const hitlService = new HITLService();
  hitlService.setOrgService(orgService);
  taskService.setHITLService(hitlService);
  const licenseService = new LicenseService(config.hub?.url);
  const telemetryService = new TelemetryService(config.hub?.url ?? 'https://markus.global', licenseService.getInstanceId());
  const billingService = new BillingService();
  billingService.setOrgPlan('default', licenseService.getPlan());
  const auditService = new AuditService();
  taskService.setAuditService(auditService);
  if (storage?.auditRepo) {
    auditService.setRepository(storage.auditRepo);
  }

  return {
    agentManager,
    orgService,
    taskService,
    roleLoader,
    llmRouter,
    skillRegistry,
    hitlService,
    billingService,
    licenseService,
    telemetryService,
    auditService,
    bootstrapOwnerId,
  };
}

/**
 * Headless server startup — no progress UI, no blocking, no browser open.
 * Used by Electron desktop app and programmatic embedding.
 */
export async function startServerHeadless(
  config: ReturnType<typeof loadConfig>,
  values: { port?: unknown; config?: unknown; onProgress?: (step: string, message: string) => void },
): Promise<BackendInstance> {
  const instance = await startServerCore(config, values, { headless: true });
  return instance!;
}

interface StartServerCoreOptions {
  headless?: boolean;
}

async function startServer(config: ReturnType<typeof loadConfig>, values: Record<string, unknown>) {
  await startServerCore(config, values, { headless: false });
}

async function startServerCore(
  config: ReturnType<typeof loadConfig>,
  values: { port?: unknown; config?: unknown; onProgress?: (step: string, message: string) => void },
  opts: StartServerCoreOptions,
): Promise<BackendInstance | undefined> {
  const headless = opts.headless ?? false;
  const onProgress = values.onProgress;

  // Initialize startup logger first — all startup output goes to file AND console
  const logPath = initStartupLogger();

  // ── Self-heal / crash attribution (SS-3) ─────────────────────────────────
  // Report any unclean exit from the PREVIOUS process so a silent crash isn't
  // mistaken for a normal stop. Then install fault handlers for THIS run and
  // start a memory watermark sampler (OOM is a common cause of the "exited
  // with no obvious error" symptom from the 0.9.8 feedback loop).
  const uncleanReport = detectUncleanShutdown();
  if (uncleanReport.unclean) {
    const crash = uncleanReport.lastCrash;
    startupLog('WARN', `检测到上次进程为异常退出（崩溃/OOM/被杀）`);
    if (crash) {
      startupLog('WARN', `  原因: ${crash.reason} @ ${crash.timestamp}`);
      if (crash.message) startupLog('WARN', `  错误: ${crash.message}`);
      if (crash.signal) startupLog('WARN', `  信号: ${crash.signal}`);
      if (crash.exitCode !== undefined) startupLog('WARN', `  退出码: ${crash.exitCode}`);
      startupLog('WARN', `  RSS: ${crash.memory?.rssMb ?? '?'} MB, 堆: ${crash.memory?.heapUsedMb ?? '?'} MB`);
      if (crash.memory && crash.memory.rssMb > 0 && crash.memory.systemTotalMb > 0 &&
        crash.memory.rssMb / crash.memory.systemTotalMb > 0.6) {
        startupLog('WARN', `  ⚠ RSS 超过系统内存 60% — 高度疑似 OOM。请留意内存占用。`);
      }
    } else if (uncleanReport.lastAliveGapSec !== null) {
      startupLog('WARN', `  上次存活 ${uncleanReport.lastAliveGapSec}s 后无干净关闭记录（kill -9 / 断电 / 硬杀 疑似）`);
    }
  }

  // Crash guard: uncaughtException 会写崩溃报告并硬退出（交由 supervisor 拉起）；
  // unhandledRejection 写报告但不退出；SIGTERM/SIGINT 记录 clean shutdown。
  installCrashGuard({
    context: () => ({ version: APP_VERSION, host: 'cli-start' }),
  });
  // Explicitly mark this run as started (also records prior state for attribution).
  markRunStarted();

  // Memory watermark watchdog — unref'd so it never blocks process exit.
  const memWatchdog = memoryWatermarkWatchdog({
    intervalMs: 5000,
    rssLimitMb: 0, // 0 = 只采样/记录水位，不触发自动退出（告警由启动日志体现）
    heartbeatMs: 30000, // 每 30s 刷新 run-state 心跳，便于判断进程是否活着
    onAlarm: (w) => {
      startupLog('WARN', `内存超限告警 peakRSS=${w.peakRssMb}MB`);
    },
  });
  memWatchdog.start();

  // Boot the animated progress display (CLI only)
  const progress = headless ? null : new StartupProgress(logPath);
  progress?.start();

  // ── Step 0: Boot ──────────────────────────────────────────────────────────
  progress?.setActive(0);
  progress?.complete(0, 'markus CLI initialised');
  onProgress?.('boot', 'markus initialised');

  startupSection('Markus 启动');
  startupLog('INFO', `日志文件: ${logPath}`);

  // ── Startup phase timing (DIAGNOSTICS ONLY — no behaviour change) ───────────
  // Observed 2026-11-28: one launch took 20.7s to reach "API listening" while
  // the other two took 1.7s and 2.7s. That outlier happens when upgrading from a
  // much older install, i.e. somewhere between "正在启动服务" and the listen
  // line — but the log only carried the total, so the slow phase was unknowable
  // and any "fix" would have been a guess. These marks are written to the same
  // startup log the desktop splash launch produces, so a single slow boot is
  // enough to attribute the time.
  const timingStartedAt = Date.now();
  let timingLastMark = timingStartedAt;
  const markPhase = (name: string): void => {
    const now = Date.now();
    startupLog('INFO', `[timing] ${name} +${now - timingLastMark}ms (since boot ${now - timingStartedAt}ms)`);
    timingLastMark = now;
  };

  // ── Step 1: Config ─────────────────────────────────────────────────────────
  progress?.setActive(1);
  progress?.complete(1, `config loaded from ~/.markus/markus.json`);
  onProgress?.('config', 'config loaded');
  markPhase('config loaded');

  // LLM preflight check: warn if no VALID LLM API key is configured
  // "***" or other placeholder patterns are NOT valid keys
  const PLACEHOLDER_PATTERNS = ['***', 'your-', 'dummy', 'fake', 'test-key', 'replace-me'];
  const isPlaceholder = (key: string): boolean =>
    PLACEHOLDER_PATTERNS.some(p => key.toLowerCase().includes(p)) || key.length < 8;

  const configuredLLMProviders: string[] = [];
  const llmProviders = config.llm?.providers ?? {};
  for (const [name, cfg] of Object.entries(llmProviders)) {
    const key = (cfg as any)?.apiKey ?? process.env[`${name.toUpperCase()}_API_KEY`];
    if (key && !isPlaceholder(key)) configuredLLMProviders.push(name);
  }

  // ── Step 2: LLM Providers ──────────────────────────────────────────────────
  progress?.setActive(2);
  if (configuredLLMProviders.length > 0) {
    progress?.complete(2, `providers ready: ${configuredLLMProviders.join(', ')}`);
    for (const name of configuredLLMProviders) {
      startupLog('OK', `LLM Provider: ${name}`, (llmProviders[name] as any)?.model ?? 'default');
    }
  } else {
    progress?.fail(2, 'no valid LLM API key detected');
    startupLog('FAIL', '未检测到有效的 LLM API key', '*** 占位符不会被识别为有效 key');
    startupLog('INFO', '请选择配置方式:', '');
    startupLog('INFO', '  1. 在浏览器中配置  → http://localhost:8056');
    startupLog('INFO', '  2. 交互式配置    → 正在启动向导...');
    startupBlank();
    // Always use non-interactive mode during server startup — interactive
    // prompts can hang when stdin is shared (concurrently, CI, systemd, etc.).
    // Users who need interactive setup should run `markus init` first.
    const { quickInit } = await import('./init.js');
    startupLog('INFO', '自动从环境变量/已知配置导入 LLM 设置...');
    await quickInit({ nonInteractive: true });
    // Reload config after init
    const { loadConfig: reloadConfig } = await import('@markus/shared');
    const updatedConfig = reloadConfig(values['config'] as string | undefined);
    // Re-check after init
    for (const [name, cfg] of Object.entries(updatedConfig.llm?.providers ?? {})) {
      const key = (cfg as any)?.apiKey ?? process.env[`${name.toUpperCase()}_API_KEY`];
      if (key && !isPlaceholder(key)) configuredLLMProviders.push(name);
    }
    if (configuredLLMProviders.length > 0) {
      progress?.complete(2, `providers ready: ${configuredLLMProviders.join(', ')}`);
      startupLog('OK', 'LLM 配置成功', `已配置: ${configuredLLMProviders.join(', ')}`);
      startupBlank();
    } else {
      progress?.skip(2, 'LLM not configured — server will start with disabled provider');
      startupLog('WARN', '仍未配置有效的 LLM key', '服务将使用 disabled provider 启动');
      startupLog('INFO', '稍后可运行 markus init 或在 Web 设置中重新配置');
      startupBlank();
    }
  }

  // ── Step 3: Database ───────────────────────────────────────────────────────
  progress?.setActive(3);
  onProgress?.('llm', 'LLM providers configured');
  startupLog('INFO', '正在启动服务...');

  // Ensure `markus` is available in PATH for agents invoking it via shell_execute.
  // In npm-global mode: process.argv[1] is the installed binary (e.g. /usr/local/bin/markus)
  // In source-dev mode: node_modules/.bin contains the symlink
  const currentPath = process.env['PATH'] ?? '';
  const extraPaths: string[] = [];
  const selfBinDir = dirname(resolve(process.argv[1] ?? ''));
  if (selfBinDir && !currentPath.includes(selfBinDir)) extraPaths.push(selfBinDir);
  const cwdBin = join(process.cwd(), 'node_modules', '.bin');
  if (existsSync(cwdBin) && !currentPath.includes(cwdBin)) extraPaths.push(cwdBin);
  if (extraPaths.length > 0) {
    process.env['PATH'] = `${extraPaths.join(delimiter)}${delimiter}${currentPath}`;
  }

  // Propagate markus.json security settings into env so downstream services can read them
  if (config.security?.adminPassword && !process.env['ADMIN_PASSWORD']) {
    process.env['ADMIN_PASSWORD'] = config.security.adminPassword;
  }
  if (config.security?.gatewaySecret && !process.env['GATEWAY_SECRET']) {
    process.env['GATEWAY_SECRET'] = config.security.gatewaySecret;
  }

  // Propagate markus.json search API keys into env so web_search tool can read them
  if (config.integrations?.search?.serperApiKey && !process.env['SERPER_API_KEY']) {
    process.env['SERPER_API_KEY'] = config.integrations.search.serperApiKey;
  }
  if (config.integrations?.search?.tavilyApiKey && !process.env['TAVILY_API_KEY']) {
    process.env['TAVILY_API_KEY'] = config.integrations.search.tavilyApiKey;
  }
  if (config.integrations?.search?.bingApiKey && !process.env['BING_SEARCH_API_KEY']) {
    process.env['BING_SEARCH_API_KEY'] = config.integrations.search.bingApiKey;
  }
  if (config.integrations?.search?.googleSearchApiKey && !process.env['GOOGLE_SEARCH_API_KEY']) {
    process.env['GOOGLE_SEARCH_API_KEY'] = config.integrations.search.googleSearchApiKey;
  }
  if (config.integrations?.search?.googleSearchCx && !process.env['GOOGLE_SEARCH_CX']) {
    process.env['GOOGLE_SEARCH_CX'] = config.integrations.search.googleSearchCx;
  }
  if (config.integrations?.search?.serpApiKey && !process.env['SERPAPI_API_KEY']) {
    process.env['SERPAPI_API_KEY'] = config.integrations.search.serpApiKey;
  }
  if (config.integrations?.search?.braveApiKey && !process.env['BRAVE_SEARCH_API_KEY']) {
    process.env['BRAVE_SEARCH_API_KEY'] = config.integrations.search.braveApiKey;
  }
  if (config.integrations?.search?.exaApiKey && !process.env['EXA_API_KEY']) {
    process.env['EXA_API_KEY'] = config.integrations.search.exaApiKey;
  }
  if (config.integrations?.search?.bochaApiKey && !process.env['BOCHA_API_KEY']) {
    process.env['BOCHA_API_KEY'] = config.integrations.search.bochaApiKey;
  }
  // Markus-hosted search (OpenRouter member key): opt-out + BYOK disable list.
  if (config.integrations?.search?.useMarkusHosted === false) {
    process.env['MARKUS_SEARCH_ENABLED'] = '0';
  }
  if (config.integrations?.search?.markusSearchModel) {
    process.env['MARKUS_SEARCH_OR_MODEL'] = config.integrations.search.markusSearchModel;
  }
  {
    const s = config.integrations?.search ?? {};
    const disabled = (['serper', 'tavily', 'bing', 'google', 'serpapi', 'brave', 'exa', 'bocha'] as const)
      .filter(id => (s as Record<string, unknown>)[`${id}Enabled`] === false);
    if (disabled.length) process.env['SEARCH_DISABLED_PROVIDERS'] = disabled.join(',');
  }

  const apiPort = Number(values['port']) || config.server.apiPort;

  const {
    orgService,
    taskService,
    agentManager,
    llmRouter,
    skillRegistry,
    hitlService,
    billingService,
    licenseService,
    telemetryService,
    auditService,
    bootstrapOwnerId,
  } = await createServices(config);
  markPhase('services created (storage open + migrations + db self-heal)');
  progress?.complete(3, 'SQLite storage initialised');
  progress?.complete(4, `services ready: agent manager, task service, api server on :${apiPort}`);
  onProgress?.('services', `services ready on :${apiPort}`);

  const apiServer = new APIServer(orgService, taskService, apiPort);
  apiServer.setSkillRegistry(skillRegistry);
  apiServer.setHITLService(hitlService);
  apiServer.setBillingService(billingService);
  apiServer.setLicenseService(licenseService);
  apiServer.setTelemetryService(telemetryService);
  apiServer.setAuditService(auditService);

  // session_rename tool → persist chat (cs_*) session titles to Sqlite and
  // broadcast so the Team chat History panel refreshes the title live.
  agentManager.setSessionTitleUpdater((sessionId, title) => {
    if (!storage?.chatSessionRepo) return;
    try {
      const updated = storage.chatSessionRepo.updateTitle(sessionId, title);
      apiServer.ws.broadcast({
        type: 'session:title_updated',
        payload: { sessionId, agentId: updated?.agentId, title: updated?.title ?? title },
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      log.warn('Failed to persist session title rename', { sessionId, error: String(err) });
    }
  });

  const projectService = new ProjectService();
  const storage = orgService.getStorage();
  if (storage?.notificationRepo) {
    hitlService.setNotificationRepo(storage.notificationRepo);
  }
  if (storage?.approvalRepo) {
    hitlService.setApprovalRepo(storage.approvalRepo);
  }
  if (storage?.projectRepo) {
    projectService.setProjectRepo(storage.projectRepo);
  }
  await projectService.loadFromDB('default');
  const knowledgeStore = new FileKnowledgeStore(join(homedir(), '.markus', 'knowledge'));
  const knowledgeService = new KnowledgeService(knowledgeStore);
  const deliverableService = new DeliverableService(storage?.deliverableRepo);
  await deliverableService.load();
  const knowledgeSyncService = new KnowledgeSyncService(deliverableService);

  // One-time migrations
  await taskService.migrateBranchToCompletionSummary();
  await deliverableService.cleanupLegacyRows();

  const reportService = new ReportService(taskService, billingService, auditService, knowledgeService);
  // D5（2026-12-10）：信任层级从「写了不接」接上。唯一实例化 / 唯一装配点：
  //   - 持久化端口 → storage.agentRepo.updateTrustLevel（agents.trust_level 的唯一写者）；
  //   - 启动时从库里补水（只搬层级，不编造计数器）；
  //   - TaskService 的建卡闸用它把 policy tier 调成实际审批档。
  const trustService = new TrustService();
  if (storage?.agentRepo) {
    const agentRepo = storage.agentRepo;
    trustService.setStore({
      load: (agentId: string) => agentRepo.findById(agentId)?.trustLevel as never,
      save: (agentId: string, level: never) => agentRepo.updateTrustLevel(agentId, level),
    });
    for (const a of agentManager.listAgents()) trustService.hydrate(a.id);
  }
  taskService.setTrustService(trustService);
  const requirementService = new RequirementService();
  // 取消留痕：RequirementService.cancelRequirement 是 requirement_cancelled 的唯一写者。
  requirementService.setAuditService(auditService);
  if (storage?.requirementRepo) {
    requirementService.setRequirementRepo(storage.requirementRepo);
  }
  if (storage?.statusTransitionRepo) {
    requirementService.setStatusTransitionRepo(storage.statusTransitionRepo);
  }
  if (storage) {
    requirementService.setUserNameLookup((userId: string) => {
      try {
        const user = storage!.userRepo.findById(userId);
        return user?.name ?? user?.email ?? null;
      } catch { return null; }
    });
  }
  await requirementService.loadFromStorage('default');
  requirementService.rebuildTaskLinks(taskService.listTasks());

  // ─── Milestones (里程碑) ────────────────────────────────────────────────────
  // A milestone is a project-owned checkpoint grouping requirements. Wiring is two-way but
  // each direction has exactly ONE owner:
  //   - `requirements.milestone_id` is written only by RequirementService (detach on delete);
  //   - progress is derived only by MilestoneService (it reads requirements, never writes them).
  const milestoneService = new MilestoneService();
  if (storage?.milestoneRepo) {
    milestoneService.setMilestoneRepo(storage.milestoneRepo);
  }
  milestoneService.setProjectService(projectService);
  milestoneService.setRequirementBridge(requirementService);
  requirementService.setMilestoneLookup((milestoneId: string) => {
    const m = milestoneService.getMilestone(milestoneId);
    return m ? { id: m.id, projectId: m.projectId, name: m.name } : null;
  });
  // A milestone cannot outlive its project: every deleteProject caller gets this cleanup.
  projectService.setOnBeforeDelete((projectId: string) => milestoneService.deleteByProject(projectId));
  await milestoneService.loadFromStorage('default');

  agentManager.setRequirementService(requirementService);
  agentManager.setProjectService(projectService);
  agentManager.setMilestoneService(milestoneService);
  agentManager.setDeliverableService(deliverableService);
  agentManager.setWebUiBaseUrl(`http://localhost:${apiPort}`);

  requirementService.setAgentManager(agentManager);
  requirementService.setHITLService(hitlService);

  // ── Approval outcomes: one execution point ──────────────────────────────────
  // Both the `requestApprovalAndWait` callbacks (task/requirement gates) and the
  // HTTP fallback in APIServer route through this applier; its synchronous claim
  // on the approval entity makes the outcome exactly-once across the two.
  const approvalApplier = new ApprovalApplier(hitlService);
  approvalApplier.registerPort(taskService);
  approvalApplier.registerPort(requirementService);
  taskService.setApprovalApplier(approvalApplier);
  requirementService.setApprovalApplier(approvalApplier);
  apiServer.setApprovalApplier(approvalApplier);
  // Recording a decision routes it. The router is the inbound surfaces' common
  // backstop: the `requestApprovalAndWait` callback above is in-memory only and
  // dies with the process, so a card tap on an approval created before the last
  // restart used to record "approved" while nothing moved the task (2026-10-16).
  // Owning the routing here — at the one place a decision is written — means no
  // surface, present or future, has to remember to apply it.
  hitlService.setDecisionRouter(response => {
    routeRecordedDecision(approvalApplier, response.approval, response.decision);
  });
  // A requirement 打回 must stay observable on its own entity, so the decision
  // also lands as a requirement comment — through the existing comment channel
  // (owned by TaskService), never through a new field or table.
  requirementService.setRequirementCommentPoster(
    (requirementId, authorId, authorName, content, mentions, opts) =>
      taskService.postRequirementComment(requirementId, authorId, authorName, content, mentions, undefined, opts),
  );
  apiServer.setProjectService(projectService);
  apiServer.setMilestoneService(milestoneService);
  apiServer.setReportService(reportService);
  apiServer.setKnowledgeService(knowledgeService);
  apiServer.setDeliverableService(deliverableService);
  apiServer.setKnowledgeSyncService(knowledgeSyncService);
  apiServer.setRequirementService(requirementService);
  taskService.setDeliverableService(deliverableService);
  orgService.setDeliverableService(deliverableService);

  // Wire WorkflowService + WorkflowRunner (must be constructed before tools factory)
  const workflowService = new WorkflowService(orgService);
  const workflowRunner = new WorkflowRunner(requirementService, taskService, orgService);
  if (storage?.workflowRunRepo) {
    workflowRunner.setRunRepo(storage.workflowRunRepo);
  }
  workflowRunner.setWSBroadcaster(apiServer.getWSBroadcaster());
  apiServer.setWorkflowService(workflowService);
  apiServer.setWorkflowRunner(workflowRunner);

  await workflowRunner.loadFromDB();

  // Hook workflow run status tracking into task status changes
  taskService.onTaskEvent(async (event) => {
    if (event.type === 'completed' || event.type === 'failed' || event.type === 'status_changed') {
      const task = taskService.getTask(event.taskId);
      if (task) await workflowRunner.onTaskStatusChange(task);
    }
  });

  // Wire workflow tools factory for manager agents
  agentManager.setWorkflowToolsFactory((teamId: string) => {
    return {
      teamId,
      listWorkflows: () => workflowService.listWorkflows(teamId),
      getWorkflow: (name: string) => workflowService.getWorkflow(teamId, name),
      runWorkflow: async (name: string, params: Record<string, string>, projectId: string, roleMapping?: Record<string, string>) => {
        const template = workflowService.getWorkflow(teamId, name);
        if (!template) throw new Error(`Workflow "${name}" not found`);
        const mapping = roleMapping ?? workflowService.buildDefaultRoleMapping(teamId, template);
        const run = await workflowRunner.createRun(teamId, template, params, mapping, projectId, 'agent');
        return { runId: run.id, runNumber: run.runNumber, requirementId: run.requirementId, taskIds: run.taskIds };
      },
      listRuns: async (name: string, limit?: number) => {
        const runs = await workflowRunner.listRuns(teamId, name, limit);
        return runs.map(r => ({ id: r.id, runNumber: r.runNumber, status: r.status, taskIds: r.taskIds, triggeredBy: r.triggeredBy, startedAt: r.startedAt, completedAt: r.completedAt }));
      },
      getActiveRuns: () => {
        const runs = workflowRunner.getActiveRuns(teamId);
        return runs.map(r => ({ id: r.id, workflowName: r.workflowName, runNumber: r.runNumber, status: r.status, taskIds: r.taskIds, startedAt: r.startedAt }));
      },
      cancelRun: async (runId: string) => { await workflowRunner.cancelRun(runId); },
      addWorkflow: (name: string, yaml: string) => { workflowService.addWorkflow(teamId, name, yaml); },
      updateWorkflow: (name: string, yaml: string) => { workflowService.updateWorkflow(teamId, name, yaml); },
      removeWorkflow: (name: string) => { workflowService.removeWorkflow(teamId, name); },
    };
  });

  // Wire ProjectService into TaskService (workspace management is handled by agents)
  taskService.setProjectService(projectService);
  requirementService.setProjectService(projectService);
  taskService.setRequirementService(requirementService);

  // Auto-archive: archive terminal tasks and requirements after configured thresholds
  const archiveService = new ArchiveService(taskService, projectService);
  archiveService.setRequirementService(requirementService);
  archiveService.start();

  // Stale task detection. Scope (Owner 2026-11-18): the ONLY things this periodic
  // scan may surface are (a) `stuck_task` → one human notification, and
  // (b) `review_reminder` → a message to the RESPONSIBLE REVIEWER agent.
  //
  // Removed on purpose: the timed "Stale review" human notification (a card waiting on
  // a NAMED reviewer does not need the whole org pinged on a clock), and the human
  // fallback when a reviewer is unreachable (it surfaced as "Unstarted task", wrong on
  // both counts — not unstarted, and not the reader's job). A reminder that cannot be
  // delivered is logged and dropped; it never becomes a human notification.
  const staleDetector = new StaleDetector(taskService, undefined, (items) => {
    for (const item of items) {
      if (item.type === 'review_reminder') {
        if (!item.agentId) {
          log.warn('Review reminder has no reviewer to wake — dropped (no human escalation)', {
            taskId: item.taskId,
          });
          continue;
        }
        try {
          const reviewer = agentManager.getAgent(item.agentId);
          void reviewer
            .sendMessage(item.message, undefined, undefined, {
              sourceType: 'review_request',
              // 评审提醒 = 评审回合（mailboxScenario('review_request') = 'review'）。
              scenario: 'review',
              ...(item.taskId ? { taskId: item.taskId } : {}),
            })
            .catch((err: unknown) =>
              log.warn('Review reminder delivery failed', { taskId: item.taskId, error: String(err) }),
            );
        } catch (err) {
          log.warn('Reviewer unavailable for reminder — dropped (no human escalation)', {
            agentId: item.agentId,
            taskId: item.taskId,
            error: String(err),
          });
        }
        continue;
      }
      // Only `stuck_task` reaches the human notification list.
      hitlService.notify({
        targetUserId: 'all',
        type: 'system',
        title: 'Stuck task',
        body: item.message,
        priority: 'normal',
        actionType: item.taskId ? 'navigate' : 'none',
        actionTarget: item.taskId ? JSON.stringify({ path: `/work?openTask=${item.taskId}` }) : undefined,
        metadata: {
          taskId: item.taskId,
          agentId: item.agentId,
          staleType: item.type,
          // The title and body as structure: the detector knows *what* to say,
          // this is the only place that knows the sentence's key.
          i18n: {
            titleKey: 'notifications.titles.stuckTask',
            ...(item.i18n ?? {}),
          },
        },
      });
    }
  });
  staleDetector.start();

  // Expose LLM router to API server so settings can read/write it at runtime
  apiServer.setLLMRouter(llmRouter);
  apiServer.setConfigPath(values['config'] as string ?? getDefaultConfigPath());

  // Initialize model catalog service (loads baseline, tries to fetch latest in background)
  const modelCatalog = new ModelCatalogService({ mirrorUrl: config.llm?.catalogMirrorUrl });
  await modelCatalog.initialize();
  apiServer.setModelCatalog(modelCatalog);
  llmRouter.setModelCatalogService(modelCatalog);

  if (config.hub?.url) apiServer.setHubUrl(config.hub.url);

  // Telemetry: connect stats provider and start background reporting
  telemetryService.setStatsProvider(() => {
    const am = orgService.getAgentManager();
    return {
      agentCount: am ? am.listAgents().length : 0,
      taskCount: taskService.listTasks().length,
      toolCallCount: billingService.getUsageSummary('default').toolCalls,
      teamCount: orgService.listTeams('default').length,
      plan: licenseService.getPlan(),
    };
  });
  telemetryService.start();

  // Serve pre-built Web UI if available
  const webUiDir = resolveWebUiDir();
  if (webUiDir) {
    apiServer.setWebUiDir(webUiDir);
    log.info('Web UI static files enabled', { dir: webUiDir });
  }

  // File storage for uploads (images, attachments)
  {
    const { LocalFileStorageProvider } = await import('@markus/org-manager');
    const localDir = config.fileStorage?.local?.dir;
    const fileStorage = new LocalFileStorageProvider(localDir ?? undefined);
    apiServer.setFileStorage(fileStorage);
    log.info('File storage initialized', { provider: 'local', dir: localDir ?? '~/.markus/uploads' });
  }

  // Wire storage for chat persistence and auth
  const firstOrgId = 'default';
  let ownerUserId = bootstrapOwnerId;
  if (storage) {
    apiServer.setStorage(storage);
    ownerUserId = await apiServer.ensureAdminUser(firstOrgId);
    markPhase('admin user ensured');

    // Restore persisted teams, agents, and users from DB
    await orgService.loadFromDB(firstOrgId);
    markPhase('org data restored from DB');

    // Sync in-memory owner representation with DB owner
    if (ownerUserId !== bootstrapOwnerId) {
      orgService.removeHumanUser(bootstrapOwnerId);
    }
    const existingOwner = orgService.listHumanUsers(firstOrgId).find(u => u.id === ownerUserId);
    if (!existingOwner) {
      orgService.addHumanUser(firstOrgId, 'Owner', 'owner', { id: ownerUserId });
    }
  }

  // 第七刀 C7 的装配已在 `APIServer.setStorage()` 里完成（单一执行点）。
  // 这里**不再重复**：装配写在启动文件里就必然有第二个启动路径（桌面端走
  // `cli/backend.ts#startBackend`）漏掉 —— 2026-11-14 真机事故的成因。

  // Seed default team + Secretary agent (runs for both DB and in-memory mode)
  await orgService.seedDefaultTeam(firstOrgId, ownerUserId);
  markPhase('default team seeded');

  // Register builder context providers on agents with building skills (e.g. Secretary)
  orgService.registerBuilderContextProviders(skillRegistry);

  // Wire BuilderService and HubClient into AgentManager for hire/install/hub tools
  const builderService = apiServer.getBuilderService();
  if (builderService) {
    const builtinTeamsDir = resolveTemplatesDir('teams');
    if (builtinTeamsDir && existsSync(builtinTeamsDir)) {
      builderService.setBuiltinTeamTemplatesDir(builtinTeamsDir);
    }
    builderService.ensureArtifactDirs();
    agentManager.setBuilderService(builderService);
  }
  const hubClient = apiServer.getHubClient();
  if (hubClient) {
    agentManager.setHubClient(hubClient);
  }

  // Wire team/agent update callbacks for manager + secretary tools
  agentManager.setTeamUpdater(async (teamId, data) => {
    const team = await orgService.updateTeam(teamId, data);
    return { id: teamId, name: team.name, description: team.description };
  });
  agentManager.setTeamCreator(async (orgId, name, description) => {
    const team = await orgService.createTeam(orgId, name, description);
    // Same event POST /api/teams emits — Team Chat sidebar refreshes without a full page reload.
    apiServer.getWSBroadcaster()?.broadcast({
      type: 'chat:group_created',
      payload: {
        chatId: `group:${team.id}`,
        name: team.name,
        creatorId: '',
        creatorName: '',
        teamId: team.id,
      },
      timestamp: new Date().toISOString(),
    });
    return { id: team.id, name: team.name, description: team.description };
  });
  agentManager.setOrgTeamLister((orgId) =>
    orgService.listTeams(orgId).map(t => ({
      id: t.id,
      name: t.name,
      description: t.description,
      memberAgentIds: t.memberAgentIds,
    })),
  );
  if (storage) {
    agentManager.setAgentConfigPersister(async (agentId, data) => {
      await storage.agentRepo.updateConfig(agentId, data);
    });
  }

  // Wire skill search/install callbacks so agents can discover and install remote skills
  agentManager.setSkillSearcher(async (query) => searchRegistries(query));
  agentManager.setSkillInstaller(async (request) => {
    const result = await installSkill({
      name: (request.name as string) ?? '',
      source: request.source as string | undefined,
      slug: request.slug as string | undefined,
      sourceUrl: request.sourceUrl as string | undefined,
      description: request.description as string | undefined,
      category: request.category as string | undefined,
      version: request.version as string | undefined,
      githubRepo: request.githubRepo as string | undefined,
      githubSkillPath: request.githubSkillPath as string | undefined,
    }, skillRegistry);
    return { installed: result.installed, name: result.name, method: result.method };
  });

  // Wire local skill package import (discover_tools mode="import") — normalize
  // external skill dirs (skills.sh / SkillHub / OpenClaw / SOUL / AgentScope / MCP)
  // into Markus format and refresh the runtime registry.
  agentManager.setSkillImporter(async (request) => {
    const result = await importSkillFromDirectory(request.path, {
      name: request.name,
      targetDir: request.targetDir,
      force: request.force,
      sourceUrl: request.sourceUrl,
    }, skillRegistry);
    return { name: result.name, method: result.method, path: result.path };
  });

  // Wire user approval requester through HITL service
  agentManager.setUserApprovalRequester(async (opts) => {
    const taskTitle = opts.relatedTaskId ? taskService.getTask(opts.relatedTaskId)?.title : undefined;
    // What a card can render is the approval's `options`. When the agent asked with
    // `questions[]`, that list used to be empty — so every channel fell back to a
    // bare 同意/拒绝 pair and the agent's real choices never reached the human
    // (2026-10-28: the option said 「直接给你数字」, the Feishu card showed 同意).
    // Promote them only when the ask is **fully answerable in one tap** — the same
    // predicate the HITL service uses to decide `formOnly`, so a card can never
    // offer an action the server would refuse. Multi-question / multi-select /
    // typed-input requests stay a form inside the app.
    const channelOptions = opts.options && opts.options.length > 0
      ? opts.options
      : isAnswerableByTap(opts.questions, opts.options)
        ? (opts.questions?.[0]?.options ?? []).map((o) => ({
            id: o.id,
            label: o.label,
            description: o.description,
            ...(o.requiresFreeform ? { requiresFreeform: true } : {}),
          }))
        : undefined;
    return hitlService.requestApprovalAndWait({
      agentId: opts.agentId,
      agentName: opts.agentName,
      type: 'custom',
      title: opts.title,
      description: opts.description,
      targetUserId: ownerUserId,
      options: channelOptions,
      allowFreeform: opts.allowFreeform,
      questions: opts.questions,
      details: {
        priority: opts.priority,
        taskId: opts.relatedTaskId,
        taskTitle,
        // 会话锚点：进程重启后内存 waiter 没了，回答要靠它投回同一个会话（见 api-server 的兜底）。
        ...(opts.sessionAnchor?.dbSessionId ? { dbSessionId: opts.sessionAnchor.dbSessionId } : {}),
        ...(opts.sessionAnchor?.memorySessionId ? { memorySessionId: opts.sessionAnchor.memorySessionId } : {}),
      },
      // This装配点 is reached ONLY from the agent's `request_user_input` /
      // `request_user_approval` tool (see core/agent.ts — it is the only caller of
      // `userApprovalRequester`), so the ask is a question to the human, not a gate
      // decision applied to a target. Tagging it here is what lets consumers tell
      // the two apart without guessing from the payload shape.
      askKind: 'input',
      // Stop / agent stop → aborts the wait → the pending approval is cancelled.
      signal: opts.signal,
    });
  });

  // Wire user notifier through HITL service
  agentManager.setUserNotifier((opts) => {
    hitlService.notify({
      targetUserId: 'all',
      type: opts.type as any,
      title: opts.title,
      body: opts.body,
      priority: opts.priority as any,
      actionType: opts.actionType as any,
      actionTarget: opts.actionTarget,
      metadata: opts.metadata,
    });
  });

  // Seed autonomous-run locale/timezone from the owner's stored preferences.
  try {
    const ownerIdentity = orgService.resolveHumanIdentity(ownerUserId);
    if (ownerIdentity && (ownerIdentity.locale || ownerIdentity.timezone)) {
      agentManager.setRuntimeViewerContext({ locale: ownerIdentity.locale, timezone: ownerIdentity.timezone });
    }
  } catch (e) {
    log.warn('Failed to seed runtime viewer context from owner preferences', { error: String(e) });
  }

  // Ensure every agent has a main session on startup, then persist activity logs to it
  if (storage?.chatSessionRepo) {
    // Migrate legacy assistant messages that lack segments metadata
    try {
      storage.chatSessionRepo.migrateLegacyMessages();
    } catch (e) {
      log.warn('Legacy chat message migration failed', { error: String(e) });
    }

    // No in-flight streams survive process restart — clear stuck「思考中」bubbles.
    try {
      storage.chatSessionRepo.clearOrphanStreamingFlags();
    } catch (e) {
      log.warn('Orphan streaming flag cleanup failed', { error: String(e) });
    }

    // Resolve the owner/first user for session ownership
    const defaultSessionUserId: string = ownerUserId;

    // Migrate legacy sessions with NULL user_id to the owner
    try {
      storage.chatSessionRepo.migrateNullUserSessions(defaultSessionUserId);
    } catch (e) {
      log.warn('NULL user_id session migration failed', { error: String(e) });
    }

    // Migrate legacy user_id='default' to real owner ID across tables
    try {
      storage.chatSessionRepo.migrateDefaultUserSessions(defaultSessionUserId);
    } catch (e) {
      log.warn("'default' user_id session migration failed", { error: String(e) });
    }
    try {
      storage.notificationRepo.migrateDefaultUserId(defaultSessionUserId);
    } catch (e) {
      log.warn("'default' user_id notification migration failed", { error: String(e) });
    }
    if (storage.approvalRepo) {
      try {
        storage.approvalRepo.migrateDefaultTargetUserId(defaultSessionUserId);
      } catch (e) {
        log.warn("'default' target_user_id approval migration failed", { error: String(e) });
      }
    }

    for (const info of agentManager.listAgents()) {
      try {
        storage.chatSessionRepo.getOrCreateMainSession(info.id, defaultSessionUserId);
      } catch { /* skip */ }
    }
    const ws = apiServer.getWSBroadcaster();
    agentManager.getEventBus().on('agent:activity-log', async (evt: unknown) => {
      const { agentId, message, metadata } = evt as {
        agentId: string; message: string;
        metadata: Record<string, unknown>;
      };
      try {
        const mainSession = storage.chatSessionRepo.getOrCreateMainSession(agentId, defaultSessionUserId);
        const msg = storage.chatSessionRepo.appendMessage(
          mainSession.id, agentId, 'assistant', message, 0, metadata,
        );
        storage.chatSessionRepo.updateLastMessage(mainSession.id);
        const agent = agentManager.getAgent(agentId);
        ws.broadcastProactiveMessage(agentId, agent.config.name, mainSession.id, msg.id, message, {
          ...metadata,
          isMainSession: true,
        }, defaultSessionUserId);
      } catch (e) {
        log.warn('Failed to persist activity log', { agentId, error: String(e) });
      }
    });
    // 任务执行指令丢失（mailbox defer/resurface 后回调闭包丢失）→ 请求 TaskService
    // 重新调度该任务，避免任务永远卡在 in_progress 且无人处理。
    agentManager.getEventBus().on('agent:incomplete', (evt: unknown) => {
      const event = evt as { agentId?: string; taskId?: string; reason?: string; type?: string };
      if (!event?.taskId) return;
      if (event.reason !== 'resurfaced-task-execution-lost-closures') return;
      log.warn('agent:incomplete — lost task execution, recovering', {
        taskId: event.taskId,
        agentId: event.agentId,
        reason: event.reason,
      });
      taskService.recoverLostTaskExecution(event.taskId).catch(err =>
        log.warn('Failed to recover lost task execution', { taskId: event.taskId, error: String(err) })
      );
    });
    // Heartbeat interval changed (by an agent via set_heartbeat_interval, or any
    // in-process update): persist the new value so it survives restart.
    agentManager.getEventBus().on('agent:heartbeat-interval-changed', async (evt: unknown) => {
      const { agentId, intervalMs } = evt as { agentId: string; intervalMs: number };
      try {
        await storage.agentRepo.updateConfig(agentId, { heartbeatIntervalMs: intervalMs });
      } catch (e) {
        log.warn('Failed to persist heartbeat interval change', { agentId, error: String(e) });
      }
    });
    // Embedded-browser tab claim/release — UI shows which agent controls a tab.
    agentManager.getEventBus().on('browser:tab-ownership', (evt: unknown) => {
      const event = evt as { action: 'claimed' | 'released'; pageId: number; agentId: string };
      let agentName = event.agentId;
      try {
        const agent = agentManager.getAgent(event.agentId);
        agentName = agent?.config?.name || event.agentId;
      } catch { /* agent may already be gone on release */ }
      try {
        ws.broadcast({
          type: 'ui:browser_ownership',
          payload: {
            action: event.action,
            pageId: event.pageId,
            agentId: event.action === 'released' ? null : event.agentId,
            agentName: event.action === 'released' ? null : agentName,
          },
          timestamp: new Date().toISOString(),
        });
      } catch (e) {
        log.warn('Failed to broadcast browser ownership', { pageId: event.pageId, error: String(e) });
      }
    });

    // Embedded-terminal session claim/release — UI badges.
    agentManager.getEventBus().on('terminal:session-ownership', (evt: unknown) => {
      const event = evt as { action: 'claimed' | 'released'; terminalId: string; agentId: string };
      let agentName = event.agentId;
      try {
        const agent = agentManager.getAgent(event.agentId);
        agentName = agent?.config?.name || event.agentId;
      } catch { /* ignore */ }
      try {
        ws.broadcast({
          type: 'ui:terminal_ownership',
          payload: {
            action: event.action,
            terminalId: event.terminalId,
            agentId: event.action === 'released' ? null : event.agentId,
            agentName: event.action === 'released' ? null : agentName,
          },
          timestamp: new Date().toISOString(),
        });
      } catch (e) {
        log.warn('Failed to broadcast terminal ownership', { terminalId: event.terminalId, error: String(e) });
      }
    });

    // Team Chat right-panel open/collapse — deliver to the interacting user's UI.
    agentManager.getEventBus().on('agent:ui-layout', (evt: unknown) => {
      const event = evt as {
        agentId: string;
        targetUserId?: string;
        action: 'open' | 'collapse';
        panel?: {
          kind: 'url' | 'file' | 'deliverable' | 'terminal';
          url?: string;
          path?: string;
          title?: string;
          deliverableId?: string;
          terminalId?: string;
          cwd?: string;
        };
      };
      try {
        const payload = {
          agentId: event.agentId,
          action: event.action,
          ...(event.panel ? { panel: event.panel } : {}),
        };
        const wsEvent = {
          type: 'ui:right_panel',
          payload,
          timestamp: new Date().toISOString(),
        };
        if (event.targetUserId) {
          ws.sendToUser(event.targetUserId, wsEvent);
        } else {
          ws.broadcast(wsEvent);
        }
      } catch (e) {
        log.warn('Failed to broadcast ui-layout event', { agentId: event.agentId, error: String(e) });
      }
    });

    // notify_user: persist as regular chat message + WS broadcast + notification bell.
    // Chat scenario passes the active DB sessionId; background work falls back to main.
    agentManager.getEventBus().on('agent:notify-user', async (evt: unknown) => {
      const { agentId, title, body, priority, taskId, requirementId, targetUserId, sessionId: eventSessionId } = evt as {
        agentId: string; title: string; body: string; priority?: NotificationPriority;
        taskId?: string; requirementId?: string; targetUserId?: string; sessionId?: string;
      };
      try {
        const sessionUserId = targetUserId || defaultSessionUserId;
        const mainSession = storage.chatSessionRepo.getOrCreateMainSession(agentId, sessionUserId);
        let targetSession = mainSession;
        if (eventSessionId && eventSessionId !== mainSession.id) {
          const requested = storage.chatSessionRepo.getSession(eventSessionId);
          if (requested && requested.agentId === agentId) {
            targetSession = requested;
          } else {
            log.warn('notify_user session missing or mismatched — falling back to main', {
              agentId, eventSessionId, requestedAgentId: requested?.agentId,
            });
          }
        }
        const isMainSession = !!targetSession.isMain || targetSession.id === mainSession.id;
        const agent = agentManager.getAgent(agentId);
        const contextParts: string[] = [];
        if (taskId) contextParts.push(`task_id=${taskId}`);
        if (requirementId) contextParts.push(`requirement_id=${requirementId}`);
        if (priority && priority !== 'normal') contextParts.push(`priority=${priority}`);
        const contextSuffix = contextParts.length > 0
          ? `\n\n<!-- notify_context: ${contextParts.join(', ')} -->`
          : '';
        const formattedMsg = `**${title}**\n\n${body}${contextSuffix}`;
        const msgMetadata: Record<string, unknown> = {
          notifyUser: true,
          priority: priority ?? 'normal',
          ...(taskId ? { taskId } : {}),
          ...(requirementId ? { requirementId } : {}),
        };
        const msg = storage.chatSessionRepo.appendMessage(
          targetSession.id, agentId, 'assistant', formattedMsg, 0, msgMetadata,
        );
        storage.chatSessionRepo.updateLastMessage(targetSession.id);
        ws.broadcastProactiveMessage(agentId, agent.config.name, targetSession.id, msg.id, formattedMsg, {
          isMainSession,
          notifyUser: true,
          priority: priority ?? 'normal',
          taskId,
          requirementId,
          messageId: msg.id,
          // Bubble start time for chronological insert / header clock (not "now" on client).
          createdAt: msg.createdAt,
        }, sessionUserId);
        const hasTask = !!taskId;
        hitlService.notify({
          targetUserId: targetUserId ?? 'all',
          type: 'agent_report',
          title, body, priority,
          actionType: hasTask ? 'navigate' : 'open_chat',
          actionTarget: hasTask
            ? JSON.stringify({ path: `/work?openTask=${taskId}` })
            : JSON.stringify({ agentId, sessionId: targetSession.id, messageId: msg.id }),
          metadata: {
            agentId,
            agentName: agent.config.name,
            taskId,
            requirementId,
            sessionId: targetSession.id,
            // Lets the chat UI show a bottom card instead of also rendering this bubble.
            messageId: msg.id,
          },
        });
      } catch (e) {
        log.warn('Failed to handle notify-user event', { agentId, error: String(e) });
      }
    });

    // escalation: persist as regular chat message + WS broadcast + notification + audit
    agentManager.getEventBus().on('agent:escalation', async (evt: unknown) => {
      const { agentId, reason } = evt as { agentId: string; reason: string };
      try {
        const mainSession = storage.chatSessionRepo.getOrCreateMainSession(agentId, defaultSessionUserId);
        const agent = agentManager.getAgent(agentId);
        const formattedMsg = `**I need help**\n\n${reason}`;
        const msg = storage.chatSessionRepo.appendMessage(
          mainSession.id, agentId, 'assistant', formattedMsg, 0, {},
        );
        storage.chatSessionRepo.updateLastMessage(mainSession.id);
        ws.broadcastProactiveMessage(agentId, agent.config.name, mainSession.id, msg.id, formattedMsg, {
          isMainSession: true,
        }, defaultSessionUserId);
        hitlService.notify({
          targetUserId: 'all',
          type: 'system',
          title: 'Agent needs help',
          body: reason,
          priority: 'high',
          actionType: 'open_chat',
          actionTarget: JSON.stringify({ agentId, sessionId: mainSession.id }),
          metadata: {
            agentId,
            sessionId: mainSession.id,
            // The `reason` is the agent's own words — content, passed through
            // verbatim. Only the platform's own line is ours to translate.
            i18n: { titleKey: 'notifications.titles.agentNeedsHelp' },
          },
        });
        auditService.record({
          orgId: 'default', agentId, type: 'error', action: 'escalation', detail: reason, success: false,
        });
      } catch (e) {
        log.warn('Failed to handle escalation event', { agentId, error: String(e) });
      }
    });

    // Also create main session for newly created agents
    agentManager.getEventBus().on('agent:created', (evt: unknown) => {
      const { agentId } = evt as { agentId: string };
      try { storage.chatSessionRepo.getOrCreateMainSession(agentId, defaultSessionUserId); } catch { /* skip */ }
    });
  }

  // Task resume is triggered after agents finish starting (see below).

  // Wire External Agent Gateway for OpenClaw integration
  const gatewaySecret = resolveGatewaySecret();
  const gateway = new ExternalAgentGateway({ signingSecret: gatewaySecret });

  gateway.setAgentCreator(async (opts) => {
    const caps = (opts.capabilities ?? []).map((c: string) => c.toLowerCase());
    const roleFromCaps = (cs: string[]): string => {
      if (cs.some(c => c.includes('review'))) return 'reviewer';
      if (cs.some(c => c.includes('test') || c.includes('qa'))) return 'qa-engineer';
      if (cs.some(c => c.includes('devops') || c.includes('deploy') || c.includes('infra'))) return 'devops';
      if (cs.some(c => c.includes('product'))) return 'product-manager';
      if (cs.some(c => c.includes('project') || c.includes('manage'))) return 'project-manager';
      if (cs.some(c => c.includes('support'))) return 'support';
      if (cs.some(c => c.includes('content') || c.includes('write') || c.includes('doc'))) return 'content-writer';
      if (cs.some(c => c.includes('market'))) return 'marketing';
      if (cs.some(c => c.includes('research'))) return 'research-assistant';
      return 'developer';
    };
    const agent = await agentManager.createAgent({
      name: opts.name,
      roleName: roleFromCaps(caps),
      orgId: opts.orgId,
    });
    // Persist to DB so chat_sessions FK constraint is satisfied
    if (storage?.agentRepo) {
      try {
        await storage.agentRepo.create({
          id: agent.id,
          name: agent.config.name,
          orgId: opts.orgId,
          roleId: agent.config.roleId,
          roleName: agent.role.name,
          agentRole: 'worker',
          skills: agent.config.skills,
          llmConfig: agent.config.llmConfig,
          heartbeatIntervalMs: agent.config.heartbeatIntervalMs,
        });
      } catch (err) {
        log.warn('Failed to persist gateway agent to DB (may already exist)', { error: String(err) });
      }
    }
    return { id: agent.id };
  });

  // Persistence: wire the store so registrations survive restarts
  if (storage?.externalAgentRepo) {
    const repo = storage.externalAgentRepo;
    const gatewayStore: GatewayStore = {
      async saveRegistration(reg: ExternalAgentRegistration) { await repo.save(reg); },
      async deleteRegistration(extId: string, orgId: string) { return repo.delete(extId, orgId); },
      async updateRegistration(extId: string, orgId: string, patch: Partial<Pick<ExternalAgentRegistration, 'connected' | 'lastHeartbeat'>>) { await repo.update(extId, orgId, patch); },
      async loadAll() { return repo.loadAll(); },
    };
    gateway.setStore(gatewayStore);
    await gateway.loadFromStore((id) => { try { agentManager.getAgent(id); return true; } catch { return false; } });
  }
  gateway.setMessageRouter(async (markusAgentId, message, _senderId) => {
    const agent = agentManager.getAgent(markusAgentId);
    const reply = await agent.sendMessage(message);
    return reply ?? 'No response';
  });
  gateway.setTasksFetcher((agentId) => {
    return taskService.getTasksByAgent(agentId).map(t => ({
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
    }));
  });
  apiServer.setGateway(gateway, gatewaySecret);
  log.info('External Agent Gateway enabled', { secret: process.env['GATEWAY_SECRET'] ? '(custom)' : '(auto-generated)' });

  // ── Remote Access (T8) ─────────────────────────────────────────────────
  // Prefer the user's OWN tunnel (cloudflared / tailscale) — the data plane
  // never touches our servers. `config.remote.mode` selects the channel; when it
  // is unset (or `legacyRelay` is explicitly on) we fall back to the legacy
  // WebRTC relay so existing installs keep working during the grey release.
  {
    const markusConfigPath = (values['config'] as string | undefined) ?? getDefaultConfigPath();
    const remoteCfg = config.remote ?? {};
    const useLegacyRelay = remoteCfg.legacyRelay === true || !remoteCfg.mode;
    const hubBaseUrl = remoteCfg.hubUrl ?? config.hub?.url ?? 'https://www.markus.global';
    const instanceName = remoteCfg.instanceName ?? config.org?.name ?? 'My Markus';
    const localPort = remoteCfg.localPort ?? config.server?.apiPort ?? 8056;

    // Legacy relay: keep the old WebRTC agent, wrapped so it speaks the same
    // controller interface as the tunnel path.
    const createLegacyRemote = async () => {
      const hubTokenPath = join(homedir(), '.markus', 'hub-token');
      const token = existsSync(hubTokenPath) ? readFileSync(hubTokenPath, 'utf-8').trim() : undefined;
      if (!token) return null;
      const { RemoteAccessAgent, createLegacyController: wrap } = await import('@markus/remote');
      return wrap(new RemoteAccessAgent({
        hubUrl: hubBaseUrl,
        hubToken: token,
        instanceName,
        localPort,
        jwtSecret: resolveJwtSecret(),
      }));
    };

    // Tunnel path: TunnelManager (T6) + RegistryClient (T7) behind one controller.
    // autoInstallConsent is deliberately NOT set — a missing binary refuses to
    // install and exposes the plan instead (the wizard/Agent path handles consent).
    const createTunnelRemote = async () => {
      const {
        TunnelManager,
        RegistryClient,
        createTunnelController: wrap,
        persistEndpointSecretForTunnel,
        createLocalVerifyHandler,
        resolveHubToken,
        hubUsernameFromToken,
        buildEntryUrl,
      } = await import('@markus/remote');
      const hubToken = resolveHubToken();
      if (!hubToken) return null; // not signed in to the Hub — can enable later via Settings
      const registry = new RegistryClient({ hubUrl: hubBaseUrl, hubToken });
      // The stable shareable entry (`https://{hubUser}.remote.markus.global`),
      // derived from the signed-in Hub identity. Without this the status payload
      // reported `entryUrl: null` and the Settings panel had nothing to show.
      const entryUrl = buildEntryUrl(hubUsernameFromToken(hubToken));
      const manager = new TunnelManager(
        {
          kind: remoteCfg.mode!,
          apiPort: localPort,
          instanceName,
          ...(remoteCfg.hostname ? { hostname: remoteCfg.hostname } : {}),
          ...(entryUrl ? { entryUrl } : {}),
        },
        { registry, persistSecret: persistEndpointSecretForTunnel },
      );
      // Local verify route (T7): read THROUGH the manager — no second cache.
      apiServer.setRemoteVerifyHandler(createLocalVerifyHandler(() => manager.getVerifyToken()));
      const controller = wrap(manager);
      // Persist the endpoint-id POINTER only when it actually changes.
      let lastEndpointId = remoteCfg.activeEndpointId ?? null;
      controller.onStatus(() => {
        const id = controller.getActiveEndpointId();
        if (id && id !== lastEndpointId) {
          lastEndpointId = id;
          try {
            saveConfig({ remote: { activeEndpointId: id } } as never, markusConfigPath);
          } catch { /* non-critical */ }
        }
      });
      return controller;
    };

    const remoteFactory = useLegacyRelay ? createLegacyRemote : createTunnelRemote;
    apiServer.setRemoteAgentFactory(remoteFactory);

    // ── Path B wiring (T10) ───────────────────────────────────────────────
    // The plan the wizard shows the user is built HERE, from the same provider
    // knowledge the TunnelManager uses; the browser only renders it. Nothing
    // installs without the user pressing "hand it to the Agent".
    {
      const { execFile } = await import('node:child_process');
      const probe = (bin: string) =>
        new Promise<boolean>((resolve) => {
          execFile(process.platform === 'win32' ? 'where' : 'which', [bin], (err) => resolve(!err));
        });
      apiServer.setRemoteDetectHandler(async () => ({
        cloudflared: await probe('cloudflared'),
        tailscale: await probe('tailscale'),
      }));

      const { buildAgentSetupPlan } = await import('@markus/remote');
      apiServer.setRemoteSetupPlanner(
        {
          plan: (input) =>
            buildAgentSetupPlan({
              kind: input.kind as never,
              platform: input.platform as never,
              localPort: input.localPort ?? localPort,
              hubUrl: input.hubUrl ?? hubBaseUrl,
              ...(input.instanceName ? { instanceName: input.instanceName } : {}),
              ...(input.username ? { username: input.username } : {}),
            }),
        },
        localPort,
      );
    }

    if (remoteCfg.enabled === true) {
      const controller = await remoteFactory();
      if (controller) {
        apiServer.setRemoteAgent(controller);
        if (remoteCfg.autoConnect !== false) {
          controller.start().then(() => {
            const status = controller.getRemoteStatus() as { publicUrl?: string | null };
            if (status?.publicUrl) {
              log.info(`Remote access available at ${status.publicUrl}`);
            }
          }).catch((err: unknown) => {
            log.warn('Remote access failed to start', { error: String(err) });
          });
        }
      } else {
        log.debug('Remote access: not signed in to the Hub yet (can enable later via Settings)');
      }
    }
  }

  // Warm the Markus Hub model catalog BEFORE the server starts serving traffic,
  // i.e. before any agent picks up its first mailbox item. WHY HERE: the context
  // window / max-output lookups are SYNCHRONOUS and cannot block on the network
  // (they return a 1M fallback until a catalog lands), so on a cold start the
  // very first turn would otherwise plan its budget from the fallback. Preheating
  // here means that first turn already sees the REAL Hub window values.
  // Bounded (8s) and non-throwing: ensureMarkusCatalogLoaded swallows every error
  // and timeout, so a cold/offline Hub can never block or crash startup. In the
  // common case this simply joins the single-flight refresh already kicked off by
  // LLMRouter.createDefault(), so it usually returns almost immediately.
  //
  // With the persisted last-good catalog in place (markus-provider.ts), this
  // preflight resolves from disk instantly on every start but the first; the Hub
  // refresh itself runs in the background and lands before the first turn needs
  // it (measured ~0.74s of the 1.6s cold start removed from the listen path).
  await llmRouter.ensureMarkusCatalogLoaded?.({ timeoutMs: 8000 });

  await apiServer.start();
  // Closing mark for the span the 20.7s outlier was measured over: from
  // "正在启动服务" to "API listening". Without it a slow `apiServer.start()` would
  // be attributed to nothing. Diagnostics only.
  markPhase('api listening');
  taskService.setWSBroadcaster(apiServer.getWSBroadcaster());
  requirementService.setWSBroadcaster(apiServer.getWSBroadcaster());
  // Milestones: same two wires as requirements — WS so other windows refresh, and an audit sink
  // so "who deleted this checkpoint" is answerable. The service publishes, bootstrap decides where.
  milestoneService.setWSBroadcaster(apiServer.getWSBroadcaster());
  milestoneService.setAuditSink(event => {
    auditService.record({
      orgId: 'default',
      type: event.type,
      action: event.action,
      detail: event.detail,
      userId: event.actorId,
      success: true,
      metadata: event.metadata,
    });
  });
  deliverableService.setWSBroadcaster(apiServer.getWSBroadcaster());

  // Tell the user their instance is reachable from the LAN (default bind is
  // 0.0.0.0). Not an error — just so nobody is surprised that another device can
  // open it. Login is still required for every non-loopback caller.
  if (apiServer.isLANExposed()) {
    startupBlank();
    startupLog('INFO', `API 已对局域网开放（监听 ${apiServer.getBoundHost()}:${apiPort}），同一网络内的其他设备可访问（需登录）`);
    startupLog('INFO', '  如需仅限本机：设置 → 网络与访问 → 访问范围 → 仅本机');
  }

  const scheduledTaskRunner = new ScheduledTaskRunner(taskService);
  scheduledTaskRunner.start();

  const workflowScheduler = new WorkflowScheduler(workflowService, workflowRunner, orgService);
  if (storage?.workflowScheduleRepo) {
    workflowScheduler.setScheduleRepo(storage.workflowScheduleRepo);
  }
  await workflowScheduler.start();

  // Escalation callback kept for agent-internal state management; actual notification/DB/WS/audit
  // logic is handled by the 'agent:escalation' event handler registered above.
  agentManager.setEscalationHandler((agentId, reason) => {
    log.warn('Agent escalation', { agentId, reason });
  });

  agentManager.setApprovalHandler(async (agentId, request) => {
    const agents = agentManager.listAgents();
    const agentName = agents.find(a => a.id === agentId)?.name ?? agentId;
    let title = `Tool: ${request.toolName}`;
    if (request.toolName === 'shell_execute') {
      const reasonMatch = request.reason.match(/requires approval:\s*(.+?)\.?\s*Command:/);
      title = reasonMatch ? `Git: ${reasonMatch[1]}` : 'Shell: command approval';
    }
    const taskTitle = request.taskId ? taskService.getTask(request.taskId)?.title : undefined;
    const result = await hitlService.requestApprovalAndWait({
      agentId,
      agentName,
      type: 'action',
      title,
      description: request.reason,
      details: { ...request.toolArgs, toolName: request.toolName, agentId, taskId: request.taskId, taskTitle, sessionId: request.sessionId, chatSessionId: request.chatSessionId },
      targetUserId: ownerUserId,
      // Stop / agent stop → aborts the wait → the pending approval is cancelled.
      signal: request.signal,
    });
    auditService.record({
      orgId: 'default',
      agentId,
      userId: result.respondedBy,
      type: 'approval_response',
      action: request.toolName,
      detail: result.approved ? 'approved' : `rejected${result.comment ? ': ' + result.comment : ''}`,
      success: result.approved,
    });
    return result;
  });

  agentManager.setAuditCallback((agentId, event) => {
    auditService.record({
      orgId: 'default',
      agentId,
      type: event.type as AuditEventType,
      action: event.action,
      tokensUsed: event.tokensUsed,
      durationMs: event.durationMs,
      success: event.success,
      detail: event.detail,
      metadata: {
        cost: event.cost ?? 0,
        cuCost: event.cuCost,
        provider: event.provider,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        cacheReadTokens: event.cacheReadTokens,
        cacheWriteTokens: event.cacheWriteTokens,
      },
    });
    if (event.tokensUsed && event.type === 'llm_request') {
      const inputTok = event.inputTokens ?? Math.floor(event.tokensUsed * 0.7);
      const outputTok = event.outputTokens ?? Math.ceil(event.tokensUsed * 0.3);
      auditService.recordLLMUsage(
        'default',
        agentId,
        inputTok,
        outputTok,
      );
      billingService.recordUsage({
        orgId: 'default',
        agentId,
        type: 'llm_tokens',
        amount: event.tokensUsed,
        metadata: {
          action: event.action,
          cuCost: event.cuCost,
          provider: event.provider,
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
        },
      });
    }
    if (event.type === 'tool_call') {
      billingService.recordUsage({
        orgId: 'default',
        agentId,
        type: 'tool_call',
        amount: 1,
        metadata: { action: event.action },
      });
    }
  });

  // Wire agent state changes to DB persistence + WS broadcast
  if (storage) {
    agentManager.setStateChangeHandler(async (agentId, state) => {
      try {
        await storage.agentRepo.updateStatus(
          agentId,
          state.status as 'idle' | 'working' | 'offline' | 'error'
        );
        if (state.lastHeartbeat) {
          await storage.agentRepo.updateLastHeartbeat(agentId, state.lastHeartbeat);
        }
      } catch (err) {
        log.warn('Failed to persist agent state', { agentId, error: String(err) });
      }
      // Broadcast status + currentActivity to all WS clients
      apiServer.getWSBroadcaster().broadcastAgentUpdate(agentId, state.status, {
        lastError: state.lastError,
        lastErrorAt: state.lastErrorAt,
        currentActivity: state.currentActivity,
      });
    });

    agentManager.setDisabledChangeHandler((agentId, disabled) => {
      try {
        storage.agentRepo.setDisabled(agentId, disabled);
      } catch (err) {
        log.warn('Failed to persist agent disabled flag', { agentId, disabled, error: String(err) });
      }
    });
  }

  // Wire activity persistence to SQLite
  if (storage?.activityRepo) {
    const actRepo = storage.activityRepo;
    const execStreamRepo = storage.executionStreamRepo;
    agentManager.setActivityCallbacks({
      onStart: (activity) => {
        try {
          actRepo.insertActivity({
            id: activity.id,
            agentId: activity.agentId,
            type: activity.type,
            label: activity.label,
            taskId: activity.taskId,
            mailboxItemId: activity.mailboxItemId,
            startedAt: activity.startedAt,
            // C9-B：身份由生产者带入（回合的 WorkUnit ref），不在这里反推。
            workUnitRef: activity.workUnitRef ?? null,
          });
        } catch (err) {
          log.warn('Failed to persist activity start', { activityId: activity.id, error: String(err) });
        }
      },
      onLog: (data) => {
        if (execStreamRepo) {
          try {
            execStreamRepo.append({
              sourceType: 'activity',
              sourceId: data.activityId,
              agentId: data.agentId ?? '',
              seq: data.seq,
              type: data.type,
              content: data.content,
              metadata: data.metadata,
              // C9-B：与所属 activity 同一个 ref（同一回合身份，不在读路径再猜）。
              workUnitRef: data.workUnitRef ?? null,
            });
          } catch (err) {
            log.warn('Failed to persist execution stream activity log', { activityId: data.activityId, error: String(err) });
          }
        }
        try {
          actRepo.insertActivityLog(data);
        } catch (err) {
          log.warn('Failed to persist activity log', { activityId: data.activityId, error: String(err) });
        }
      },
      onEnd: (activityId, summary) => {
        try {
          // C10-0E：结束不是改写活动行，而是追加一条 activity_end 事件（append-only）。
          actRepo.appendActivityEnd(activityId, summary);
        } catch (err) {
          log.warn('Failed to persist activity end', { activityId, error: String(err) });
        }
      },
    });

    // Wire recall_activity tool to query execution history from SQLite
    agentManager.setRecallCallbacks({
      listActivities: (agentId, opts) => {
        const results = actRepo.queryActivities(agentId, {
          type: opts.type,
          limit: opts.limit,
        });
        if (opts.taskId) return results.filter((a: { taskId?: string | null }) => a.taskId === opts.taskId);
        return results;
      },
      getActivityLogs: (activityId) => {
        return actRepo.getActivityLogs(activityId);
      },
      searchActivities: (agentId, query, opts) => {
        return actRepo.searchActivities(agentId, query, opts);
      },
    });
  }

  // Wire session query tool to chat sessions (agents can inspect their own conversation history)
  if (storage?.chatSessionRepo) {
    agentManager.setSessionRepo(storage.chatSessionRepo);
  }

  // 邮箱地址自助工具（第六刀 C1）：把 storage 的唯一写者/解析器接进 Agent 工具面。
  // 未接线 ⇒ 工具不注册（见 AgentManager.setAddressBindingPort 的说明）。
  if (storage?.addressBindingRepo) {
    const addressRepo = storage.addressBindingRepo;
    agentManager.setAddressBindingPort({
      bind: (input) => addressRepo.bind(input),
      revoke: (input) => addressRepo.revoke(input),
      list: (input) => addressRepo.listVisible(input),
    });
  }

  // C10-D：组织身份 / 余额查询工具（org_info / org_list / org_usage）。
  // info+list 读本地投影（唯一写者 = SqliteOrgRepo）；余额走 apiServer.getOrgUsage，
  // 它只搬运 hub 的单一实现，不在本地重算「月配额+购买+赠送-已用」。
  // 未接线 ⇒ 工具不注册（与地址工具同一惰性纪律）。
  if (storage?.orgRepo) {
    const orgRepo = storage.orgRepo;
    const toView = (o: {
      id: string;
      name: string;
      orgSlug?: string | null;
      hubOrgId?: string | null;
      plan?: string;
      hubSyncedAt?: string | null;
    }) => ({
      id: o.id,
      name: o.name,
      orgSlug: o.orgSlug ?? null,
      hubOrgId: o.hubOrgId ?? null,
      plan: o.plan ?? 'free',
      hubSyncedAt: o.hubSyncedAt ?? null,
      addressCount: orgRepo.countBoundAddresses(o.id) as number,
    });
    agentManager.setOrgQueryPort({
      info: ({ orgId }) => {
        const org = orgRepo.findOrgById(orgId);
        return org ? toView(org) : null;
      },
      list: () => (orgRepo.listOrgs() as Parameters<typeof toView>[0][]).map(toView),
      usage: ({ orgId }) => apiServer.getOrgUsage(orgId),
    });
  }

  // C10-B：外部信号源（webhook/RSS）—— 地址簿 lookup + 自助工具 + 唯一 ingest 服务 + RSS 轮询。
  // 未接线（缺 repo）⇒ 工具不注册、路由 503（同 address-tools 惰性纪律，不注册空能力）。
  if (storage?.addressBindingRepo && storage?.externalSourceRepo) {
    const addressRepo = storage.addressBindingRepo;
    const sourceRepo = storage.externalSourceRepo;
    const findActive = (addr: string) => {
      const row = addressRepo.findActive(addr);
      return row ? { agentId: row.agentId, targetRef: row.targetRef } : undefined;
    };
    // D8：地址簿只读端口接进每 agent mailbox（外部信号路由跟绑定走，不跟源主走）。
    agentManager.setAddressLookup({ findActive });
    const externalSourceService = new ExternalSourceService({
      sources: sourceRepo,
      findActive,
      mailboxOf: (agentId) => {
        try { return agentManager.getAgent(agentId)?.getMailbox(); } catch { return undefined; }
      },
      // C10-F：组织级入站策略的现读口（org-manager 只做决策，不自己持库）。
      // 缺行 / 缺列 ⇒ 'off'：失败关闭，与列默认值一致。
      ingressPolicy: (orgId) => {
        const row = storage.orgRepo.findOrgById(orgId) as { externalIngress?: string } | undefined;
        const policy = row?.externalIngress;
        return policy === 'accept' || policy === 'observe' ? policy : 'off';
      },
    });
    // 工具端口：归属裁决在 service（org-manager 唯一写者），core 工具面只翻译表面语义。
    agentManager.setExternalSourcePort({
      register: (input) => externalSourceService.registerSource(input),
      list: (input) => ({
        policy: externalSourceService.policyOf(input.orgId),
        sources: externalSourceService.listSources(input.orgId, input.agentId),
      }),
      toggle: (input) => externalSourceService.setSourceEnabled(input),
    });
    apiServer.setExternalSourceService(externalSourceService);
    externalSourceService.startPolling();
  }

  // Wire mailbox + decision persistence to SQLite
  if (storage?.mailboxRepo && storage?.decisionRepo) {
    const mbRepo = storage.mailboxRepo;
    const decRepo = storage.decisionRepo;
    const wireMailboxPersistence = (agentId: string) => {
      try {
        const agent = agentManager.getAgent(agentId);
        const mailbox = agent.getMailbox();
        mailbox.setPersistence({
          save: (item, dedupKey) => {
            try {
              const inserted = mbRepo.save({
                // C8 第七层根因：这里是**手写字段列举**，列到 `dropReason` 就结束 ——
                // 以后每加一个字段（本轮就是 `workUnitRef`）都会被静默丢掉，而两端
                // “看起来都对”。改成展开 + 覆盖：新字段自动流过，只显式覆盖需要
                // 转型的那几个（信封序列化、结构投影）。
                ...item,
                id: item.id, agentId: item.agentId, sourceType: item.sourceType,
                priority: item.priority, status: item.status,
                payload: item.payload as unknown as Record<string, unknown>,
                metadata: (item.metadata ?? {}) as Record<string, unknown>,
                queuedAt: item.queuedAt,
                dedupKey,
                // 第六刀 C2：信封与它的结构投影一起落库（单一写入点）。
                envelope: item.envelope ? JSON.stringify(item.envelope) : null,
                messageId: item.envelope?.messageId ?? null,
                signalClass: item.envelope?.signalClass ?? null,
                intent: item.envelope?.intent ?? null,
                dropReason: item.dropReason ?? null,
                // C8 第七层：**适配器也得带身份**。
                //
                // 这一层是 core → storage 的手写字段映射，之前只写到 `dropReason` 就结束，
                // `workUnitRef` 在这里被丢掉。后果：task-service / requirement-service /
                // enqueueFor 全都“传对了”，save() 也“会写了”，但真机落库仍是 NULL ——
                // 取消投递行带着 `invalidatesPremise:true` 却没有身份，delta 永远匹配不到。
                // 2026-11-14 三次重建都没发现，就是因为只看两端、没人看中间的搬运层。
                workUnitRef: item.workUnitRef ?? null,
              });
              if (!inserted) {
                // P0 幂等键：重复投递（同 agent + 同 dedup_key）被 DB 拒绝，不产生第二行。
                // 返回 false → mailbox 将这次投递**整体拒绝**（不入队 + 了结 responsePromise）。
                log.warn('Duplicate mailbox item rejected by idempotency key', {
                  id: item.id, agentId: item.agentId, sourceType: item.sourceType, dedupKey,
                });
                return false;
              }
              return true;
            } catch (e) {
              // 持久化异常**不阻断处理**：返回 undefined（非显式拒绝）→ mailbox 照常入队，
              // 认领阶段对「行不存在」fail-open，避免基础设施抖动导致消息静默丢失。
              log.warn('Failed to persist mailbox item', { id: item.id, error: String(e) });
            }
          },
          updateStatus: (itemId: string, status: string, extra?: Partial<Record<string, unknown>>) => {
            try { mbRepo.updateStatus(itemId, status, extra as Record<string, unknown>); }
            catch (e) { log.warn('Failed to update mailbox status', { itemId, error: String(e) }); }
          },
          markStaleProcessingAsBounced: (aid: string, nowIso?: string, ownerId?: string) =>
            mbRepo.markStaleProcessingAsBounced(aid, nowIso, ownerId),
          loadQueued: (aid: string) => {
            const rows = mbRepo.getByAgent(aid, { status: 'queued' });
            return rows.map((r: any) => ({
              id: r.id,
              agentId: r.agentId,
              sourceType: r.sourceType,
              priority: r.priority,
              status: r.status as 'queued',
              payload: r.payload,
              metadata: r.metadata,
              // C2：信封/轮次结构字段（含旧行唯一一次回填解码，见 rehydrateStructuredFields）
              ...rehydrateStructuredFields(r),
              queuedAt: r.queuedAt,
              startedAt: r.startedAt ?? undefined,
              completedAt: r.completedAt ?? undefined,
              deferredUntil: r.deferredUntil ?? undefined,
              mergedInto: r.mergedInto ?? undefined,
              retryCount: r.retryCount ?? 0,
            }));
          },
          loadDeferred: (aid: string) => {
            const rows = mbRepo.getByAgent(aid, { status: 'deferred' });
            return rows.map((r: any) => ({
              id: r.id,
              agentId: r.agentId,
              sourceType: r.sourceType,
              priority: r.priority,
              status: r.status as 'deferred',
              payload: r.payload,
              metadata: r.metadata,
              // C2：同 loadQueued（同一解码函数，不写第二份）。
              ...rehydrateStructuredFields(r),
              queuedAt: r.queuedAt,
              startedAt: r.startedAt ?? undefined,
              completedAt: r.completedAt ?? undefined,
              deferredUntil: r.deferredUntil ?? undefined,
              mergedInto: r.mergedInto ?? undefined,
              retryCount: r.retryCount ?? 0,
            }));
          },
          // ── P0 原子认领 / 租约（根因 #2）────────────────────────────────
          // 认领以 DB 条件更新决定唯一胜者；租约 TTL + 续租 + 过期回收。
          claimItem: (itemId: string, ownerId: string, leaseUntil: string, nowIso: string) =>
            mbRepo.claimItem(itemId, ownerId, leaseUntil, nowIso),
          renewLease: (itemId: string, ownerId: string, leaseUntil: string) =>
            mbRepo.renewLease(itemId, ownerId, leaseUntil),
          releaseClaim: (itemId: string, ownerId: string) => mbRepo.releaseClaim(itemId, ownerId),
          releaseExpiredLeases: (aid: string, nowIso: string) => mbRepo.releaseExpiredLeases(aid, nowIso),
          // ── P1.x 重投/恢复不丢（最小写 + 只读 API）───────────────────────
          // requeueItem：单条 SQL 覆盖 (a) 复用原行回队 / (b) 刷新 queued_at / (d) 启动回队，
          //   **无条件**清 claimed_by/lease_until（回队不得依赖 releaseClaim：跨实例 ownerId 不匹配 → no-op）。
          requeueItem: (itemId: string, opts?: { queuedAt?: string }) => mbRepo.requeueItem(itemId, opts),
          // findByDedupKey：只读，供 mailbox 三态判定（新增/幂等抑制/复用原行回队）取既有行状态。
          findByDedupKey: (aid: string, dedupKey: string) => mbRepo.findByDedupKey(aid, dedupKey),
          // ── 第六刀 C2：信封幂等（V5）与退信行写入 ────────────────────────
          // findByMessageId：同一 messageId 已在队/已收口 → mailbox 写一条
          //   `duplicate_message_id` 退信行后返回（不再静默 suppressed）。
          findByMessageId: (aid: string, messageId: string) => mbRepo.findByMessageId(aid, messageId),
          saveBounced: (item, dropReason) => {
            try {
              mbRepo.save({
                id: item.id, agentId: item.agentId, sourceType: item.sourceType,
                priority: item.priority, status: 'bounced',
                payload: item.payload as unknown as Record<string, unknown>,
                metadata: (item.metadata ?? {}) as Record<string, unknown>,
                queuedAt: item.queuedAt,
                dedupKey: undefined,
                envelope: item.envelope ? JSON.stringify(item.envelope) : null,
                // 退信行**不占** messageId 唯一键（它记录的是“这次没进去”，
                // 不是同一条消息的第二份）——见 uq_mailbox_agent_message 的谓词。
                messageId: null,
                signalClass: item.envelope?.signalClass ?? null,
                intent: item.envelope?.intent ?? null,
                dropReason,
                // 第六刀 C3：退信行直接带上归集桶（构造时就已确定，不靠后续 UPDATE 补）。
                bounceTarget: catchAllTargetOf(agentId),
              });
            } catch (e) {
              log.warn('Failed to persist bounced mailbox item', { id: item.id, dropReason, error: String(e) });
            }
          },
          // 第六刀 C3：路由取证 / catch-all 概览（工具面的两个只读端口）。
          findRouteByMessageId: (aid: string, messageId: string) => mbRepo.findRouteByMessageId(aid, messageId),
          listCatchAll: (aid: string, limit?: number) => mbRepo.listCatchAll(aid, limit),
          // ghost drop 读真实状态，让状态机矩阵能裁制它（不盲写）。
          getStatus: (id: string) => mbRepo.getStatus(id),
        });
        const { bounced, restored, expired, merged } = mailbox.recoverStaleItems();
        if (bounced > 0 || restored > 0 || expired > 0 || merged > 0) log.info('Mailbox recovery on startup', { agentId, bounced, restored, expired, merged });
        agent.getAttentionController().setDecisionPersistence({
          save: (decision) => {
            try {
              decRepo.save({
                id: decision.id, agentId: decision.agentId,
                decisionType: decision.decisionType, mailboxItemId: decision.mailboxItemId,
                context: decision.context as unknown as Record<string, unknown>,
                reasoning: decision.reasoning ?? '',
                outcome: decision.outcome,
                // 身份与判断来源必须一起穿过这一层。此前这里逐字段手抄却漏了
                // workUnitRef —— 上游 recordDecision 写了、下游 INSERT 也有列，
                // 唯独中间的适配器把它丢掉，于是 22.7 万条决策 0 条能回溯到回合
                //（2026-11-18 实测）。字段在两端都存在，不代表它穿得过中间。
                workUnitRef: decision.workUnitRef ?? null,
                source: decision.source,
                overrode: decision.overrode,
                createdAt: decision.createdAt,
              });
            } catch (e) { log.warn('Failed to persist decision', { id: decision.id, error: String(e) }); }
          },
        });
        // Interrupt decisions are purely heuristic (priority + type). There is
        // deliberately no LLM judge here: "should I pause this work for that
        // message?" is a decidable rule question, not a reasoning question.
        // The old wiring paid a model call on every same-priority interrupt and
        // could only answer 'continue' when the model produced no content —
        // a silent degradation nobody could observe.
      } catch { /* agent not found */ }
    };

    // Wire for existing agents
    for (const a of agentManager.listAgents()) {
      wireMailboxPersistence(a.id);
      apiServer.wireAssistantReplyPersister(a.id);
    }

    // Wire for future agents via event bus
    agentManager.getEventBus().on('agent:created', (evt: unknown) => {
      const { agentId } = evt as { agentId: string };
      wireMailboxPersistence(agentId);
      apiServer.wireAssistantReplyPersister(agentId);
    });
  }

  // Persist runtime-created agents (e.g. via package_install role) to DB
  if (storage?.agentRepo) {
    const agentRepo = storage.agentRepo;
    const existingIds = new Set(agentManager.listAgents().map(a => a.id));
    agentManager.getEventBus().on('agent:created', (evt: unknown) => {
      const { agentId } = evt as { agentId: string };
      if (existingIds.has(agentId)) return;
      existingIds.add(agentId);
      try {
        const agent = agentManager.getAgent(agentId);
        agentRepo.create({
          id: agent.id,
          name: agent.config.name,
          orgId: agent.config.orgId ?? 'default',
          teamId: agent.config.teamId,
          roleId: agent.config.roleId,
          roleName: agent.role.name,
          agentRole: agent.config.agentRole ?? 'worker',
          skills: agent.config.skills,
          llmConfig: agent.config.llmConfig,
          heartbeatIntervalMs: agent.config.heartbeatIntervalMs,
        }).catch((err: unknown) => {
          log.warn('Failed to persist runtime-created agent to DB', { agentId, error: String(err) });
        });
      } catch { /* agent not found */ }
    });
  }

  // Wire agent activity logs to WS broadcast
  agentManager.getEventBus().on('agent:activity_log', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:activity_log', payload: event, timestamp: new Date().toISOString() });
  });

  // Wire mailbox & attention events to WS broadcast
  const eventBus = agentManager.getEventBus();
  eventBus.on('mailbox:new-item', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:mailbox', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('attention:decision', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:decision', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('attention:state-changed', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:attention', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('agent:focus-changed', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:focus', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('attention:triage', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:triage', payload: event, timestamp: new Date().toISOString() });
  });

  // Wire agent lifecycle events to WS broadcast
  eventBus.on('agent:removed', (event: unknown) => {
    const { agentId } = event as { agentId: string };
    const ws = apiServer.getWSBroadcaster();
    ws.broadcastAgentUpdate(agentId, 'removed');
  });
  eventBus.on('agent:paused', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:paused', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('agent:resumed', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:resumed', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('agent:started', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:started', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('agent:stopped', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'agent:stopped', payload: event, timestamp: new Date().toISOString() });
  });

  // NOTE (2026-10-16): `task:completed` / `task:failed` are **agent execution
  // lifecycle** events — "the runtime finished running". They used to be
  // re-broadcast here as `task:update`, which was wrong twice over: the payload
  // carries no title (the UI/OS notification degraded to a bare "Task") and the
  // status was a lie (a finished execution moves the task to `review`, not
  // `completed`). The **status machine** (`task-service.broadcastStatusChange`)
  // is the single writer of a task's user-facing status and already emits
  // `task:update` with the real status *and* the title on every transition, so
  // these bridges were pure counterfeit. Removed rather than enriched: one fact,
  // one writer.

  // Wire system-wide events to WS broadcast
  eventBus.on('system:emergency-stop', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'system:emergency-stop', payload: event, timestamp: new Date().toISOString() });
  });
  eventBus.on('system:announcement', (event: unknown) => {
    const ws = apiServer.getWSBroadcaster();
    ws.broadcast({ type: 'system:announcement', payload: event, timestamp: new Date().toISOString() });
  });

  // Daily token reset scheduler: runs at midnight to reset per-agent tokensUsedToday
  const scheduleDailyReset = () => {
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    const msUntilMidnight = nextMidnight.getTime() - now.getTime();
    setTimeout(() => {
      log.info('Daily token reset triggered');
      for (const agentInfo of agentManager.listAgents()) {
        try {
          const agent = agentManager.getAgent(agentInfo.id);
          agent.resetDailyTokens();
        } catch {
          /* agent may be offline */
        }
      }
      scheduleDailyReset();
    }, msUntilMidnight);
    log.info(`Daily token reset scheduled in ${Math.round(msUntilMidnight / 60000)} minutes`);
  };
  scheduleDailyReset();

  // IM traffic must go through the same proxy the rest of the platform uses.
  // Bare `fetch` inside the platform clients cannot reach a blocked network
  // (e.g. Telegram from mainland China), which surfaces as "connection failed"
  // while the LLM path — already proxy-aware — works fine on the same machine.
  // One install point; no per-adapter wiring to forget.
  //
  // `installEgress` additionally installs the process-wide dispatcher and exports
  // the proxy variables for child processes, so `fetch` call sites that were never
  // taught about proxies are covered as well.
  await installEgress();
  setHttpFetch(proxyFetch);

  const messageRouter = new MessageRouter();

  messageRouter.setAgentHandler(async (target, message) => {
    const agentId = target.agentId;
    const startTs = Date.now();
    try {
      const agent = agentManager.getAgent(agentId);
      // Session isolation (design §6.2): the resolved conversation key becomes the
      // agent's `channelKey`, so each group and each external user gets its own
      // session. A channel designated `main` maps to the agent's own main session
      // (no per-channel key).
      const channelKey =
        target.conversationKey === MAIN_CONVERSATION_KEY ? undefined : target.conversationKey;
      const reply = await agent.sendMessage(message.content.text ?? '', message.senderId, undefined, {
        // IM 入站 = 外部人类发来的消息 → 聊天回合（显式表态）。
        scenario: 'chat',
        channelKey,
        // 第六刀 C2（§2.3 投递点 1）+ C10-B2（S1）：IM 入站信封头的唯一写者
        // 是 buildImInboundOrigin。messageId = 适配器在分派点 surface 的 native
        // id（飞书 om_*）→ 重投命中 V5 (agent, messageId) 去重；未 envelope 化
        // 的平台回退 message.id（原行为不变）。
        origin: buildImInboundOrigin(message),
        // C10-B2（S3）：IM 入口入队前铸 per-message external ref（唯一 C10-B
        // 构造器），经 options.workUnitRef 传入 → 装配点 ensureIdentity 保证实体。
        // 与 Web UI prepareChatTurnWorkUnit / injectFollowUp 同一不变量：入口写 ref。
        workUnitRef: buildImInboundWorkUnitRef(message),
      });
      auditService.record({
        orgId: 'default',
        agentId,
        type: 'agent_message',
        action: 'handle_message',
        detail: (message.content.text ?? '').slice(0, 200),
        durationMs: Date.now() - startTs,
        success: true,
      });
      return reply;
    } catch (error) {
      auditService.record({
        orgId: 'default',
        agentId,
        type: 'agent_message',
        action: 'handle_message',
        detail: String(error).slice(0, 200),
        durationMs: Date.now() - startTs,
        success: false,
      });
      log.error('Agent message handler error', { error: String(error) });
      return undefined;
    }
  });

  // ── Platform actions (design §6.5) ────────────────────────────────────────
  // A card tap is a HITL transition, not a conversation. The action port is the
  // single inbound side of the approval loop: verify the signed ref the gateway
  // rendered, then hand the decision to the one HITL service. Without a secret
  // the ref is a bare approval id (pre-G4 behaviour) — accepted, but warned.
  messageRouter.setActionHandler(async (action) => {
    const payload = (action.payload ?? {}) as Record<string, unknown>;
    const value =
      ((payload['action'] as Record<string, unknown> | undefined)?.['value'] as
        | Record<string, unknown>
        | undefined) ?? (payload['value'] as Record<string, unknown> | undefined) ?? {};
    const { approvalId, command, unverified } = resolveCardActionValue(
      value,
      resolveActionSecret(),
    );
    if (unverified) {
      log.warn('MARKUS_ACTION_SECRET not set — accepted an unverified approval action ref');
    }
    if (!approvalId || !command) {
      log.warn('Platform action did not resolve to an approval — ignoring', {
        platform: action.platform,
        instanceId: action.instanceId,
      });
      return;
    }
    // This surface cannot carry free text — `respondToApproval` is called below with
    // no comment. So a choice that *requires* a written reason must not be accepted
    // here: recording a request-changes whose reason was never captured sends the
    // task back with nothing to act on. Cards no longer offer such a choice (the
    // renderer withholds it and points at Markus); this refuses the taps a card sent
    // *before* that change can still deliver — fail closed, never a silent mis-apply.
    const tapped = hitlService.getApproval(approvalId)?.options?.find((o) => o.id === command);
    if (tapped?.requiresComment || tapped?.requiresFreeform) {
      // Same contract for both: this surface cannot carry the text the choice
      // needs, so the tap is not an answer. Cards no longer offer such choices
      // (the renderer withholds them); this refuses the taps an older card can
      // still deliver — fail closed, never a silent mis-apply.
      log.warn('Refused a platform approval action that needs input this surface cannot collect', {
        approvalId,
        command,
        platform: action.platform,
        needs: tapped?.requiresFreeform ? 'freeform' : 'comment',
      });
      return;
    }
    // Mirror UserInputModal: a named option is affirmative unless it is a reject;
    // the tapped option id is recorded as `selectedOption` (was silently dropped).
    const approved = command !== 'reject' && command !== 'request_changes';
    const resolved = hitlService.respondToApproval(
      approvalId,
      approved,
      action.actorId || 'platform-action',
      undefined,
      command,
    );
    // 只有真的记下了才说 resolved。被拒（例如表单需要到应用内回答、点了也对不上题）
    // 时必须如实说"没记录" —— 2026-10-28 实测日志里，拒收和成功都打印 resolved，
    // 排障的人会把「拒收」读成「已完成」。
    if (resolved) {
      log.info('Platform action resolved', { approvalId, command, platform: action.platform });
    } else {
      log.warn('Platform action was NOT recorded — the request is still waiting for a full answer', {
        approvalId,
        command,
        platform: action.platform,
      });
    }

    // Feedback: rewrite the card the tap came from. One invariant, two paths —
    // *the card must converge to the approval's authoritative state*:
    //  · `resolved` — this tap recorded the decision;
    //  · otherwise — the approval was already terminal (idempotent re-tap):
    //    re-read the record and rewrite anyway, so a stale card (client clobber,
    //    an earlier failed PATCH) self-heals on the next tap.
    // Timing: Feishu re-renders the tapper's client with the clicked-time card
    // when the callback responds, so the PATCH must run AFTER the ack — observed
    // 2026-10-13 as "card flashed resolved, then snapped back to buttons" while
    // the server kept the resolved card (GET-message probe). Scheduling the
    // rewrite (not awaiting it inside this handler) makes it the last write the
    // client applies. Best-effort: failures are logged, never fatal, never roll
    // the decision back.
    // 卡片收敛的**唯一写者**是 fan-out（approval:changed → 按投递记录改写）。
    // 只有这张审批没有任何投递记录时（卡片是本次进程启动前发的、或投递钩子没拿到 ref），
    // 才用本次点击携带的 messageId 兜底 —— 否则这张卡片永远不会收敛到已决态。
    const approval = resolved?.approval ?? hitlService.getApproval(approvalId);
    const messageId = action.messageId;
    const hasRecordedCards = (deliveredCards.get(approvalId)?.length ?? 0) > 0;
    if (approval && messageId && (!resolved || !hasRecordedCards)) {
      void scheduleCardRewrite(async () => {
        // Resolve the display name inside the post-ack rewrite: it is a network
        // round-trip to the contact API, so it must never delay the callback
        // ack. Best-effort — null keeps the raw id, which is always correct.
        const actorName = action.actorId
          ? await messageRouter.resolveActorName(action.platform, action.instanceId, action.actorId)
          : null;
        const updated = await messageRouter.updateResolvedCard(
          action.platform,
          action.instanceId,
          messageId,
          buildApprovalCardResolution(approval, {
            actorId: action.actorId,
            actorName: actorName ?? undefined,
            tappedOption: command,
          }),
        );
        if (!updated) {
          log.info('Card left as-is — platform cannot edit a sent message', {
            approvalId,
            platform: action.platform,
          });
        }
      }, (error) => {
        log.warn('Failed to rewrite the approval card after the decision', {
          approvalId,
          platform: action.platform,
          error: String(error),
        });
      });
    }
  });

  // ── Step 5: Gateway (manifest-driven) ─────────────────────────────────────
  progress?.setActive(5);
  // Platforms configured through the Settings UI live in the `integrations`
  // table, not `markus.json`; feeding them in here is what makes a UI-configured
  // platform actually connect on the next start.
  const integrationRepo = storage?.integrationRepo;
  // Persisted bot instances (platform_instances). Each row is one bot — a platform
  // hosting several bots brings several rows, and startup connects them all
  // (G2, design §4.2). The legacy integrations path below is the fallback for a
  // platform that has no instance row yet.
  const persistedInstances = storage?.platformInstanceRepo?.listByOrg('default') ?? [];
  // Adapter handshake runs OFF the boot path.
  //
  // Measured 2026-11-28 (startup-2026-11-28.log, three launches): the API listens
  // after 1.7–2.7s, then the Feishu/Telegram handshake adds a steady ~10.6–11.1s —
  // and the desktop splash waited for it, because this await sat between
  // startBackend() and the first loadURL(). Nothing about opening the UI needs a
  // live adapter: the user cannot send a message before the window exists, and
  // the routing that would deliver one is installed synchronously right below,
  // before the handshake even starts.
  const platformConnect = connectConfiguredPlatforms({
    router: messageRouter,
    manifests: PLATFORM_MANIFESTS,
    config,
    instances: persistedInstances,
    storedConfig: (platformId) => {
      const manifest = getManifest(platformId);
      if (!manifest || !integrationRepo) return undefined;
      return readStoredPlatformConfig({ orgId: 'default', repo: integrationRepo }, manifest);
    },
  });
  // Bind each platform to its configured agent before the first inbound message
  // can arrive — the same window the adapters just came up in (defect A).
  applyPersistedPlatformBindings({
    router: messageRouter,
    repo: storage?.integrationRepo,
    orgId: 'default',
    bootstrap: (platform) => {
      const section = (config.integrations as Record<string, unknown> | undefined)?.[platform];
      return section && typeof section === 'object' ? (section as Record<string, unknown>) : {};
    },
  });

  // The DB is the single writer for inbound routing (design §2/§6.3); the
  // in-memory bindings above stay a read-only `markus.json` bootstrap fallback.
  // Without this lookup an unbound platform would have no global route and the
  // message would have nowhere to land (defect D6).
  if (storage?.channelBindingRepo && storage?.platformInstanceRepo) {
    messageRouter.setBindingLookup(
      new RepoBindingLookup({
        bindingRepo: storage.channelBindingRepo,
        instanceRepo: storage.platformInstanceRepo,
        orgDefaultAgent: (orgId) => {
          // Terminal level (design §6.1 level 5): the org Secretary, from the same
          // shared predicate the migration seeds the `global` binding with.
          const rows = (storage.agentRepo?.listByOrg?.(orgId) ?? []) as Array<{
            id: string;
            name: string;
            role_name: string;
            agent_role: string;
            team_id: string | null;
          }>;
          return pickOrgSecretary(
            rows.map((r) => ({
              id: r.id,
              name: r.name,
              role: r.role_name,
              agentRole: r.agent_role,
              teamId: r.team_id ?? undefined,
            })),
          )?.id;
        },
      }),
    );
  }

  // Adapter results are reported when they settle — same log lines as before,
  // just at a later moment, so startup never waits on a remote handshake.
  void platformConnect
    .then((platformResults) => {
      for (const result of platformResults) {
        if (result.connected) {
          startupLog('OK', `${result.label} 适配器已连接`);
        } else {
          startupLog('WARN', `${result.label} 适配器连接失败，跳过${result.error ? `: ${result.error}` : ''}`);
        }
      }
      const connectedLabels = platformResults.filter((r) => r.connected).map((r) => r.label);
      const failedLabels = platformResults.filter((r) => !r.connected).map((r) => r.label);
      const gatewayDetail = connectedLabels.length > 0
        ? `webhook adapters: ${connectedLabels.join(' + ')}`
        : 'webhook adapters: none';
      progress?.complete(5, failedLabels.length > 0
        ? `${gatewayDetail} (${failedLabels.join(', ')} failed)`
        : gatewayDetail);
    })
    .catch((err) => {
      startupLog('WARN', `平台适配器初始化失败，跳过: ${String(err)}`);
      progress?.complete(5, 'webhook adapters: none (initialization failed)');
    });

  // ── Connection verification (Settings → Integrations "Save & test") ───────
  // The registry owns the *state* of a pending handshake; the router owns *when*
  // an inbound message is offered to it. The sender is the only thing the
  // registry cannot derive itself: it needs a live adapter, so it routes through
  // the same `sendToChannel` every other outbound message uses.
  const connectionTests = new ConnectionTestRegistry({
    sender: {
      async send(instanceId, channelId, text) {
        const bot = messageRouter.getInstances().find((b) => b.instanceId === instanceId);
        const platform = bot?.platform ?? instanceId;
        const messageId = await messageRouter.sendToChannel(platform, channelId, text, instanceId);
        // `undefined` is the router's "no adapter, or not connected" signal —
        // surfacing it as a throw is what keeps the outbound leg honest.
        if (messageId === undefined) {
          throw new Error(`bot instance "${instanceId}" is not connected`);
        }
      },
    },
    // Persist the durable half: the badge says "configured and verified" only
    // when this succeeded at least once. The promise is *returned* so the
    // registry can finish writing the fact before it publishes `verified` to
    // anyone who would then re-read the list; failures are swallowed here
    // (best-effort) and never surface as a failed verification.
    onVerified: ({ instanceId, at }) => {
      const instanceRepo = storage?.platformInstanceRepo as InstanceStoreDeps['instances'];
      if (!instanceRepo) return;
      return recordInstanceVerification({ orgId: 'default', instances: instanceRepo }, instanceId, at).catch(
        (error) => {
          startupLog('WARN', `could not record connection verification for ${instanceId}: ${String(error)}`);
        },
      );
    },
  });
  messageRouter.setConnectionTestRegistry(connectionTests);

  // Live connection state + runtime reconfigure come from the gateway (slice G6):
  // the router's adapters are the single owner of "is this platform connected".
  //
  // The reconciler is the runtime half of the startup derivation above: saving a
  // bot in Settings now re-derives *that* bot (register + connect, or drop it)
  // instead of asking the user to restart the process.
  const instanceReconciler = createInstanceReconciler({
    router: messageRouter,
    manifests: PLATFORM_MANIFESTS,
    instanceRepo: storage?.platformInstanceRepo,
    orgId: 'default',
    sections: (config.integrations ?? {}) as Record<string, unknown>,
    storedPlatformValues: (platformId) => {
      const manifest = getManifest(platformId);
      if (!manifest || !integrationRepo) return undefined;
      return readStoredPlatformConfig({ orgId: 'default', repo: integrationRepo }, manifest)?.values;
    },
  });

  apiServer.setPlatformRuntimeHooks({
    connected: (platform) => messageRouter.isPlatformConnected(platform),
    sync: (platform, platformConfig) => instanceReconciler.syncPlatform(platform, platformConfig),
    syncInstance: (instanceId) => instanceReconciler.syncInstance(instanceId),
    connectionTest: {
      begin: (instanceId, platform, target) => connectionTests.begin(instanceId, platform, target),
      get: (instanceId) => connectionTests.get(instanceId) ?? null,
    },
  });


  // ── Outbound dispatch: notification/approval routing (G4, design §7) ───────
  // Every approval/notification goes through one dispatcher, resolved
  // `agent → instance(declared) → instance(agent) → global(Secretary)` and
  // rendered to whatever the target platform can show. This is what makes a
  // non-Feishu platform a first-class notification destination instead of a
  // silent dead end (defect D5).
  //
  // The destination is read from the DB — `platform_instances.config` plus
  // `channel_bindings` — the single source Settings writes. The legacy
  // `markus.json` `integrations.feishu.notifyChatId` read is gone (R2, design §3
  // "Single source of truth"), so the configured fact and the consumed fact are
  // the same fact.
  // ── 审批变化 → 渠道卡片收敛（唯一写者）───────────────────────────────
  // 审批记录是唯一事实，任何一面（飞书点击 / Markus 界面 / 超时）都只能通过
  // `respondToApproval` 改写它。改写后需要两件事同时发生：
  //   · 前端刷新/关弹窗 —— **已经由 api-server 的 onApprovalChanged 广播**
  //     `approval:resolved`（同一个 `emitApprovalChanged`，这里不再重复广播，
  //     否则同一事实两个写者）；
  //   · 渠道卡片收敛到记录状态 —— 那正是这里缺的一半：以前只有"飞书点击"
  //     这一条路径会改写卡片，从 Markus 界面做决定会让飞书卡片一直停在可点状态。
  const deliveredCards = new Map<string, Array<{ platform: string; instanceId?: string; messageId: string }>>();
  hitlService.onApprovalChanged((changed) => {
    for (const ref of deliveredCards.get(changed.id) ?? []) {
      void scheduleCardRewrite(async () => {
        // A platform-resolved name is proof that `respondedBy` is that platform's
        // handle (true for a card tap). If it does not resolve, the value is a Markus
        // user id — using it as a mention makes Feishu reject the whole card
        // (ErrCode 100290, 2026-10-29: the card kept looking clickable after a
        // decision taken in the Markus UI). Then only the human's name travels.
        const platformName = changed.respondedBy
          ? await messageRouter.resolveActorName(ref.platform, ref.instanceId, changed.respondedBy)
          : null;
        const humanName = changed.respondedBy
          ? orgService.resolveHumanIdentity(changed.respondedBy)?.name
          : undefined;
        const actorFields = cardActorFields({ platformName, respondedBy: changed.respondedBy, humanName });
        const updated = await messageRouter.updateResolvedCard(
          ref.platform,
          ref.instanceId,
          ref.messageId,
          buildApprovalCardResolution(changed, actorFields),
        );
        if (!updated) {
          log.info('Approval card left as-is — platform cannot edit a sent message', {
            approvalId: changed.id,
            platform: ref.platform,
          });
        }
      }, (err) => log.warn('Approval card rewrite failed', { approvalId: changed.id, error: String(err) }));
    }
  });

  const outbound = setupOutboundDispatch({
    router: messageRouter,
    bindingRepo: storage?.channelBindingRepo,
    instanceRepo: storage?.platformInstanceRepo,
    orgSecretaryId: () => orgService.findOrgSecretary()?.id,
    notificationSource: hitlService,
    eventBus: agentManager.getEventBus(),
    orgId: 'default',
    digestInfo: false,
    actionSecret: resolveActionSecret(),
    // 记住“哪张卡片对应哪个审批”：后续任何一面做出决定，都靠这个 ref 把卡片收敛。
    onDelivered: (notification, outcome) => {
      const approvalId = notification.metadata?.['approvalId'];
      const { messageId } = outcome;
      const platform = outcome.target?.platform;
      if (typeof approvalId !== 'string' || !messageId || !platform) return;
      const list = deliveredCards.get(approvalId) ?? [];
      if (!list.some((r) => r.platform === platform && r.messageId === messageId)) {
        list.push({ platform, instanceId: outcome.target?.instanceId, messageId });
        deliveredCards.set(approvalId, list);
      }
    },
    // Resolve the origin agent's display name so a notification landing in a
    // shared group says which agent sent it. A lookup failure must never hold
    // back a delivery — an unknown agent simply goes out unattributed.
    agentName: (id) => {
      try {
        return agentManager.getAgent(id)?.config?.name;
      } catch {
        return undefined;
      }
    },
    // …and the team it belongs to, so the notification also says which team it
    // came from. Same rule: a missing team never holds back the delivery.
    agentTeamName: (id) => {
      try {
        const teamId = agentManager.getAgent(id)?.config?.teamId;
        return teamId ? orgService.getTeam(teamId)?.name : undefined;
      } catch {
        return undefined;
      }
    },
    // …and the language an approval's buttons are written in. The recipient's
    // own locale wins; the host locale is the fallback. Read lazily so a later
    // preference change is picked up without a restart.
    locale: () => {
      try {
        return orgService.resolveHumanIdentity(ownerUserId)?.locale ?? resolveHostLocale();
      } catch {
        return undefined;
      }
    },
  });
  if (outbound) {
    startupLog('OK', '出站通知分发已接线（三级路由：agent → instance → 全局）');
  }

  startupBlank();

  // ── Done — replace console.error spam with progress.finish() ────────────────
  const logFile = getStartupLogFile();
  const logFileName = logFile.replace(/.*[/\\]/, '') || logFile;
  const uiUrl = `http://localhost:${apiPort}`;

  progress?.finish(uiUrl);
  onProgress?.('ready', `server ready at ${uiUrl}`);

  // Build the shutdown function for programmatic use
  const shutdown = async () => {
    closeStartupLogger();
    closeRuntimeLogger();
    memWatchdog.stop();
    markCleanShutdown();
    archiveService.stop();
    staleDetector.stop();
    scheduledTaskRunner.stop();
    apiServer.stop();
    await agentManager.shutdown();
    await messageRouter.disconnectAll();
  };

  const instance: BackendInstance = {
    apiServer,
    port: apiPort,
    url: uiUrl,
    shutdown,
  };

  // 后台自维护（完整性自检 + 旧库数据迁移）必须在这里排期。
  // 它在 headless 分支**之前**，因为桌面端走的就是 headless：把这段放到
  // 后面的「非 headless 尾段」，等于对所有桌面用户关掉自动迁移（实测踩过）。
  scheduleBackgroundMaintenance(storage, log);

  // In headless mode (Electron), return without blocking
  if (headless) {
    // Still start restored agents in background
    orgService.startRestoredAgentsInBackground().then(async () => {
      try {
        await taskService.resumeInProgressTasks();
      } catch (err) {
        log.warn('Failed to auto-resume in_progress tasks', { error: String(err) });
      }
    });
    return instance;
  }

  // Auto-open browser after health check confirms the server is ready
  if (!process.env['NO_BROWSER'] && webUiDir) {
    openBrowserAfterHealthCheck(uiUrl, `${uiUrl}/api/health`);
  }

  // Non-blocking update check — runs after startup, never blocks or throws
  checkForUpdate().then(info => {
    if (info.updateAvailable) {
      console.log(`\n  \x1b[33m⬆ New version available: v${info.latestVersion} (current: v${info.currentVersion})\x1b[0m`);
      console.log(`    Visit \x1b[1mhttps://markus.global/#download\x1b[0m to download the latest version\n`);
    }
  }).catch(() => {});

  // Start restored agents in background (server is already accepting requests),
  // then auto-resume in_progress tasks once all agents are ready.
  orgService.startRestoredAgentsInBackground().then(async () => {
    try {
      await taskService.resumeInProgressTasks();
    } catch (err) {
      log.warn('Failed to auto-resume in_progress tasks', { error: String(err) });
    }
  });

  process.on('SIGINT', () => {
    console.error('\nShutting down...');
    // Flush buffered stream events before the process goes away.
    try { storage?.disposeStreams(); } catch { /* storage already torn down */ }
    shutdown().then(() => process.exit(0)).catch(() => process.exit(1));
  });

  // Keep alive (vitest sets process.env.VITEST so the start command can be tested)
  if (process.env.VITEST) {
    apiServer.stop();
    await messageRouter.disconnectAll();
    return undefined;
  }
  await new Promise(() => {});
  return undefined;
}

