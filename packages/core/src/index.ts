export { Agent } from './agent.js';
export type { AgentToolHandler, ApprovalCallback, TaskProjectContext } from './agent.js';
export { ToolHookRegistry, auditLogHook, generateIdempotencyKey } from './tool-hooks.js';
export type { ToolHook, ToolHookContext, BeforeToolResult, AfterToolResult } from './tool-hooks.js';
export { startSpan, trace, setTracingProvider } from './tracing.js';
export type { Span, SpanAttributes, TracingProvider } from './tracing.js';
export {
  AgentManager,
  defaultMaxWorkers,
  type CreateAgentRequest,
  type RequirementServiceBridge,
  type RoleUpdateStatus,
  type RoleFileStatus,
  type RoleFileDiff,
  type RoleSyncResult,
} from './agent-manager.js';
export { RoleLoader } from './role-loader.js';
export {
  resolveMissingSkills,
  buildSkillWarnings,
  setAgentSkillWarnings,
  getAgentSkillWarnings,
  SKILL_WARNINGS_AVAILABLE_LIMIT,
  type SkillWarnings,
  type SkillLookup,
} from './skill-warnings.js';
export { ContextEngine, type OrgContext, type ContextConfig, type LLMSummarizer, type SystemPromptResult, type SystemPromptSegment } from './context-engine.js';
export {
  SmartTokenCounter,
  getDefaultTokenCounter,
  initTokenCounter,
  createTokenCounter,
  isAnthropicTokenCounterEnabled,
  type TokenCounter,
} from './token-counter.js';
export {
  detectEnvironment,
  clearEnvironmentCache,
  setEnvironmentProfileCacheDir,
  type EnvironmentProfile,
  type ToolInfo,
  type BrowserInfo,
  type RuntimeInfo,
} from './environment-profile.js';
export { ToolSelector, type ToolGroup } from './tool-selector.js';
export { LLMRouter } from './llm/router.js';
export {
  CHAT_CAPABILITY,
  NON_CHAT_CAPABILITIES,
  isChatCapableModel,
  type ChatCapabilityShape,
} from './llm/model-capabilities.js';
export type { ChatOptions } from './llm/router.js';
export { LLMLogger, type LLMLogEntry } from './llm/llm-logger.js';
export { AnthropicProvider } from './llm/anthropic.js';
export { OpenAIProvider } from './llm/openai.js';
export { MiniMaxProvider } from './llm/minimax.js';
export { DashScopeProvider } from './llm/dashscope.js';
export { FireworksProvider } from './llm/fireworks.js';
export { CodexResponsesProvider } from './llm/openai-codex.js';
export { getEffectiveProxy, proxyFetch, type EffectiveProxy, type ProxySource } from './llm/proxy-fetch.js';
export { GoogleProvider } from './llm/google.js';
export { OllamaProvider } from './llm/ollama.js';
export {
  MarkusProvider,
  resolveMarkusRoute,
  clearMarkusModelListCache,
  setModelListCacheDir,
} from './llm/markus-provider.js';
export type { MarkusRoute, MarkusRouteCatalogEntry, MarkusModelInfo } from './llm/markus-provider.js';
export {
  applyHubRecommendedRouting,
  fetchHubRecommendations,
  isGreenfieldLlmConfig,
  isObsoleteMarkusModel,
  recommendedUrlFromModelsUrl,
  markusCatalogUrlFromHub,
  isLegacyMarkusProxyBaseUrl,
  RECOMMENDED_CAPABILITY_KEYS,
  type HubRecommendations,
  type ApplyRecommendedResult,
} from './llm/hub-recommended-routing.js';
export { AuthProfileStore } from './llm/auth-profiles.js';
export { OAuthManager } from './llm/oauth-manager.js';
export { ModelCatalogService } from './llm/model-catalog.js';
export {
  discoverProviderModels,
  buildModelsEndpoint,
  buildModelsAuthHeaders,
  parseModelListPayload,
  isUsableProviderModelId,
  normalizeBaseUrl,
  PROVIDER_DEFAULT_BASE_URLS,
  ANTHROPIC_VERSION,
  type DiscoveredModel,
} from './llm/model-discovery.js';
export { estimateQualityScore, tierFromQualityScore, costTierFromPrice } from './llm/router.js';
export { computeCacheHitRate, aggregateCacheHitRate, computeReplayRatio } from './llm/provider-helpers.js';
export { MemoryStore, parseNotebook, serializeNotebook, loadNotebook, saveNotebook } from './memory/store.js';
export { buildClaimsDirectoryQueries, queryClaimsDirectory, type ClaimsViewer } from './facts/claims-directory.js';
export { ClaimsMemoryReadSource, type MemoryReadEntry, type MemoryReadQuery } from './memory/read-source.js';
export {
  KNOWLEDGE_VIEW_BANNER,
  buildKnowledgeViewFromFacts,
  buildKnowledgeViewWithIds,
  buildKnowledgeViewPreamble,
  normalizeKnowledgeMd,
  parseKnowledgeMd,
  predicateForSection,
  renderKnowledgeMd,
  slugifyHeading,
  type KnowledgeClaimRow,
  type KnowledgeFactsReader,
  type ParsedKnowledge,
  type ParsedKnowledgeSection,
} from './memory/knowledge-view.js';
export {
  createKnowledgeViewProvider,
  refreshKnowledgeView,
  type RefreshKnowledgeViewResult,
} from './memory/knowledge-refresh.js';
export {
  KNOWLEDGE_MIGRATION_MARKER,
  isKnowledgeMigrationDone,
  knowledgeMarkerPath,
  knowledgePredicateForSection,
  migrateKnowledgeFromMarkdown,
  readKnowledgePreamble,
  readKnowledgeSection,
  removeKnowledgeSection,
  renderKnowledgeForSubject,
  writeKnowledgePreamble,
  writeKnowledgeSection,
  type KnowledgeFactsBinding,
  type KnowledgeFactsWriter,
  type KnowledgeMigrationReadings,
} from './memory/knowledge-facts.js';
export {
  FOCUS_MIGRATION_MARKER,
  FOCUS_PREDICATE_PREFIX,
  clearFocusEntries,
  enforceFocusInvariants,
  focusMarkerPath,
  focusPredicateFor,
  isFocusMigrationDone,
  managedFromTtlMs,
  migrateNotebookFromMarkdown,
  queryFocusEntries,
  removeFocusEntry,
  renderFocusNotebook,
  upsertFocusEntry,
  type FocusEntryView,
  type FocusEnforceResult,
  type FocusFactsBinding,
  type FocusFactsWriter,
  type FocusMigrationReadings,
  type FocusUpsertOptions,
  type FocusUpsertResult,
} from './memory/focus-facts.js';
export { knowledgePath, writeKnowledgeViewAt } from './memory/taxonomy.js';
export type { NotebookEntry, NotebookEntryManaged } from './memory/store.js';
export { PendingCallbackRegistry, pendingCallbackRegistry } from './pending-callback.js';
export type { PendingCallback, CallbackResult, CallbackPersistence } from './pending-callback.js';
export type { IMemoryStore, MemoryEntry, ConversationSession } from './memory/types.js';

export {
  SemanticMemorySearch,
  OpenAIEmbeddingProvider,
  LocalVectorStore,
  type EmbeddingProvider,
  type VectorStore,
  type SemanticSearchResult,
} from './memory/semantic-search.js';
export { AgentMetricsCollector } from './agent-metrics.js';
export type { AgentMetricsSnapshot, TokenUsage, TaskMetrics } from './agent-metrics.js';
export { OpenClawConfigParser } from './openclaw-config-parser.js';
export type { OpenClawRoleConfig } from './openclaw-config-parser.js';
export { EnhancedRoleLoader } from './enhanced-role-loader.js';
export type { EnhancedRoleTemplate } from './enhanced-role-loader.js';
export { ExternalAgentGateway, GatewayError } from './external-gateway.js';
export type {
  GatewayConfig,
  GatewayStore,
  ExternalAgentRegistration,
  GatewayToken,
  GatewayMessage,
  GatewayMessageResult,
} from './external-gateway.js';
export { generateHandbook, GatewaySyncHandler } from './gateway/index.js';
export type {
  HandbookContext,
  HandbookColleague,
  HandbookProject,
  SyncRequest,
  SyncResponse,
  SyncTeamContext,
  SyncProjectContext,
  TaskBridge,
  MessageBridge,
  AgentStatusUpdater,
  TeamBridge,
  ProjectBridge,
} from './gateway/index.js';
export {
  ReviewService,
  createDescriptionChecker,
  createChangedFilesChecker,
  createTypeScriptChecker,
  createTestChecker,
  createLintChecker,
} from './review-service.js';
export type {
  ReviewReport,
  ReviewCheckResult,
  ReviewChecker,
  ReviewContext,
} from './review-service.js';
export { EventBus } from './events.js';
export { decideTurnReply, shouldComposeAnswer, type TurnReply, type TurnReplyInput } from './turn-completion.js';
export { AgentMailbox, type EnqueueOptions, type MailboxPersistence, type DeliveryOrigin, rehydrateStructuredFields } from './mailbox.js';
export {
  AttentionController,
  type AttentionDelegate,
  type DecisionPersistence,
} from './attention.js';
export { SecurityGuard, defaultSecurityGuard, type SecurityPolicy } from './security.js';
export {
  GuardrailPipeline,
  promptInjectionGuardrail,
  sensitiveDataGuardrail,
  createMaxLengthGuardrail,
} from './guardrails.js';
export type { InputGuardrail, OutputGuardrail, GuardrailResult } from './guardrails.js';
export { DEFAULT_REQUEST_MAX_TOKENS } from './llm/provider.js';
export type { LLMProviderInterface, MultiModalProviderInterface, ImageGenOptions, ImageResult, TTSOptions, AudioResult, STTOptions, VideoGenOptions, VideoResult } from './llm/provider.js';
export {
  ShellTool,
  FileReadTool,
  FileWriteTool,
  FileEditTool,
  WebFetchTool,
  WebSearchTool,
  testSearchProvider,
  resolveMarkusSearchProvider,
  type MarkusSearchProviderId,
  createShellTool,
  createFileReadTool,
  createFileWriteTool,
  createFileEditTool,
  createGrepTool,
  createGlobTool,
  createListDirectoryTool,
  createPatchTool,
  createBackgroundExecTool,
  createProcessTool,
  wasBackgroundResultConsumed,
  onBackgroundCompletion,
  drainCompletedNotifications,
  MCPClientManager,
  createBuiltinTools,
  createManagerTools,
  type ManagerToolsContext,
  createPackageTools,
  type PackageToolsContext,
  createA2ATools,
  type A2AContext,
  createSubagentTool,
  createParallelSubagentTool,
  runSubagentLoop,
  type SubagentContext,
  type SubagentProgressCallback,
  type SubagentLoopResult,
  type SubagentLoopOptions,
  type SubagentStopStatus,
  createMultiModalTools,
  type MultiModalToolsContext,
  createFeishuTools,
  type FeishuToolsConfig,
} from './tools/index.js';
export {
  issueAgentToolToken,
  resolveAgentToolToken,
  revokeAgentToolTokens,
  clearAgentToolTokens,
  setAgentToolGatewayEndpoint,
  getAgentToolGatewayEndpoint,
  agentToolGatewayEnv,
  AGENT_TOOL_TOKEN_TTL_MS,
  AGENT_TOOL_TOKEN_PREFIX,
  type AgentToolTokenRecord,
} from './tools/agent-tool-gateway.js';

export {
  ToolLoopDetector,
  type ToolCallRecord,
  type LoopDetectionConfig,
  type LoopDetectionResult,
} from './tool-loop-detector.js';
export {
  type SkillManifest,
  type SkillInstance,
  type SkillRegistry,
  type SkillCategory,
  type SkillToolDef,
  InMemorySkillRegistry,
  createDefaultSkillRegistry,
  discoverSkillsInDir,
  WELL_KNOWN_SKILL_DIRS,
  detectSkillPackageFormat,
  formatLabel,
  importSkillPackage,
  exportSkillPackage,
  renderSkill,
  parseSkillPackage,
  mapAllowedToolsToPermissions,
  json5ToJson,
  SUPPORTED_EXTERNAL_FORMATS,
  type ExternalSkillFormat,
  type NormalizedSkill,
  type SkillImportOptions,
  type SkillImportResult,
  type SkillExportOptions,
  type SkillExportResult,
} from './skills/index.js';
export {
  SkillLoader,
  readSkillInstructions,
  type SkillPackage,
  type SkillSearchResult,
  type SkillLoadResult,
} from './skills/loader.js';
export {
  TemplateRegistry,
  createDefaultTemplateRegistry,
  type TemplatePersistenceAdapter,
  type AgentTemplate,
  type TemplateSource,
  type TemplateSearchQuery,
  type TemplateSearchResult,
  type TemplateInstantiateRequest,
} from './templates/index.js';
export {
  TeamTemplateRegistry,
  createDefaultTeamTemplates,
  type WorkflowDefinition,
  type StepDefinition,
  type WorkflowExecution,
  type StepExecution,
  type WorkflowEvent,
  type WorkflowStatus,
  type StepStatus,
  type StepType,
  type TeamTemplate,
  type TeamMemberSpec,
  type TeamInstantiateRequest,
  type TeamInstantiateResult,
} from './workflow/index.js';
export {
  FederationManager,
  DEFAULT_SANDBOX,
  type FederationAgentProvider,
  type FederationEventHandler,
  type FederationLink,
  type FederationStatus,
  type TrustLevel,
  type FederatedAgent,
  type CrossOrgMessage,
  type SandboxPolicy,
  type FederationPolicy,
  type FederationEvent,
} from './federation/index.js';
export {
  AgentSnapshotManager,
  type AgentSnapshot,
  type MemorySnapshot,
  type MigrationResult,
  type AgentDataProvider,
  type AgentDataRestorer,
} from './agent-snapshot.js';
export {
  clickChromeAllowDialog,
  checkAutoClickStatus,
  testAutoClick,
  type AutoClickCheckResult,
  type AutoClickTestResult,
} from './tools/chrome-dialog-clicker.js';
export {
  describeComputerUsePlatform,
  resolveBundledCuaRuntime,
  resolveDshBinary,
  getDshVersion,
  getComputerUseStatus,
  capabilitiesResultFromText,
  probeComputerUseCapabilities,
  openComputerUsePermissionSettings,
  type ComputerUseAgentRef,
  type ComputerUseStatus,
  type ComputerUseCapabilitiesResult,
  type ComputerUsePermissionPane,
  type BundledCuaRuntime,
} from './tools/computer-use-status.js';
export { MarkusBrowserBridge } from './tools/markus-browser-bridge.js';
export { createBridgeToolHandlers, getBridgeToolDescriptors } from './tools/markus-browser-mcp.js';
export type { EmbeddedBrowserHost, EmbeddedBrowserToolResult } from './tools/embedded-browser-host.js';
export type { BrowserTestResult, BrowserTestStep, ChaosEvent, ChaosOpResult, ChaosStats, ChaosDone } from './tools/browser-test.js';
export { getAdapter, getAllAdapters } from './coding-tools/index.js';

// Agent Runtime — Context Economics + Learning Loop
export {
  scenarioToPack,
  getReflexAllowlist,
  getDistillationAllowlist,
  DISTILLATION_EXTRA_TOOLS,
  TASK_EXECUTION_EXTRA_TOOLS,
  COMMENT_RESPONSE_ALLOWED_TOOLS,
  REQUIREMENT_ACTION_ALLOWED_TOOLS,
  WORKFLOW_ACTION_ALLOWED_TOOLS,
  SCENARIO_ALLOWED_TOOLS,
  type CapabilityPack,
  type PromptProfile,
} from './capability-packs.js';
export { shouldEnterDeepSleep, nextDeepSleepIntervalMs } from './deep-sleep.js';
export {
  shouldDistillTask,
  recordSkillActivation,
  loadSkillStats,
  type SkillStats,
} from './learning-loop.js';
export {
  buildDistillationPrompt,
  type DistillationPromptInput,
  type DistillationPromptKind,
} from './distillation.js';
export { computeEvolutionMetrics, type EvolutionMetrics } from './evolution-metrics.js';
export { formatTaskContextForPrompt, buildTaskContextPackage } from './task-context.js';
export {
  DeliverableShareService,
  DeliverableShareError,
  NotLoggedIntoHubError,
  DeliverableTooLargeError,
  HubApiError,
  HUB_DELIVERABLE_MAX_BYTES,
  base64ByteLength,
  type DeliverableShareDeps,
  type ShareDeliverableInput,
  type DeliverableShareWriteBack,
  type DeliverableShareRecord,
  type ProducerAgentInfo,
  type ShareVisibility,
  type ShareStatus,
} from './deliverable-share.js';
export { matchAgentsForSkillFanout, applyFanoutDailyCap } from './skill-fanout.js';
// 第九刀 C9-A：facts 层的 port（唯一 SQL 写者在 org-manager/src/fact-service.ts）
// 与 `[FACTS:<subject>]` 注入构造器（纯函数）。
export {
  stableJson,
  type FactAssertInput,
  type FactAsserted,
  type FactPullCount,
  type FactPullKind,
  type FactRejected,
  type FactRejectionCode,
  type FactRecord,
  type FactQuery,
  type FactRetractInput,
  type FactService,
  type FactSupersedeInput,
  type FactVerification,
  type FactVerifyInput,
  type FactWriteResult,
} from './facts/fact-service.js';
// 第九刀 C9-C：`deriveStage()` —— 「这条流此刻在等谁」的唯一派生点（纯函数，零 IO）。
export {
  deriveStage,
  isThreadStage,
  THREAD_STAGES,
  COMPLETION_EVIDENCE_PREDICATE,
  type Approval,
  type DeriveStageInput,
  type FsmSnapshot,
  type ThreadFsmStatus,
  type ThreadStage,
} from './facts/derive-stage.js';
export {
  renderFactsBlock,
  renderFactsContext,
  factsSubjectLabel,
  toFactView,
  FACTS_BLOCK_MAX_FACTS,
  FACTS_BLOCK_MAX_CHARS,
  type FactView,
  type FactsBlockOptions,
  type FactsPromptContext,
} from './facts/facts-block.js';
export { extractTextFromFile, convertFilesToText, resetMarkitdownCache, type ConvertedFile } from './file-converter.js';
export { requestHistoryStart, requestHistoryWindow } from './history-window.js';
export {
  normalizeTurnSessionHint,
  describeTurnSessionHint,
  hintCarriesDbIdentity,
  looksLikeDbSessionId,
  type TurnSessionHint,
  type TurnSessionRestorePayload,
  type TurnSessionHintInput,
} from './session-hint.js';

export { isToolErrorResult, toolOk, toolErr } from './tools/result.js';

export { getAgentToolTransport, isAgentToolCliTransportEnabled } from './capability-packs.js';
