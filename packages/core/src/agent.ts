import {
  createLogger,
  agentId as genAgentId,
  type AgentConfig,
  type AgentState,
  type AgentActivity,
  type AgentActivityLogEntry,
  type RoleTemplate,
  type LLMMessage,
  type LLMContentPart,
  type LLMTool,
  type LLMToolCall,
  type LLMResponse,
  type LLMRequest,
  type LLMStreamEvent,
  type IdentityContext,
  type PathAccessPolicy,
  type MailboxItem,
  type MailboxItemType,
  type MailboxPayload,
  type MailboxPriority,
  type AttentionDecision,
  type DecisionType,
  type AgentMindState,
  type TriageContext,
  MailboxPriorityLevel,
  routeMailboxItem,
  resolveMailboxDestination,
  HEARTBEAT_DAILY_LOG_CHARS,
  END_TURN_REPLY_SENTINEL,
  stripLegacyCompletionToken,
  PRIORITY_LABELS,
  safeSlice,
  clampHeartbeatIntervalMs,
  TOOL_RESULT_OFFLOAD_CHARS,
  TOOL_OUTPUT_PREVIEW_MAX_CHARS,
  TOOL_OUTPUT_PREVIEW_CONTEXT_PCT,
  TOOL_OUTPUT_PREVIEW_CONTEXT_MAX_CHARS,
  SESSION_RESTORE_MAX_MESSAGES,
  SESSION_RESTORE_MAX_MESSAGE_TOKENS,
  type GoalConfig,
  type UserInputQuestion,
  type UserInputAnswer,
  SESSION_REQUEST_HISTORY_MIN,
  SESSION_REQUEST_HISTORY_BLOCK,
  CONTEXT_SUMMARY_MAX_CHARS,
  isStrictStateItem,
  isTaskExecutionItem,
  NOTEBOOK_MAX_ENTRIES,
  NOTEBOOK_MAX_CHARS_PER_ENTRY,
  NOTEBOOK_PROMPT_MAX_CHARS,
  NOTEBOOK_PERSIST_MAX_WAIT_MS,
  stopReasonLabel,
  cancelExecutionToken,
  type ExecutionStopReason,
  type ExecutionCancelToken,
  sessionLockKeyOfContextRef,
  WORK_UNIT_REF,
  type SignalAddressLookup,
  maySelfInitiate,
  type AgentAutonomy,
  type TrustBoundaryPort,
  type ReasoningEffortLevel,
} from '@markus/shared';
import { AGENT_MEMORY_RESOURCE_DOMAIN, memoryResourceForPath, memoryResourceLock, type AgentMemoryResource } from './lock-resources.js';
import { shouldRunDreamCycle, dreamWindowKey } from './memory/dream-trigger.js';
import { contextGateRefusal } from './context-gate.js';
import { shouldPersistRecoveredReply } from './recovered-reply-persist.js';
import { summarizeForMailbox, displayLabelOf, turnContentOf } from './mailbox-summary.js';
import { mailboxScenario } from './mailbox-scenario.js';
import { decideTurnReply, shouldComposeAnswer, type TurnReply } from './turn-completion.js';
import { buildTurnDeltaSegment, turnDeltaMessage, type TurnDeltaRow } from './turn-delta.js';
import { startSpan } from './tracing.js';
import { EventBus } from './events.js';
import { resolveReviewTurnOutcome, REVIEW_TURN_MAX_RETRIES } from './review-turn-outcome.js';
import { createTokenCounter, type SmartTokenCounter } from './token-counter.js';
import { GuardrailPipeline } from './guardrails.js';
import { ToolHookRegistry, generateIdempotencyKey, type ToolHook } from './tool-hooks.js';
import { heartbeatStateFingerprint } from './heartbeat.js';
import { TriggerRegistry, type SubscribeResult, type Subscription, type SubscriptionPersistence, type TriggerEvent, type WakeCondition } from './trigger.js';
import { createTriggerTools } from './tools/trigger.js';
import { AgentClock } from './clock.js';
import type { LLMRouter } from './llm/router.js';import { stripToolNoise, computeCacheHitRate } from './llm/provider-helpers.js';
import { stabilizeToolOrder } from './tool-order.js';
import { MemoryStore, loadNotebook, saveNotebook, pruneNotebookEntries, normalizeNotebookKey, type NotebookEntry, type NotebookEntryManaged } from './memory/store.js';
import {
  clearFocusEntries,
  migrateNotebookFromMarkdown,
  queryFocusEntries,
  removeFocusEntry,
  renderFocusNotebook,
  upsertFocusEntry,
  type FocusFactsBinding,
} from './memory/focus-facts.js';
import type { FactService } from './facts/fact-service.js';
import type { IMemoryStore, MemoryEntry, CompactResult } from './memory/types.js';
import type { SemanticMemorySearch } from './memory/semantic-search.js';
import { AgentMetricsCollector, type AgentMetricsSnapshot } from './agent-metrics.js';
import { ContextEngine, type OrgContext, type LLMSummarizer, type CompactionSummarizerFrame, type SystemPromptSegment } from './context-engine.js';
import {
  COMPACTION_INSTRUCTION,
  COMPACTION_SUMMARY_MAX_TOKENS,
  formatCompactionAnchorLine,
  frameCompactionSummary,
  validateCompactionSummary,
} from './compaction-summary.js';
import { isContextOverflowError } from './llm/context-overflow.js';
import { runWithLlmRetry, isEmptyLlmResponse } from './llm/llm-retry.js';
import { detectEnvironment, type EnvironmentProfile } from './environment-profile.js';
import { ToolSelector } from './tool-selector.js';
import {
  scenarioToPack,
  COMMENT_RESPONSE_ALLOWED_TOOLS,
  REQUIREMENT_ACTION_ALLOWED_TOOLS,
  REQUIREMENT_ACTION_EVIDENCE_TOOLS,
  WORKFLOW_ACTION_ALLOWED_TOOLS,
  SCHEMA_INJECTED_TOOLS,
  isAgentToolGatewayNativeName,
  AGENT_TOOL_GATEWAY_RETIRED_NAMES,
  isWorkContextBoundTool,
  isLoopOnlyTool,
  allowsWorkContextBoundTools,
  allowsLoopOnlyTools,
  type CapabilityPack,
} from './capability-packs.js';
import { shouldEnterDeepSleep, nextDeepSleepIntervalMs, resetIdleOnWake } from './deep-sleep.js';
import { recordSkillActivation } from './learning-loop.js';
import type { SkillRegistry } from './skills/types.js';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ConcurrentHandoffLog } from './concurrent-handoff.js';
import { createBuiltinTools } from './tools/builtin.js';
import type { ShellAgentMeta } from './tools/shell.js';
import { revokeAgentToolTokens } from './tools/agent-tool-gateway.js';
import { resolveOutputReserve } from './context-budgets.js';
import { DEFAULT_COMPACT_KEEP_LAST } from './context-budget.js';
import { selectBalancedCutoff } from './compaction-policy.js';
import { createSubagentTool, createParallelSubagentTool, type SubagentContext, type SubagentProgressCallback, type DelegationWorkUnitPort } from './tools/subagent.js';
import { onBackgroundCompletion, drainCompletedNotifications, wasBackgroundResultConsumed, markBackgroundResultConsumed } from './tools/process-manager.js';
import { isToolErrorResult } from './tools/result.js';
import { pendingCallbackRegistry, type CallbackType, type CallbackDelivery } from './pending-callback.js';
import { AgentMailbox, type EnqueueOptions, type DeliveryOrigin, type MailboxIdentityPort } from './mailbox.js';
import { AttentionController, type AttentionDelegate } from './attention.js';
import { ResourceLockRegistry, GLOBAL_LOCK_DOMAIN, type LockRequest, captureHeldLocksContext, runWithHeldLocksContext } from './resource-locks.js';
import { extractShellWriteTargets } from './write-guard.js';
import { shellSessionIdFor } from './tools/shell-session.js';
import { requestHistoryWindow } from './history-window.js';
import {
  normalizeToolResult,
  loadInlineImage,
  buildInlineImageParts,
  MAX_INLINE_IMAGES_PER_MESSAGE,
  type ToolImageAttachment,
  type ToolHandlerResult,
  type PendingImageAttachment,
} from './image-attachment.js';
export type { ToolImageAttachment, ToolHandlerResult } from './image-attachment.js';
import {
  normalizeTurnSessionHint,
  describeTurnSessionHint,
  channelMemorySessionId,
  hintCarriesDbIdentity,
  looksLikeDbSessionId,
  type TurnSessionHint,
  type TurnSessionRestorePayload,
} from './session-hint.js';
import { SessionBindingStore } from './session-bindings.js';

/**
 * Per-task async context — propagates the executing taskId and task-local
 * tool overrides through the async call chain of _executeTaskInternal,
 * so concurrent tasks each resolve their own taskId and use their own
 * tool bindings (e.g. task-workspace-scoped tools) without cross-contamination.
 */
interface TaskAsyncContext {
  taskId: string;
  requirementId?: string;
  /**
   * 本执行的 WorkUnit 身份（`task_<taskId>_r<round>`）。
   *
   * 为什么放在 ALS 而不是实例字段（2026-11-15 P0 死锁的根因）：
   * 原来 `turnWorkUnitRef()` 只读实例字段 `currentTurnWorkUnitRef`，而它**唯一**的
   * 写入点是 `onFocusChanged`（邮箱焦点链）。任务执行入口只写 `currentTaskId`，
   * 从不写它 → 执行回合里 `fact_assert` 一律 `missing_provenance`。
   * 而 `task_submit_review` / 打回两个终态闸门**恰好要求**先写事实：
   * 写不进去 → 闸门永远无法满足 → 任何卡都进不了 review，全平台任务流转堵死。
   *
   * 实例字段在并发执行下还会互相覆盖（同一 agent 多卡并发）；ALS 一份执行一份，
   * 且与 `taskId` 同源：会话 id 与 WU 身份必须用**同一个** round。
   */
  workUnitRef?: string;
  /** When set, executeTool/buildToolDefinitions use this instead of this.tools */
  tools?: Map<string, AgentToolHandler>;
  /** When set, subagent tools emit progress events through this callback */
  subagentProgress?: SubagentProgressCallback;
  /**
   * 本轮执行的提交事实（唯一事实源）。由 `task_submit_review` 的**结果**写入
   * （成功=已提交；失败=记下错误），由执行收尾处读取。
   *
   * 为什么必须是显式状态：旧实现在收尾时扫最近 500 条会话消息里的工具名
   * （`m.toolCalls?.some(tc => tc.name === 'task_submit_review')`）来推断
   * 「是否已提交」。那有两处硬伤：
   *   ① 把**调用**等同于**成功**——被拒的提交（如存在 pending 子任务）也算「已提交」，
   *      于是既不提醒也不重试，任务永远卡在 in_progress；
   *   ② 长执行里调用可能落在 500 条窗口之外 → 明明是「已提交」却被判成「未提交」。
   * 这是「从载荷推断结构」(R3) 的变体，结构事实必须由结构承载。
   */
  submission?: TaskSubmissionState;
}

/** 本轮执行的提交事实 —— 只由 task_submit_review 的结果写，只由收尾判定读。 */
export interface TaskSubmissionState {
  submitted: boolean;
  /** 最近一次提交被拒绝的原因（用于在提醒里原样告知模型，而不是让它猜） */
  lastError?: string;
}
/**
 * 执行回合作用域。@internal — 产品代码不要直接 run 它，只有两个执行入口
 * （executeTaskConcurrent / executeChatTask）和评审回合在使用；导出仅为让测试
 * 能验证「身份真的随作用域走」而无需伪造一个 ctx。
 */
export const taskAsyncContext = new AsyncLocalStorage<TaskAsyncContext>();

/**
 * 邮箱回合自己的 WorkUnit 身份（一份执行一份）。
 *
 * 为什么必须存在（2026-11-26 实测）：`turnWorkUnitRef()` 原来只在**任务**回合走 ALS，
 * 聊天 / A2A / 外部信号回合退回共享实例字段 `currentTurnWorkUnitRef`，而它唯一的写者是
 * 邮箱焦点链 `onFocusChanged`。并发分身下后一个回合覆盖前一个，于是 A 回合写的观测行
 * 被盖上 B 回合的 ref —— 实库可见两条不同 activity_id 在同一毫秒被盖同一个 ref。
 * 观测四表的 `work_unit_ref` 都建了索引（idx_*_wu），它本该是归属键；盖错就是台账撒谎。
 *
 * 这与 2026-11-15 P0 死锁**同一根因换个记号**：那次只把任务路径搬进 ALS。
 * 结构上正确的做法是让「回合身份」根本不存在共享可变载体 —— 所以实例字段被删除，
 * 而不是再加一道守卫。
 */
const mailboxTurnContext = new AsyncLocalStorage<{ workUnitRef: string | null }>();

interface ChatSubagentContext {
  subagentProgress: SubagentProgressCallback;
}
const chatSubagentContext = new AsyncLocalStorage<ChatSubagentContext>();

/** All ALS contexts a CLI gateway callback needs from the originating tool turn. */
interface GatewayExecutionContext {
  workspace: SessionWorkspace;
  taskContext?: TaskAsyncContext;
  mailboxContext?: { workUnitRef: string | null };
  chatSubagentContext?: ChatSubagentContext;
  heldLocks?: unknown;
}

import { TaskExecutor, AgentStateManager } from './concurrent/index.js';
import { TaskPriority, TaskStatus } from './concurrent/task-queue.js';
import { ToolLoopDetector } from './tool-loop-detector.js';
import { RepetitionGuard } from './repetition-detector.js';

/**
 * Tools that change a task's authoritative state (or leave a durable trace on it).
 *
 * A review turn that calls none of these on the card it was asked to review has not
 * reviewed anything, whatever it said. `task_note` counts because it bumps
 * `tasks.updatedAt`, keeping this set consistent with the stale detector's
 * "has anyone touched this card" criterion.
 */
const TASK_MUTATING_TOOLS = new Set([
  'task_update',
  'task_submit_review',
  'request_revision',
  'task_note',
]);

const log = createLogger('agent');

/**
 * Bump when baseline chat tool definitions change (deferral packs, deprecated
 * aliases, schema wording). Sessions with an older frozen `toolSchemas` snapshot
 * rebuild once on their next turn instead of staying on a stale 76-tool header.
 */
// v5: CLI-only tool face. Old sessions may still hold v4 native toolSchemas
// (messages/history stay readable, but the cached face is rebuilt).
// v6: shell_execute session_id wording — cwd does NOT persist across calls
// (#639). Without the bump, every session that already held a v5 snapshot kept
// serving the OLD sentence (measured 2026-12-31 on macOS rc.5: the running app
// carried the new text, the live session's frozen toolSchemas still had the
// old one) — the wording fix only reached brand-new sessions.
const TOOL_SURFACE_VERSION = 6;

/**
 * C8-C: which path may produce a dream.
 *
 * · `clock` (default) — the named clock source only; a persisted `memory_consolidation`
 *   row is acknowledged, never replayed into a second dream.
 * · `dual` — pre-C8-C behaviour (row replays the dream) for rollback.
 *
 * Deliberately separate from {@link heartbeatTimerMode}: the two channels must be
 * revertible one at a time.
 *
 * ─── 删除条件（这个分支不允许长期存在） ─────────────────────────────────
 * `dual` 让 dream 有两个生产者（`restOn` + `memory_consolidation` 行），正是本次重构要
 * 消灭的双写者。它只是一条 24 小时回滚通道：
 *   1. 删除条件：M5 上线后连续 7 天无 dream 失败（日志中无
 *      `Memory consolidation failed` / `window key was NOT durably recorded`），
 *      且没有部署仍设置 `MARKUS_DREAM_PATH`；
 *   2. 到期时点：**2026-12-31**。到期未删即由 CTO 删除 `dreamPathMode()` 与 `dual`
 *      分支（含 `memory_consolidation` 行的重放路径），不再回滚。
 */
function dreamPathMode(): 'clock' | 'dual' {
  return process.env['MARKUS_DREAM_PATH'] === 'dual' ? 'dual' : 'clock';
}

/**
 * Group assignment for the prompt-side gateway tool catalog (Owner 2026-12-25:
 * grouped names + one-line summaries, no schemas).
 *
 * Two data-driven layers — new skill/MCP servers must NOT require editing code
 * here (Owner 2026-12-25: 「尽量不要硬编码，以后可能会更多扩展，尤其是 skill 或者 mcp」):
 *
 *  1. **MCP / skill namespace first.** Every skill-activated tool is named
 *     `<server>__<tool>` (see `agent-manager.ts` registration), so the server
 *     name IS its group: a newly installed skill lands in the catalog grouped
 *     by its own server with zero changes. `MCP_SERVER_GROUP_LABELS` only
 *     curates display names; an unmapped server auto-formats
 *     (`my-server` → "My Server").
 *  2. **Built-in platform tools** via a prefix table (data, not an if-chain).
 *     Unmatched → "Other".
 */
/** Curated display labels for known MCP servers; everything else auto-formats. */
const MCP_SERVER_GROUP_LABELS: Readonly<Record<string, string>> = {
  'feishu-lark': 'Feishu & Lark',
  'chrome-devtools': 'Browser & Web',
  'cua': 'Computer Use',
  'terminal': 'Terminal & Panels',
};

/** Built-in (non-namespaced) tool families → catalog group. First match wins. */
const BUILTIN_TOOL_GROUP_PREFIXES: ReadonlyArray<readonly [prefix: string, group: string]> = [
  ['terminal__', 'Terminal & Panels'],
  ['feishu', 'Feishu & Lark'], // native feishu_send_* tools (no MCP namespace)
  ['chrome', 'Browser & Web'],
  ['browser', 'Browser & Web'],
  ['web_', 'Browser & Web'],
  ['llm_', 'LLM & Models'],
  ['memory_', 'Memory & Knowledge'],
  ['knowledge', 'Memory & Knowledge'],
  ['notebook', 'Memory & Knowledge'],
  ['recall', 'Memory & Knowledge'],
  ['session', 'Memory & Knowledge'],
  ['fact_', 'Memory & Knowledge'],
  ['file_', 'Files & Search'],
  ['glob', 'Files & Search'],
  ['grep', 'Files & Search'],
  ['list_directory', 'Files & Search'],
  ['deliverable', 'Files & Search'],
  ['read_', 'Files & Search'],
  ['apply_patch', 'Files & Search'],
  ['task', 'Tasks & Governance'],
  ['subtask', 'Tasks & Governance'],
  ['requirement', 'Tasks & Governance'],
  ['project', 'Tasks & Governance'],
  ['workflow', 'Tasks & Governance'],
  ['review', 'Tasks & Governance'],
  ['comment', 'Tasks & Governance'],
  ['milestone', 'Tasks & Governance'],
  ['generate_', 'Media Generation'],
  ['view_image', 'Media Generation'],
  ['image', 'Media Generation'],
  ['video', 'Media Generation'],
  ['audio', 'Media Generation'],
  ['tts', 'Media Generation'],
  ['speech', 'Media Generation'],
  ['spawn', 'Subagents & Platform'],
  ['agent', 'Subagents & Platform'],
  ['team', 'Subagents & Platform'],
  ['package', 'Subagents & Platform'],
  ['hub', 'Subagents & Platform'],
  ['builder', 'Subagents & Platform'],
  ['skill', 'Subagents & Platform'],
  ['markus', 'Subagents & Platform'],
  ['schedule', 'Scheduling & Interaction'],
  ['cancel_wakeup', 'Scheduling & Interaction'],
  ['heartbeat', 'Scheduling & Interaction'],
  ['rest', 'Scheduling & Interaction'],
  ['notify', 'Scheduling & Interaction'],
  ['request_user', 'Scheduling & Interaction'],
  ['end_turn', 'Scheduling & Interaction'],
  ['open_right', 'Scheduling & Interaction'],
  ['collapse_right', 'Scheduling & Interaction'],
  ['background', 'Background & Processes'],
  ['process', 'Background & Processes'],
  ['cancel_wait', 'Background & Processes'],
  ['list_waits', 'Background & Processes'],
  ['wait', 'Background & Processes'],
];

/** `my-server` / `my_server` → "My Server"; curated labels override. */
function formatMcpServerLabel(server: string): string {
  const curated = MCP_SERVER_GROUP_LABELS[server];
  if (curated) return curated;
  return server
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function toolCatalogGroup(name: string): string {
  // Layer 1: MCP/skill namespace — `<server>__<tool>`. The server name is the
  // group, so future skills/MCP servers are grouped without code changes.
  const sep = name.indexOf('__');
  if (sep > 0) return formatMcpServerLabel(name.slice(0, sep));
  // Layer 2: built-in platform tools via the prefix table.
  for (const [prefix, group] of BUILTIN_TOOL_GROUP_PREFIXES) {
    if (name.startsWith(prefix)) return group;
  }
  return 'Other';
}

/**
 * dream 回合的工具白名单 —— **恰好这 7 个 memory 工具，不多不少**。
 *
 * dream 的职责是**整理既有记忆**，不是往里写新东西，所以白名单按「读 → 合并 → 删」三段挑：
 *
 *  · 读（先看清再动手）：`memory_search`、`memory_list`、`memory_stats` —— 观察缓冲区、
 *    curated 段、以及注入预算还剩多少，三份都要看；
 *  · 合并（观察 → curated）：`memory_organize`（把一簇观察合并进一段并归档源观察）、
 *    `memory_update` / `memory_update_longterm`（自己写/改写 curated 段）；
 *  · 删（只删确信冗余/过时的）：`memory_delete`。
 *
 * 为什么**排除** `memory_save`：dream 的输入是「已有的观察」，它的产出应当只落在 curated
 * 段或“更少的观察”上。给了 save，一个回合就能既删又加、净增噪声，而且新观察没有经过
 * 「经历」——那正是观察缓冲区的语义（见 memory_save 的描述）。
 * 为什么**排除** `memory_curate`：它是 curator 的批量口（跨 knowledge + notebook 的
 * forget/replace），能力上与 `memory_update` + `memory_organize` 重叠；白名单里留两个能做
 * 同一件事的工具，只会让模型的行为不可预测（同一个意图两条路径，审计也分不清走了哪条）。
 *
 * 这份清单是**授权**，不是建议：`allowedTools` 是权威白名单（`handleMessage` 里既过滤
 * 关键字选择，也补上“已注册但没被选中”的工具），所以这里少写一个工具，dream 就真的没有它。
 */
export const DREAM_MEMORY_TOOLS = [
  'memory_search',
  'memory_list',
  'memory_stats',
  'memory_organize',
  'memory_update',
  'memory_update_longterm',
  'memory_delete',
] as const;

/**
 * dream 回合的工具循环上限。
 *
 * 为什么需要它：改成工具驱动后，dream 会真的跑工具循环，而交互回合的默认上限是 200
 * （`DEFAULT_MAX_TOOL_ITERATIONS`）。dream 是**无人值守的内部回合**，一次记忆整理用不到那个
 * 量级；不给上限时，一个每轮都要工具的模型能把回合一路跑到 200。
 *
 * 这是资源边界，不是替模型决定内容：到顶时回合结束，已经落地的写入保留，下一个 dream 窗口
 * 接着整理。它与 `ToolLoopDetector` 不重复：探测器管「无进展」（重复 / 乒乓 / 同结果），
 * 这条管「总量」。
 */
export const DREAM_MAX_TOOL_ITERATIONS = 25;

/**
 * 把文件路径归一化为稳定的锁键（供资源域锁使用）。
 *
 * 目的：`/a/b.ts`、`./b.ts`、`/a/./b.ts` 指向同一文件时必须落到**同一个**锁键，
 * 否则两个 worker 会以为各写各的而并发改写同一文件。
 * 相对路径按进程 cwd 解析 —— 同一进程内一致即可，无需知道各 worker 的逻辑工作目录。
 */
function normalizeFsLockKey(rawPath: string): string {
  try {
    return resolvePath(rawPath);
  } catch {
    return rawPath;
  }
}

/**
 * Strip raw XML tool-call markup from LLM replies, then trim.
 *
 * The retired text marker is no longer special-cased here: "did this turn finish?"
 * is now answered by the typed `end_turn` signal, so nothing has to survive
 * sanitising in order to be detected later.
 */
const RAW_TOOL_XML_RE =
  /<[^<>]*?tool_calls>[\s\S]*?<\/[^<>]*?tool_calls>|(?:minimax:tool_call\s*)?<[^<>]*?invoke\s+name="[^"]*">[\s\S]*?<\/[^<>]*?invoke>\s*(?:<\/minimax:tool_call>)?/gi;

function sanitizeLLMReply(reply: string): string {
  const cleaned = reply.replace(RAW_TOOL_XML_RE, '').trim();
  return cleaned || reply;
}

/**
 * Normalise a reply at every persist/display boundary.
 *
 * The name is historical: it used to strip the `<<HANDLE_COMPLETE>>` text marker
 * before a reply was stored or shown. That protocol is retired
 * (docs/records/platform-hardening-2026-10.md §6); what remains is the legacy-token scrub
 * (see `stripLegacyCompletionToken`) plus a trim.
 */
function stripCompletionMarker(reply: string): string {
  return stripLegacyCompletionToken(reply).trim();
}

/**
 * Create a streaming delta forwarder (`emit` + `flush`).
 *
 * It used to hold back a marker-length tail so a `<<HANDLE_COMPLETE>>` token split
 * across chunks could be stripped before the user saw it. With the marker retired
 * there is nothing to hold back, so `emit` forwards immediately — the old buffering
 * only delayed every stream by N characters for no benefit.
 *
 * `flush` stays in the returned contract because callers already invoke it at
 * end-of-stream.
 */
function createMarkerStrippingDelta(rawEmit: (text: string) => void) {
  return {
    emit: (chunk: string) => { if (chunk) rawEmit(chunk); },
    flush: () => { /* nothing is buffered — see doc above */ },
  };
}

/** @see isToolErrorResult — kept as a local alias for call sites in this file. */
const isErrorResult = isToolErrorResult;

// Tool input schemas declare snake_case params (e.g. `project_id`), but models
// frequently emit camelCase (`projectId`) instead. Dispatch therefore expands every
// call's args with both casing variants. That expansion lives in ONE place
// (`tools/tool-args.ts`) together with the validator that inspects those args — when
// the two were implemented separately, the strict validator rejected the platform's
// own aliases and broke every multi-word argument in production (2026-10-18).
import { expandArgAliases as addArgCasingAliases } from './tools/tool-args.js';
export { expandArgAliases as addArgCasingAliases } from './tools/tool-args.js';

export type ToolOutputCallback = (chunk: string) => void;

export interface AgentToolHandler {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Dynamic description override — called at LLM request time for provider-aware tools */
  getDescription?(): string;
  /** Dynamic inputSchema override — called at LLM request time for provider-aware tools */
  getInputSchema?(): Record<string, unknown>;
  /**
   * Tool result is a string, or `{ content, images? }` to attach local images
   * to the next request (通道 A). `runTool` is the single normalize point.
   */
  execute(args: Record<string, unknown>, onOutput?: ToolOutputCallback): Promise<ToolHandlerResult>;
}

export type ApprovalCallback = (request: {
  agentId: string;
  agentName: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  reason: string;
  taskId?: string;
  /** In-memory chat session the tool call belongs to (for in-chat approval cards). */
  sessionId?: string;
  /**
   * The DB chat session (`cs_…`) that in-memory session is bound to, when known.
   *
   * Two id spaces exist for one conversation: `sessionId` is the in-memory
   * (`sess_…`) identity, `chatSessionId` is the DB one every UI surface keys on.
   * Carrying both lets the consumer place the card in the right tab WITHOUT
   * knowing how the other space is derived — and without ever having to decide
   * "this id looks foreign, so hide the approval".
   */
  chatSessionId?: string;
  /** Aborts when the human presses Stop (or the agent stops) while this approval is pending. */
  signal?: AbortSignal;
}) => Promise<{ approved: boolean; comment?: string }>;

export interface TaskProjectContext {
  project: { id: string; name: string; description: string; status: string };
  repositories: Array<{ localPath: string; defaultBranch?: string; role: string }>;
}

export interface AgentOptions {
  config: AgentConfig;
  role: RoleTemplate;
  llmRouter: LLMRouter;
  dataDir: string;
  tools?: AgentToolHandler[];
  orgContext?: OrgContext;
  contextMdPath?: string;
  /** Optional custom memory implementation. Defaults to MemoryStore. */
  memory?: IMemoryStore;
  /** Multi-tier path access policy for this agent */
  pathPolicy?: PathAccessPolicy;
  /**
   * Agent identity handed to shell_execute so the `markus tool` gateway
   * credentials (MARKUS_AGENT_TOKEN/ENDPOINT) are minted per agent/session.
   * Must also be carried by every shell_execute rebuild (see
   * rebuildShellToolWithApproval) or the gateway env silently disappears.
   */
  shellAgentMeta?: ShellAgentMeta;
  /** Restored state from DB (used during server restart recovery) */
  restoredState?: { tokensUsedToday?: number };
  /** Safety cap on tool iterations per agent turn (from system config) */
  maxToolIterations?: number;
  /**
   * C8-B：轮内 delta 注入开关（默认开）。
   * 关掉 = 完全回到 C8-A 的排队语义：不注入、不落 `agent_decisions`、不改任何既有段落。
   */
  turnDeltaInjection?: boolean;
  /** Skill registry for runtime skill discovery and activation */
  skillRegistry?: SkillRegistry;
  /** Absolute path to the AGENT HANDBOOK (templates/roles/HANDBOOK.md). Injected into the prompt so the agent reads it without searching. */
  handbookPath?: string;
}

import { createSessionWorkspace, sessionWorkspaceStore, asAgentScenario, SCENARIO_ACTIVITY_TYPE, SCENARIO_ACTIVITY_LABEL, type AgentScenario, type SessionWorkspace, type StickyToolState } from './session-workspace.js';
// re-export 保持 agent.js 的既有导出契约（attention.ts 等从 agent.js 引用类型的地方无需改动）。
export { createSessionWorkspace, sessionWorkspaceStore, type AgentScenario, type SessionWorkspace } from './session-workspace.js';
import { resolveTarget, loopSessionId, isLoopSession, type SignalTargetInput, type SessionTarget } from './session-target.js';

/**
 * 由一条 mailbox item 组装 `resolveTarget` 的入参（M1）。
 *
 * 只做「结构字段提取」与「调用方已知的 I/O 事实合并」两件事，不含任何判断 ——
 * 判断全在 `resolveTarget`（唯一判定点）。这样每个 `case` 不必自己拼字段，也就
 * 不会因漏拼一个字段而静默改变去向。
 */
function signalTargetOf(
  item: MailboxItem,
  agentId: string,
  ts: number,
  over: Partial<SignalTargetInput> = {},
): SignalTargetInput {
  const meta = item.metadata as { taskId?: string; round?: number } | undefined;
  return {
    sourceType: item.sourceType,
    intent: item.envelope?.intent,
    agentId,
    ts,
    taskId: item.payload.taskId ?? meta?.taskId,
    requirementId: item.payload.requirementId,
    round: meta?.round,
    // 决策域的唤醒：启动唤醒标 `loopWake`，rest 条件达成 / 到期唤醒标 `triggerWake`。
    // **两者都是决策循环自己的信号**，必须落到该 agent 唯一那条 Loop 会话，
    // 而不是当普通 system_event 散到别处（那样它就不是「交给 loop 判断」了）。
    forceLoopSession: (() => {
      const extra = (item.payload as { extra?: { loopWake?: boolean; triggerWake?: boolean } } | undefined)?.extra;
      return extra?.loopWake === true || extra?.triggerWake === true;
    })(),
    ...over,
  };
}

/** 会话 id。无主信号 → 该 agent 唯一的 Loop 会话（不再每来一条开一条占位会话）。 */
function targetSessionId(item: MailboxItem, agentId: string, ts: number, over: Partial<SignalTargetInput> = {}): string {
  const target: SessionTarget | null = resolveTarget(signalTargetOf(item, agentId, ts, over));
  return target?.sessionId ?? loopSessionId(agentId);
}

interface HandleMessageOptions {
  sessionId?: string;
  channelContext?: Array<{ role: string; content: string }>;
  /** Channel key for group chat session reuse (e.g. "team_xxx"). */
  channelKey?: string;
  images?: string[];
  fileNames?: string[];
  /** Absolute local file paths of attached chat images (the agent's anchor). */
  imagePaths?: string[];
  allowedTools?: Set<string>;
  /**
   * 这一轮的回合形状（景景）：决定提示词剖面与能力包（= 工具面）。
   *
   * **必填，故意不给缺省值。** 旧写法是可选 + 下游 `?? 'chat'`：于是任何“忘了
   * 表态”的调用点都被当成人类对话（拿到人面向工具与提示词，却拿不到 `end_turn`）。
   * 这个缺省值不会报错、不会红测试，只会静默地给错工具面 —— 正是 DR6 记录的那类
   * “错一个 hand-written 字面量，就发错工具”的缺陷。现在由编译器强制每个调用点
   * 自己回答它真的知道的东西（`mailboxScenario(sourceType)` 或自己的路径事实）。
   */
  scenario: AgentScenario;
  maxToolIterations?: number;
  toolEventCollector?: Array<{
    tool: string;
    status: 'done' | 'error';
    arguments?: unknown;
    result?: string;
    durationMs?: number;
  }>;
  waitForReply?: boolean;
  /** Whether this agent was directly @mentioned in the message. */
  directMention?: boolean;
  /**
   * 第七刀 C7-A：本次入队产生的 mailbox item 身份，入队后**立刻**回调给入口。
   *
   * 为什么入口需要它：WorkUnit 的 `ref` 只有在会话身份解析出来之后才能确定
   * （chat 的 ref 依赖 DB 会话 id），而「这条 item 属于哪个 WU」必须在 WU 建好
   * 之后写回 `mailbox_items.work_unit_ref`。没有这个回调，入口只能靠「最近一条」
   * 之类的猜测去关联 —— 那是从载荷/时序推断结构（R3），本项目明确禁止。
   */
  onItemEnqueued?: (item: { id: string; sourceType: string }) => void;
  /**
   * C7-B：本轮 WU 的 ref，由**入口在入队前**决定并随 item 一起落地。
   *
   * 为什么必须在入队前决定：agent 可能在这一行入队后立刻开始处理它，
   * 如果 ref 是“入队后再异步补写”（旧写法），`item.workUnitRef` 读到的是 null，
   * 这一回合里发生的委派就拿不到父 ref → 子 WU 落 `delegation:root:…`（父链断）。
   */
  workUnitRef?: string | null;
}

/** Context-usage percentage (0-100) at/above which a turn-level memory flush preflight fires. */
export const MEMORY_FLUSH_PREFLIGHT_THRESHOLD = 75;

/**
 * A2: decide whether to run a memory-flush preflight before a turn packs context.
 * Pure so it is unit-testable independent of the Agent runtime.
 *
 * Fires once per session when the previous turn's context usage crossed the
 * threshold. Never fires for `sys_` sessions (the flush itself runs in one, so this
 * prevents a flush → compact → flush loop), and never twice for the same session.
 */
export function shouldMemoryFlushPreflight(opts: {
  sessionId: string | undefined;
  lastUsagePercent: number | undefined;
  alreadyFlushed: boolean;
  threshold?: number;
}): boolean {
  const { sessionId, lastUsagePercent, alreadyFlushed } = opts;
  const threshold = opts.threshold ?? MEMORY_FLUSH_PREFLIGHT_THRESHOLD;
  if (!sessionId || sessionId.startsWith('sys_')) return false; // no reentry
  if (alreadyFlushed) return false;
  if (lastUsagePercent === undefined) return false;
  return lastUsagePercent >= threshold;
}

/** Minimal shape of an LLM response the tool-execution loop branches on. */
export interface ToolLoopResponseShape {
  finishReason?: string;
  toolCalls?: unknown[] | null;
}

/**
 * B5: single source of truth for "should the tool-execution loop iterate again?".
 * The loop continues while the model is still requesting tools, or was cut off by
 * `max_tokens` (so we can nudge it to continue). Extracted (pure) so all five loop
 * entry points in {@link Agent} share one authoritative decision instead of five
 * copies of the same boolean expression.
 */
export function shouldContinueToolLoop(
  response: ToolLoopResponseShape,
  opts?: { endTurnRequested?: boolean },
): boolean {
  // A turn-terminating tool (`end_turn`) wins over everything else. The agent has
  // explicitly declared the turn over, so we must NOT spend another LLM round-trip
  // producing a reply it already decided not to send — and any text accompanying
  // the tool call is discarded too (a mixed 「调了工具又写了话」 turn is exactly the
  // ambiguity this removes).
  if (opts?.endTurnRequested) return false;
  return Boolean(
    (response.finishReason === 'tool_use' && response.toolCalls?.length) ||
      response.finishReason === 'max_tokens'
  );
}

/**
 * B5: whether a `max_tokens` cutoff needs an explicit "continue" nudge — i.e. the
 * model hit the output cap *without* also requesting tools (a tool_use turn already
 * continues on its own). Pure counterpart to {@link shouldContinueToolLoop}.
 */
export function needsMaxTokensContinuation(response: ToolLoopResponseShape): boolean {
  return response.finishReason === 'max_tokens' && !response.toolCalls?.length;
}

/**
 * 收尾提醒阶段允许的最大回合数。每轮都会把模型请求的工具**执行并把结果回灌**，
 * 下一轮再判定是否已提交 —— 所以这不是「给它一次机会」，而是「给它有限次机会
 * 看到自己动手的结果后决定提交」。3 轮足以覆盖「刚跑完测试」「刚补完一个子任务」
 * 这两类最常见情形，同时保证收尾阶段不会无限占用一个执行槽位。
 */
/**
 * 「本轮为什么重启」的权威送达文本（纯函数，便于回归测试）。
 *
 * 契约：`resumeNotice` 由 TaskService 生成（唯一写者）。core 只有在**没有**收到说明时
 * 才使用中性兜底文本；兜底文本**不得**断言原因（绝不写「被瞬时错误打断」），否则会把
 * 「你未提交，立刻 task_submit_review」覆盖成「继续干活」——实测 8 连击 → failed 的
 * 直接成因。
 */
export function buildResumeMessage(resumeNotice?: string): string {
  const notice = resumeNotice?.trim();
  if (notice) return notice;
  return [
    '[SYSTEM: This is a resumed execution round for the task above.',
    'The conversation history contains ALL your prior work — tool calls, file reads, and results are preserved.',
    'Do NOT re-read files or redo completed steps. Pick up the work where it stands, then submit the round with `task_submit_review` — unless it is genuinely blocked, in which case say so with `task_update`.',
  ].join('\n');
}

export const MAX_SUBMIT_REMINDER_TURNS = 3;

/**
 * 收尾提醒文本（纯函数，便于回归测试）。
 *
 * 关键约束：
 *  - 必须明确「你已经该提交了」，而不是「继续干活」；
 *  - 必须原样带上最近一次提交被拒的原因（例如 pending 子任务），否则模型会把
 *    「提交被拒」误读成「还没做完」，继续埋头干活；
 *  - 必须给出唯一可接受的替代出口（blocked / failed），避免模型用「沉默」收尾。
 */
/** rest 的默认休息窗口（Owner 2026-11-16 定：8 小时）。 */



export function buildSubmitReminder(opts: {
  taskId: string;
  turn: number;
  maxTurns: number;
  submitError?: string;
}): string {
  const { taskId, turn, maxTurns, submitError } = opts;
  const lines = [
    `[SYSTEM — CRITICAL REMINDER — Task ${taskId}] (${turn}/${maxTurns})`,
    'You are about to finish this execution round WITHOUT `task_submit_review`. The round is NOT complete and the platform will re-run it if you stop here.',
    '',
    'Do NOT continue working unless it is strictly required to submit. Call `task_submit_review` NOW with:',
    '- `summary`: what you accomplished',
    '- `deliverables`: the human-facing deliverables (usually 1–3). Do NOT list each code/config file separately — put code file paths inside one markdown deliverable document.',
  ];
  if (submitError) {
    lines.push(
      '',
      `Your last submit attempt was REJECTED: ${submitError}`,
      'Fix exactly that and submit again — do not treat the rejection as "the work is unfinished".',
    );
  }
  lines.push(
    '',
    'If the work genuinely cannot be completed this round, call `task_update` with status "blocked" (or "failed") and a note explaining the blocker — that is the only other accepted ending. Silence is not an ending.',
  );
  return lines.join('\n');
}

/**
 * 心跳巡检会话 id —— **按天滚动**，同一天内的多次心跳复用同一个会话。
 *
 * 【为什么滚动，而不是每次新建】原实现是 `hb_${id}_${Date.now()}`：每次心跳都产生一个
 * 全新 sessionId → `MemoryStore.saveSessionToDisk` 每次都新建并落盘一个独立会话文件。
 * 实测单个 agent 累积了 3268 个 `hb_*.json`（占其全部会话的 76%，约 88 MiB），内容基本
 * 只有一句 `HEARTBEAT_OK`；而且代码里**没有任何**会话文件清理逻辑，所以只增不减。
 *
 * 按天滚动把增长口径从「跟触发次数成正比」改成「跟日历天数成正比」：即使心跳被重复
 * 触发、或某天密集巡检，一天最多也只有一个文件。agent 是长期常驻的，这个增长可控。
 *
 * 用 UTC 日期而非本地日期：服务器时区可变，UTC 能保证桶边界稳定且可测。
 */
export function heartbeatSessionId(agentId: string, now: number = Date.now()): string {
  return `hb_${agentId}_${new Date(now).toISOString().slice(0, 10)}`;
}

export class Agent {
  readonly id: string;
  readonly config: AgentConfig;
  role: RoleTemplate;

  private state: AgentState;
  private eventBus: EventBus;
  private llmRouter: LLMRouter;
  private memory: IMemoryStore;
  private contextEngine: ContextEngine;
  private tools: Map<string, AgentToolHandler>;
  /** 根工作区：并发 worker=1 时所有处理共享；ALS 上下文之外 fallback 到它。 */
  private rootWorkspace: SessionWorkspace = createSessionWorkspace(1);
  /**
   * Session-keyed visible tool surface for the current capability scope.
   *
   * Deliberately on the Agent instance (NOT the worker-scoped SessionWorkspace):
   * consecutive turns of one chat can be serviced by different concurrent
   * workers, and a worker-scoped union was lost there (measured live: 76 tools
   * on turn 1, 46 on turn 2). A Map keyed by session does not leak across
   * sessions and does not get wiped when the worker changes; the surface may
   * only grow within a scope. Tool schemas precede messages on every provider,
   * so a shrink would invalidate the entire prompt prefix.
   */
  private toolSurfaceBySession = new Map<string, { scope: string; schemas: LLMTool[] }>();

  /**
   * HTTP gateway calls arrive on a fresh async context, so every turn-scoped
   * AsyncLocalStorage would fall back to defaults: Agent.workspace() would lose
   * activeScenario/currentSessionId/currentTaskId, taskAsyncContext would lose
   * taskId/requirementId/workUnitRef/tools/subagentProgress/submission, and the
   * write-lock registry would forget which locks the calling shell_execute
   * already owns. Capture all of them at tool-call time and re-enter for each
   * gateway list/describe/call/skill request.
   */
  private gatewayContextsBySession = new Map<string, GatewayExecutionContext>();

  /**
   * D2 — frozen Business Tool Catalog snapshot for the SYSTEM PROMPT. The
   * catalog sits in the STABLE (cache-breakpoint) prefix; recomputing it per
   * turn from the live registry / per-turn gates rewrote the whole cached
   * prefix (skill/MCP activation, task-scoped tools, per-turn allowedTools).
   * Built ONCE from this agent's own registry with the static filters only
   * (native/retired excluded + profile whitelist/blacklist), then immutable
   * for this agent. `getGatewayToolCatalog()` (markus tool list) stays live.
   */
  private promptToolCatalogSnapshot?: Array<{ group: string; name: string; summary: string }>;

  /** D3 — set by an in-turn gateway call that repeated identically to critical; consumed once by `checkToolLoopGuard`. */
  private gatewayLoopCritical = false;
  /** D3 — last gateway loop warning injected into the session (`pattern:severity`), so one streak warns once. */
  private gatewayLoopWarningKey?: string;

  /** 当前分身工作区：ALS 上下文内是当前 worker 的，否则是根工作区。 */
  private workspace(): SessionWorkspace {
    return sessionWorkspaceStore.getStore() ?? this.rootWorkspace;
  }

  private get currentTaskId(): string | undefined { return this.workspace().currentTaskId; }
  private set currentTaskId(v: string | undefined) { this.workspace().currentTaskId = v; }
  /** Scheme A: per-turn volatile state (time, mailbox, status, memories…) rebuilt
   *  by buildSystemPrompt each call and passed to prepareMessages so it can be
   *  pinned at the TAIL of history instead of inside the system message. Keeping
   *  the system message byte-identical across turns preserves the prefix cache. */
  private get volatileState(): string | undefined { return this.workspace().volatileState; }
  private set volatileState(v: string | undefined) { this.workspace().volatileState = v; }

  // ─── 回合级事实（per-workspace = per-worker = per-turn）─────────────────
  //
  // “本回合是否已 end_turn”只能由回合自己拥有。这些曾是 Agent 实例字段，5 个并发
  // worker 共用：心跳/loop 回合调了 `end_turn` 后，另一个会话正在跑的回合读到真值 →
  // `shouldContinueToolLoop` 立即 false → 已生成的工具调用被**整批丢弃**，只剩一句
  // “我先说明一下”（2026-11-17 真机：15:07:42 心跳 end_turn、15:08:08 chat 回合的
  // apply_patch 从未执行，用户看到“你怎么又断了？”）。
  /** 本回合是否已收到 `end_turn` 工具信号。 */
  private get endTurnRequested(): boolean { return this.workspace().endTurnRequested === true; }
  private set endTurnRequested(v: boolean) { this.workspace().endTurnRequested = v; }
  /**
   * 本回合的回复是否**直接呈现给人**（人类对话）。
   *
   * 由回合起点的**结构事实**写入：`item.sourceType === 'human_chat'`，或流式入口
   * （`handleMessageStream` 只接人类）。**不用 `scenario`**：A2A 有不传 scenario、
   * 默认成 `'chat'` 的调用点，用它判定会把 agent↔agent 误判成人类对话。
   */
  private get humanFacing(): boolean { return this.workspace().humanFacing === true; }
  private set humanFacing(v: boolean) { this.workspace().humanFacing = v; }
  /** 本 worker 的 `end_turn` 单调计数（快照比较用，不会被其他分身的计数污染）。 */
  private get endTurnCount(): number { return this.workspace().endTurnSeq ?? 0; }
  private set endTurnCount(v: number) { this.workspace().endTurnSeq = v; }
  /** 上一回合是否以 `end_turn` 收尾（本 worker 计数差值判定）。 */
  private get lastTurnEndedViaEndTurn(): boolean { return this.workspace().lastTurnEndedViaEndTurn === true; }
  private set lastTurnEndedViaEndTurn(v: boolean) { this.workspace().lastTurnEndedViaEndTurn = v; }
  /** 上一回合的 scenario（post-turn 安全网用，不能被其他分身覆盖）。 */
  private get lastTurnScenario(): AgentScenario | undefined { return this.workspace().lastTurnScenario; }
  private set lastTurnScenario(v: AgentScenario | undefined) { this.workspace().lastTurnScenario = v; }
  private pathPolicy?: PathAccessPolicy;
  private skillRegistry?: SkillRegistry;
  private toolSelector: ToolSelector;
  private guardrails: GuardrailPipeline;
  private toolHooks: ToolHookRegistry;
  /**
   * Session-scoped, MONOTONIC sticky-tool state (RC5 / O1).
   *
   * Both collections used to live on the Agent instance: `recentToolNames` was
   * a FIFO(10) that shifted tools out as new ones arrived, and
   * `activatedExtraTools` was a Set that was never reset. Consequences:
   *  - the emitted `tools` schema changed on nearly every turn. Tool schemas
   *    serialise AHEAD of the messages on OpenAI-compatible providers, so each
   *    change invalidated the cache for the system prompt AND the entire
   *    replayed history (measured: 11 055 tool-def tokens vs 8 618 system —
   *    the largest single cache-buster in the request);
   *  - a tool activated in one session stayed visible in every later session.
   *
   * Now keyed by session, worker-scoped (SessionWorkspace.toolSticky), and only
   * ever GROWING within a session ("Mask, Don't Remove"): once the schema has
   * warmed up it is byte-stable, and switching sessions (or running the same
   * agent concurrently across sessions) drops the old state instead of leaking
   * it or thrashing. The set freezes at the cap rather than evicting, because
   * eviction is what caused the drift.
   */
  private static readonly STICKY_RECENT_TOOLS_MAX = 24;

  /** Capacity of the per-session CLI-gateway context cache (evicted LRU, D6). */
  private static readonly GATEWAY_CONTEXT_MAX_SESSIONS = 128;

  private stickyTools(sessionId?: string | null): StickyToolState {
    const ws = this.workspace();
    const sid = sessionId ?? this.currentSessionId ?? null;
    if (!ws.toolSticky || ws.toolSticky.sessionId !== sid) {
      ws.toolSticky = { sessionId: sid, recent: [], activated: new Set() };
    }
    return ws.toolSticky;
  }

  /**
   * Activated skill instruction bodies — session-keyed AND worker-scoped.
   * See {@link ActivatedSkillState}: an Agent-instance Map leaked a skill body
   * activated in one session into every later session's system prompt.
   */
  private activatedSkills(): Map<string, string> {
    const ws = this.workspace();
    const sid = this.currentSessionId ?? null;
    if (!ws.activatedSkills || ws.activatedSkills.sessionId !== sid) {
      ws.activatedSkills = { sessionId: sid, instructions: new Map() };
    }
    return ws.activatedSkills.instructions;
  }
  private availableSkillCatalog: Array<{ name: string; description: string; category: string }> = [];
  private skillMcpActivator?: (
    skillName: string,
    mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>,
  ) => Promise<AgentToolHandler[]>;
  private skillSearcher?: (query: string) => Promise<Array<{ name: string; description: string; source: string; slug?: string; author?: string; githubRepo?: string; githubSkillPath?: string }>>;
  private skillInstaller?: (request: Record<string, unknown>) => Promise<{ installed: boolean; name: string; method: string }>;
  private skillImporter?: (request: { path: string; name?: string; targetDir?: string; force?: boolean; sourceUrl?: string }) => Promise<{ name: string; method: string; path: string }>;
  private userApprovalRequester?: (opts: {
    agentId: string; agentName: string; title: string; description: string;
    options?: Array<{ id: string; label: string; description?: string }>;
    questions?: UserInputQuestion[];
    allowFreeform?: boolean; priority?: string; relatedTaskId?: string;
    /** Aborts when the human presses Stop (or the agent stops) while this ask is pending. */
    signal?: AbortSignal;
    /** Where this ask came from — lets an answer that outlives a restart be routed back to the same conversation. */
    sessionAnchor?: { dbSessionId?: string; memorySessionId?: string };
  }) => Promise<{ approved: boolean; comment?: string; selectedOption?: string; answers?: UserInputAnswer[] }>;
  private userNotifier?: (opts: { type: string; title: string; body: string; priority?: string; actionType?: string; actionTarget?: string; metadata?: Record<string, unknown> }) => void;
  /** Locale/timezone used for autonomous runs (no interactive sender), typically the org owner's preferences. */
  private runtimeViewerContext?: { locale?: string; timezone?: string };
  private semanticSearch?: SemanticMemorySearch;
  /**
   * C7-B：委派 WU 端口（装配处注入，core 不反向依赖 org-manager）。
   *
   * 未注入 ⇒ 子代理照常跑，只是没有 WU 身份；会话锁键退回旧路径
   * （`peekTurnSessionId`）—— 可知的降级，不是隐藏的崩溃。
   */
  private workUnitPort?: DelegationWorkUnitPort;
  /** C7-B：当前回合的父 WU ref（由 `onFocusChanged` 从 item 上取；无 item = null）。 */

  /**
   * C8-B：本回合已报告到哪个插入序号（**回合状态**，与回合身份同生共死）。
   *
   * 为什么它必须是回合状态而不是每个调用点传进来的常量：调用点分布在四个工具循环里，
   * 每个循环只会在**回合开始**取一次快照。快照不推进 ⇒ 同一条事实在后续每个 yield
   * 点被重复注入（实测：两轮工具后同一段 `[LIVE UPDATE @seq=…]` 出现两次）。重复
   * 注入不是「多说一遍」——它让上下文随回合长度线性膨胀，而新增信息为零。
   *
   * 唯一写者就是下面 `injectTurnDelta()`（注入成功即推进到本次扫到的最大序号），
   * 唯一重置点是 `processMailboxItemCore()` 开头（回合开始 = 本分身拿到这条 item）。
   * 不引入第二个「待处理事实」存储：它只是**读游标**，事实本身仍然只在邮箱队列里。
   *
   * 载体是工作区（per-worker = per-turn），不是 Agent 实例字段：实例字段被 5 个并发
   * worker 共用，A 回合推进 watermark 会让 B 回合**跳过**它还没读到的事实（同一根因
   * 换个记号：共享可变载体承载回合状态）。重置点也不能留在 `onFocusChanged()` ——
   * 焦点是共享的「当前注意力」，B 拿到焦点会把 A 正在用的游标重置掉。
   */
  private get turnDeltaCursor(): number { return this.workspace().turnDeltaCursor ?? 0; }
  private set turnDeltaCursor(v: number) { this.workspace().turnDeltaCursor = v; }

  /** C7-B：设置委派 WU 端口（AgentManager 在装配时调用）。 */
  setWorkUnitPort(port: DelegationWorkUnitPort | undefined): void {    this.workUnitPort = port;
  }

  /**
   * R9-2：等待的持久化端口（AgentManager 装配时注入）。装上即从库里恢复未到期等待。
   *
   * 与 `setWorkUnitPort` 同一装配纪律：未注入 ⇒ 纯内存，行为与 R9-1 完全一致。
   */
  setSubscriptionPersistence(port: SubscriptionPersistence | undefined): void {
    if (!port) return;
    this.triggers.setPersistence(port);
  }

  /**
   * C10-C：信任边界端口 —— 自主轴天花板 INPUT 的唯一来源（装配：api-server，
   * 镜像 setWorkUnitPort）。未注入 ⇒ 无天花板（单组织/内嵌部署没有跨组织知识；
   * 权限轴本身照常咬人）。
   */
  private trustBoundaryPort?: TrustBoundaryPort;
  setTrustBoundaryPort(port: TrustBoundaryPort | undefined): void {
    this.trustBoundaryPort = port;
  }

  /** C10-0A：身份 ensure 端口转发给 mailbox（装配唯一入口 wireWorkUnits）。 */
  setMailboxIdentityPort(port: MailboxIdentityPort | undefined): void {
    this.mailbox.setIdentityPort(port);
  }

  /** C10-B：地址簿只读端口转发给 mailbox（外部信号路由跟绑定走，D8；装配唯一入口）。 */
  setAddressLookup(lookup: SignalAddressLookup | undefined): void {
    this.mailbox.setAddressLookup(lookup);
  }

  /**
   * C7-B：当前记忆会话 id（`sess_*`）。
   *
   * chat WU 的 `context_ref` 必须是它 —— 只有记忆会话身份能当会话锁键；
   * 库会话 id（`cs_*`）是另一个命名空间，拿它当锁键会让同一份会话看起来两把键。
   */
  getMemorySessionId(): string | undefined { return this.currentSessionId; }

  /**
   * C7-B：本回合父 WU 的 ref（`onFocusChanged` 从 item 上取；无 item = null）。
   *
   * 名字里的 turn 是约束：它只回答「这一回合跑在哪条 WU 上」，不是「按 agentId
   * 反查当前 WU」—— 后者在库里无法成立（只有历史，没有「当前」）。
   */
  turnWorkUnitRef(): string | null {
    // 两条都是 ALS：任务执行/评审回合一份，邮箱回合（聊天 / A2A / 外部信号）一份。
    // **没有共享实例字段兜底** —— 那正是并发分身互相盖 ref 的载体，已删除。
    // 拿不到身份就是 null（诚实），不是「借用别人那条」。
    return taskAsyncContext.getStore()?.workUnitRef
      ?? mailboxTurnContext.getStore()?.workUnitRef
      ?? null;
  }

  /**
   * C8-B —— 轮内 delta 注入（唯一入口）。
   *
   * 位置纪律：**只在「工具结果之后、下一次 LLM 调用之前」调用**。这是同时满足
   * 「看得见新事实」与「不浪费已完成工作」的唯一位置；在回合开头调用会漏掉
   * 回合中途到达的事实，在回合结束调用则是事后补记（台账有行也证明不了任何事）。
   *
   * 返回 `null` = 本回合不注入（开关关闭 / 本回合没有 WorkUnit 身份）。
   * 没有实体就**不主张相关性** —— 不查「该 agent 最近一条」，那是从时序推断结构。
   *
   * `'cancel'` = delta 里有推翻前提的事实，且台账已落 `decision_type='cancel'`。
   * 调用方必须**中止本回合**（`agent_decisions` 里已发生副作用）。
   */
  private injectTurnDelta(
    sessionId: string,
  ): { decision: 'continue' | 'cancel'; text: string; decisiveItemId: string | null } | null {
    if (!this.turnDeltaInjectionEnabled) return null;
    // 身份走 getter（ALS 优先）：直读实例字段会让并发执行回合拿到邮箱焦点那条 ref，
    // 于是轮内 delta 注入挂到别人的 WU 上 —— 与 2026-11-15 死锁同一根因换记号。
    const workUnitRef = this.turnWorkUnitRef();
    if (!workUnitRef) return null;

    const snapshotSeq = this.turnDeltaCursor;
    const rows = this.mailbox.deltaSince(workUnitRef, snapshotSeq);
    // 报过一次就推进 watermark：同一事实本回合只报一次（序号更高的事实仍会被下一轮看到）。
    // 只推进、不回退；没有新事实时 watermark 不动 —— 空注入的字节形状因此完全稳定。
    if (rows.length > 0) {
      this.turnDeltaCursor = rows.reduce(
        (max, item) => Math.max(max, this.mailbox.seqOf(item.id)),
        snapshotSeq,
      );
    }
    // 后台命令结果是「欠本回合的债」，不是一条 teaser 事实：把**完整结果内容**
    // 在轮内投递给发起会话，并消费掉该行 —— 于是不再起续接回合。C8-B 的 segment
    // 是 ≤600 字符的 label teaser，装不下几千字节的 stdout/stderr，所以结果走
    // 完整内容尾追加，而非 teaser。cursor 已在上面推进过这些行，不会被重读。
    const bgResultRows = rows.filter(item =>
      item.sourceType === 'callback_result'
      && (item.payload.extra as Record<string, unknown> | undefined)?.callbackType === 'background_exec');
    const bgIds = new Set(bgResultRows.map(r => r.id));
    for (const item of bgResultRows) {
      const extra = (item.payload.extra ?? {}) as Record<string, unknown>;
      const full = typeof item.payload.content === 'string' && item.payload.content.length > 0
        ? item.payload.content
        : (typeof item.payload.summary === 'string' ? item.payload.summary : '[background_exec] (no output)');
      // 尾追加：既有消息字节一个不动（缓存前缀稳定）。
      this.memory.appendMessage(sessionId, { role: 'user', content: full });
      const cbId = typeof extra.callbackId === 'string' ? extra.callbackId : item.id;
      markBackgroundResultConsumed(cbId); // 记 consumed + resolve 注册表（防重投）
      this.mailbox.complete(item.id);     // 出队 → 注意力不会再起续接回合
    }

    const deltaRows: TurnDeltaRow[] = rows.filter(item => !bgIds.has(item.id)).map(item => ({
      id: item.id,
      sourceType: item.sourceType,
      seq: this.mailbox.seqOf(item.id),
      workUnitRef: item.workUnitRef ?? null,
      payload: item.payload,
      metadata: item.metadata,
      envelope: item.envelope
        ? {
          intent: item.envelope.intent,
          supersedes: item.envelope.supersedes ?? null,
          invalidatesPremise: item.envelope.invalidatesPremise === true,
        }
        : undefined,
    }));

    const segment = buildTurnDeltaSegment({ snapshotSeq, rows: deltaRows });

    // 尾追加：既有消息的字节一个都不动（缓存前缀不变）。
    this.memory.appendMessage(sessionId, turnDeltaMessage(segment));

    if (segment.decision === 'cancel' && segment.decisive) {
      const item = rows.find(r => r.id === segment.decisive!.id);
      const reasoning = `[turn-delta] ${segment.decisive.deltaClass}/`
        + `${segment.decisive.sourceType} (${segment.decisive.id}) supersedes the premise this turn was executing`;
      if (item) {
        this.attentionController.recordTurnDeltaDecision(
          item,
          reasoning,
          'turn_aborted_before_next_llm_call',
        );
      }
      log.info('Turn delta overturned the premise — aborting the turn', {
        agentId: this.id,
        workUnitRef,
        snapshotSeq,
        decisiveItemId: segment.decisive.id,
        sideEffectsBeforeDecision: 'recorded in agent_decisions.context',
      });
      return { decision: 'cancel', text: segment.text, decisiveItemId: segment.decisive.id };
    }

    log.debug('Turn delta injected', {
      agentId: this.id,
      workUnitRef,
      snapshotSeq,
      count: segment.entries.length,
      omitted: segment.omitted,
    });
    return { decision: 'continue', text: segment.text, decisiveItemId: null };
  }
  private get currentSessionId(): string | undefined { return this.workspace().currentSessionId; }
  private set currentSessionId(v: string | undefined) { this.workspace().currentSessionId = v; }
  private get currentInteractingUserId(): string | undefined { return this.workspace().currentInteractingUserId; }
  private set currentInteractingUserId(v: string | undefined) { this.workspace().currentInteractingUserId = v; }
  /** Scenario of the in-flight handleMessage / stream turn (for chat-only tools). */
  private get activeScenario(): AgentScenario | undefined { return this.workspace().activeScenario; }
  private set activeScenario(v: AgentScenario | undefined) { this.workspace().activeScenario = v; }
  /**
   * `cs_…` → `sess_…` alias table, for LEGACY conversations only.
   *
   * Single-write made the DB chat session id the memory primary key, so a new
   * conversation needs no binding at all: one id, one store entry. This table
   * survives for the historical case — the rich context (tool calls included)
   * lives in an old `sess_*.json`, and that fact must outlive a process restart.
   * The previous in-process `Map` did not, which is why every restart silently
   * rebuilt from `chat_messages` and gutted the context (57 messages → 3).
   */
  private sessionBindingsStore?: SessionBindingStore;

  /** Lazily created: needs `dataDir`, which is assigned in the constructor. */
  private get sessionBindings(): SessionBindingStore {
    if (!this.sessionBindingsStore) {
      this.sessionBindingsStore = new SessionBindingStore(join(this.dataDir, 'sessions', '_bindings.json'));
    }
    return this.sessionBindingsStore;
  }

  /**
   * Resolve a DB session id (`cs_…`) to a LIVE memory session, covering both eras:
   *
   *   · legacy — the rich context sits in an old `sess_*.json`, found via the
   *     persisted alias table (this is what the in-process Map failed to do
   *     across a restart);
   *   · single-write — the memory session's primary key IS the `cs_…` id, so no
   *     alias is needed at all.
   *
   * Returns undefined when neither exists, which callers must treat as "rebuild
   * from DB" — never as "start an unrelated session".
   */
  private resolveBoundMemorySession(dbSessionId: string): string | undefined {
    const bound = this.sessionBindings.resolve(dbSessionId);
    if (bound && this.memory.getSession(bound)) return bound;
    return this.memory.getSession(dbSessionId) ? dbSessionId : undefined;
  }
  private orgContext?: OrgContext;
  private shellAgentMeta?: ShellAgentMeta;
  private contextMdPath?: string;
  private handbookPath?: string;
  private teamDataDir?: string;
  private identityContext?: IdentityContext;
  /** Live colleague liveness provider — reads runtime state at prompt-build time.
   *  identityContext.colleagues[].status is a creation-time snapshot that only
   *  refreshes on org changes; this provider supplies real-time statuses. */
  private colleagueStatusProvider?: () => Record<string, string>;
  private environmentProfile?: EnvironmentProfile;
  private auditCallback?: (event: {
    type: string;
    action: string;
    tokensUsed?: number;
    durationMs?: number;
    success: boolean;
    detail?: string;
  }) => void;
  private escalationCallback?: (agentId: string, reason: string) => void;
  private approvalCallback?: ApprovalCallback;
  private tasksFetcher?: () => Array<{
    id: string;
    title: string;
    description: string;
    status: string;
    priority: string;
    assignedAgentId?: string;
    assignedAgentName?: string;
    /** Present so `deriveAssignment` can answer "is a verdict waiting on me?". */
    reviewerAgentId?: string;
  }>;
  private goalFetcher?: () => Array<{ id: string; title: string; status: string; taskIds: string[]; goalConfig?: GoalConfig }>;
  private consecutiveFailures = 0;
  private metricsCollector: AgentMetricsCollector;
  /** Tracks concurrently executing task IDs */
  private activeTasks = new Set<string>();
  /** Generation counter per task — prevents stale finally blocks from clearing a newer execution */
  private activeTaskGen = new Map<string, number>();
  /**
   * T3 · 消费侧实体独占登记（本卡）：taskId → 活跃执行会话信息。
   *
   * `task_status_update(triggerExecution)` 消费侧据此判定「重复派发」：同 task 已有
   * 活跃执行会话时，第二条件标 non-actionable 并留痕，绝不启动第二个执行会话（单飞）。
   * 陈旧登记（超 `TASK_EXECUTION_INFLIGHT_TTL_MS`）自动失效，避免泄漏阻塞后续派发。
   */
  private taskExecutionsInFlight = new Map<string, { sessionId: string; round: number; startedAt: number }>();
  /** T3：执行单飞登记的最大存活时长（陈旧自愈）。 */
  private static readonly TASK_EXECUTION_INFLIGHT_TTL_MS = 90 * 60_000;
  /**
   * Buffered user messages injected while tool calls are in-flight.
   * Draining happens after all tool results for the current LLM turn are
   * appended, right before the next LLM call — this avoids interleaving
   * user messages between tool results (which is invalid message ordering).
   */
  private get pendingInjections(): Map<string, string[]> { return this.workspace().pendingInjections; }
  /**
   * 待发图片附件（workspace 级、按 sessionId 分桶，仿 pendingInjections）。
   * 懒初始化：测试里手搭的 partial workspace 可能没有这个字段。
   */
  private get pendingImageAttachments(): Map<string, PendingImageAttachment[]> {
    const ws = this.workspace();
    if (!ws.pendingImageAttachments) ws.pendingImageAttachments = new Map();
    return ws.pendingImageAttachments;
  }
  private get activeStreamToken(): ExecutionCancelToken | undefined { return this.workspace().activeStreamToken; }
  private set activeStreamToken(v: ExecutionCancelToken | undefined) { this.workspace().activeStreamToken = v; }
  /** One chat turn / session model pick from the Chat UI (provider must be enabled). */
  private get turnModelOverride(): { provider: string; model: string } | undefined { return this.workspace().turnModelOverride; }
  private set turnModelOverride(v: { provider: string; model: string } | undefined) { this.workspace().turnModelOverride = v; }
  /** The mailbox item ID currently being processed – threaded into activity records. */
  private get processingMailboxItemId(): string | undefined { return this.workspace().processingMailboxItemId; }
  private set processingMailboxItemId(v: string | undefined) { this.workspace().processingMailboxItemId = v; }
  /** Last activity type injected into main session — used to collapse consecutive duplicates like heartbeats. */
  private get lastInjectedActivityType(): string | undefined { return this.workspace().lastInjectedActivityType; }
  private set lastInjectedActivityType(v: string | undefined) { this.workspace().lastInjectedActivityType = v; }
  /** Notebook — the single cognitive workspace. Persisted to NOTEBOOK.md. */
  private workingMemory: Map<string, NotebookEntry> = new Map();
  /** Hard cap on injected entries — mirrors the storage cap and the UI cap. */
  private static readonly NOTEBOOK_PROMPT_MAX_ENTRIES = NOTEBOOK_MAX_ENTRIES;
  private notebookSaveTimer?: ReturnType<typeof setTimeout>;
  /** Earliest time the debounced notebook write may be deferred to (maxWait). */
  private notebookSaveDeadline?: number;
  /**
   * R13-T3: agent.focus.* facts 写者 —— 由 agent-manager.applyFactsCapability（facts 能力
   * 唯一装配点）注入。Undefined ⇒ legacy workingMemory Map 路径（未接 facts 的部署/单测）。
   */
  private focusFactService?: FactService;
  /** 迁移 marker 已落地？fail-closed：未落地 ⇒ 读写两侧都走 Map 路径，NOTEBOOK.md 仍是权威介质。 */
  private focusFactsReady = false;
  /** Ring buffer of recent activity summaries for triage context. */
  private recentActivityRing: string[] = [];
  private static readonly ACTIVITY_RING_SIZE = 8;
  /** Task executor for concurrent task management */
  private taskExecutor?: TaskExecutor;
  /** State manager for synchronizing task and agent states */
  private stateManager?: AgentStateManager;
  private stateChangeCallback?: (
    agentId: string,
    state: { status: string; tokensUsedToday: number; activeTaskIds: string[]; lastError?: string; lastErrorAt?: string; currentActivity?: AgentActivity; lastHeartbeat?: string }
  ) => void;
  private loopDetector = new ToolLoopDetector();
  private dataDir: string;
  private stopReason?: string;
  private toolResultCounter = 0;
  private lastEstimatedInputTokens = 0;
  /** Window / reserve of the last prepared pack — carried into the llm_request
   *  audit so the session badge can show the context-water-level percentage. */
  private lastPrepareContextWindow?: number;
  private lastPrepareOutputReserve?: number;
  /** A2: sessions that have already run a memory-flush preflight (dedup). */
  private flushedSessions = new Set<string>();
  /** A2: last observed context-usage percent per session, used by the flush preflight. */
  /** In-memory activity log buffer (keyed by activity ID, write-through cache) */
  private activityLogs = new Map<string, AgentActivityLogEntry[]>();
  private activitySeqCounters = new Map<string, number>();
  private onActivityStartCb?: (activity: AgentActivity & { agentId: string }) => void;
  private onActivityLogCb?: (data: { activityId: string; agentId: string; seq: number; type: string; content: string; metadata?: Record<string, unknown>; workUnitRef?: string | null }) => void;
  private onActivityEndCb?: (activityId: string, summary: { endedAt: string; totalTokens: number; totalTools: number; success: boolean; summary?: string; keywords?: string }) => void;
  private browserCloseTabsHelper?: (sessionId: string) => string | null;
  /** 【P3】回合回复落库回调：由 org-manager 装配注入（见 setAssistantReplyPersister）。 */
  private assistantReplyPersister?: (args: { sessionId: string; agentId: string; reply: string; tokensUsed: number }) => Promise<void>;
  /**
   * Set when the agent calls the `end_turn` tool — an explicit, typed "this turn is
   * over, send nothing" signal. Read by the tool-loop guard (all 5 entry points) to
   * stop immediately, and by the reply assembly to force an empty reply.
   *
   * Why a typed signal instead of the legacy `[NO_RESPONSE]` text token: an LLM told
   * to "reply with a token" often paraphrases the decision into prose instead — and
   * that prose IS a delivered message, which re-triggers the peer and restarts the
   * exact loop it was meant to end (observed 2026-10-03, agent↔agent DM).
   *
   * 存在形态见上方【回合级事实】：它不是实例字段，而是工作区上的 per-turn 状态。
   */
  /**
   * Monotonic counter of **turn-terminating tool** invocations (`end_turn`, `rest`).
   * The AttentionDelegate wrapper snapshots it around one mailbox turn: an increase
   * means THIS turn ended deliberately, so it returns {@link END_TURN_REPLY_SENTINEL}
   * to the attention controller (whose only source of truth for turn status is the
   * delegate's return value). A counter — not the mutable `endTurnRequested` flag,
   * which the reply assembly resets before returning — keeps the signal attributable
   * to the specific turn even with concurrent workers.
   *
   * `rest` counts here because it IS a deliberate turn end ("declare the wait, then end
   * your turn"), not merely a registration: without it the post-turn safety net reads a
   * rest-ended turn as "never signalled" and spends another LLM call on it — the exact
   * 202k-token shape fixed on 2026-10-21.
   *
   * 存在形态见上方【回合级事实】：计数也住在工作区上。
   */
  /**
   * Captured at the END of `handleMessage` from authoritative signals (the turn's
   * scenario + the `endTurnCount` delta), kept until the next turn starts.
   *
   * Why: the post-turn safety net (`ensureTurnCompleted`) runs AFTER
   * `handleMessage` has executed its `finally`, which resets `activeScenario` to
   * undefined and (in the reply assembly) `endTurnRequested` to false. Reading
   * those mutable fields there produced two real defects measured 2026-10-21:
   *   1. A turn that HAD ended via the `end_turn` tool was re-judged as "no
   *      end_turn signal" → an extra continuation LLM call (202k tokens).
   *   2. `lastTurnScenario` was undefined → the [CONTEXT] banner could not name
   *      a lever, so the agent was told the water level with no way to act on it.
   * Both are one shape: a fact read from a field that had already been mutated.
   * The counter and the scenario are captured at the single point that knows
   * them, before the reset.
   *
   * 两者都是 per-workspace（见上方【回合级事实】），否则别的分身会覆盖本回合的账。
   */
  /**
   * Task ids this turn actually MUTATED (task_update / task_submit_review /
   * request_revision / task_note). Used by the review path to judge a review turn by
   * what it CHANGED rather than by what it SAID.
   *
   * Why: on 2026-10-17 four cards sat in review for 15h. Their review turns were
   * 21s/26s/45s with no action on the card, yet each was recorded as `completed`
   * because the turn closed with the typed `end_turn` sentinel — a turn-closing
   * signal mistaken for evidence of work. Empty (`retry_count = 0`) proved the
   * empty-reply branch never fired, so "check whether the reply is empty" could never
   * catch this. The only honest question is whether the card changed.
   */
  private turnTaskMutations = new Set<string>();
  /**
   * Per-task count of CONSECUTIVE review turns that ended without a decision.
   * Bounded by {@link REVIEW_TURN_MAX_RETRIES}; cleared the moment the card is touched.
   *
   * Why a bound exists at all: "no decision" used to be retried forever via `reply=''`,
   * which kept the review_request in a requeue loop until the stale-processing sweep
   * silently marked it `dropped` (2026-11-11: 6 turns / 20 tools / 618k tokens / zero
   * decisions / card stuck in `review`). Retrying a human-level stall cannot fix it.
   */
  private reviewUndecidedTurns = new Map<string, number>();
  /** Injected by AgentManager; read at skill-activation time so Settings changes apply live. */
  private browserElementSelectionProvider?: () => 'direct' | 'jev';
  private dynamicContextProviders = new Map<string, () => string>();
  /** 并发模式：workerId → 该 worker 独占的 SessionWorkspace（保持跨 item 会话状态隔离）。 */
  private workerWorkspaces = new Map<number, SessionWorkspace>();
  /** 并发交接记录（P2a）：worker 生命周期的 declared/fact/done/conflict 持久化日志。 */
  private handoffLog: ConcurrentHandoffLog | undefined;
  /**
   * 写工具的资源域锁（并发模式下跨 worker 串行化共享状态写）。
   * 见 `resource-locks.ts` —— 取代早期的单一全局写链。
   */
  private readonly resourceLocks = new ResourceLockRegistry();
  private static readonly MAX_ACTIVITY_LOG_ENTRIES = 200;
  private static readonly BROWSER_CLOSE_FOLLOWUP_MAX_ITER = 5;
  private static readonly MAX_ACTIVITY_LOGS_KEPT = 10;
  private static readonly MAX_CONSECUTIVE_FAILURES = 3;
  private static readonly TOOL_RETRY_MAX = 2;
  private static readonly TOOL_RETRY_BASE_MS = 500;
  private static readonly MAX_CONCURRENT_DREAMS = 3;
  private static dreamSemaphore = 0;
  private static dreamQueue: Array<() => void> = [];
  /**
   * Default cap on tool iterations per turn = **none** (Infinity).
   *
   * A digital employee may work for hours — an iteration count is the wrong
   * yardstick for "is it stuck" (the 45-min inactivity backstop and an explicit
   * Stop judge that). `set maxToolIterations(v)` still maps `<= 0` to Infinity,
   * so a number in Settings is a spend knob, not a default wall.
   */
  private static readonly DEFAULT_MAX_TOOL_ITERATIONS = Number.POSITIVE_INFINITY;
  private static readonly HEARTBEAT_MAX_TOOL_ITERATIONS = Number.POSITIVE_INFINITY;
  // Background-session lineage (origin session / scenario / work-unit identity)
  // lives in ONE durable store: `pendingCallbackRegistry` (persisted rows).
  // The old parallel in-memory maps lost every lineage on restart and drifted
  // from the persisted row — deleted, not guarded.
  private _maxToolIterations: number;
  /** C8-B：轮内 delta 注入开关（关掉 = C8-A 排队语义，见 `AgentOptions.turnDeltaInjection`）。 */
  private turnDeltaInjectionEnabled: boolean;
  private _bgCompletionUnsub?: () => void;
  private _heartbeatUnsub?: () => void;
  private _triggerUnsub?: () => void;
  /**
   * C8-C: the one place that holds "what am I waiting for". Matching is a pure predicate
   * over events that already exist; expiry is swept by the agent's single clock. No timer
   * per wait, and no second queue.
   *
   * R9-2': NOT a field initializer — the registry's owner is `this.id`, which is assigned
   * in the constructor body; a field initializer would capture `undefined`. Constructed
   * right after `id` is assigned (see the constructor). One registry = one agent.
   */
  private readonly triggers!: TriggerRegistry;
  /**
   * C8-C: one patrol at a time. The old "heartbeat folding" inside `Mailbox.enqueue`
   * existed only because the row path let a second tick start right after the first
   * patrol finished (7–12s apart in production). With no row there is nothing to fold,
   * so re-entrancy is guarded at the single place that starts a patrol.
   */
  private heartbeatInFlight = false;
  /**
   * P3 — how long a process holds a claimed wakeup before another process may take it.
   *
   * Long enough that a slow delivery is not stolen mid-flight, short enough that a
   * crashed process does not strand the wakeup for a human-scale wait. This is the
   * lease, not a timeout: on expiry the row becomes claimable again, so work resumes
   * rather than being lost.
   */
  private static readonly WAKEUP_CLAIM_LEASE_MS = 2 * 60_000;
  /** C8-C: how often expired subscriptions are reaped. Same coarse cadence as the wakeup
   *  sweep — a wait's expiry is not latency-critical, and this rides the one clock. */
  private static readonly TRIGGER_EXPIRY_SWEEP_INTERVAL_MS = 60_000;
  private static readonly MAILBOX_MAINTENANCE_INTERVAL_MS = 30_000;
  /**
   * The single periodic driver for this agent's time-driven transitions
   * (mailbox upkeep, memory consolidation, wakeup sweep). One interval, N
   * cadenced sources — instead of one timer per concern.
   */
  private readonly clock: AgentClock;

  /** Mailbox for single-threaded attention model */
  private mailbox: AgentMailbox;
  /** Attention controller for event-driven focus management */
  private attentionController: AttentionController;

  /** 公开访问 attention 控制器（并发设置热传播等用）。 */
  get attention(): AttentionController {
    return this.attentionController;
  }

  /**
   * 统一并发闸的**单一事实源**：把「设置 → 并发处理」折算成本 agent 实际可用的
   * 并发度。
   *  - `enabled: false` → 1（**串行等价契约**：worker=1 必须与旧行为逐字节一致）
   *  - 否则 → `clamp(maxWorkers ?? 3, 1, 10)`
   */
  private effectiveWorkerCount(cfg = this.config.concurrent): number {
    const c = cfg ?? { enabled: true, maxWorkers: 3 };
    if (!c.enabled) return 1;
    return Math.min(Math.max(c.maxWorkers ?? 3, 1), 10);
  }

  /**
   * 统一任务并发闸 = `min(worker 闸, profile.maxConcurrentTasks 显式上限)`。
   *
   * 历史上这是两个互不相干的闸：worker 闸（`maxWorkers`）与任务闸
   * （`profile.maxConcurrentTasks`，默认 1）。于是出现「设置里并发数写着 3，任务
   * 却永远一个个跑」——3 个 worker 抢到 3 个任务 item，但任务队列只放行 1 个，
   * 另外 2 个 worker 只能阻塞等队列，任务吞吐恒为 1，同时白占实体锁。
   *
   * 取 **min** 而不是 max 是硬约束：任务并发永不大于 worker 并发，因此
   * `worker=1 ⇒ 任务必串行`，串行等价契约天然守住；`profile.maxConcurrentTasks`
   * 降级为「可选的更紧上限」（越紧越安全，不会反超）。
   */
  private unifiedTaskConcurrency(cfg = this.config.concurrent): number {
    const workers = this.effectiveWorkerCount(cfg);
    const cap = this.config.profile?.maxConcurrentTasks;
    const profileCap = typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? cap : workers;
    return Math.max(1, Math.min(workers, profileCap));
  }

  /**
   * 运行中统一应用并发闸：worker 数与任务并发上限**一起**改，杜绝两闸漂移。
   * 构造与 `AgentManager.concurrentConfig` 热更新共用这一个入口。
   */
  applyConcurrency(cfg = this.config.concurrent): void {
    const c = cfg ?? { enabled: true, maxWorkers: 3 };
    this.attentionController.setWorkerCount(this.effectiveWorkerCount(c));
    this.taskExecutor?.setMaxConcurrentTasks(this.unifiedTaskConcurrency(c));
    // 交接日志的存活必须与 worker 数**同步**：`applyConcurrency` 是热更新入口，
    // 旧实现只改闸不重建 handoffLog —— 「先串行后开并发」时日志永远为 undefined，
    // 并发上下文静默失效（getConcurrentContext 直接 return）。
    this.syncHandoffLog();
  }

  /**
   * 按当前 worker 数创建 / 保留 / 丢弃 ConcurrentHandoffLog。
   *
   * - worker > 1 且首次进入并发 → 新建并从磁盘 load()（跨重启可追溯）
   * - 已经是并发 → 保留既有实例（不清空，避免丢在途交接）
   * - 降回串行 → 丢弃实例（并发上下文不再注入）
   */
  private syncHandoffLog(): void {
    const concurrent = this.attentionController.getWorkerCount() > 1;
    if (!concurrent) {
      this.handoffLog = undefined;
      return;
    }
    if (!this.dataDir || this.handoffLog) return;
    const log = new ConcurrentHandoffLog(join(this.dataDir, 'concurrent-handoffs.jsonl'));
    log.load();
    this.handoffLog = log;
  }

  /** 诊断/测试：当前生效的任务并发闸上限（= 统一后的值）。 */
  getTaskConcurrencyLimit(): number {
    return this.taskExecutor?.getMaxConcurrentTasks() ?? 1;
  }

  constructor(options: AgentOptions) {
    this.id = options.config.id || genAgentId();
    this.config = { ...options.config, id: this.id };
    // R9-2': the wait registry belongs to this agent — constructed here, after `id`,
    // because ownership is a construction fact (see the field's comment).
    this.triggers = new TriggerRegistry(this.id);
    this.role = options.role;
    this.llmRouter = options.llmRouter;
    this.orgContext = options.orgContext;
    this.shellAgentMeta = options.shellAgentMeta;
    this.contextMdPath = options.contextMdPath;
    this.handbookPath = options.handbookPath;

    this.state = {
      agentId: this.id,
      status: 'offline',
      activeTaskCount: 0,
      activeTaskIds: [],
      tokensUsedToday: options.restoredState?.tokensUsedToday ?? 0,
    };

    this.dataDir = options.dataDir;
    this.pathPolicy = options.pathPolicy;
    this.skillRegistry = options.skillRegistry;
    this._maxToolIterations = options.maxToolIterations ?? Agent.DEFAULT_MAX_TOOL_ITERATIONS;
    this.turnDeltaInjectionEnabled = options.turnDeltaInjection !== false;
    this.eventBus = new EventBus();
    this.mailbox = new AgentMailbox(this.id, this.eventBus);
    this.attentionController = new AttentionController(this.id, this.mailbox, this.eventBus);
    this.attentionController.setDelegate(this.createAttentionDelegate());
    // 并发处理：智能体设置 → 并发处理。老板要求「默认支持并发」——
    // 缺省或无显式配置时默认开启（maxWorkers=3）；显式 enabled:false 才关闭。
    const concurrentCfg = this.config.concurrent ?? { enabled: true, maxWorkers: 3 };
    // 统一并发闸（单一事实源 =「设置 → 并发处理」里的并发数）：worker 数由
    // effectiveWorkerCount() 折算，enabled:false ⇒ 1（与旧行为完全一致的串行等价）。
    this.attentionController.setWorkerCount(this.effectiveWorkerCount(concurrentCfg));
    this.attentionController.setConflictPolicy(concurrentCfg.conflictPolicy ?? 'auto');
    // 并发交接记录（P2a）：仅并发模式下创建（worker>1），持久化到 agent dataDir。
    this.syncHandoffLog();
    this.memory = options.memory ?? new MemoryStore(options.dataDir);
    // P1-9（M2 修订）：ContextEngine 必须复用**本 agent 的**计数器实例。
    // 之前这里 `new ContextEngine()` 不带 config → 其内部 `getDefaultTokenCounter()`
    // 拿的是进程级单例；而 P1-9 把 `setActiveModel` 从单例迁到 per-agent 计数器后，
    // 单例的 `activeModel` 恒为 '' → `resolveEncoder()` 恒 null → 打包/预算计数整体
    // 回退启发式（精度回退）。注入同一个实例后，`activateTokenCounterForModel()` 设置
    // 的模型对 ContextEngine 同样生效。
    this.contextEngine = new ContextEngine({ tokenCounter: this.tokenCounter });
    this.contextEngine.setLLMSummarizer(this.createLLMSummarizer());
    // Durable source for the provider's last reading: the session record the
    // memory store already persists. Without it the reading dies with the
    // process and every session's first turn after a restart reports `pending`,
    // leaving the 90% gate open on the very turn most likely to overflow.
    this.contextEngine.setReadingStore({
      load: (sessionId) => this.memory.getReportedInputTokens?.(sessionId),
      save: (sessionId, reading) => this.memory.recordReportedInputTokens?.(sessionId, reading),
      clear: (sessionId) => this.memory.clearReportedInputTokens?.(sessionId),
    });
    this.guardrails = new GuardrailPipeline();
    this.toolHooks = new ToolHookRegistry();
    this.metricsCollector = new AgentMetricsCollector(this.id, options.dataDir);
    // C8-C: one periodic driver per agent. The clock is created FIRST so the
    // heartbeat can register its cadence on it instead of owning a timer.
    this.clock = new AgentClock(this.id);

    this.tools = new Map();
    this.toolSelector = new ToolSelector();
    if (options.tools) {
      for (const tool of options.tools) {
        this.tools.set(tool.name, tool);
      }
    }

    // Register the lightweight subagent spawning tool
    const subagentCtx: SubagentContext = {
      llmRouter: this.llmRouter,
      contextEngine: this.contextEngine,
      getTools: () => taskAsyncContext.getStore()?.tools ?? this.tools,
      getProvider: () => this.getEffectiveProvider(),
      agentId: this.id,
      offloadLargeResult: (toolName, result) => this.offloadLargeResult(toolName, result),
      maxToolIterations: this._maxToolIterations,
      dataDir: this.dataDir,
      getProgressCallback: () =>
        taskAsyncContext.getStore()?.subagentProgress
        ?? chatSubagentContext.getStore()?.subagentProgress,
      // C7-B：委派即产生子 WU（端口惰性读取：装配发生在构造之后）。
      workUnits: {
        resolve: (ref) => this.workUnitPort?.resolve(ref) ?? null,
        ensureChild: (seed) => this.workUnitPort?.ensureChild(seed) ?? null,
        settle: (ref, opts) => { this.workUnitPort?.settle(ref, opts); },
      },
      turnWorkUnitRef: () => this.turnWorkUnitRef(),
    };
    this.tools.set('spawn_subagent', createSubagentTool(subagentCtx));
    this.tools.set('spawn_subagents', createParallelSubagentTool(subagentCtx));

    // C8-C: `rest(wakeOn)` — wait for a real event instead of polling. Always registered
    // (not assembly-dependent): an agent that cannot say what it waits for falls back to
    // spinning the heartbeat, which is exactly the mechanism this cut removes.
    for (const tool of createTriggerTools({
      agentId: this.id,
      // `rest` ends the turn — that is its own contract ("declare the wait, then end your
      // turn") and what every loop prompt asks for. The signal is set HERE, at the tool
      // boundary, and deliberately **not** inside `restOn`: the close-out fallback also
      // calls `restOn`, and "the platform registered a wait for this agent" must never be
      // reported as "the agent declared the turn over". Without this the model kept
      // re-calling `rest` every round-trip — each call superseding the previous wait —
      // until the loop detector forced a stop (measured 2026-12-06: 8 calls in 7 seconds,
      // 71 rest/end_turn calls in one morning, ~40k tokens per wasted round-trip).
      rest: input => {
        const result = this.restOn(input);
        this.endTurnRequested = true;
        this.endTurnCount++;
        return result;
      },
      list: () => this.triggers.list(this.id),
      cancel: id => this.triggers.consume(id),
    })) {
      this.tools.set(tool.name, tool);
    }

    // C8-C: a declared wait is matched by the event that already exists — synchronously,
    // with no timer. Registered at CONSTRUCTION (not in `start()`) so `rest(wakeOn)` can
    // never be inert just because the attention loop has not started yet.
    this._triggerUnsub = this.eventBus.on('mailbox:new-item', ctx => {
      const { item } = ctx as {
        agentId?: string;
        item?: { id?: string; sourceType?: string; payload?: { extra?: Record<string, unknown> } };
      };
      if (!item?.id || !item.sourceType) return;
      // H4 -- do not let a trigger-generated wake item re-enter the matcher. The wake
      // below is itself a mailbox item, so without this guard a repeating
      // subscription could match its own wake (the item it just enqueued) in a loop.
      // `once: true` is the default and would self-delete, but depending on a default
      // for loop-freedom is exactly the kind of implicit invariant that breaks later.
      if (item.payload?.extra?.['triggerWake'] === true) return;
      const triggerEvent: TriggerEvent = {
        type: 'mailbox:new-item',
        agentId: this.id,
        sourceType: item.sourceType as TriggerEvent['sourceType'],
        itemId: item.id,
      };
      for (const sub of this.triggers.dispatch(triggerEvent)) {
        log.info('Trigger matched — waking for the real event', {
          agentId: this.id,
          subscriptionId: sub.id,
          wakeOn: sub.wakeOn,
          itemId: item.id,
          note: sub.note,
        });
        this.eventBus.emit('trigger:matched', {
          agentId: this.id,
          subscriptionId: sub.id,
          wakeOn: sub.wakeOn,
          itemId: item.id,
          note: sub.note ?? null,
        });
        // H4 -- `rest(wakeOn)` used to end here: the event was logged and emitted into
        // a bus that no production code listened to, so a declared wait was satisfied
        // on paper and the agent simply carried on. Deliver an actual turn instead, so
        // "I am resting on X" means "when X arrives I get a turn that says so".
        this.wakeForTriggerMatch(sub, item);
      }
    });

    // Route background_exec completion through the mailbox for proper attention handling.
    // IMPORTANT: onBackgroundCompletion is a process-wide bus — only the agent that
    // registered the bg session may deliver a callback. Falling back to
    // `currentSessionId` used to fan out one completion into N ghost mailbox items.
    this._bgCompletionUnsub = onBackgroundCompletion((notification) => {
      // Lineage comes from the durable registry (single store): peek → verify
      // this agent owns the entry → claim. Only the registering agent delivers.
      const reg = pendingCallbackRegistry.get(notification.sessionId);
      if (!reg || reg.agentId !== this.id || reg.type !== 'background_exec') return;
      // 结果投递：入队 callback 行。发起回合若仍在跑，其下一次 injectTurnDelta
      // 会在轮内消费它（完整结果尾追加）；否则注意力循环驱动血缘续接。两条路都把
      // 结果送回发起会话 —— 不再需要单独的等待工具。
      pendingCallbackRegistry.resolve(notification.sessionId);
      // Result already delivered in-turn (injectTurnDelta) or read via process
      // poll/log: a continuation turn would re-derive what the agent already knows.
      if (wasBackgroundResultConsumed(notification.sessionId)) return;
      const originSession = reg.originSessionId;
      const originScenario = asAgentScenario(reg.originScenario);
      const originWorkUnitRef = reg.workUnitRef;
      if (!originScenario) {
        log.error('Background completion has no origin scenario — the launching turn entry did not record activeScenario; the continuation falls back to the heartbeat reflex pack and cannot continue task work', {
          agentId: this.id,
          bgSessionId: notification.sessionId,
          originSession,
        });
      }

      const status = notification.exitCode === 0 ? 'succeeded' : `failed (exit ${notification.exitCode})`;
      const parts = [
        `[BACKGROUND PROCESS COMPLETED] Session ${notification.sessionId} ${status}.`,
        `Command: ${notification.command}`,
        `Duration: ${Math.round(notification.durationMs / 1000)}s`,
      ];
      if (notification.exitCode !== 0 && notification.stderrTail) {
        parts.push(`Stderr (last lines):\n${notification.stderrTail}`);
      }
      if (notification.exitCode === 0 && notification.stdoutTail) {
        parts.push(`Output (last lines):\n${notification.stdoutTail}`);
      }

      this.deliverCallback({
        callbackId: notification.sessionId,
        type: 'background_exec',
        deliveryMode: 'in_session',
        originSessionId: originSession,
        originScenario,
        // 结构身份：回执属于「发起它的那个回合」——不是心跳、不是决策循环。
        workUnitRef: originWorkUnitRef,
        summary: `Background process ${status}: ${notification.command.slice(0, 80)}`,
        content: parts.join('\n'),
        exitCode: notification.exitCode,
      });
    });

    // Initialize task executor
    this.taskExecutor = new TaskExecutor({
      agentId: this.id,
      // 统一并发闸：任务并发跟随「并发数」（并与 profile 显式上限取更紧者）。
      maxConcurrentTasks: this.unifiedTaskConcurrency(),
      defaultPriority: TaskPriority.MEDIUM,
    });

    // Initialize state manager
    this.stateManager = new AgentStateManager(this.id, this.taskExecutor);

    this._heartbeatUnsub = this.eventBus.on('heartbeat:trigger', ctx => {
      const { triggeredAt } = ctx as { agentId: string; triggeredAt: string };
      // Do not run a heartbeat patrol while the human is in a live chat —
      // patrol can wait; conversational progress must not be interrupted.
      if (this.shouldDeferHeartbeatForHumanChat()) {
        log.info('Heartbeat trigger deferred — human chat is focused or queued', {
          agentId: this.id,
          triggeredAt,
        });
        return;
      }
      // C8-C / cut 9: a tick is a liveness beat, not a message — the patrol runs
      // directly and no mailbox row is produced, so nothing to retain, triage or
      // age out.
      //
      // 【已删除 `mode === 'legacy'` 回滚分支】cut 9 把 `rest` 定为唯一睡眠入口，
      // 「回到排队行」这条路正是本刀要消灭的第二条路径。实测：`MARKUS_HEARTBEAT_CLOCK`
      // 在 `packages/*/src` **零读取点**，也没人带 `mode` 发 `heartbeat:trigger` ——
      // 那个分支根本够不到。把够不到的代码写成文档化的回滚开关，是在骗下一个人。
      this.runHeartbeatPatrol(triggeredAt);
    });

    // Auto-reload role / heartbeat when agent modifies its own files
    const roleFilePath = join(this.dataDir, 'role', 'ROLE.md');
    const heartbeatFilePath = join(this.dataDir, 'role', 'HEARTBEAT.md');
    this.toolHooks.register({
      name: 'role-auto-reload',
      after: async (ctx) => {
        if ((ctx.toolName === 'file_edit' || ctx.toolName === 'file_write') && ctx.success) {
          const targetPath = (ctx.arguments['path'] ?? ctx.arguments['filePath'] ?? '') as string;
          if (targetPath === roleFilePath || targetPath.endsWith('/role/ROLE.md')) {
            log.info('Agent modified its own ROLE.md — reloading role definition');
            this.reloadRole();
          }
          if (targetPath === heartbeatFilePath || targetPath.endsWith('/role/HEARTBEAT.md')) {
            log.info('Agent modified its own HEARTBEAT.md — reloading heartbeat checklist');
            this.reloadHeartbeat();
          }
        }
      },
    });

    log.info(`Agent created: ${this.id}`, { name: this.config.name, role: this.role.name });
  }

  /**
   * Resolve the LLM provider name for this agent.
   * In 'custom' mode returns the agent-specific provider; in 'default' mode
   * returns undefined so the router uses the current system default.
   * Chat UI session/turn override wins when set.
   */
  private getEffectiveProvider(): string | undefined {
    if (this.turnModelOverride?.provider) {
      return this.turnModelOverride.provider;
    }
    if (this.config.llmConfig.modelMode === 'custom') {
      return this.config.llmConfig.primary;
    }
    return undefined;
  }

  /**
   * Resolve the LLM model id this agent should use for a call (independent of
   * provider, which is resolved by getEffectiveProvider()).
   * Priority: session/turn override > per-agent defaultModel > undefined
   * (undefined lets the router pick the provider's active model / global
   * routing default).
   */
  private getEffectiveModel(): string | undefined {
    if (this.turnModelOverride?.model) {
      return this.turnModelOverride.model;
    }
    if (
      this.config.llmConfig.modelMode === 'custom'
      && this.config.llmConfig.defaultModel
    ) {
      return this.config.llmConfig.defaultModel;
    }
    return undefined;
  }

  /**
   * Per-agent reasoning-effort level (llmConfig.reasoningEffort).
   * undefined = follow the router's org-wide default.
   */
  private getEffectiveReasoningEffort(): ReasoningEffortLevel | undefined {
    const level = this.config.llmConfig?.reasoningEffort;
    return (level as ReasoningEffortLevel | undefined) ?? undefined;
  }

  /** Set a one-turn (or session-scoped) provider+model override from Chat UI. */
  setTurnModelOverride(override: { provider: string; model: string } | null): void {
    this.turnModelOverride = override ?? undefined;
  }

  getTurnModelOverride(): { provider: string; model: string } | undefined {
    return this.turnModelOverride;
  }

  /**
   * Tolerant max-output lookup used only for context-window budget planning.
   *
   * A missing `max_output_tokens` in the catalog is NOT fatal: many upstreams
   * (e.g. OpenRouter reports `top_provider.max_completion_tokens = null` for
   * good models like `deepseek/deepseek-v4-flash`) legitimately don't advertise
   * an output cap. The strict `getModelMaxOutput` throws in that case, which
   * previously aborted the entire turn and put the agent into a retry/stall
   * loop. For budgeting we tolerate the gap and let the context engine derive a
   * reservation from the real context window; on the wire the router already
   * omits `max_tokens` when the cap is unknown.
   */
  private getModelMaxOutputForBudget(): number | undefined {
    try {
      // P1-8: same effective-model resolution as the context window.
      return this.llmRouter.getModelMaxOutput(this.getEffectiveProvider(), this.getEffectiveModel());
    } catch {
      return undefined;
    }
  }

  /**
   * 单一状态转换意图（状态机收敛）——调用点只表达「发生了什么」，
   * 不自行判断守卫；终态由 transitionStatus 内部按聚合状态 + 优先级裁定。
   *   - working ：某个工作单元开始（幂等；可从 error 恢复并清错）
   *   - idle    ：某个工作单元结束，请求回空闲（仅聚合空闲时落地；error 粘性：不被覆盖）
   *   - error   ：工作单元失败（记录错误；仅无活跃任务时落地，避免部分失败污染全局状态）
   *   - offline ：生命周期 stop（无条件）
   *   - reset   ：生命周期 start / reconcile 兜底（无条件回 idle 并清错误）
   */
  private transitionStatus(
    intent:
      | { to: 'working' }
      | { to: 'idle' }
      | { to: 'error'; message: string }
      | { to: 'offline' }
      | { to: 'reset' },
    opts?: { force?: boolean },
  ): void {
    const oldStatus = this.state.status;
    const force = opts?.force === true;

    // 生命周期/兜底：无条件落地（start / stop / reconcile）。
    if (intent.to === 'reset') {
      this.applyStatus('idle');
      return;
    }
    if (intent.to === 'offline') {
      this.applyStatus('offline');
      return;
    }

    // working：幂等；新工作开始视为恢复，允许覆盖 error 并清错。
    if (intent.to === 'working') {
      if (oldStatus === 'working') return;
      this.applyStatus('working');
      return;
    }

    // error：仅在无活跃任务时落地（与历史语义一致：部分失败不污染全局状态）。
    if (intent.to === 'error') {
      if (!force && this.activeTasks.size > 0) return;
      this.applyStatus('error', intent.message);
      return;
    }

    // idle：error 粘性 —— 一旦进入 error，后续 idle 意图不得覆盖（需 reset / 新 working 恢复）；
    // 且仅当聚合空闲（无活跃任务；并发模式下各 worker 均空闲）才落地，避免与并行工作互相覆盖。
    if (oldStatus === 'error' && !force) return;
    if (!force && this.activeTasks.size > 0) return;
    if (
      !force &&
      this.attentionController.getWorkerCount() > 1 &&
      this.attentionController.getState() !== 'idle'
    ) {
      return;
    }
    this.applyStatus('idle');
  }

  /** 状态落地的唯一写入点：维护 lastError/lastErrorAt + stateManager + 状态通知。 */
  private applyStatus(status: AgentState['status'], errorMessage?: string): void {
    const oldStatus = this.state.status;
    if (oldStatus === status && status !== 'error') return;

    this.state.status = status;

    if (status === 'error') {
      this.state.lastError = errorMessage || this.state.lastError || 'Unknown error';
      this.state.lastErrorAt = new Date().toISOString();
    } else if (oldStatus === 'error') {
      // Recovered → clear stale error; UI should show current status only.
      this.state.lastError = undefined;
      this.state.lastErrorAt = undefined;
    }

    if (this.stateManager) {
      this.stateManager.updateState({ status });
    }

    this.notifyStateChange();
  }

  async start(options?: { initialHeartbeatDelayMs?: number }): Promise<void> {
    // start 是生命周期重置：无条件回 idle 并清错误。
    this.transitionStatus({ to: 'reset' });
    this.stopReason = undefined;

    // Load persistent notebook (NOTEBOOK.md)
    try {
      if (this.ensureFocusFacts()) {
        // R13-T3: facts 是唯一事实源 —— 一次性存量导入（三门禁、幂等）+ 渲染导出。
        // NOTEBOOK.md 此后是只读派生导出：write-guard 仍拒直写，PUT 端点回 410。
        renderFocusNotebook(this.focusBinding!);
        const visible = queryFocusEntries(this.focusBinding!);
        if (visible.length > 0) {
          log.info(`Loaded ${visible.length} notebook entries from agent.focus.* facts`);
        }
      } else {
        const loaded = loadNotebook(this.dataDir);
        for (const [key, entry] of loaded) {
          this.workingMemory.set(key, entry);
        }
        if (loaded.size > 0) {
          log.info(`Loaded ${loaded.size} notebook entries from NOTEBOOK.md`);
        }
        // Normalize on load: a notebook that was written by an older build (or by a
        // writer that bypassed the cap) must not be able to stay oversized. Persist
        // the trimmed result immediately so disk and memory agree.
        const normalization = this.enforceNotebookLimits();
        if (normalization.changed) this.persistNotebookSync();
      }
      // One-time migration: the retired state.md store (situational short-lived state with
      // no write tool) folds into the notebook's `system` tier — the layer that actually
      // has a writer, per-tier TTL and an entry cap. Content is preserved rather than
      // dropped; the old file is left behind as a tombstone so the migration is visible.
      this.migrateRetiredStateFile();
    } catch (err) {
      log.warn('Failed to load NOTEBOOK.md', { error: String(err) });
    }

    // Detect runtime environment (cached for 5 minutes)
    try {
      this.environmentProfile = await detectEnvironment();
    } catch (e) {
      log.warn('Environment detection failed', { error: String(e) });
    }

    // Resume latest main session (exclude A2A and channel sessions)
    const latestSession = this.memory.getLatestMainSession(this.id);
    if (latestSession && latestSession.messages.length > 0) {
      this.currentSessionId = latestSession.id;
      log.info(
        `Resumed session ${latestSession.id} with ${latestSession.messages.length} messages`
      );
    }

    // Ensure currentSessionId is always set so activity injection works
    // even if the agent has never chatted with anyone.
    if (!this.currentSessionId) {
      const fallback = this.memory.createSession(this.id);
      this.currentSessionId = fallback.id;
      log.info(`Created fallback session for activity injection: ${fallback.id}`);
    }

    // M2：每个 agent **恒有一条**决策循环会话（`loop_<agentId>`）。
    //
    // 之前是懒创建 —— 只有 `resolveTarget` 返回 null 的信号才会建它。而能返回 null 的
    // 只有极少数形态（mention 无 taskId / workflow_update 无事件 / 孤儿 a2a），自部署
    // 以来一条都没出现，于是这条会话**从未存在**，界面上就“找不到 forever loop”。
    // 设计写的是「每个 agent 一条永久 Loop 会话」——常驻实体必须启动即存在，
    // 不能靠一条罕见信号才能诞生。
    try {
      this.memory.getOrCreateSession(this.id, loopSessionId(this.id));
    } catch (err) {
      log.warn('Failed to ensure loop session', { agentId: this.id, error: String(err) });
    }

    // 启动 = **rest 刚结束**（Owner 2026-11-16 定）：agent 重启在语义上就是“睡醒了”，
    // 所以就地把 Loop 唤醒一次 —— 醒来 → 看一眼队列 → 没东西就继续睡。
    //
    // 为什么不能等信号：能把 `resolveTarget` 逗回 null 的形态（无 taskId 的 mention /
    // 孤儿 a2a / 未知类型）在生产里一场都不出（A2A 必带 conversation、mention 必带 taskId），
    // 所以“永久 Loop”会变成纸面设计。启动是它唯一真实、且每个 agent 必然发生的唤醒事件。
    try {
      this.mailbox.enqueue('system_event', {
        summary: 'Agent started — your rest window just ended',
        content: '[RESTARTED] This agent was just started. That is semantically the same as your'
          + ' rest window ending: look at the mailbox and decide what needs doing.'
          + ' If there is still nothing to do, `rest` again — ending the turn without declaring'
          + ' a new wait means this agent goes silent.',
        extra: { triggerWake: true, loopWake: true, wakeCause: 'start' },
      } as never);
    } catch (err) {
      log.warn('Failed to enqueue loop wake on start', { agentId: this.id, error: String(err) });
    }

    this.attentionController.start();

    // Periodic memory consolidation: compact sessions and generate daily insights.
    // Use random initial delay to stagger across agents and avoid a "dream storm"
    // where all agents fire LLM-heavy consolidation cycles simultaneously.

    // Time-driven mailbox upkeep gets a single runtime owner: one clock tick
    // releases due defers, reclaims expired leases, cleans stale rows and purges
    // ghosts — regardless of whether the attention loop is idle or parked on an
    // empty queue. (Previously a due defer on an idle agent could sit forever.)
    this.clock.register({
      name: 'mailbox-maintenance',
      everyMs: Agent.MAILBOX_MAINTENANCE_INTERVAL_MS,
      fn: () => { this.mailbox.runMaintenance(); },
    });

    // C8-C / M5: expiry of `rest(wakeOn)` waits rides this clock source — never a timer
    // per subscription. Matching happens at construction time (see `_triggerUnsub` below);
    // this source is what makes a wait that was never matched still end in a TURN.
    this.clock.register({
      name: 'trigger-expiry',
      everyMs: Agent.TRIGGER_EXPIRY_SWEEP_INTERVAL_MS,
      fn: () => {
        for (const sub of this.triggers.sweepExpired()) {
          this.wakeForTriggerExpiry(sub);
        }
        // Scheduled wakeups ride the same sweep: one clock source, one cadence.
        this.sweepDueWakeups();
      },
    });
    this.clock.start();

    this.eventBus.emit('agent:started', { agentId: this.id });
    log.info(`Agent started: ${this.config.name}`);
  }


  /**
   * C8-C: one dream decision per due clock tick, reported as exactly one `dream:trigger`
   * event. `ran:false` means "due but deduped in this window", "the run failed", or "the
   * run completed but its window key could not be recorded" (DR3: `persisted` distinguishes
   * the last one) — a deliberate skip or a reported failure, never a miss — so the event
   * count stays 1:1 with the schedule and the decision keeps exactly one implementation
   * (`shouldRunDreamCycle`, called only from `consolidateMemory`).
   */
  private async runDreamTick(): Promise<void> {
    try {
      const result = await this.consolidateMemory();
      this.eventBus.emit('dream:trigger', {
        agentId: this.id,
        windowKey: result.windowKey,
        ran: result.ran,
        persisted: result.persisted,
        at: new Date().toISOString(),
      });
    } catch (e) {
      // `consolidateMemory` already contains its own failures; this guards the emit path
      // so a broken listener can never wedge the clock source.
      log.warn('Dream tick failed', { agentId: this.id, error: String(e) });
    }
  }

  private static acquireDreamSlot(): Promise<void> {
    if (Agent.dreamSemaphore < Agent.MAX_CONCURRENT_DREAMS) {
      Agent.dreamSemaphore++;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      Agent.dreamQueue.push(() => {
        Agent.dreamSemaphore++;
        resolve();
      });
    });
  }

  private static releaseDreamSlot(): void {
    Agent.dreamSemaphore--;
    const next = Agent.dreamQueue.shift();
    if (next) next();
  }

  async stop(reason?: string): Promise<void> {
    // D7：网关凭据随 agent 停机一并失效。`revokeAgentToolTokens` 此前生产零调用者；
    // 停机后残留的 `mkt_*` token 不该还能调用这个 agent（gateway 仍能按 id 找到已停
    // 的 agent）。`AgentManager.stopAgent` 与 `removeAgentRuntime` 都先走 `stop()`，
    // 所以「人停 / 暂停全部 / 移除」三条路径都被这一处盖住（一个状态一个写者）。
    revokeAgentToolTokens(this.id);
    // 顺序不能反：**先关取件口，再断流**。
    // 反过来的话，两者之间存在一个窗口：worker 刚好在 dequeueAsync 返回后就拿到了新 item，
    // 于是 stop() 之后整轮仍会跑完（生产事故：停止后 7–13 秒还在跑 heartbeat / a2a）。
    this.attentionController.stop();
    this.cancelActiveStream();
    this.clock.stop();
    this._bgCompletionUnsub?.();
    this._heartbeatUnsub?.();
    this._triggerUnsub?.();
    this._triggerUnsub = undefined;
    // R9-2：stop 是「本进程不再服务」，**不是**「agent 不再等待」。等待已持久化：
    // 行留到下次 start 恢复；在这里清空曾让 agent 说完「我在等」后永久静默。
    // 真实取消仍然存在（`clearSubscriptions`），调用点在 agent 本身消失的地方
    // （`AgentManager.removeAgent`），而不是停止服务的地方。
    // Synchronous notebook persist on shutdown
    if (this.notebookSaveTimer) {
      clearTimeout(this.notebookSaveTimer);
      this.notebookSaveTimer = undefined;
    }
    this.persistNotebookSync();
    this.metricsCollector.flush();
    this.stopReason = reason;
    this.transitionStatus({ to: 'offline' });
    this.eventBus.emit('agent:stopped', { agentId: this.id });
    log.info(`Agent stopped: ${this.config.name}`, { reason });
  }

  /**
   * Update the heartbeat (safety-net patrol) interval and apply it live.
   * The value is clamped to the allowed range. Callers are responsible for
   * persisting the new value to storage. Returns the effective (clamped) ms.
   */
  setHeartbeatInterval(intervalMs: number): number {
    const effective = clampHeartbeatIntervalMs(intervalMs);
    this.config.heartbeatIntervalMs = effective;
    this.eventBus.emit('agent:heartbeat-interval-changed', { agentId: this.id, intervalMs: effective });
    log.info('Agent heartbeat interval set', { agentId: this.id, intervalMs: effective });
    return effective;
  }

  // ─── Mailbox & Attention ──────────────────────────────────────────────────

  /**
   * Enqueue an item into this agent's mailbox.
   * This is the primary entry point for all external events reaching the agent.
   * The AttentionController will process items according to the agent's focus state.
   */
  enqueueToMailbox(
    sourceType: MailboxItemType,
    payload: MailboxPayload,
    options?: EnqueueOptions,
  ): MailboxItem {
    return this.mailbox.enqueue(sourceType, payload, options);
  }

  /**
   * Route a message through the mailbox and return a promise that resolves
   * when the agent finishes processing it.  This is the external replacement
   * for direct `handleMessage` calls — callers await the returned promise
   * exactly as they did before, but the work is now serialised through the
   * agent's attention loop.
   */
  sendMessage(
    userMessage: string,
    senderId?: string,
    senderInfo?: { name: string; role: string; isFirstConversation?: boolean; locale?: string; timezone?: string },
    /**
     * 跨层参数命名规则（第 2 步）：
     *  - `dbSessionId` = **DB 会话身份**（`cs_*`），只用于恢复/写绑定；
     *  - `sessionId`   = **内存会话 key**（`sess_*`）。
     * ⚠️ `sessionId` 传 `cs_*` 会被当成内存 key（split-brain）——运行期已加告警。
     *    需要表达「这是哪轮 DB 会话」请用 `dbSessionId` 或 `sessionHint`。
     */
    options?: HandleMessageOptions & {
      sourceType?: MailboxItemType;
      priority?: MailboxPriority;
      taskId?: string;
      requirementId?: string;
      /**
       * 「每 (task, round) 至多一次」类型的轮次（P1 · 根因 #1）：透传到
       * 结构字段 `round`，供 mailbox 计算**跨进程幂等键**
       * `(agent_id, sourceType, taskId, round)` 并做单播路由。
       * 缺省时 mailbox 不施加约束（旧行为），不改变事件语义。
       */
      round?: number;
      /**
       * 会话身份契约（第 0 步）。入口可以直接给出本轮是什么会话；
       * 优先于下面的零散旧字段（sessionRestore / dbSessionId / sessionId）。
       * 不传时由 `normalizeTurnSessionHint()` 从旧字段归一，仍推不出来则告警（unknown）。
       */
      sessionHint?: TurnSessionHint;
      /**
       * 本轮的 DB 会话 id（cs_*）。**仅供绑定/恢复使用，绝不当作内存会话 key。**
       *
       * 为什么不直接复用 `sessionId`：`sessionId` 会被非流式 `handleMessage`
       * 当成**内存会话 key**使用，把 cs_* 传进去会造成 split-brain（同一个对话
       * 分裂到两个存储）。所以 DB 身份单独走一个字段，只进 extra、只用于写绑定。
       */
      dbSessionId?: string;
      /**
       * 投递来源（谁发的 / 外部 messageId）—— 第六刀 C2：信封在 mailbox 唯一
       * 装配点生成，入口只需交出它真正知道的事。缺省 = 平台自身（`noreply@`）。
       */
      origin?: DeliveryOrigin;
      sessionRestore?: { dbSessionId: string; messages: Array<{ role: string; content: string }>; isRetry?: boolean; preferredMemorySessionId?: string | null } | null;
    },
  ): Promise<string> {
    const sourceType = options?.sourceType
      ?? (senderId ? 'human_chat' : 'system_event');
    // 会话身份契约（第 0 步）：把零散旧字段归一成**唯一的** hint，并拦一类典型误用：
    // 把 cs_*（DB 身份）当成 sessionId（内存会话 key）传进来 —— 那会造成 split-brain。
    if (looksLikeDbSessionId(options?.sessionId)) {
      log.warn('sendMessage got a DB session id in `sessionId` (a memory-session key) — use `dbSessionId`', {
        agentId: this.id,
        sessionId: options?.sessionId,
      });
    }

    const payload: MailboxPayload = {
      // Single writer for the display excerpt (mailbox-summary.ts). A bare
      // `slice(0, 100)` looks like a complete short message and hides the loss.
      summary: summarizeForMailbox(userMessage),
      content: userMessage,
      taskId: options?.taskId,
      requirementId: options?.requirementId,
      extra: {
        sessionId: options?.sessionId,
        // 仅用于「写 DB→memory 绑定」的请求身份，不会被当成内存会话 key。
        dbSessionId: options?.dbSessionId,
        // 会话身份契约：入口优先直接传 sessionHint；否则从旧字段归一。
        sessionHint: options?.sessionHint ?? normalizeTurnSessionHint({
          sessionRestore: options?.sessionRestore,
          dbSessionId: options?.dbSessionId,
          sessionId: options?.sessionId,
          sourceType,
          // 频道/群聊轮次只有这一个能表明身份的东西。漏传它 → hint 退化成 `unknown`
          // （日志里毎条群消息都告警一次），会话只能靠下游分支兜底，一旦某条分支不兜
          // 就落到用户 1:1 私聊里。
          channelKey: options?.channelKey,
        }),
        channelContext: options?.channelContext,
        channelKey: options?.channelKey,
        images: options?.images,
        fileNames: options?.fileNames,
        imagePaths: options?.imagePaths,
        allowedTools: options?.allowedTools
          ? [...options.allowedTools]
          : undefined,
        // 缺省 scenario 由**投递类型**派生，而派生点只有 `mailbox-scenario.ts` 一处
        // （DR6 已把 8 个手写字面量收敛成那张表）。留空 + 下游 `?? 'chat'` 会让
        // 任何“忘了传”的调用点冒充人类对话：拿到人面向的工具与提示词，却拿不到
        // `end_turn`。不确定就显式不传，交给下游分支自己的默认值。
        scenario: options?.scenario ?? mailboxScenario(sourceType),
        toolEventCollector: options?.toolEventCollector,
        waitForReply: options?.waitForReply,
        directMention: options?.directMention,
        sessionRestore: options?.sessionRestore,
      },
    };

    return new Promise<string>((resolve, reject) => {
      const enqueued = this.mailbox.enqueue(sourceType, payload, {
        // P1：轮次是**结构字段**（不再塞进 payload.extra）：幂等键 / 单播路由都用它。
        // 缺省 undefined → mailbox 不施加约束。
        round: options?.round,
        // C2：投递来源 → mailbox 用它构造信封（from/messageId）。
        origin: options?.origin,
        priority: options?.priority,
        // C7-B：身份随消息一起落地（不是写入后回填），见 options.workUnitRef 的说明。
        workUnitRef: options?.workUnitRef ?? null,
        // 表态：有 ref = 本回合身份；没有 = **不表态**（非内部来源由守卫拒绝）。
        // C10-0B：不再有「身份迟到」这一档 —— 迟到的身份只能由第二个写者补 DB 列，
        // 而台账读内存，于是同一事实两套真相。缺 ref 就是缺陷，必须响亮。
        refOrigin: options?.workUnitRef ? 'turn' : undefined,
        metadata: {
          senderId,
          senderName: senderInfo?.name,
          senderRole: senderInfo?.role,
          isFirstConversation: senderInfo?.isFirstConversation,
          // 显式新会话（sessionRestore === null）时不绑定任何 dbSessionId（同 sendMessageStream）。
          dbSessionId: options?.sessionRestore === null
            ? undefined
            : (options?.sessionRestore?.dbSessionId ?? options?.sessionId),
        },
        runtime: { responsePromise: { resolve, reject } },
      });
      options?.onItemEnqueued?.({ id: enqueued.id, sourceType });
    });
  }

  /**
   * Fire-and-forget follow-up injection.  Enqueues a `human_chat` item into
   * the mailbox without a response promise.  Used when the user sends a
   * follow-up while the agent is already streaming — the attention controller
   * will merge it at the next yield point via R0 heuristic.
   */
  injectFollowUp(
    userMessage: string,
    senderId: string | undefined,
    senderInfo: { name: string; role: string; locale?: string; timezone?: string } | undefined,
    images: string[] | undefined,
    /**
     * 本轮 WU 身份 —— **必填**（`string | null`），不是 `?`。
     *
     * 2026-11-14 真机：`human_chat` 行全带 `work_unit_ref = NULL`，因为这条
     * 路径是唯一漏传身份的 chat 入口 —— 用户在 agent 正在输出时打字，走的就是它。
     * 后果不是"少一个字段"：该回合在台账里根本不存在，于是
     * 「运行与注意力」显示「正在运行 0」而同一面板上「处理中 1」。
     *
     * 写成必填 = 让编译器替这个不变量站岗：以后再多一个 chat 入口，
     * 漏传会编译失败，而不是静默丢身份。
     */
    options: { workUnitRef: string | null },
  ): void {
    const payload: MailboxPayload = {
      summary: summarizeForMailbox(userMessage),
      content: userMessage,
      extra: { images },
    };
    this.mailbox.enqueue('human_chat', payload, {
      priority: 0,
      // 与 sendMessage / sendMessageStream 同源：身份随消息一起落地。
      workUnitRef: options.workUnitRef,
      refOrigin: options.workUnitRef ? 'turn' : undefined,
      metadata: {
        senderId,
        senderName: senderInfo?.name,
        senderRole: senderInfo?.role,
      },
    });
  }

  /**
   * Streaming counterpart of `sendMessage`.  Routes the request through the
   * mailbox, but passes the SSE event callback and cancel token so that
   * `processMailboxItemInternal` can delegate to `handleMessageStream`.
   */
  sendMessageStream(
    userMessage: string,
    onEvent: (event: LLMStreamEvent & { agentEvent?: string }) => void,
    senderId?: string,
    senderInfo?: { name: string; role: string; isFirstConversation?: boolean; locale?: string; timezone?: string },
    cancelToken?: { cancelled: boolean; userStopped?: boolean },
    images?: string[],
    fileNames?: string[],
    imagePaths?: string[],
    options?: { isResume?: boolean; sessionId?: string; dbSessionId?: string; sessionHint?: TurnSessionHint; origin?: DeliveryOrigin; sessionRestore?: { dbSessionId: string; messages: Array<{ role: string; content: string }>; isRetry?: boolean; preferredMemorySessionId?: string | null } | null; onItemEnqueued?: (item: { id: string; sourceType: string }) => void; workUnitRef?: string | null },
  ): Promise<string> {
    const payload: MailboxPayload = {
      summary: summarizeForMailbox(userMessage),
      content: userMessage,
      extra: {
        images,
        fileNames,
        imagePaths,
        stream: true,
        onEvent,
        cancelToken,
        sessionRestore: options?.sessionRestore,
        // The REQUEST's DB session id, carried explicitly so the worker that ends
        // up processing this item can resolve the matching memory session. It is
        // advisory only — never used as a memory-session key (see
        // handleMessageStream) —— and must not be inferred from the workspace
        // pointer, which is per-worker and may belong to another conversation.
        sessionId: options?.sessionId,
        // 会话身份契约（与 sendMessage 同源）：流式路径优先用入口直接给的 hint。
        sessionHint: options?.sessionHint ?? normalizeTurnSessionHint({
          sessionRestore: options?.sessionRestore,
          dbSessionId: options?.dbSessionId,
          sessionId: options?.sessionId,
          sourceType: 'human_chat',
        }),
      },
    };

    return new Promise<string>((resolve, reject) => {
      const enqueued = this.mailbox.enqueue('human_chat', payload, {
        priority: 0,
        // C2：投递来源 → 信封从这里长出来（人类入口同样有身份）。
        origin: options?.origin,
        metadata: {
          senderId,
          senderName: senderInfo?.name,
          senderRole: senderInfo?.role,
          isFirstConversation: senderInfo?.isFirstConversation,
          isResume: options?.isResume,
          // 显式新会话（sessionRestore === null）时绝不回填当前内存会话 id：
          // 此时 agent 处理该消息时会 `startNewSession()` 切换到一个全新会话，
          // 若在此回填旧 id，attention 的 R0 会把新消息误判为「本会话追问」而 merge
          // 进正在流式输出的旧会话 —— 新对话 tab 的消息会错误地污染当前流。
          dbSessionId: options?.sessionRestore === null
            ? undefined
            : (options?.sessionRestore?.dbSessionId
              // Explicit request id wins over the workspace pointer:
              // `getDbSessionId()` reads the current memory session, which on an
              // HTTP thread is the root workspace and under concurrency can point
              // at a completely different conversation.
              ?? options?.sessionId
              ?? (this.getDbSessionId() || undefined)),
        },
        // C7-B：同上 —— 流式路径也必须在入队前带上本轮 WU 身份。
        workUnitRef: options?.workUnitRef ?? null,
        refOrigin: options?.workUnitRef ? 'turn' : undefined,
        runtime: { responsePromise: { resolve, reject } },
      });
      options?.onItemEnqueued?.({ id: enqueued.id, sourceType: 'human_chat' });
    });
  }

  /**
   * Route a task execution through the mailbox.  Fire-and-forget: the returned
   * promise resolves when the agent finishes (or errors out), but the caller
   * does not need to await it.
   *
   * Internally enqueues a `task_status_update` with `intent='trigger_execution'`
   * so the attention controller triggers `executeTask()` instead of a
   * lightweight notification.
   */
  sendTaskExecution(
    taskId: string,
    taskDescription: string,
    onLog: (entry: { seq: number; type: string; content: string; metadata?: unknown; persist: boolean }) => void,
    /**
     * 尾部参数全部必填 `T | undefined`（不是 `?`）：C7-B 的 `onItemEnqueued` 必须
     * 必填，TS 不允许必填跟在可选后面；顺带逼每个调用点对「没传的东西」表态。
     */
    cancelToken: { cancelled: boolean } | undefined,
    taskProjectContext: TaskProjectContext | undefined,
    executionRound: number | undefined,
    taskTitle: string | undefined,
    requirementId: string | undefined,
    /**
     * 「本轮为什么重启」的权威说明（TaskService 生成，core 原样送达模型）。
     * 必须是**唯一写者**：core 内不得再有第二处编造重启原因。
     *
     * 必填 `string | undefined`（不是 `?`）：C7-B 的 `onItemEnqueued` 必须必填，
     * 而 TS 不允许必填参数跟在可选参数之后；顺带让「没有重启说明」成为表态。
     */
    resumeNotice: string | undefined,
    /**
     * C10-0B §3.1：本执行纪元的身份（`WORK_UNIT_REF.task(taskId, round)`）。
     *
     * **必填 `string`**（fail closed）：任务执行链这个参数是身份的唯一来路。
     * 旧实现是尾部的 `onItemEnqueued: (item) => void` 回调 —— 它让入队不带 ref，
     * 随后由 `TaskService.linkExecutionEpoch` 走“只写 DB 列”的后补写者。
     * 后果：决策台账读的是**内存** item，而补写只改库 → 同一行在库里带身份、
     * 在台账里永远 NULL（2026-11-21 真机：纪元后 1100/1171 条 pick 决策无身份）。
     *
     * 现在身份在**入队那一刻**就是事实（内存 + DB 同源），实体由 C10-0A 的
     * identityPort 在 mailbox 装配点 ensure。没有第二个建造点，也就不可能漂移。
     */
    workUnitRef: string,
  ): Promise<string> {
    const payload: MailboxPayload = {
      summary: `Task: ${taskTitle ?? taskDescription.slice(0, 80)}`,
      content: taskDescription,
      taskId,
      requirementId,
      extra: {
        onLog,
        cancelToken,
        taskProjectContext,
        executionRound,
        resumeNotice,
      },
    };

    return new Promise<string>((resolve, reject) => {
      this.mailbox.enqueue('task_status_update', payload, {
        priority: 1,
        // 权威态的唯一来源：结构字段 intent（旧读法 payload.extra.triggerExecution 已删除）。
        intent: 'trigger_execution',
        // C10-0B §3.1：身份随入队一起落地。实体已在调用方 `ensureExecutionEpoch()`
        // 里建好（先实体后引用），这里只把 ref 交给 mailbox —— 内存 item 与 DB 行
        // 同一个值、同一个时刻、同一个写者。
        workUnitRef,
        refOrigin: 'entity',
        metadata: {
          taskId,
        },
        runtime: { responsePromise: { resolve, reject } },
      });
    });
  }

  /**
   * Route a session reply (e.g. post-task comment) through the mailbox.
   * The returned promise resolves with the agent's reply text.
   */
  sendSessionReply(
    sessionId: string,
    userMessage: string,
    onLog: (entry: { seq: number; type: string; content: string; metadata?: unknown; persist: boolean }) => void,
    senderId?: string,
    senderInfo?: { name: string; role: string; isFirstConversation?: boolean; locale?: string; timezone?: string },
  ): Promise<string> {
    const payload: MailboxPayload = {
      summary: summarizeForMailbox(userMessage),
      content: userMessage,
      extra: {
        sessionId,
        onLog,
      },
    };

    return new Promise<string>((resolve, reject) => {
      this.mailbox.enqueue('session_reply', payload, {
        metadata: {
          senderId,
          senderName: senderInfo?.name,
          senderRole: senderInfo?.role,
        },
        runtime: { responsePromise: { resolve, reject } },
      });
    });
  }

  /** Get the current cognitive state of the agent. */
  getMindState(): AgentMindState & { notebook?: Array<{ key: string; text: string; updatedAt: number; managed: string }> } {
    const mind = this.attentionController.getMindState() as AgentMindState & { notebook?: Array<{ key: string; text: string; updatedAt: number; managed: string }> };
    mind.notebook = this.getWorkingMemorySnapshot().map(e => ({
      key: e.key,
      text: e.text,
      updatedAt: e.updatedAt,
      managed: e.managed ?? 'agent',
    }));
    return mind;
  }

  /** Get the raw mailbox instance (for persistence wiring). */
  getMailbox(): AgentMailbox {
    return this.mailbox;
  }

  /** Drop queued informational status-update items for a task (used before retry). */
  dropStaleStatusUpdates(taskId: string): number {
    return this.mailbox.dropStatusUpdatesByTaskId(taskId);
  }

  /**
   * The exchange this turn belongs to, as inherited from the inbound item.
   *
   * Outbound A2A traffic uses it as its parent (trace-id rule), so a request and
   * the answer it provokes share one chainId. Before this existed every delivery
   * minted a fresh id, which meant a "chain" never contained more than one hop —
   * the field promised correlation it could not deliver.
   */
  currentChain(): { chainId?: string; depth: number } {
    const ws = this.workspace();
    return { chainId: ws.chainId, depth: ws.chainDepth ?? 0 };
  }

  /** Get the attention controller (for persistence wiring). */
  getAttentionController(): AttentionController {
    return this.attentionController;
  }

  /**
   * Check yield point during task execution — called between LLM turns.
   * Returns decision info so the tool loop can act on preemption or merges.
   */
  async checkAttentionYieldPoint(): Promise<{
    decision: DecisionType;
    item?: MailboxItem;
    reasoning?: string;
  }> {
    return this.attentionController.checkYieldPoint();
  }

  /**
   * Build the AttentionDelegate that bridges the AttentionController
   * back to the Agent's existing processing methods.
   */
  private createAttentionDelegate(): AttentionDelegate {
    return {
      processMailboxItem: async (item: MailboxItem, batchItems?: MailboxItem[], batchContext?: string) => {
        try {
          // Snapshot the end_turn counter so we can tell whether THIS turn ended via
          // the `end_turn` tool. If it did, report a typed sentinel to the attention
          // controller — an intentional empty reply must COMPLETE the item, not be
          // mistaken for an abnormal/empty LLM turn and requeued forever.
          const endTurnCountBefore = this.endTurnCount;
          this.turnTaskMutations.clear();
          const result = await this.processMailboxItemInternal(item, batchItems, batchContext);
          const endedTurnViaTool = this.endTurnCount > endTurnCountBefore;
          // C2 (measurement only): record turn-level harness health. With the typed
          // completion protocol the honest signals are "did this turn produce anything"
          // and "did it close itself out with end_turn" — see §6 of
          // docs/records/platform-hardening-2026-10.md.
          try {
            this.metricsCollector.recordTurn({
              isChat: item.sourceType === 'human_chat',
              endedTurnViaTool,
              emptyReply: result === undefined || result === '',
            });
          } catch (err) {
            log.debug('recordTurn failed', { agentId: this.id, itemId: item.id, error: String(err) });
          }
          return endedTurnViaTool ? END_TURN_REPLY_SENTINEL : result;
        } finally {
          // Always clear cancel flags so the next mailbox item starts clean.
          this.clearProcessingCancel();
        }
      },
      onDecisionMade: (decision: AttentionDecision) => {
        log.debug('Attention decision', {
          agentId: this.id,
          type: decision.decisionType,
          itemType: this.attentionController.getCurrentFocus()?.sourceType,
          reasoning: decision.reasoning.slice(0, 120),
        });
      },
      onFocusChanged: (item: MailboxItem | undefined) => {
        // C7-B：回合身份**不在这里确立**。它由 processMailboxItemInternal 的 ALS
        // 一份执行一份地携带（见 mailboxTurnContext）—— 焦点是共享的「当前注意力」，
        // 并发分身下用它承载回合身份会让 A 回合的观测行盖上 B 回合的 ref。
        // C8-B：watermark **不在这里重置** —— 焦点是共享的「当前注意力」，并发下
        // B 拿到焦点会把 A 回合正在用的游标抹掉。重置点在 processMailboxItemCore 开头。
        this.eventBus.emit('agent:focus-changed', {
          agentId: this.id,
          focus: item ? {
            mailboxItemId: item.id,
            type: item.sourceType,
            label: displayLabelOf(item),
            taskId: item.payload.taskId,
          } : undefined,
          mailboxDepth: this.mailbox.depth,
        });
        if (item) {
          this.transitionStatus({ to: 'working' });
        } else {
          // 空闲判定统一收敛到 transitionStatus（活跃任务 + 并发 worker 聚合判断在函数内完成）。
          this.transitionStatus({ to: 'idle' });
        }
      },
      getWorkerWorkspace: (workerId: number) => {
        let ws = this.workerWorkspaces.get(workerId);
        if (!ws) {
          ws = createSessionWorkspace(workerId);
          this.workerWorkspaces.set(workerId, ws);
        }
        return ws;
      },
      onConcurrentHandoff: (kind: 'declared' | 'done' | 'conflict', workerId: number, item: MailboxItem | undefined, summary: string) => {
        const log = this.handoffLog;
        if (!log) return;
        const entityKey = item ? this.mailbox.entityKeyOf(item) : undefined;
        log.append(kind, workerId, entityKey, summary);
      },
      cancelProcessing: (item: MailboxItem, workerId?: number) => {
        // Backstop-timeout single-flight: abort the orphaned in-flight turn so it
        // stops before the item is requeued and re-processed (no double side effects).
        //
        // 确定性定向：这个调用点在 backstop 定时器回调里（没有 ALS 上下文），
        // 旧实现不带 target 会退化为 rootWorkspace/worker1 —— 取消错 worker。
        // 优先用 attention 给出的权威 workerId（持有该 item 者），itemId 做兜底反查。
        try {
          this.cancelActiveStream({ workerId, itemId: item.id });
        } catch (err) {
          log.warn('cancelProcessing: cancelActiveStream failed', { agentId: this.id, itemId: item.id, workerId, error: String(err) });
        }
      },
      evaluateInterrupt: async (currentItem: MailboxItem, newItem: MailboxItem) => {
        // 中断判定 = 纯启发式（优先级 + 类型），绝不再发第二次模型调用。
        // 旧实现这里是 `evaluateWithLLMFallback`：启发式回 'continue' 时额外调一次
        // LLM judge（生产里真装配了，见已删除的 `setLLMJudge`）。它把「要不要打断」
        // 变成了一个需要支付的推理问题，而它本就是一个可判定的规则问题。
        return this.attentionController.heuristicDecision(currentItem, newItem);
      },
    };
  }

  /**
   * If the reply is missing the required completion marker, continue in-session
   * with tools enabled so the model can finish announced-but-unfinished work
   * (instead of a tool-less one-shot that can only append text / a marker).
   *
   * Still a single continuation attempt (bounded tool iterations). If the
   * marker is still missing afterwards, the reply is returned as-is and the
   * attention controller completes the item without requeueing the whole turn.
   */
  /**
   * Expand tool-selection context from the session so short follow-ups ("继续")
   * and completion-marker continuations still activate the same tool groups as
   * the original user request, and keep tools already used in-session.
   */
  private buildSessionAwareToolSelectContext(
    sessionId: string,
    currentMessage: string,
    opts?: { forceMultimodalSeed?: boolean },
  ): {
    userMessage: string;
    sessionToolNames: string[];
  } {
    const recent = this.memory.getRecentMessages(sessionId, 80);
    const sessionToolNames: string[] = [];
    const seenTools = new Set<string>();
    for (const m of recent) {
      for (const tc of m.toolCalls ?? []) {
        if (tc.name && !seenTools.has(tc.name)) {
          seenTools.add(tc.name);
          sessionToolNames.push(tc.name);
        }
      }
    }
    const userBits = recent
      .filter(m => m.role === 'user' && typeof m.content === 'string')
      .map(m => m.content as string)
      .filter(c => !c.startsWith('[SYSTEM]') && !c.startsWith('[Continue from where'))
      .slice(-8);
    const trimmed = currentMessage.trim();
    const isShortFollowUp = trimmed.length > 0 && trimmed.length <= 40;
    const parts: string[] = [];
    if (opts?.forceMultimodalSeed || isShortFollowUp) {
      parts.push(...userBits);
    }
    parts.push(currentMessage.slice(0, 2000));
    if (opts?.forceMultimodalSeed) {
      // Marker continuation must keep multimodal/search groups available even if
      // the last human turn was only "继续" / a marker nudge.
      parts.push(
        'finish remaining work with tools: image picture audio speech voice video tts stt ' +
          'generate_image text_to_speech speech_to_text generate_video file search ' +
          '图片 画图 语音 视频 转文字 转语音',
      );
    }
    return {
      userMessage: parts.join('\n'),
      sessionToolNames,
    };
  }

  /**
   * If a turn finished without a typed completion signal, continue in-session with
   * tools enabled so the model can finish announced-but-unfinished work rather than
   * leaving the user with a plan and no result.
   *
   * The guard is TYPED: a turn that ended via the `end_turn` tool is complete by
   * definition (as are cancellation / preemption / merge), so no continuation runs.
   * The nudge asks for the `end_turn` **tool call** — the same signal the mailbox
   * layer reads — instead of a magic string (docs/records/platform-hardening-2026-10.md §6).
   *
   * Still a single bounded continuation attempt: if it yields nothing further the
   * reply is returned as-is and the attention controller completes the item, because
   * a non-empty reply is never "abnormal".
   */
  private async ensureTurnCompleted(
    reply: string,
    sessionId?: string,
    onEvent?: (event: LLMStreamEvent & { agentEvent?: string }) => void,
  ): Promise<TurnReply> {
    // NOTE: an EMPTY reply must NOT short-circuit here. Ending the turn with nothing at
    // all is precisely the case this safety net exists for (2026-10-17: review turns that
    // produced no output were left uncompleted and silently recorded as done). Only the
    // explicit non-answers below mean "there is nothing to continue".
    if (reply === '[cancelled]' || reply === '[preempted]' || reply === '[merged]') {
      return { text: reply, completed: true };
    }
    // Typed completion signal. `endTurnRequested` is reset at the START of the next
    // turn, so immediately after a turn returns it still describes THAT turn —
    // EXCEPT when the reply assembly already consumed and cleared it (it does, on
    // the end_turn fast path). That is why the authoritative signal here is
    // `lastTurnEndedViaEndTurn`, captured from the monotonic counter before the
    // reset. Reading only the mutable flag re-triggered a continuation for turns
    // that had already ended (2026-10-21: one 202k-token call per such turn).
    if (this.endTurnRequested || this.lastTurnEndedViaEndTurn) return { text: reply, completed: true };
    // The safety net cannot run without a session. Nothing happened after `reply` either,
    // so the turn's own text stands — do NOT report the turn as unfinished just because
    // the continuation was unavailable (that would turn a good answer into a retry loop).
    if (!sessionId || !this.memory.getSession(sessionId)) return { text: reply, completed: true };

    log.info('Turn finished without an end_turn signal — continuing in-session to close it out', {
      agentId: this.id,
      sessionId,
      replyLength: reply.length,
    });

    // 催办文案必须与**工具面一致**：人类对话里根本没有 end_turn（见 tool-selector），
    // 再要求它“调 end_turn”就是给一个不可执行的动作（闸门可行动性：
    // 要求的能力必须在本回合可达）。
    this.memory.appendMessage(sessionId, {
      role: 'user',
      content: this.humanFacing
        ? `[SYSTEM] You ended your turn with nothing visible to the user. `
          + `The person you are talking to sees ONLY your reply text — an empty reply looks like the agent did nothing. `
          + `Finish anything you announced with tools now, then write the complete answer. `
          + `Answer the message you were processing: what you did, the outcome, what is still open. `
          + `This is a close-out, not a new work session: finish only what you already started and do not start new work.`
        : `[SYSTEM] You ended your turn without calling the end_turn tool and may have unfinished work. `
          + `Do NOT only announce remaining steps — finish them with tools now if anything is still pending. `
          + `When you are truly done, call the \`end_turn\` tool. `
          + `Answer the message you were processing: what you did, the outcome, what is still open. `
          + `This is a close-out, not a new work session: finish only what you already started and do not start new work.`,
    });

    try {
      const selectCtx = this.buildSessionAwareToolSelectContext(sessionId, reply, {
        forceMultimodalSeed: true,
      });
      const markerToolSelectOpts = {
        userMessage: selectCtx.userMessage,
        isReview: false as const,
        // 继续回合的工具面必须与本回合一致：否则 end_turn 会在催办轮重新出现，
        // 与“人类对话不提供它”自相矛盾。
        humanFacing: this.humanFacing,
        extraRecentToolNames: selectCtx.sessionToolNames,
      };
      let llmTools = this.buildToolDefinitions(markerToolSelectOpts);
      const multimodalToolNames = ['generate_image', 'text_to_speech', 'speech_to_text', 'generate_video'];
      log.info('ensureTurnCompleted tool selection', {
        agentId: this.id,
        sessionId,
        toolCount: llmTools.length,
        hasMultimodal: multimodalToolNames.filter(n => llmTools.some(t => t.name === n)),
        sessionToolNames: selectCtx.sessionToolNames,
      });
      // This is a safety net, NOT an extension of the work session. It exists to close
      // out a turn that forgot to end — so it finishes what was already started and then
      // ANSWERS. It must not invite a new work programme: 2026-10-18 a DM turn used the
      // continuation to carry out an entire refactor and never answered the peer.
      //
      // Do NOT replace the normal system prompt: tools are serialized before
      // messages, so a tiny continuation-specific system prompt invalidated the
      // whole cached prefix (measured 2026-12-28: 13.7k system → 75 tokens, two
      // envelope flips, 68k uncached tokens). Reuse the prior request's exact
      // system-side envelope; the earlier appended user reminder is already the
      // new suffix that tells the model to close the turn out.
      const lastEnvelope = this.contextEngine.getLastRequestEnvelope(sessionId);
      if (lastEnvelope) llmTools = lastEnvelope.toolDefinitions ?? [];
      const systemPrompt = lastEnvelope?.systemPrompt
        ?? (
          'You are continuing a previous response. Finish only the actions you already started, ' +
          'then ANSWER the message you were processing — what you did, the outcome, what is still open. ' +
          'Do not start new work: a long-running change belongs in a task, not in this turn. ' +
          (this.humanFacing
            ? 'When finished, write the complete answer as reply text.'
            : 'When finished, call the `end_turn` tool.')
        );
      const systemCacheSegments = lastEnvelope?.systemCacheSegments;
      const continuationVolatileState = lastEnvelope?.volatileState ?? this.volatileState;

      const prepare = async () => this.contextEngine.prepareMessages({
        systemPrompt,
        // NOT `getRecentMessages(id, 80)`: this is the post-turn completion check.
        // Capping it at 80 messages hid the task prompt from the agent that has to
        // decide whether to call task_submit_review — which is how runs ended in
        // "did not call task_submit_review — auto-retrying" loops.
        sessionMessages: this.requestHistory(sessionId),
        memory: this.memory,
        sessionId,
        agentId: this.id,
        ...this.getPrepareBudgetOpts(this.requestHistory(sessionId)),
        toolDefinitions: llmTools,
        systemCacheSegments,
        slotsSegment: lastEnvelope?.slotsSegment,
        summarySegment: lastEnvelope?.summarySegment,
        volatileState: continuationVolatileState,
      });

      let prepared = await prepare();
      let response = await this.withLlmRetry(
        () => this.llmChat(
          {
            messages: prepared.messages,
            tools: llmTools.length > 0 ? llmTools : undefined,
            metadata: this.getLLMMetadata(sessionId),
            systemCacheSegments,
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          },
          this.getEffectiveProvider(),
          { sessionId },
        ),
        'Chat completion check LLM call',
      );

      // B: when invoked from a streaming turn, forward the continuation text to
      // the UI so the finish isn't produced invisibly server-side.
      const contDelta = onEvent
        ? createMarkerStrippingDelta((text) => onEvent({ type: 'text_delta', text }))
        : undefined;

      if (response.content) contDelta?.emit(response.content);

      let toolIter = 0;
      let continuationDidWork = false;
      // Allow real remaining work, but keep a hard bound. This is a CLOSE-OUT of a turn
      // that forgot to end, not a second work session: the bound is deliberately small
      // (24 used to let a runaway continuation refactor two packages inside a DM turn).
      const maxIter = Math.min(this._maxToolIterations, 4);
      while (
        shouldContinueToolLoop(response, { endTurnRequested: this.endTurnRequested })
      ) {
        if (++toolIter > maxIter) {
          log.warn('ensureTurnCompleted tool loop hit max iterations', {
            agentId: this.id, sessionId, iterations: toolIter, cap: maxIter,
          });
          break;
        }

        if (needsMaxTokensContinuation(response)) {
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            reasoningContent: response.reasoningContent,
          });
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: '[Continue from where you left off. When you are truly done, call the end_turn tool.]',
          });
        } else {
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });
          continuationDidWork = true;
          for (const tc of response.toolCalls!) {
            try {
              let result = await this.executeTool(tc, undefined, sessionId);
              result = this.offloadLargeResult(tc.name, result);
              this.memory.appendMessage(sessionId, { role: 'tool', content: result, toolCallId: tc.id });
            } catch (toolErr) {
              this.memory.appendMessage(sessionId, {
                role: 'tool',
                content: `Error: ${String(toolErr)}`,
                toolCallId: tc.id,
              });
            }
          }
          const toolCountBefore = llmTools.length;
          llmTools = this.refreshToolsAfterDiscover(llmTools, response.toolCalls, markerToolSelectOpts);
          // The tool array is serialized BEFORE the messages in every provider's
          // request, so growing it mid-turn invalidates the provider's prefix
          // cache for the rest of the turn — a cost we cannot remove (the model
          // must be told about a tool before it can call it) but must be able to
          // SEE before deciding whether the deferred-discovery design is worth
          // it. Without this line the price of discovery is invisible.
          if (llmTools.length !== toolCountBefore) {
            log.info('tool set changed mid-turn — provider prefix cache invalidated', {
              added: llmTools.length - toolCountBefore,
              toolCount: llmTools.length,
              discovered: (response.toolCalls ?? [])
                .filter(tc => tc.name.includes('discover_tools') || tc.name.includes('hub_'))
                .map(tc => tc.name),
            });
          }
        }

        prepared = await prepare();
        response = await this.withLlmRetry(
          () => this.llmChat(
            {
              messages: prepared.messages,
              tools: llmTools.length > 0 ? llmTools : undefined,
              metadata: this.getLLMMetadata(sessionId),
              systemCacheSegments,
              ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
            },
            this.getEffectiveProvider(),
            { sessionId },
          ),
          'Chat completion continuation LLM call',
        );
        if (response.content) contDelta?.emit(response.content);
      }

      if (response.finishReason !== 'tool_use') {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: response.content ?? '',
          reasoningContent: response.reasoningContent,
        });
      }

      contDelta?.flush();

      // ── What may leave the turn (single judgement point) ───────────────────
      // This used to be `return reply + contParts.join('')`, which glued every piece of
      // interim narration onto the answer. On 2026-10-18 that shipped 15 fragments of
      // "继续施工。先看…" to a DM as the reply and cost the peer a whole turn. Only the
      // FINAL response of a turn is an answer; narration never crosses the boundary.
      const finalText = response.toolCalls && response.toolCalls.length > 0
        ? undefined
        : (response.content ?? '');

      let composedAnswer: string | undefined;
      if (shouldComposeAnswer({ finalText, endTurnRequested: this.endTurnRequested, continuationDidWork })) {
        // The turn ran out of budget mid-work. Compose the answer deliberately with
        // tools disabled, so the work is not lost and the peer gets a real message.
        composedAnswer = await this.composeAnswerWithoutTools(sessionId);
      }

      return decideTurnReply({
        finalText,
        reply,
        endTurnRequested: this.endTurnRequested,
        composedAnswer,
        continuationDidWork,
      });
    } catch (err) {
      log.warn('Failed to obtain completion marker via continuation — the turn stays incomplete', {
        agentId: this.id,
        sessionId,
        error: String(err),
      });
      // Never fall back to the pre-continuation text: for an unfinished turn it is
      // narration. An empty reply is recorded as abnormal, which is the honest state.
      return { text: '', completed: false };
    }
  }

  /**
   * Compose the answer for a turn that ran out of budget before answering.
   * One call, tools disabled — the turn's work already happened, this only turns it
   * into a message. Returns '' when even that fails (turn stays incomplete).
   */
  private async composeAnswerWithoutTools(sessionId: string): Promise<string> {
    try {
      this.memory.appendMessage(sessionId, {
        role: 'user',
        content:
          '[SYSTEM] This turn ran out of budget before you answered the sender. ' +
          'Call NO tools. Reply now with the message they need: what you did (or deliberately ' +
          'did not do), the outcome, and anything still open. Be short.',
      });
      const prepared = await this.contextEngine.prepareMessages({
        systemPrompt:
          'You are closing out a turn that ran out of budget. Answer the message you were ' +
          'processing. Do not call tools and do not start new work.',
        sessionMessages: this.requestHistory(sessionId),
        memory: this.memory,
        sessionId,
        agentId: this.id,
        ...this.getPrepareBudgetOpts(this.requestHistory(sessionId)),
        toolDefinitions: [],
        volatileState: this.volatileState,
      });
      const response = await this.withLlmRetry(
        () => this.llmChat(
          {
            messages: prepared.messages,
            metadata: this.getLLMMetadata(sessionId),
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          },
          this.getEffectiveProvider(),
          { sessionId },
        ),
        'Closing answer LLM call',
      );
      const text = (response.content ?? '').trim();
      if (text) this.memory.appendMessage(sessionId, { role: 'assistant', content: text });
      return text;
    } catch (err) {
      log.warn('Failed to compose a closing answer — turn stays incomplete', {
        agentId: this.id,
        sessionId,
        error: String(err),
      });
      return '';
    }
  }

  /**
   * The single gate between a finished turn and the mailbox.
   * An incomplete turn delivers NOTHING, so attention records it as abnormal
   * (retry, then a visible drop) instead of shipping narration as if it were an answer.
   */
  private acceptTurnReply(done: TurnReply, item: { id: string; sourceType: string }): string {
    if (done.completed) return done.text;
    log.warn('Turn ended without a final answer — delivering nothing so attention can retry', {
      agentId: this.id,
      itemId: item.id,
      type: item.sourceType,
    });
    return '';
  }

  /**
   * Route a mailbox item to the appropriate Agent processing method.
   * Options like sessionId/images/scenario are forwarded from payload.extra
   * when present, falling back to type-appropriate defaults.
   * When batchItems are provided (from deliberation batch processing), their
   * content is composed into the primary item's message for unified handling.
   */
  private async processMailboxItemInternal(item: MailboxItem, batchItems?: MailboxItem[], batchContext?: string): Promise<string | void> {
    // 会话工作区挂载点：串行模式（无外层 ALS store）fallback 到 rootWorkspace，与旧行为一致；
    // 并发模式下 concurrentWorkerLoop 已用 worker workspace 包裹 ALS store——
    // 这里绝不覆盖外层 store，否则分身会话状态互相污染、workerId 全部退化为 1。
    const existing = sessionWorkspaceStore.getStore();
    const runCore = () => existing
      ? this.processMailboxItemCore(item, batchItems, batchContext)
      // 串行 / 无外层上下文：rootWorkspace 兜底
      : sessionWorkspaceStore.run(this.rootWorkspace, () => this.processMailboxItemCore(item, batchItems, batchContext));
    // 回合身份与工作区挂在**同一个入口**：一份执行一份，并发分身不互相覆盖。
    // 这是「这一回合跑在哪条 WU 上」的唯一确立点（焦点链不再写共享字段）。
    //
    // 只放身份：`mailboxItemId` / `humanFacing` / delta 游标都是**工作区**里的事实
    // （见 SessionWorkspace），在这里再存一份就是第二个写者。
    return mailboxTurnContext.run({ workUnitRef: item.workUnitRef ?? null }, runCore);
  }

  private async processMailboxItemCore(item: MailboxItem, batchItems?: MailboxItem[], batchContext?: string): Promise<string | void> {
    this.processingMailboxItemId = item.id;
    // 回合起点写入「这条回复是否直接给人看」——后面两处消费：工具面（human_chat 不提供
    // end_turn）与执行侧闸门（幻觉调用被拒）。
    this.humanFacing = item.sourceType === 'human_chat';
    // C8-B：回合开始即 watermark —— 只有本回合内到达的事实才算 delta。
    // 写在本分身自己的工作区上，别的分身重置不到它。
    this.turnDeltaCursor = this.mailbox.currentSeq();
    // Chain context: this item's chain becomes the parent of anything we send
    // during this turn. Cleared in the finally block below so a later turn that
    // starts a fresh conversation does not inherit a stale chain.
    {
      const chainExtra = item.payload.extra as { chainId?: string; chainDepth?: number } | undefined;
      const ws = this.workspace();
      ws.chainId = typeof chainExtra?.chainId === 'string' ? chainExtra.chainId : undefined;
      ws.chainDepth = typeof chainExtra?.chainDepth === 'number' ? chainExtra.chainDepth : undefined;
    }

    // Compose batch content into primary item if batch processing
    if (batchItems && batchItems.length > 0) {
      const batchHeader = batchContext
        ? `[BATCH PROCESSING — ${batchItems.length + 1} items]\n${batchContext}\n\n---\n\n`
        : `[BATCH PROCESSING — ${batchItems.length + 1} items]\nProcess the following items together and respond comprehensively.\n\n---\n\n`;
      const batchSuffix = batchItems.map((bi, idx) =>
        `\n\n---\n[Item ${idx + 2}] (${bi.sourceType}) ${displayLabelOf(bi, 80)}:\n${turnContentOf(bi)}`,
      ).join('');
      item.payload.content = batchHeader + `[Item 1] (${item.sourceType}) ${displayLabelOf(item, 80)}:\n${turnContentOf(item)}` + batchSuffix;
    }
    if (item.sourceType === 'human_chat' && item.metadata?.senderId) {
      this.currentInteractingUserId = item.metadata.senderId;
    }
    const extra = item.payload.extra ?? {};
    const senderInfo = item.metadata?.senderName
      ? { name: item.metadata.senderName, role: item.metadata.senderRole ?? 'user', isFirstConversation: item.metadata.isFirstConversation as boolean | undefined }
      : undefined;
    const resolveResponse = (reply: string) => {
      if (typeof item.runtime?.responsePromise?.resolve === 'function') {
        item.runtime?.responsePromise?.resolve(stripCompletionMarker(reply));
      }
    };
    const rejectResponse = (err: unknown) => {
      if (typeof item.runtime?.responsePromise?.reject === 'function') {
        item.runtime?.responsePromise?.reject(err);
      }
    };

    const ts = Date.now();

    // Whether this item's turn should be closed out with the typed completion check.
    // Chat replies are exempt (see the `!== 'human_chat'` guard at the call sites),
    // and the retired text marker means nothing is appended to the prompt any more.
    const needsTurnCompletion = routeMailboxItem(item).invokesLLM;

    // `scenario` 必填：这个分发点是“这一轮是什么形状”的**唯一**决策处，
    // 任何一个 case 都必须自己表态（或用 `mailboxScenario(type)` 查表）。
    // 旧签名允许省略，于是下游用 `?? 'chat'` 兜底 —— 那等于“我不知道，就当人类对话吧”。
    const buildHandleOpts = (defaults: HandleMessageOptions): HandleMessageOptions => {
      const opts: HandleMessageOptions = { ...defaults };
      const ex = extra as Record<string, unknown>;
      if (ex.sessionId !== undefined) opts.sessionId = ex.sessionId as string;
      if (ex.channelContext !== undefined) opts.channelContext = ex.channelContext as HandleMessageOptions['channelContext'];
      if (ex.images !== undefined) opts.images = ex.images as string[];
      if (ex.fileNames !== undefined) opts.fileNames = ex.fileNames as string[];
      if (ex.imagePaths !== undefined) opts.imagePaths = ex.imagePaths as string[];
      if (ex.scenario !== undefined) {
        // VALIDATE — this override is applied *after* each branch's explicit
        // `scenario:` default, so an unvalidated cast here silently becomes the
        // turn's scenario. That turned every async completion into `heartbeat`
        // (reflex pack ⇒ no work tools) and let any mailbox producer inject an
        // arbitrary scenario string. Unknown values are ignored, not coerced.
        const exScenario = asAgentScenario(ex.scenario);
        if (exScenario !== undefined) opts.scenario = exScenario;
      }
      if (ex.toolEventCollector !== undefined) opts.toolEventCollector = ex.toolEventCollector as HandleMessageOptions['toolEventCollector'];
      // Loop 会话的回合形状由**会话身份**决定，不靠每个调用点自己记得传 scenario。
      // 这是单一事实：`loop_<agentId>` 就只有一种回合形状。
      if (isLoopSession(opts.sessionId)) opts.scenario = 'loop';
      if (ex.waitForReply !== undefined) opts.waitForReply = ex.waitForReply as boolean;
      if (ex.allowedTools !== undefined) {
        opts.allowedTools = new Set(ex.allowedTools as string[]);
      }
      return opts;
    };

    try {
      // ── 会话身份：唯一解析点（所有 sourceType 共用）
      // 入口在 mailbox item 的 extra.sessionHint 里表态；没表态的（unknown）会告警，
      // 并按「保持当前会话」处理 —— 绝不静默新建。旧字段（sessionRestore / dbSessionId /
      // sessionId / channelKey）在 sendMessage* 入口已归一成 hint；这里再兑一次底，
      // 保证从其它途径直接 enqueue 进来的 item 也能被正确解析。
      const sessionHint = (extra.sessionHint as TurnSessionHint | undefined)
        ?? normalizeTurnSessionHint({
          sessionRestore: extra.sessionRestore as TurnSessionRestorePayload | null | undefined,
          dbSessionId: extra.dbSessionId as string | undefined,
          sessionId: extra.sessionId as string | undefined,
          channelKey: extra.channelKey as string | undefined,
          sourceType: item.sourceType,
        });
      this.resolveTurnSession(sessionHint, item);

      switch (item.sourceType) {
        case 'human_chat':
        case 'a2a_message': {
          // 会话恢复与 DB→内存绑定已上提到「唯一解析点」：`resolveTurnSession()`
          // （见本方法开头的 sessionHint）。此 case 不再自己解析会话身份。
          const ct = extra.cancelToken as { cancelled: boolean; userStopped?: boolean } | undefined;
          if (extra.stream && typeof extra.onEvent === 'function') {
            if (ct?.cancelled && !ct.userStopped) {
              // SSE disconnected while item was queued — fall through to
              // non-streaming path so the message is still processed.
              log.info('SSE disconnected while queued — falling back to non-streaming', {
                agentId: this.id, itemId: item.id,
              });
            } else {
              let reply = await this.handleMessageStream(
                item.payload.content,
                extra.onEvent as (event: LLMStreamEvent & { agentEvent?: string }) => void,
                item.metadata?.senderId,
                senderInfo,
                ct,
                extra.images as string[] | undefined,
                extra.fileNames as string[] | undefined,
                extra.imagePaths as string[] | undefined,
                // Explicit DB session id from the request — used to resolve the
                // bound memory session instead of trusting the worker pointer.
                extra.sessionId as string | undefined,
              );
              // Team Chat: do not burn an extra LLM round just to obtain <<HANDLE_COMPLETE>>.
              // Prompt discipline ends the turn; attention already completes chat without retry.
              // 聊天回合：**只在它一个字的答案都没有时**才收口。
              // 旧实现无条件把 human_chat 排除在收口之外，理由是「prompt 纪律会结束
              // 回合，省一次 LLM」——2026-10-22 实测反例：一个聊天回合只调了工具
              // （discover_tools + background_exec）就结束了，既没调 end_turn、也没
              // 产出任何文字 → SSE 把空串落库，用户看到一条 0 字回复，而真正的答案
              // 被另一个回合（后台回调）产出、且没有任何投递通道。
              // 判据只用「有没有文字」：已经答完的回合不该再烧一次 LLM（那是旧例外的
              // 合理性），一个字都没有的回合必须自己收口（那是它的漏洞）。
              const owesAnswer =
                item.sourceType !== 'human_chat' || reply.trim().length === 0;
              if (needsTurnCompletion && owesAnswer) {
                reply = this.acceptTurnReply(
                  await this.ensureTurnCompleted(
                    reply,
                    this.currentSessionId,
                    extra.onEvent as (event: LLMStreamEvent & { agentEvent?: string }) => void,
                  ),
                  item,
                );
              }
              resolveResponse(reply);
              return reply;
            }
          }
          // C8-A：会话 key 的**唯一来源**是 `sessionHint`（生产方按实体派生）。
          //
          // 旧代码在这里按 `extra.channelKey` 又拼了一次会话 id —— 那是「同一件事
          // 两个写者」的小号副本：resolveTurnSession 刚按 hint 切到实体会话，这里
          // 又把 handleMessage 指回频道会话，后写者赢。频道一变（同一任务经 DM 与
          // 群聊到达）会话就分裂。没有 hint 的旧行才回退到 channelKey。
          const sessionHintForKey = extra.sessionHint as TurnSessionHint | undefined;
          const channelSessionKey =
            sessionHintForKey?.kind === 'system'
              && sessionHintForKey.role === 'channel'
              && sessionHintForKey.key
              ? sessionHintForKey.key
              : (extra.channelKey as string | undefined);
          const channelSessionId = channelSessionKey
            ? channelMemorySessionId(this.id, channelSessionKey)
            : undefined;
          // A2A 会话身份按「对话」而不是「消息」绑定：同一条 [conversation:x] 往来的多条
          // 消息必须落在同一个会话里。旧实现把时间戳当默认会话 id，等于每条消息都开一个
          // 新会话 —— 多轮 a2a 协作会彼此失忆（与 human_chat 那个 bug 同源）。
          // 没有 conversation 标记的孤立消息保持原样（每条独立，避免互相污染）。
          let a2aConversationId: string | undefined;
          if (item.sourceType === 'a2a_message') {
            const convMatch = /\[conversation:([^\]]+)\]/.exec(item.payload.content);
            a2aConversationId = convMatch?.[1];
          }
          // 此处位于 `case 'a2a_message'`，回合形状是确定的 'a2a'（查表可得）；
          // 三个分支都必须带上它，否则就会漏给下游的 `?? 'chat'`。
          const defaults: HandleMessageOptions = {
            scenario: mailboxScenario(item.sourceType),
            // 本回合所在的频道 key 必须原样交给引擎：`ContextEngine` 只用它判定
            // 「这是不是一个群频道」（`isGroupChannel`）。漏传 ⇒ 群消息回合被渲染成
            // 「Humans do NOT see this conversation … to reach a human use notify_user」
            // 的 A2A 段 ⇒ agent 把回复送进私聊而不是频道（2026-12-11 实测事故）。
            channelKey: extra.channelKey as string | undefined,
            ...(channelSessionId || a2aConversationId
              ? {
                  sessionId: channelSessionId ?? `a2a_${this.id}_${a2aConversationId}`,
                }
              : {}),
          };
          const opts = buildHandleOpts(defaults);
          // Only default to 'a2a' when the caller stayed silent. An explicit
          // scenario (e.g. 'group_chat' for a group channel whose message
          // happens to arrive as sourceType 'a2a_message') must win — clobbering
          // it here handed group-chat agents the A2A "humans don't see this"
          // section instead of the group-chat routing rules.
          if (item.sourceType === 'a2a_message' && extra.scenario === undefined) opts.scenario = 'a2a';
          let reply = await this.handleMessage(
            item.payload.content,
            item.metadata?.senderId,
            senderInfo,
            opts,
          );
          // 同上：聊天回合只在「没有任何文字」时才收口（见流式分支的说明）。
          const owesAnswer =
            item.sourceType !== 'human_chat' || reply.trim().length === 0;
          if (needsTurnCompletion && owesAnswer) {
            reply = this.acceptTurnReply(
              await this.ensureTurnCompleted(reply, opts.sessionId ?? this.currentSessionId),
              item,
            );
          }
          // P3: 重启后从 DB 恢复的排队项（发起方 responsePromise 随 JSON 丢失，SSEHandler /
          // api-server 请求线程已死）→ worker 兜底把回复写回 DB 会话（cs_*），否则前端
          // 从 DB 拉不到回复（刷新也不显示）。正常路径（发起方 promise 存活）由发起方
          // persistAssistantMessage，这里不写（避免双写）——判据见 shouldPersistRecoveredReply。
          if (item.sourceType === 'human_chat') {
            await this.persistRecoveredReplyIfNeeded(reply, extra, item.metadata, item.runtime);
          }
          resolveResponse(reply);
          return reply;
        }

        case 'task_status_update': {
          if (isTaskExecutionItem(item) && item.payload.taskId) {
            if (typeof extra.onLog !== 'function') {
              // Resurfaced from persistence after preemption/defer — closures (onLog,
              // cancelToken, responsePromise) were lost during JSON serialization.
              // ⚠ 绝不能静默跳过：如果 TaskService 没有重新 dispatch（例如任务在开始执行
              // 前就被 defer，之后 resurface），任务会永远卡在 in_progress 且无人处理。
              // 这里发出可见事件 agent:incomplete，org-manager 的 TaskService 订阅后
              // 会检查该任务没有活跃执行并重新 runTask（带完整闭包）。item 本身按正常
              // 完成处理，避免 attention 卡死；真正执行由 TaskService 重新发起。
              log.warn('Resurfaced task execution item lost closures — requesting TaskService re-dispatch', {
                agentId: this.id,
                taskId: item.payload.taskId,
                itemId: item.id,
              });
              try {
                this.eventBus.emit('agent:incomplete', {
                  agentId: this.id,
                  itemId: item.id,
                  type: item.sourceType,
                  taskId: item.payload.taskId,
                  reason: 'resurfaced-task-execution-lost-closures',
                  message: '任务执行指令在 defer/resurface 后丢失了回调闭包，任务可能卡在 in_progress。已请求 TaskService 重新调度执行。',
                });
              } catch (err) {
                log.debug('Failed to emit agent:incomplete for lost task execution', { error: String(err) });
              }
              resolveResponse('');
              return;
            }
            const taskId = item.payload.taskId;
            const description = item.payload.content;
            const onLog = extra.onLog as (entry: { seq: number; type: string; content: string; metadata?: unknown; persist: boolean }) => void;

            // ── T3 消费侧实体独占（单飞）────────────────────────────────────
            // 同一 task 已有活跃执行会话 → 本条为重复派发：标 non-actionable 并留痕，
            // 绝不启动第二个执行会话（无文件写入 / 无提交 / 无实现类工具调用）。
            const inFlight = this.getInFlightTaskExecution(taskId);
            if (inFlight) {
              log.warn('Duplicate task execution item dropped (non-actionable) — task already in flight', {
                event: 'task.execution_skipped_duplicate',
                agentId: this.id,
                taskId,
                itemId: item.id,
                existingSessionId: inFlight.sessionId,
                existingRound: inFlight.round,
                existingStartedAt: inFlight.startedAt,
              });
              try {
                this.eventBus.emit('agent:task-execution-skipped-duplicate', {
                  agentId: this.id,
                  taskId,
                  itemId: item.id,
                  existingSessionId: inFlight.sessionId,
                  existingStartedAt: inFlight.startedAt,
                });
              } catch (err) {
                log.debug('emit task-execution-skipped-duplicate failed', { error: String(err) });
              }
              try { this.mailbox.drop(item.id); } catch { /* non-actionable 留痕后即收口 */ }
              resolveResponse('');
              return;
            }

            // round 只有一个所有者：**派发侧**（TaskService 构造 task_execution item 时
            // 写入 `task.executionRound ?? 1`，那里有「定义性缺省（从未执行过 = 第 1 轮）」的
            // 唯一授权）。core 侧不设默认：拿不到权威轮次就不启动这个执行纪元 ——
            // 猜 1 会把新纪元注入旧会话（C9-E 事故形态：r2 的评论落进 r1 会话），
            // 而「不知道是第几轮」这件事本身是可以用一条结构化 warn 说清楚的。
            const rawRound = extra.executionRound;
            const executionRound =
              typeof rawRound === 'number' && Number.isInteger(rawRound) && rawRound >= 1
                ? rawRound
                : undefined;
            if (executionRound === undefined) {
              log.warn('Task execution item carries no authoritative execution round — refusing to start an epoch without identity', {
                event: 'task.execution_skipped_no_round',
                agentId: this.id,
                taskId,
                itemId: item.id,
                receivedRoundType: typeof rawRound,
                receivedRound: typeof rawRound === 'number' ? rawRound : null,
                missing: 'payload.extra.executionRound (a positive integer written by the dispatcher)',
              });
              try {
                this.eventBus.emit('agent:task-execution-skipped-no-round', {
                  agentId: this.id,
                  taskId,
                  itemId: item.id,
                });
              } catch (err) {
                log.debug('emit task-execution-skipped-no-round failed', { error: String(err) });
              }
              // fail closed：本条不执行、不主张身份。派发侧补齐 round 后会重新派发
              // （TaskService 的丢失执行自愈路径就是这么做的）。
              try { this.mailbox.drop(item.id); } catch { /* 已留痕，drop 失败不改变「不执行」的结论 */ }
              resolveResponse('');
              return;
            }
            const executionRegistration = {
              // 身份字符串只有一个建造者：`WORK_UNIT_REF.task()`。
              // 任务执行会话 id **就是**执行身份，不再单独拼一次（两处各拼一次 = 同一个
              // 字符串两个写者，改格式时必有一处漏改 —— 这正是本轮要收掉的债）。
              sessionId: WORK_UNIT_REF.task(taskId, executionRound),
              round: executionRound,
              startedAt: Date.now(),
            };
            this.taskExecutionsInFlight.set(taskId, executionRegistration);
            try {
              await this.executeTask(
                taskId,
                description,
                onLog,
                extra.cancelToken as { cancelled: boolean } | undefined,
                extra.taskProjectContext as TaskProjectContext | undefined,
                executionRound,
                item.payload.requirementId,
                typeof extra.resumeNotice === 'string' ? extra.resumeNotice : undefined,
              );
            } finally {
              // 仅当仍是本条登记时释放（防止陈旧 finally 清掉更新会话的登记）
              if (this.taskExecutionsInFlight.get(taskId) === executionRegistration) {
                this.taskExecutionsInFlight.delete(taskId);
              }
            }
            // Task execution handles preemption internally: it emits a
            // 'preempted' status event and TaskService re-queues the task
            // with fresh callbacks after a delay.  Clear the yield decision
            // so the attention controller completes this mailbox item normally
            // instead of deferring it (deferred items lose their closures
            // after serialization and cannot be properly resumed).
            this.attentionController.clearLastYieldDecision();
            resolveResponse('');
            return;
          }
          log.info('Task status update (informational, no LLM)', {
            agentId: this.id, summary: displayLabelOf(item, 80),
          });
          resolveResponse('');
          return;
        }

        case 'mention': {
          // M1：会话身份由唯一判据 `resolveTarget` 给（不再在此拼模板）。
          // 带 taskId 的 @ 落在该任务的评论会话；无归属时回退系统会话（M3 起交给 Loop）。
          //
          // 2026-12-11：群频道投递的类型由 `a2a_message` 改为 `mention` 之后，这一支
          // 必须和 a2a 分支一样把频道身份透传下去（channelKey + 由 sessionHint 派生的
          // 频道会话 id）。历史事故：channelKey 丢了 ⇒ `isGroupChannel` 恒 false ⇒
          // 群回合被渲染成 1:1 A2A 段（"Humans do NOT see this … use notify_user"）。
          const mentionExtra = (item.payload.extra ?? {}) as {
            channelKey?: string;
            sessionHint?: TurnSessionHint;
          };
          const mentionHint = mentionExtra.sessionHint;
          const mentionChannelSessionKey =
            mentionHint?.kind === 'system' && mentionHint.role === 'channel' && mentionHint.key
              ? mentionHint.key
              : mentionExtra.channelKey;
          const mentionSessionId = mentionChannelSessionKey
            ? channelMemorySessionId(this.id, mentionChannelSessionKey)
            : targetSessionId(item, this.id, ts);
          let reply = await this.handleMessage(
            item.payload.content,
            item.metadata?.senderId,
            senderInfo,
            buildHandleOpts({
              sessionId: mentionSessionId,
              scenario: mailboxScenario(item.sourceType),
              channelKey: mentionExtra.channelKey,
            }),
          );
          if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, mentionSessionId), item);
          resolveResponse(reply);
          return reply;
        }

        case 'requirement_update': {
          if (item.envelope?.intent === 'action_required') {
            const reqId = item.payload.requirementId ?? 'unknown';
            const reply = await this.handleMessage(
              item.payload.content,
              item.metadata?.senderId,
              senderInfo,
              buildHandleOpts({
              sessionId: targetSessionId(item, this.id, ts),
              scenario: mailboxScenario(item.sourceType),
              allowedTools: new Set(REQUIREMENT_ACTION_ALLOWED_TOOLS),
            }),
            );
            resolveResponse(reply);
            return reply;
          }
          log.info('Requirement update (informational, no LLM)', {
            agentId: this.id, summary: displayLabelOf(item, 80),
          });
          resolveResponse('');
          return;
        }

        case 'requirement_comment': {
          const reqId = item.payload.requirementId ?? 'unknown';
          const reply = await this.handleMessage(
            item.payload.content,
            item.metadata?.senderId,
            senderInfo,
            buildHandleOpts({
              sessionId: targetSessionId(item, this.id, ts),
              scenario: mailboxScenario(item.sourceType),
              allowedTools: new Set(COMMENT_RESPONSE_ALLOWED_TOOLS),
            }),
          );
          resolveResponse(reply);
          return reply;
        }

        case 'workflow_update': {
          if (item.envelope?.intent === 'action_required') {
            const wfEvent = extra.event ?? 'update';
            const reply = await this.handleMessage(
              item.payload.content,
              item.metadata?.senderId,
              senderInfo,
              buildHandleOpts({
                sessionId: targetSessionId(item, this.id, ts, { workflowEvent: String(wfEvent) }),
                scenario: mailboxScenario(item.sourceType),
                allowedTools: new Set(WORKFLOW_ACTION_ALLOWED_TOOLS),
              }),
            );
            resolveResponse(reply);
            return reply;
          }
          log.info('Workflow update (informational, no LLM)', {
            agentId: this.id, summary: displayLabelOf(item, 80),
          });
          resolveResponse('');
          return;
        }

        case 'task_comment': {
          const taskId = item.metadata?.taskId ?? item.payload.taskId;
          // C8-A：去向由**实体交集**回答，不再由「这个 taskId 在不在 activeTasks 里」回答。
          // 旧写法是一个谓词答两个问题（这件事正在跑吗 / 要不要注入），且只认载荷里的
          // taskId —— 从 WU 得到实体的 item 会被误判成「不在跑」而去排一个多余的回合。
          const destination = resolveMailboxDestination(
            this.mailbox.entityKeysOf(item),
            Array.from(this.activeTasks, t => `task:${t}`),
          );
          if (destination === 'inject' && taskId) {
            // 会话 id 不重算（旧实现用 `getTaskExecutionRound(taskId) → 1` 硬编码，r2 执行中
            // 把人类评论注入到 r1 会话 —— 当前执行永远看不到，且消息静默消失）。
            // 权威值只有一个：在飞登记里的 `sessionId`；拿不到就不注入。
            const inFlight = this.getInFlightTaskExecution(taskId);
            if (inFlight) {
              this.injectUserMessage(inFlight.sessionId, item.payload.content, taskId);
              resolveResponse('');
              return;
            }
            log.warn('Task comment not injected — no live execution registration for this task', {
              event: 'task.comment_injection_skipped_no_registration',
              agentId: this.id,
              taskId,
              itemId: item.id,
              missing: 'taskExecutionsInFlight registration (sessionId + round)',
            });
            // 不注入 ≠ 丢掉留言：落到下面的 else 分支排队一个回复回合，人看不到「石沉大海」。
          }
          {
            const commentTaskId = taskId ?? 'unknown';
            await this.handleMessage(
              item.payload.content,
              item.metadata?.senderId,
              senderInfo,
              buildHandleOpts({
                sessionId: targetSessionId(item, this.id, ts),
                scenario: mailboxScenario(item.sourceType),
                allowedTools: new Set(COMMENT_RESPONSE_ALLOWED_TOOLS),
              }),
            );
          }
          resolveResponse('');
          return;
        }

        case 'review_request': {
          // Session id is STABLE per (agent, task, round): retrying the same review round
          // reuses the conversation, so the reviewer keeps what it already verified and the
          // prompt prefix stays identical (cache-friendly). The old `_${ts}` opened a brand
          // new session on every retry — 618k tokens of repeated reading in the 2026-11-11
          // incident, at a 0% cache hit rate.
          const reviewTaskId = (item.payload.taskId ?? item.metadata?.taskId) as string | undefined;
          const reviewRound = (item.metadata as { round?: number } | undefined)?.round;
          const reviewSessionId = targetSessionId(item, this.id, ts, { taskId: reviewTaskId, round: reviewRound });
          // 评审回合跑在 taskAsyncContext 里——与任务执行回合**同一个**回合作用域机制，
          // 所以 taskId 通过结构传给活动，而不是实例字段。
          // 旧实现用实例字段 `currentReviewTaskId`，评审还没跑完时另一个并发回合会读到它，
          // 把 `Chat from …` 也标成这张卡（实测：12:21:22 评审，12:22:14 聊天，同一个 task_id）。
          let reply: string;
          const runReviewTurn = () => this.handleMessage(
            item.payload.content,
            item.metadata?.senderId,
            item.metadata?.senderName
              ? { name: item.metadata.senderName, role: item.metadata.senderRole ?? 'worker' }
              : undefined,
            buildHandleOpts({ sessionId: reviewSessionId, scenario: mailboxScenario(item.sourceType) }),
          );
          reply = reviewTaskId
            // 评审回合的 WU 身份来自派发方写入的 mailbox item（task-service 已带
            // `WORK_UNIT_REF.task(taskId, reviewRound)`）；缺失时才由 round 现算，
            // 且拿不到 round 就是「没有身份」——不猜，工具层会明确拒绝而不是写无源事实。
            ? await taskAsyncContext.run(
                {
                  taskId: reviewTaskId,
                  workUnitRef: item.workUnitRef
                    ?? (reviewRound !== undefined ? WORK_UNIT_REF.task(reviewTaskId, reviewRound) : undefined),
                },
                runReviewTurn,
              )
            : await runReviewTurn();
          if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, reviewSessionId), item);
          // A review is finished only when the CARD changed. A closed turn is not evidence:
          // the `end_turn` sentinel is produced whenever the turn stops, including when the
          // model produced nothing at all (2026-10-17 review-stall incident).
          //
          // But "no decision" is NOT the same fact as "transient hiccup", and conflating
          // them caused the 2026-11-11 stall: the empty reply meant both, the attention
          // layer could only respond by requeueing, and the request was retried until the
          // stale sweep dropped it. Bounded retry, then hand off to escalation.
          if (reviewTaskId) {
            const outcome = resolveReviewTurnOutcome({
              cardMutated: this.turnTaskMutations.has(reviewTaskId),
              priorUndecidedTurns: this.reviewUndecidedTurns.get(reviewTaskId) ?? 0,
            });

            if (outcome.action === 'settled') {
              this.reviewUndecidedTurns.delete(reviewTaskId);
            } else if (outcome.action === 'retry') {
              this.reviewUndecidedTurns.set(reviewTaskId, outcome.attempts);
              log.warn('Review turn ended without touching the card — requeueing (bounded)', {
                agentId: this.id,
                taskId: reviewTaskId,
                attempt: outcome.attempts,
                maxAttempts: REVIEW_TURN_MAX_RETRIES,
                replyLength: reply?.length ?? 0,
                endedViaEndTurn: this.endTurnRequested,
              });
              reply = '';
            } else {
              // Stop retrying: this needs a human, not another replay. Consume the item with
              // the typed "deliberately closed" sentinel and make the stall loud; the card
              // stays in `review`, so StaleDetector's review_reminder / maxReviewWait path
              // keeps chasing it instead of the request vanishing without a trace.
              this.reviewUndecidedTurns.delete(reviewTaskId);
              log.error('Review still undecided after bounded retries — escalating instead of requeueing', {
                agentId: this.id,
                taskId: reviewTaskId,
                attempts: outcome.attempts,
                maxAttempts: REVIEW_TURN_MAX_RETRIES,
              });
              this.eventBus.emit('review:undecided-exhausted', {
                agentId: this.id,
                taskId: reviewTaskId,
                attempts: outcome.attempts,
              });
              reply = END_TURN_REPLY_SENTINEL;
            }
          }
          resolveResponse(reply);
          return reply;
        }

        case 'heartbeat': {
          const hbResult = await this.handleHeartbeat({
            agentId: this.id,
            triggeredAt: item.queuedAt,
          });
          // Propagate preempt/cancel so attention defers or drops correctly. Otherwise
          // report the TYPED completion sentinel: a self-check that ran to completion is
          // a deliberately finished turn — a more accurate statement than the retired
          // magic token this used to return.
          const hbReply = (hbResult === '[preempted]' || hbResult === '[cancelled]')
            ? hbResult
            : END_TURN_REPLY_SENTINEL;
          resolveResponse(hbReply);
          return hbReply;
        }

        case 'system_event':
        case 'daily_report': {
          const sysSessionId = targetSessionId(item, this.id, ts);
          // A callback delivered through the **mailbox** path arrives as a
          // `system_event` and carries the scenario it was registered from
          // (`deliverCallback`). Genuine system events (alerts, daily reports)
          // carry no `callbackType` and stay `heartbeat`.
          const sysScenario = (extra.callbackType !== undefined
            ? asAgentScenario(extra.scenario)
            : undefined) ?? 'heartbeat';
          let reply = await this.handleMessage(
            item.payload.content,
            undefined,
            undefined,
            buildHandleOpts({ sessionId: sysSessionId, scenario: sysScenario }),
          );
          // Loop 回合必须**以 rest 收尾**（Owner 2026-11-16 定）：
          // 不声明新的等待，这个 agent 就静默了 —— 与 task_submit_review 同一个判据。
          // 忘了声明 rest = **当场睡着**：直接登记默认等待，本回合立刻收口、释放 worker。
          //
          // Owner 2026-11-19：不催。累得忘记上床的人，不会先被叫醒三次再走去床上 ——
          // 他趴在桌上就睡着了。旧实现在**持有 worker 和实体锁的情况下**再跑最多 3 轮
          // 模型去催它 rest，把一件本该跨回合的事压进同一个回合：worker 被白占，
          // 而终局与直接兜底完全相同（实测夹具从不 rest，每轮都烧满 3 轮催办）。
          // 默认窗口只有 8h deadline、不设唤醒条件 —— 早先兜底编了个「任意新消息都叫醒」的条件（该形状已从类型里删除），
          // 实测 20/20 唤醒都是"有新消息"且醒来无事可做，那是空转的直接来源。
          if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, sysSessionId), item);
          resolveResponse(reply);
          return reply;
        }

        case 'memory_consolidation': {
          // C8-C: in `clock` mode the named clock source is the single dream producer, so
          // a persisted row must not replay it — one decision, one execution point. The row
          // is acknowledged (typed result) rather than turned into an LLM turn. `dual` mode
          // (`MARKUS_DREAM_PATH=dual`) keeps the pre-C8-C behaviour for rollback.
          if (dreamPathMode() === 'clock') {
            log.info('memory_consolidation row acknowledged — clock mode owns the dream trigger', {
              agentId: this.id,
              itemId: item.id,
            });
            resolveResponse('memory_consolidation skipped (clock mode owns the single dream trigger)');
            return 'skipped: clock mode owns the dream trigger';
          }
          const memSessionId = targetSessionId(item, this.id, ts);
          let reply = await this.handleMessage(
            item.payload.content,
            undefined,
            undefined,
            buildHandleOpts({ sessionId: memSessionId, scenario: mailboxScenario(item.sourceType) }),
          );
          if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, memSessionId), item);
          resolveResponse(reply);
          return reply;
        }

        case 'session_reply': {
          const sessionId = extra.sessionId as string | undefined;
          const onLog = (extra.onLog as ((entry: { seq: number; type: string; content: string; metadata?: unknown; persist: boolean }) => void)) ?? (() => {});
          if (sessionId) {
            let reply = await this.respondInSession(sessionId, item.payload.content, onLog);
            if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, sessionId), item);
            resolveResponse(reply);
            return reply;
          }
          const srFallbackSessionId = targetSessionId(item, this.id, ts);
          // `session_reply` 是往一个记忆会话里回话 = 聊天回合。必须显式表态：
          // 这个类型不在派生表里（它是注入通道，不是实体投递），所以由这个 case
          // 自己回答，而不是让下游默认成 'chat' 而“刚好对上”。
          let reply = await this.handleMessage(
            item.payload.content,
            item.metadata?.senderId,
            senderInfo,
            buildHandleOpts({ sessionId: srFallbackSessionId, scenario: 'chat' }),
          );
          if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, srFallbackSessionId), item);
          resolveResponse(reply);
          return reply;
        }

        case 'callback_result': {
          // 会话身份由契约解析（`resolveTurnSession` 读 `extra.sessionHint`，
          // 见 `deliverCallback`——它把发起轮的 `originSessionId` 表态为 `memory`）。
          // 旧实现写的是 `originSessionId ?? `sys_${this.id}_${ts}``：**一旦 origin
          // 缺失，每完成一次就新建一个会话**，把后台结果从原会话里孤立出去（磁盘上
          // 实测累计 200+ 个 `sys_*` 空壳会话）。契约规定「推不出来就保持当前会话，
          // 绝不静默新建」，所以这里不再兜底造 id。
          const originSessionId = extra.originSessionId as string | undefined;
          // In-turn consumption dedupe: injectTurnDelta / `process poll` already
          // returned this result to the launching turn. Another full attention
          // cycle would burn a context re-injection re-deriving known facts.
          const cbId = extra.callbackId as string | undefined;
          if (extra.callbackType === 'background_exec' && cbId && wasBackgroundResultConsumed(cbId)) {
            const consumedReply = '[Background result already consumed in-turn — no continuation needed]';
            resolveResponse(consumedReply);
            return consumedReply;
          }
          // Coalesce: queued background completions for the SAME origin session
          // are answers to one waiting context — deliver them in ONE turn, not N
          // sequential full-context turns. Siblings terminate as `merged` (the
          // transition matrix's own terminal for "absorbed into another item").
          let cbContent = item.payload.content;
          if (originSessionId && extra.callbackType === 'background_exec') {
            const siblings = this.mailbox.getQueuedItems().filter(s =>
              s.id !== item.id
              && s.sourceType === 'callback_result'
              && s.payload.extra?.callbackType === 'background_exec'
              && s.payload.extra?.originSessionId === originSessionId);
            for (const sib of siblings) {
              const sibCbId = sib.payload.extra?.callbackId as string | undefined;
              if (sibCbId && wasBackgroundResultConsumed(sibCbId)) {
                this.mailbox.complete(sib.id);
                continue;
              }
              cbContent += `\n\n---\n\n${sib.payload.content}`;
              this.mailbox.merge(sib.id, item.id);
            }
          }
          // Replay the scenario the callback was registered from (`deliverCallback`).
          //
          // 注意这个 `?? 'heartbeat'` 是**合法的边界防御**，不是兜底：回调可能是
          // “真正的系统事件”（告警 / 日报 / 旧行），它们不携带 originScenario，而
          // “系统事件 = heartbeat 形”是路径事实本身。但**若一条回调自称来自某个
          // scenario 却解析不出来**，那就是生产方 bug（它没把事实写全），必须发声而
          // 不是静默降级成 heartbeat（那会给错工具包 —— 2026-10 记录过的缺陷）。
          const rawCbScenario = extra.scenario;
          const cbScenario = asAgentScenario(rawCbScenario) ?? 'heartbeat';
          if (rawCbScenario !== undefined && asAgentScenario(rawCbScenario) === undefined) {
            log.warn('Callback carries an unrecognised scenario — falling back to heartbeat', {
              agentId: this.id,
              itemId: item.id,
              rawScenario: String(rawCbScenario).slice(0, 40),
            });
          }
          const cbOpts = buildHandleOpts({ scenario: cbScenario });
          // origin 已知 → 显式回到发起轮；未知 → 不传，交由 resolveTurnSession
          // 的「保持当前会话」纪律处理。
          if (originSessionId) cbOpts.sessionId = originSessionId;
          let reply = await this.handleMessage(
            cbContent,
            undefined,
            undefined,
            cbOpts,
          );
          if (needsTurnCompletion) reply = this.acceptTurnReply(await this.ensureTurnCompleted(reply, cbOpts.sessionId ?? this.currentSessionId), item);
          resolveResponse(reply);
          return reply;
        }

        // ── 兜底回合：**欠回合的信号必须有身体**（唯一执行点）
        //
        // 修的实测根因（2026-11-25）：这个 switch 原先没有 default。没有专属 case 的类型
        // 直接穿透、返回 `undefined` —— 不调模型、不决策、不写事实。而路由侧
        // (`routeMailboxItem`) 已经判它 `invokesLLM:true`，于是「欠一个回合」与
        // 「回合做什么」分裂成两处，只有前者被实现。`external_signal` 是活实例：
        // 三次真实 webhook 探针都唤醒了 agent，每次回合都被判空回复、重试烧完、丢弃。
        //
        // 为什么一处 default 就够（而不是给每个类型补 case / 补守卫 / 把形状表改完备）：
        // **回合形状由会话身份决定**（见 buildHandleOpts 里 `isLoopSession ⇒ 'loop'`），
        // 不靠 sourceType。所以「没有专属路径的信号」= 「在 agent 自己那条 Loop 会话里
        // 判断这条世界事实是否改变我要做的事」—— 那就是已有的 loop 回合，不需要新形状。
        // 这一处同时给 external_signal 和**所有未来类型**身体：新增类型漏写 case 不再
        // 可能静默空转，因为它会落到这里跑真回合。
        default: {
          // 不欠回合的（record-only）保持原行为：只记录，不打扰模型。
          if (!needsTurnCompletion) return undefined;
          const sigOpts = buildHandleOpts({
            scenario: 'loop',
            sessionId: targetSessionId(item, this.id, ts),
          });
          const sigContent = String(
            item.payload.content ?? item.payload.summary ?? displayLabelOf(item, 2000),
          );
          let reply = await this.handleMessage(sigContent, undefined, undefined, sigOpts);
          reply = this.acceptTurnReply(
            await this.ensureTurnCompleted(reply, sigOpts.sessionId ?? this.currentSessionId),
            item,
          );
          resolveResponse(reply);
          return reply;
        }
      }
    } catch (err) {
      rejectResponse(err);
      throw err;
    } finally {
      this.processingMailboxItemId = undefined;
      // End of turn: the chain context must not leak into the next one.
      this.workspace().chainId = undefined;
      this.workspace().chainDepth = undefined;

      // One wait per agent, always (R9-1) — the platform floor for EVERY turn, not just
      // loop turns. A wait consumed by the event it waited for (human_chat) is gone, and
      // a chat/task turn cannot declare a new one (`rest` is loop-only), so without this
      // the agent silently loses its only deadline wake. Idempotent: never overwrites.
      if (needsTurnCompletion) {
        try { this.ensureWaitAfterTurn(); } catch (err) { log.debug('wait close-out failed', { error: String(err) }); }
      }

      // Inject concise activity summary into main session for non-chat items
      // so the agent maintains narrative continuity across processing contexts.
      if (item.sourceType !== 'human_chat' && this.currentSessionId) {
        try {
          const outcome = this.buildActivityOutcome(item);
          if (outcome) {
            this.injectActivityToMainSession({
              type: item.sourceType,
              summary: displayLabelOf(item, 120),
              outcome,
              mailboxItemId: item.id,
              taskId: item.payload.taskId ?? item.metadata?.taskId as string | undefined,
              requirementId: item.payload.requirementId,
            });
          }
        } catch (err) { log.debug('Non-fatal error in requirement comment handling', { error: String(err) }); }
      }
    }
  }

  /** Derive a short outcome string for the activity log based on item type. */
  private buildActivityOutcome(item: MailboxItem): string | undefined {
    const extra = item.payload.extra ?? {};
    switch (item.sourceType) {
      case 'task_status_update':
        return isTaskExecutionItem(item) ? 'executed' : 'noted (informational)';
      case 'review_request':
        return 'reviewed';
      case 'a2a_message':
        return 'responded';
      case 'mention':
        return 'responded to mention';
      case 'task_comment':
        return item.payload.taskId && this.activeTasks.has(item.payload.taskId)
          ? 'injected into active task session'
          : 'responded to comment';
      case 'requirement_comment':
        return 'responded to requirement comment';
      case 'requirement_update':
        return item.envelope?.intent === 'action_required' ? 'processed (action required)' : 'noted (informational)';
      case 'heartbeat':
        return 'heartbeat processed';
      case 'session_reply':
        return 'replied in session';
      case 'callback_result':
        return 'callback processed';
      case 'system_event':
      case 'daily_report':
      case 'memory_consolidation':
        return 'processed';
      default:
        return 'processed';
    }
  }

  /**
   * Reload the agent's role from its ROLE.md file on disk.
   * Same composition as RoleLoader: ROLE.md only (HANDBOOK.md is progressive via file_read).
   * Used after overwriting ROLE.md with a custom system prompt (e.g., from Agent Father).
   */
  reloadRole(): void {
    const roleFile = join(this.dataDir, 'role', 'ROLE.md');
    if (!existsSync(roleFile)) return;
    try {
      const content = readFileSync(roleFile, 'utf-8');
      const name = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || this.role.name;
      this.role = {
        ...this.role,
        name,
        // Never re-append HANDBOOK.md — always-on platform rules are L0 + on-demand handbook.
        systemPrompt: content,
      };
      log.info(`Role reloaded from disk for agent ${this.config.name}`);
    } catch (err) {
      log.warn(`Failed to reload role for agent ${this.config.name}`, { error: String(err) });
    }
  }

  /**
   * Reload the agent's heartbeat checklist from its HEARTBEAT.md file on disk.
   * Called when the agent modifies its own HEARTBEAT.md via file_edit/file_write.
   */
  reloadHeartbeat(): void {
    const heartbeatFile = join(this.dataDir, 'role', 'HEARTBEAT.md');
    if (!existsSync(heartbeatFile)) return;
    try {
      const content = readFileSync(heartbeatFile, 'utf-8');
      this.role = {
        ...this.role,
        heartbeatChecklist: content,
      };
      log.info(`Heartbeat checklist reloaded from disk for agent ${this.config.name}`);
    } catch (err) {
      log.warn(`Failed to reload heartbeat for agent ${this.config.name}`, { error: String(err) });
    }
  }

  /**
   * Start a fresh conversation session, discarding the current in-memory session context.
   * Called when the user explicitly starts a "New Chat".
   */
  /**
   * 会话身份**唯一解析点**（第 0 步落地的结构性收敛）。
   *
   * 以前只有 `human_chat` / `a2a_message` 这一个 case 会做「恢复会话 + 写 DB→内存绑定」，
   * 其余路径以及漏传身份的入口会静默开一个新会话 —— 这正是「agent 失忆」反复出现的根因。
   * 现在所有 sourceType 都先经过这里，行为按 hint 的四种契约明确化：
   *   - existing：从 DB 历史恢复（可 reattach 到已绑定的富内存会话）
   *   - new      ：显式新对话（用户点了「新对话」）
   *   - system   ：系统/内部会话（heartbeat / task / report / announce / a2a / channel）—— 保持既有语义，
   *                 不动当前会话（各分支自己决定系统、任务、频道的会话 id）
   *   - memory   ：继续指定的**内存会话**（异步回调回到发起它的那一轮）
   *   - unknown  ：入口没表态 → **告警**并保持当前会话（不新建、不静默）
   *
   * 另外：只要 hint 带 DB 身份，就顺手在**处理该 item 的工作区**里写 DB→内存绑定。
   * （HTTP 线程读不到 worker 的指针，写在那里只会得到陈旧/空绑定。）
   */
  /**
   * 并发锁键：**这个 item 实际将要跑进去的记忆会话**（`session:<sess_*>`）。
   *
   * 见 `AttentionDelegate.sessionLockKey` 的说明（2026-10-22 事故）。要点：实体键来自
   * payload 声明，而回合真正改写的资源是「它跑进去的那个会话」——两者可以不重合
   * （`callback_result` 实体键退化成 `system:<agentId>`，却跑在别人的会话里）。
   *
   * 这里的解析**必须与 `resolveTurnSession` 同源**（同一个 `normalizeTurnSessionHint`
   * 归一 + 同一套 db→memory 绑定查询），否则又是两把量不同资源的尺子。区别只有一点：
   * 本方法是**只读窥视**——不切换 `currentSessionId`、不建会话、不写绑定。
   */
  sessionLockKey(item: MailboxItem): string | undefined {
    // C7-B：锁键的**单一来源**收敛到 WU 台账的 `context_ref`（结构事实），
    // 而不是从 payload 再推一次。派生是纯函数（`sessionLockKeyOfContextRef`）：
    // 只有记忆会话身份（`sess_*`）才算会话锁键。
    //
    // **收益**：从 WU 台账派生天然不依赖 ALS（AsyncLocalStorage）—— 旧路径必须在
    // 本 worker 的会话上下文里求值，否则读到 `rootWorkspace` 的指针（2026-10-22
    // 事故）。新路径不读内存指针，所以在 ALS 之外求值也安全。
    //
    // **fallback 是必须的**：`work_unit_ref` 为空（旧行 / 非 WU 链路 / 首轮入队时
    // WU 尚未产生）或 context_ref 不是 `sess_*` 时，必须回到旧路径 ——
    // 空值直接返回 undefined 会让互斥静默失效，那是最坏的退步。
    const ref = item.workUnitRef ?? null;
    if (ref) {
      const handle = this.workUnitPort?.resolve(ref) ?? null;
      const fromLedger = sessionLockKeyOfContextRef(handle?.contextRef ?? null);
      if (fromLedger) return fromLedger;
    }
    const sessionId = this.peekTurnSessionId(item);
    return sessionId ? `session:${sessionId}` : undefined;
  }

  /**
   * 只读地回答「这一轮会跑进哪个记忆会话」。推不出来时返回 undefined：
   * - `new`：会开一个全新会话，独占，无可争夺；
   * - `existing` 且无任何存活绑定：`restoreSessionFromHistory` 会新建内存会话，同上。
   */
  private peekTurnSessionId(item: MailboxItem): string | undefined {
    const extra = item.payload.extra ?? {};
    const hint = (extra.sessionHint as TurnSessionHint | undefined)
      ?? normalizeTurnSessionHint({
        sessionRestore: extra.sessionRestore as TurnSessionRestorePayload | null | undefined,
        dbSessionId: extra.dbSessionId as string | undefined,
        sessionId: extra.sessionId as string | undefined,
        channelKey: extra.channelKey as string | undefined,
        sourceType: item.sourceType,
      });

    switch (hint.kind) {
      case 'memory':
        // 回调回到发起轮（background_exec 的 originSessionId）——正是
        // 2026-10-22 那次「回调与聊天回合并发写同一会话」的入口。
        return this.memory.getSession(hint.memorySessionId)
          ? hint.memorySessionId
          : this.currentSessionId;
      case 'existing': {
        const preferred = hint.preferredMemorySessionId
          ? this.memory.getSession(hint.preferredMemorySessionId)
          : undefined;
        if (preferred && preferred.agentId === this.id && preferred.messages.length > 0) {
          return preferred.id;
        }
        const bound = this.resolveBoundMemorySession(hint.dbSessionId);
        return bound;
      }
      case 'new':
        return undefined;
      case 'system':
        // 频道/群聊轮次跑在它自己的会话里（与 `resolveTurnSession` 同源）。
        if (hint.role === 'channel' && hint.key) {
          return channelMemorySessionId(this.id, hint.key);
        }
        return this.currentSessionId;
      case 'unknown':
      default:
        // 没有会话身份 → `resolveTurnSession` 保持当前会话，这一轮就跑在它里面。
        return this.currentSessionId;
    }
  }

  private resolveTurnSession(hint: TurnSessionHint, item: MailboxItem): void {
    switch (hint.kind) {
      case 'existing':
        this.restoreSessionFromHistory(hint.dbSessionId, hint.messages ?? [], {
          isRetry: !!hint.isRetry,
          preferredMemorySessionId: hint.preferredMemorySessionId ?? null,
        });
        break;
      case 'new':
        this.startNewSession();
        break;
      case 'system':
        // 系统/内部会话由各自分支决定 sessionId，这里不干预当前会话。
        // 例外：**频道/群聊**（role: 'channel'）有确定身份，必须在这里就切到它自己的
        // 记忆会话。交给下游分支兜底的后果是：那一轮其实已经跑在 agent 当前的会话里
        // （用户 1:1 私聊）——私聊上下文进群聊回复、群消息落进私聊 transcript，
        // 刷新后消失（DB 里从来没有这条），这就是“群里说的话莫名出现在主会话”。
        if (hint.role === 'channel' && hint.key) {
          this.currentSessionId = this.memory.getOrCreateSession(
            this.id,
            channelMemorySessionId(this.id, hint.key),
          ).id;
        }
        break;
      case 'memory':
        // 继续指定的内存会话（`sess_*`）——异步回调回到发起它的那一轮。
        // MemoryStore 会按 id 惰性从磁盘加载，所以会话冷掉也能重接。
        // 解析不到（已被清理）则告警并保持当前会话：与 `unknown` 同一条纪律，
        // **绝不静默新建**（旧行为就是在这里上游造 `sys_*` 空壳会话）。
        if (this.memory.getSession(hint.memorySessionId)) {
          this.currentSessionId = hint.memorySessionId;
        } else {
          log.warn('Turn names a memory session that is no longer resolvable — keeping the current session', {
            agentId: this.id,
            itemId: item.id,
            sourceType: item.sourceType,
            memorySessionId: hint.memorySessionId,
          });
        }
        break;
      case 'unknown':
        log.warn('Turn has NO session identity — keeping the current session (never silently starting a new one)', {
          agentId: this.id,
          itemId: item.id,
          sourceType: item.sourceType,
          reason: hint.reason,
        });
        break;
    }

    if (hintCarriesDbIdentity(hint) && this.currentSessionId) {
      this.sessionBindings.bind(hint.dbSessionId, this.currentSessionId);
    }
  }

  startNewSession(): void {
    const session = this.memory.createSession(this.id);
    this.currentSessionId = session.id;
    log.info(`New session started for agent ${this.config.name}: ${session.id}`);
  }

  /**
   * Bind the current in-memory session to a DB session ID (ses_*).
   * Called after persistUserMessage creates a new DB session for a "new chat",
   * so subsequent messages with that DB sessionId reuse the same memory context.
   */
  bindDbSession(dbSessionId: string): void {
    if (this.currentSessionId) {
      this.sessionBindings.bind(dbSessionId, this.currentSessionId);
      log.debug(`Bound DB session ${dbSessionId} → memory session ${this.currentSessionId}`);
    }
  }

  /**
   * Restore the agent's memory context for an existing DB session.
   * If a mapping exists to a live memory session, switch to it.
   * Otherwise, create a new memory session populated with the DB messages.
   *
   * When `isRetry` is true, the last assistant reply (and preceding user
   * message) are stripped from the memory context so the retried message
   * doesn't see the old failed response.
   */
  restoreSessionFromHistory(
    dbSessionId: string,
    dbMessages: Array<{ role: string; content: string }>,
    options?: { isRetry?: boolean; preferredMemorySessionId?: string | null },
  ): void {
    // Fast path — reattach to a persisted DB→memory binding. The memory session
    // is the RICH record (tool calls + results included); `chat_messages` only
    // stores user/assistant rows, so rebuilding from DB after a restart silently
    // guts the context (observed in the wild: 57 memory messages → 3). When the
    // binding is known and still resolvable — MemoryStore lazily loads the
    // session from disk by id — prefer it over a thin rebuild.
    if (!options?.isRetry && options?.preferredMemorySessionId) {
      const preferred = this.memory.getSession(options.preferredMemorySessionId);
      // Reattach only when the memory session is at least as complete as the DB
      // slice. If the DB has moved ahead of memory (e.g. messages persisted
      // out-of-band such as notify_user), fall through to the rebuild so those
      // messages are not lost.
      if (
        preferred
        && preferred.agentId === this.id
        && preferred.messages.length > 0
        && preferred.messages.length >= dbMessages.length
      ) {
        this.currentSessionId = preferred.id;
        this.sessionBindings.bind(dbSessionId, preferred.id);
        log.info(
          `Reattached DB session ${dbSessionId} → persisted memory session ${preferred.id} (${preferred.messages.length} messages)`,
        );
        return;
      }
    }

    const existingMemorySessionId = this.resolveBoundMemorySession(dbSessionId);
    if (existingMemorySessionId) {
      const session = this.memory.getSession(existingMemorySessionId);
      if (session) {
        // Check if DB has new messages (e.g. notify_user persisted externally)
        // that the in-memory session doesn't have. If so, rebuild from DB.
        if (!options?.isRetry && dbMessages.length > session.messages.length) {
          log.info('In-memory session stale — rebuilding from DB', {
            dbSessionId,
            memoryMessages: session.messages.length,
            dbMessages: dbMessages.length,
          });
          this.sessionBindings.unbind(dbSessionId);
          // Fall through to create a fresh in-memory session from DB
        } else {
          this.currentSessionId = existingMemorySessionId;
          if (options?.isRetry) {
            while (session.messages.length > 0 && session.messages[session.messages.length - 1]!.role !== 'user') {
              session.messages.pop();
            }
            if (session.messages.length > 0 && session.messages[session.messages.length - 1]!.role === 'user') {
              session.messages.pop();
            }
            log.info(`Trimmed memory session for retry: ${existingMemorySessionId} (${session.messages.length} messages remaining)`);
          }
          log.debug(`Switched to existing memory session ${existingMemorySessionId} for DB session ${dbSessionId}`);
          return;
        }
      } else {
        this.sessionBindings.unbind(dbSessionId);
      }
    }

    // ── Single-write ────────────────────────────────────────────────────────
    // The DB chat session id IS the memory primary key. No new `sess_*` is
    // minted for a conversation that already has a `cs_*`, so the same dialogue
    // can never end up split across two store entries again.
    const session = this.memory.createSession(this.id, dbSessionId);

    // Trim before loading into memory — don't wait for the first LLM pack.
    const trimmed = Agent.trimMessagesForRestore(dbMessages);
    for (const msg of trimmed) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        this.memory.appendMessage(session.id, {
          role: msg.role as 'user' | 'assistant',
          content: msg.content,
        });
      }
    }

    this.currentSessionId = session.id;
    log.info(
      `Restored session context for DB session ${dbSessionId} → memory session ${session.id} (${trimmed.length}/${dbMessages.length} messages after restore trim)`
    );
  }

  /**
   * Keep the newest turns within count + soft token budgets so session
   * restore does not inflate the first LLM call to 50k–80k+ prompt tokens.
   */
  static trimMessagesForRestore(
    dbMessages: Array<{ role: string; content: string }>,
    maxMessages = SESSION_RESTORE_MAX_MESSAGES,
    maxTokens = SESSION_RESTORE_MAX_MESSAGE_TOKENS,
  ): Array<{ role: string; content: string }> {
    const chat = dbMessages.filter(m => m.role === 'user' || m.role === 'assistant');
    const droppedByCount = Math.max(0, chat.length - maxMessages);
    const slice = droppedByCount > 0 ? chat.slice(-maxMessages) : chat;
    let tokens = 0;
    let start = 0;
    for (let i = slice.length - 1; i >= 0; i--) {
      const est = Math.ceil((slice[i]!.content?.length ?? 0) / 3.5);
      if (tokens + est > maxTokens && i < slice.length - 1) {
        start = i + 1;
        break;
      }
      tokens += est;
      start = i;
    }
    const droppedByTokens = start;
    const dropped = droppedByCount + droppedByTokens;
    if (dropped > 0) {
      const kept = slice.slice(start);
      return [
        {
          role: 'user',
          content: `[Earlier conversation trimmed on restore — ${dropped} older messages omitted to stay within context budget. Use memory_search / recall_activity if you need prior details.]`,
        },
        ...kept,
      ];
    }
    return slice;
  }

  /** Shared packing budget fields for prepareMessages (window + OR afford). */
  private getPrepareBudgetOpts(sessionMessages: LLMMessage[]): {
    modelContextWindow: number;
    modelMaxOutput: number | undefined;
    scenario: AgentScenario | undefined;
    /** Observed cache hit rate for the compaction-timing signal (null ⇒ silent). */
    cacheHitRate: number | undefined;
    /** Working route for this pack — part of the context envelope fingerprint. */
    requestProvider: string | undefined;
    requestModel: string | undefined;
    /** DSH-style append-only runtime tail: retain changed summary/slots/live snapshots. */
    retainLiveContext: boolean;
  } {
    const effectiveModel = this.getEffectiveModel();
    // The window must belong to the model that will RECEIVE this prompt, not to
    // the agent's configured provider default. Capability routing can pick a
    // different provider/model for the same turn — an image-bearing history is
    // routed to the vision model — and resolving the window independently here
    // once packed a 202,752-token model as if it had 1,000,000: compaction never
    // fired and the prompt only died at the upstream (`Prompt exceeds max length`,
    // Z.AI 1261). `previewRoute` is the same decision point `chat()`/`chatStream()`
    // use, so budget and wire can no longer diverge.
    // Previewing the route is an ESTIMATE step, not the request itself: if this
    // router cannot answer (unit-test stubs, an unregistered provider, a fork
    // without the method) we fall back to the agent's configured model instead
    // of failing the whole turn. The real router always answers, so production
    // keeps budget == wire; the fallback only ever restores the old behaviour.
    let route: { provider?: string; model?: string };
    try {
      route = typeof this.llmRouter.previewRoute === 'function'
        ? this.llmRouter.previewRoute(
          { messages: sessionMessages, ...(effectiveModel ? { model: effectiveModel } : {}) },
          this.getEffectiveProvider(),
        )
        : { provider: this.getEffectiveProvider(), model: effectiveModel };
    } catch (error) {
      log.warn('Route preview failed — budgeting against the configured model', {
        agentId: this.id,
        error: String(error),
      });
      route = { provider: this.getEffectiveProvider(), model: effectiveModel };
    }
    const modelContextWindow = this.llmRouter.getModelContextWindow(route.provider, route.model);
    const modelMaxOutput = resolveOutputReserve({
      catalogMaxOutput: this.getModelMaxOutputForBudget(),
    });
    this.lastPrepareContextWindow = modelContextWindow;
    this.lastPrepareOutputReserve = modelMaxOutput;
    return {
      // Feeds `compactionGuidance` (context-budget.ts): the economics of
      // compacting depend on what a cached vs uncached token actually costs.
      //
      // Prefer the per-session window (it reflects THIS conversation), but fall
      // back to the cumulative rate: the window needs `sessionId` on every
      // metrics event, and before that was wired it was structurally null — a
      // silent, "no measurement" that made this whole signal never fire. A
      // slightly stale number beats a dead signal here, because the decision
      // it drives is a coarse two-way choice (compact / don't), not a price.
      cacheHitRate:
        this.metricsCollector.getUsageStats().cacheHitRateWindow ??
        this.metricsCollector.getUsageStats().cacheHitRate ??
        undefined,
      // Window belongs to the model that will RECEIVE this prompt (see the
      // previewRoute note above) — capability routing may pick another model
      // than the agent's configured default for the same turn.
      modelContextWindow,
      requestProvider: route.provider ?? this.getEffectiveProvider(),
      requestModel: route.model ?? effectiveModel,
      retainLiveContext: true,
      // RESERVE IS DERIVED, not the catalog ceiling.
      //
      // This used to be `this.getModelMaxOutputForBudget()` — the provider's
      // maximum output (384,000 here) — which was subtracted from the window
      // before any input was packed. The wire carries at most 32,768 and real
      // outputs measured 31..2,607 over 26 sampled calls, so 37% of a 1,000k
      // window was reserved for a reply that never arrives, and every water-level
      // reading was measured against the shrunken budget.
      //
      // See `context-budgets.ts#resolveOutputReserve`: the reserve can never be
      // smaller than what we send (or the provider may reject the request) and
      // never larger than the catalog ceiling.
      modelMaxOutput,
      scenario: this.activeScenario ?? this.lastTurnScenario,
    };
  }

  /**
   * The durable provider reading carries the contextWindow of the model that
   * produced it. On a turn that switches model, the user message is appended
   * (and may trigger MemoryStore.checkAndCompact) BEFORE prepareMessages gets
   * a chance to reject the old envelope hash. A 262k-window reading would then
   * gate a new 1M-window turn for one call and could compact it early.
   *
   * Rebase only the window/outputReserve to the route this turn will use.
   * prepareMessages still clears the whole reading if the envelope changed;
   * this just keeps the pre-append compaction gate on the right window.
   */
  private alignReportedInputWindowForTurn(sessionId: string, sessionMessages: LLMMessage[]): void {
    const reading = this.memory.getReportedInputTokens?.(sessionId);
    if (!reading) return;
    const opts = this.getPrepareBudgetOpts(sessionMessages);
    const reserveChanged = opts.modelMaxOutput !== undefined
      && reading.outputReserve !== opts.modelMaxOutput;
    if (reading.contextWindow === opts.modelContextWindow && !reserveChanged) return;
    this.memory.recordReportedInputTokens?.(sessionId, {
      ...reading,
      contextWindow: opts.modelContextWindow,
      outputReserve: opts.modelMaxOutput ?? reading.outputReserve,
    });
    log.info('Rebased reported context window for the new route', {
      agentId: this.id,
      sessionId,
      fromWindow: reading.contextWindow ?? null,
      toWindow: opts.modelContextWindow,
    });
  }

  getStopReason(): string | undefined {
    return this.stopReason;
  }

  /** Returns true if the agent is currently processing a mailbox item (streaming or otherwise). */
  isProcessing(): boolean {
    return this.state.status === 'working' || !!this.processingMailboxItemId;
  }

  /** Returns the id of the in-memory session currently bound to this agent, if any. */
  getCurrentSessionId(): string | null {
    return this.currentSessionId ?? null;
  }

  /**
   * Reverse of getDbSessionId(): resolve a DB chat session id (cs_*) to the
   * in-memory session currently bound to it, if any. Lets tools accept both id
   * spaces so an agent can introspect "which conversation am I in".
   */
  getMemorySessionIdForDbSession(dbSessionId: string): string | null {
    return this.resolveBoundMemorySession(dbSessionId) ?? null;
  }

  /**
   * Clone a chat session's rich in-memory context into a new DB session id for
   * "branch conversation". Copies the full message log (including tool calls /
   * results / state messages), plus pinned slots and a compaction summary, so
   * the next turn on the child restores the same context instead of rebuilding
   * a thin user/assistant history from chat_messages.
   *
   * Best-effort: returns copied=false when the source has no live/bound memory
   * session; the caller can still create a DB-level branch.
   */
  forkMemorySessionForBranch(
    parentDbSessionId: string,
    childDbSessionId: string,
  ): { copied: boolean; messageCount: number } {
    try {
      const fromId = this.resolveBoundMemorySession(parentDbSessionId);
      if (!fromId) return { copied: false, messageCount: 0 };
      const src = this.memory.getSession(fromId);
      if (!src || src.messages.length === 0) return { copied: false, messageCount: 0 };
      const child = this.memory.createSession(this.id, childDbSessionId);
      const cloned = JSON.parse(JSON.stringify(src.messages)) as LLMMessage[];
      for (const msg of cloned) this.memory.appendMessage(child.id, msg);
      const childSession = this.memory.getSession(child.id);
      if (childSession) {
        if (src.slots && Object.keys(src.slots).length > 0) {
          childSession.slots = JSON.parse(JSON.stringify(src.slots)) as typeof childSession.slots;
        }
        if (src.summary) {
          childSession.summary = src.summary;
          childSession.summaryPagedOut = src.summaryPagedOut;
        }
        this.memory.flushSession?.(child.id);
      }
      return { copied: true, messageCount: cloned.length };
    } catch (err) {
      log.warn('forkMemorySessionForBranch failed — branch will rebuild from DB messages', {
        agentId: this.id,
        parentDbSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { copied: false, messageCount: 0 };
    }
  }

  /** Returns the DB session ID currently bound to the active memory session, if any. */
  getDbSessionId(): string | null {
    if (!this.currentSessionId) return null;
    // Single-write: the common case is that the memory key IS the DB id.
    if (looksLikeDbSessionId(this.currentSessionId)) return this.currentSessionId;
    // Legacy: an old `sess_*` context serving a `cs_*` conversation.
    return this.sessionBindings.resolveReverse(this.currentSessionId) ?? null;
  }

  /**
   * Inject a user message into a specific session (e.g. live comments during task execution).
   * Messages are buffered and flushed into the session between LLM turns
   * (after all tool results are appended) to avoid breaking message ordering.
   * If no task loop is running for this session, the message is appended directly.
   */
  injectUserMessage(sessionId: string, content: string, taskId: string): void {
    let session = this.memory.getSession?.(sessionId);
    if (!session) {
      session = this.memory.getOrCreateSession(this.id, sessionId);
    }

    // `taskId` 必填而不是从 `sessionId` 反解：反解是从身份字符串反推实体，是建造者的
    // 镜像 —— 格式一动就静默解析错，分支走错也没有人知道（C9-E 事故的同类形态）。
    // 调用方手上总归有实体 id（它有 item / 有 task 对象），结构上让它必须表态。
    if (this.activeTasks.has(taskId)) {
      let queue = this.pendingInjections.get(sessionId);
      if (!queue) {
        queue = [];
        this.pendingInjections.set(sessionId, queue);
      }
      queue.push(content);
      log.debug('Buffered injected message for next LLM turn', { sessionId, contentLength: content.length, queueSize: queue.length });
    } else {
      this.memory.appendMessage(sessionId, { role: 'user', content });
      log.debug('Injected user message into session (direct)', { sessionId, contentLength: content.length });
    }
  }

  /**
   * Flush any buffered injections for a session into memory.
   * Called by the task execution loop after all tool results are appended.
   */
  private flushPendingInjections(sessionId: string): void {
    const queue = this.pendingInjections.get(sessionId);
    if (!queue || queue.length === 0) return;

    for (const content of queue) {
      this.memory.appendMessage(sessionId, { role: 'user', content });
    }
    log.info('Flushed pending injections into session', { sessionId, count: queue.length });
    this.pendingInjections.delete(sessionId);
  }

  /**
   * 入队待发图片附件（通道 A：runTool normalize 之后；通道 B：view_image 工具）。
   * 同一 workspace 内按 sessionId 分桶；真正去重/限额/编码在 flush 时做。
   */
  enqueueImageAttachments(
    sessionId: string | undefined,
    images: ToolImageAttachment[],
    toolName?: string,
  ): void {
    const sid = sessionId ?? this.currentSessionId;
    if (!sid) {
      log.warn('Image attachment dropped: no active session', { agentId: this.id, count: images.length });
      return;
    }
    if (!images.length) return;
    const map = this.pendingImageAttachments;
    let queue = map.get(sid);
    if (!queue) {
      queue = [];
      map.set(sid, queue);
    }
    for (const img of images) {
      if (!img || typeof img.path !== 'string' || !img.path.trim()) continue;
      const entry: PendingImageAttachment = { path: img.path };
      if (img.label) entry.label = img.label;
      if (toolName) entry.toolName = toolName;
      queue.push(entry);
    }
  }

  /**
   * 唯一 flush 点（`requestHistory` 开头）：把本 session 的待发图片变成
   * **一条 user 消息**（text anchor + image_url data URL parts）。
   *
   * - `modelSeesImages()` 为真 → 内联图片（去重、≤4 张、≤4 MiB、data URL）。
   * - 为假 → 不注入 image part，只留文本 note 指路 `describe_image`。
   * - 单张坏掉不抛：跳过该图 + 文本 note。
   * - 写入历史后不重写（直到压缩）——保留策略（设计稿 §6）。
   */
  private flushPendingImageAttachments(sessionId: string): void {
    const map = this.pendingImageAttachments;
    const queue = map.get(sessionId);
    if (!queue || queue.length === 0) return;
    map.delete(sessionId);

    // 同 path 同消息只留一张（保序）。
    const deduped: PendingImageAttachment[] = [];
    const seen = new Set<string>();
    for (const img of queue) {
      if (seen.has(img.path)) continue;
      seen.add(img.path);
      deduped.push(img);
    }

    const toolNames = [...new Set(deduped.map(i => i.toolName).filter((n): n is string => !!n))];
    const toolLabel = toolNames.length > 0 ? toolNames.join(', ') : 'tool';
    const allPaths = deduped.map(i => i.path);

    if (!this.modelSeesImages()) {
      const note =
        `[SYSTEM] IMAGE ATTACHED (from tool ${toolLabel}): ${allPaths.join(', ')}\n` +
        'The active model does NOT support image input, so no image was inlined in this request. ' +
        'Call describe_image with each path above to view it (or switch to a vision-capable model).';
      this.memory.appendMessage(sessionId, { role: 'user', content: note });
      log.info('Image attachments flushed as text-only note (no vision)', {
        sessionId, count: deduped.length,
      });
      return;
    }

    const dataUrls: string[] = [];
    const inlinedPaths: string[] = [];
    const skipped: string[] = [];
    for (const img of deduped) {
      if (inlinedPaths.length >= MAX_INLINE_IMAGES_PER_MESSAGE) {
        skipped.push(`${img.path} (over the ${MAX_INLINE_IMAGES_PER_MESSAGE}-image per-message limit — call view_image(path) later)`);
        continue;
      }
      const loaded = loadInlineImage(img.path);
      if (loaded.dataUrl) {
        inlinedPaths.push(img.path);
        dataUrls.push(loaded.dataUrl);
      } else {
        skipped.push(`${img.path} (${loaded.note ?? 'could not inline'})`);
      }
    }

    const head =
      `[SYSTEM] IMAGE ATTACHED (from tool ${toolLabel}): ${(inlinedPaths.length > 0 ? inlinedPaths : allPaths).join(', ')}\n` +
      'Images are attached inline in this context — you can see them directly; do NOT call describe_image for them.' +
      (skipped.length > 0 ? `\nNot inlined: ${skipped.join('; ')}` : '');

    if (dataUrls.length === 0) {
      // 全部跳过：仍然留一条文本 note（路径 + describe_image 指引）。
      this.memory.appendMessage(sessionId, { role: 'user', content: head });
      log.warn('Image attachments could not be inlined', { sessionId, skipped: skipped.length });
      return;
    }

    const parts = buildInlineImageParts(head, dataUrls);
    this.memory.appendMessage(sessionId, { role: 'user', content: parts });
    log.info('Flushed image attachments into session', {
      sessionId, inlined: dataUrls.length, skipped: skipped.length, tool: toolLabel,
    });
  }

  /**
   * 执行聊天任务（高优先级）
   */
  async executeChatTask(
    taskId: string,
    description: string,
    onLog: (entry: {
      seq: number;
      type: string;
      content: string;
      metadata?: unknown;
      persist: boolean;
    }) => void,
    cancelToken?: { cancelled: boolean }
  ): Promise<void> {
    if (!this.taskExecutor) {
      throw new Error('Task executor not initialized');
    }

    // 聊天任务也是「执行回合」：必须带 WU 身份，否则终态闸门（提交评审先写事实）
    // 在这条入口上同样会死锁。
    // chat 任务不是 DB 任务、没有派发轮次 —— round 恒为 1 是**该入口的定义域**（
    // 不存在「第 2 轮 chat 任务」），不是从缺失值兜底出来的。
    const chatRound = 1;
    const result = await this.taskExecutor.executeChatTask(
      taskId,
      async () => {
        return taskAsyncContext.run(
          { taskId, workUnitRef: WORK_UNIT_REF.task(taskId, chatRound) },
          () => this._executeTaskInternal(taskId, description, onLog, cancelToken, undefined, chatRound),
        );
      },
      {
        priority: TaskPriority.HIGH,
        onProgress: (progress: number, currentStep?: string) => {
          onLog({
            seq: -1,
            type: 'progress',
            content: JSON.stringify({ progress, currentStep }),
            persist: false,
          });
        },
        cancelToken,
      }
    );

    if (result.status === TaskStatus.FAILED && result.error) {
      throw result.error;
    }
  }

  /**
   * 获取Agent状态摘要
   */
  getAgentStatusSummary() {
    if (!this.stateManager) {
      return {
        agentId: this.id,
        isBusy: this.activeTasks.size > 0,
        activeTaskCount: this.activeTasks.size,
        queueStats: {
          pending: 0,
          running: this.activeTasks.size,
          completed: 0,
          failed: 0,
          cancelled: 0,
          total: this.activeTasks.size,
        },
        currentTasks: Array.from(this.activeTasks).map(taskId => ({
          id: taskId,
          type: 'task' as const,
          priority: TaskPriority.MEDIUM,
          status: TaskStatus.RUNNING,
          progress: 0,
          startedAt: new Date(),
        })),
      };
    }

    return this.stateManager.getStatusSummary();
  }

  /**
   * 获取所有任务状态
   */
  getAllTasks() {
    if (!this.stateManager) {
      return [];
    }
    return this.stateManager.getAllTaskInfo();
  }

  getActiveTasks(): Array<{ taskId: string }> {
    return Array.from(this.activeTasks).map(taskId => ({ taskId }));
  }

  /**
   * Returns the task ID currently being executed.
   * Prefers the per-task AsyncLocalStorage context (safe for concurrent tasks)
   * over the shared instance field which can be overwritten by a later task.
   */
  getCurrentTaskId(): string | undefined {
    return taskAsyncContext.getStore()?.taskId ?? this.currentTaskId;
  }

  /**
   * C9-A：本会话最近一条 user 消息的纯文本。
   *
   * 只给「用户点名了哪个主体」这类**结构化**用途（如识别 `tsk_…`），不参与任何语义推断。
   * 聊天回合没有 `currentTaskId`，若不看这条消息，facts 注入在聊天里就永远为空 ——
   * 而人恰恰会在聊天里问"那张卡现在什么状态"。
   */
  getLastUserMessageText(): string | undefined {
    const sid = this.currentSessionId;
    if (!sid) return undefined;
    const messages = this.memory.getSession(sid)?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role === 'user' && typeof m.content === 'string') return m.content;
    }
    return undefined;
  }

  private getCurrentRequirementId(): string | undefined {
    return taskAsyncContext.getStore()?.requirementId;
  }

  /**
   * T3：查询该 task 是否已有**仍活跃**的执行会话（消费侧单飞判定）。
   * 陈旧登记（超 TTL）视为失效并顺带清除。
   */
  private getInFlightTaskExecution(
    taskId: string,
  ): { sessionId: string; round: number; startedAt: number } | undefined {
    const rec = this.taskExecutionsInFlight.get(taskId);
    if (!rec) return undefined;
    if (Date.now() - rec.startedAt >= Agent.TASK_EXECUTION_INFLIGHT_TTL_MS) {
      this.taskExecutionsInFlight.delete(taskId);
      return undefined;
    }
    return rec;
  }

  /**
   * Externally remove a task from the activeTasks set.
   * Used when a task reaches a terminal state outside of the executeTask finally block
   * (e.g. reviewer completes the task while the execution is already winding down).
   */
  removeActiveTask(taskId: string): void {
    this.activeTasks.delete(taskId);
    this.activeTaskGen.delete(taskId);
    for (const key of this.pendingInjections.keys()) {
      if (key.startsWith(`task_${taskId}_`)) this.pendingInjections.delete(key);
    }
  }

  /**
   * 获取运行中的任务
   */
  /**
   * T3：标记「非本会话分配/重复派发」的 task 执行指令为非可执行（non-actionable）。
   * 供测试与诊断使用；生产路径在 `task_status_update` case 内直接 drop。
   */
  isTaskExecutionInFlight(taskId: string): boolean {
    return !!this.getInFlightTaskExecution(taskId);
  }

  getRunningTasks() {
    if (!this.stateManager) {
      return Array.from(this.activeTasks).map(taskId => ({
        id: taskId,
        type: 'task' as const,
        priority: TaskPriority.MEDIUM,
        status: TaskStatus.RUNNING,
        progress: 0,
        currentStep: undefined,
        startedAt: new Date(),
        completedAt: undefined,
        error: undefined,
        result: undefined,
      }));
    }
    return this.stateManager.getRunningTaskInfo();
  }

  /**
   * 取消任务
   */
  cancelTask(taskId: string): boolean {
    if (!this.taskExecutor) {
      return false;
    }
    return this.taskExecutor.cancelTask(taskId);
  }

  /**
   * Cancel the currently focused work (user-initiated Cancel button / stop).
   *
   * 并发模式下支持**确定性定向取消**：外部 HTTP 线程与 backstop 定时器回调
   * 都没有 ALS 上下文，`workspace()` 会回退到 rootWorkspace、
   * `getCurrentFocus()` 返回 worker 1 的 focus —— 靠 ALS 推断必然取消错 worker。
   * 因此这里完全按 target 定位持有该 item / session 的 worker（或直接采用调用方
   * 给出的权威 workerId），把取消直接写进该 worker 的独立 workspace，
   * 不读也不依赖任何 ALS 状态。
   *
   * @returns 实际命中的 workerId（并发 + 定向命中）；undefined 表示走的是
   *          串行/无 target 的兼容路径。同值记入 `lastCancelledWorkerId` 供
   *          测试与诊断断言。
   */
  cancelActiveStream(target?: { itemId?: string; sessionId?: string; workerId?: number }): number | undefined {
    const resolved = this.resolveCancelTarget(target);

    if (resolved.kind === 'worker') {
      this.cancelActiveStreamCore(resolved.workerId);
      this.lastCancelledWorkerId = resolved.workerId;
      return resolved.workerId;
    }

    if (resolved.kind === 'none') {
      // 限定性请求解析不到在途流 = 没有东西需要取消。绝不能回落到
      // 「取消根/ALS 上下文的那条流」——那会把「停掉 B」变成「停掉正在跑的 A」。
      log.warn('cancelActiveStream: scoped target matched no active stream — ignoring', {
        agentId: this.id,
        itemId: target?.itemId,
        sessionId: target?.sessionId,
        workerId: target?.workerId,
        workerCount: this.attentionController.getWorkerCount(),
      });
      this.lastCancelledWorkerId = undefined;
      return undefined;
    }

    // 兼容路径：**无 target** 的 legacy 调用（ALS / 根上下文）。
    this.cancelActiveStreamCore();
    this.lastCancelledWorkerId = undefined;
    return undefined;
  }

  /**
   * 三态解析，语义严格区分：
   *
   * - `worker`  命中持有该目标的 worker → 只取消它的流；
   * - `root`    **无 target** 的 legacy 调用 → 保持旧行为（ALS / 根上下文）；
   * - `none`    **显式给了 target 却解析不到任何在途流** → 调用方必须 no-op。
   *
   * 区分 `none` 与 `root` 正是这个 bug 的根因：旧实现把两者并成同一条兼容
   * 路径，于是「按 sessionId 取消」在目标不存在时静默升级成「取消当前在跑的
   * 那条流」—— 限定范围的请求降级为不限定范围的破坏性动作。
   */
  private resolveCancelTarget(target?: { itemId?: string; sessionId?: string; workerId?: number }):
    { kind: 'worker'; workerId: number } | { kind: 'root' } | { kind: 'none' } {
    if (!target) return { kind: 'root' };

    // 调用方给出的权威 workerId：只有它确实有 workspace 才认领。
    if (target.workerId !== undefined) {
      return this.workerWorkspaces.has(target.workerId)
        ? { kind: 'worker', workerId: target.workerId }
        : { kind: 'none' };
    }

    if (this.attentionController.getWorkerCount() > 1) {
      const workerId = this.resolveCancelTargetWorker(target);
      return workerId !== undefined ? { kind: 'worker', workerId } : { kind: 'none' };
    }

    // 串行模式：唯一在途流位于根 workspace。只有 target 确实匹配当前 focus 才认领；
    // 否则同样 no-op —— 旧实现无条件落到兼容路径，于是取消了错的会话。
    const focus = this.attentionController.getCurrentFocus();
    if (!focus) return { kind: 'none' };
    if (target.itemId !== undefined && focus.id === target.itemId) return { kind: 'root' };
    if (target.sessionId !== undefined && this.focusMatchesSession(focus, target.sessionId)) return { kind: 'root' };
    return { kind: 'none' };
  }

  /**
   * focus 上表达「属于哪个 DB 会话」的全部既有约定。
   * 与 `AttentionController.findWorkerBySessionId` 必须同一套匹配规则，
   * 否则串行/并发模式会对同一个 target 给出互相矛盾的答案。
   */
  private focusMatchesSession(focus: MailboxItem, sessionId: string): boolean {
    return focus.metadata?.sessionId === sessionId
      || focus.metadata?.dbSessionId === sessionId
      || focus.payload?.extra?.sessionId === sessionId;
  }

  /** 最近一次定向取消实际命中的 workerId（未定向命中时为 undefined）。 */
  private lastCancelledWorkerId?: number;

  /** 诊断/测试：最近一次 cancelActiveStream 命中的 workerId。 */
  getLastCancelledWorkerId(): number | undefined {
    return this.lastCancelledWorkerId;
  }

  /**
   * True when the turn identified by `itemId` (the mailbox item it was enqueued
   * as) is parked waiting for a human answer (request_user_input / tool approval).
   *
   * The single reader of "waiting for a human is not silence": the SSE
   * disconnect force-stop consults it so closing the tab does not kill a turn
   * that is waiting for the boss. `itemId` absent → conservatively true when any
   * worker of this agent is waiting.
   */
  isTurnAwaitingHuman(itemId?: string | null): boolean {
    return this.attentionController.isAwaitingHumanByItem(itemId);
  }

  /**
   * 解析定向取消目标所属的 workerId。
   * 并发模式下按 workerId（权威）→ itemId → sessionId 依次尝试；
   * 串行模式统一返回 undefined（走 ALS/rootWorkspace 兼容路径）。
   */
  private resolveCancelTargetWorker(target?: { itemId?: string; sessionId?: string; workerId?: number }): number | undefined {
    if (!target) return undefined;
    if (this.attentionController.getWorkerCount() <= 1) return undefined;
    if (target.workerId !== undefined && this.workerWorkspaces.has(target.workerId)) {
      return target.workerId;
    }
    if (target.itemId) {
      const byItem = this.attentionController.findWorkerByItemId(target.itemId);
      if (byItem !== undefined) return byItem;
    }
    if (target.sessionId) {
      const bySession = this.attentionController.findWorkerBySessionId(target.sessionId);
      if (bySession !== undefined) return bySession;
    }
    return undefined;
  }

  private cancelActiveStreamCore(workerId?: number): void {
    // ── 定向路径（并发模式，优先）：直接写目标 worker 的独立 workspace。
    //    不读也不依赖任何 ALS 上下文 —— 无 ALS 调用点也能精确命中。
    if (workerId !== undefined) {
      const ws = this.workerWorkspaces.get(workerId);
      if (ws) {
        // Durable token so a stop that arrives before handleMessageStream links
        // the SSE cancelToken is not lost.
        if (!ws.activeStreamToken) ws.activeStreamToken = { cancelled: false };
        cancelExecutionToken(ws.activeStreamToken, 'user_stop', { userStopped: true });
        // Only the *current* focus of the target worker — never poison queued
        // human_chat waiting next (nor the sibling workers).
        this.markCancelTokenStopped(ws.activeStreamToken, this.attentionController.getWorkerFocus(workerId));
        // Make non-stream paths (heartbeat / handleMessage) observe cancel at yield.
        // 定向置位：只碰目标 worker 的 userCancelCurrent，不靠 ALS 推断。
        this.attentionController.requestUserCancelForWorker(workerId);
        log.info('Active processing cancelled by user (directed)', { agentId: this.id, workerId });
        return;
      }
    }

    // ── 兼容路径：当前 ALS 上下文（串行模式 / 无 target 的旧行为）。
    // Durable token so a stop that arrives before handleMessageStream links
    // the SSE cancelToken is not lost.
    if (!this.activeStreamToken) this.activeStreamToken = { cancelled: false };
    cancelExecutionToken(this.activeStreamToken, 'user_stop', { userStopped: true });
    // Only the *current* focus — never poison queued human_chat waiting next.
    this.markCurrentFocusCancelTokenStopped();
    // Make non-stream paths (heartbeat / handleMessage) observe cancel at yield.
    this.attentionController.requestUserCancelCurrent();
    log.info('Active processing cancelled by user', { agentId: this.id });
  }

  /** Mark only the focused item's stream cancel token (not the whole queue). */
  private markCurrentFocusCancelTokenStopped(): void {
    this.markCancelTokenStopped(this.activeStreamToken, this.attentionController.getCurrentFocus());
  }

  /**
   * 只标记「指定 token + 指定 focus item 的 cancelToken」——不污染队列里的
   * 其他 item，也不跨 worker 泄漏。
   */
  private markCancelTokenStopped(token: unknown, focus: MailboxItem | undefined): void {
    const mark = (ct: unknown) => {
      if (!ct || typeof ct !== 'object') return;
      cancelExecutionToken(ct as { cancelled?: boolean; userStopped?: boolean }, 'user_stop', { userStopped: true });
    };
    mark(token);
    const focusExtra = focus?.payload?.extra as { cancelToken?: unknown } | undefined;
    mark(focusExtra?.cancelToken);
  }

  /**
   * Clear cancel flags after a mailbox item finishes so the *next* item
   * (e.g. human_chat after a cancelled heartbeat) is not immediately dropped.
   */
  clearProcessingCancel(): void {
    this.attentionController.clearUserCancelCurrent();
    if (this.activeStreamToken?.userStopped || this.activeStreamToken?.cancelled) {
      this.activeStreamToken = { cancelled: false };
    }
  }

  /** True when the user asked to stop the current turn (Cancel / stop). */
  private isUserProcessingCancelled(): boolean {
    return !!(this.activeStreamToken?.userStopped);
  }

  /** Get a cancel token for the current stream */
  getStreamCancelToken(): { cancelled: boolean; userStopped?: boolean } {
    // Fresh token per stream turn. cancelActiveStream() mutates the in-flight
    // object; we must NOT reuse a previous turn's userStopped (that poisoned
    // the next human_chat after cancelling a heartbeat — see runtime logs).
    if (this.activeStreamToken && !this.activeStreamToken.cancelled && !this.activeStreamToken.userStopped) {
      return this.activeStreamToken;
    }
    this.activeStreamToken = { cancelled: false };
    return this.activeStreamToken;
  }

  /** Access the guardrail pipeline to add/remove guardrails */
  getGuardrails(): GuardrailPipeline {
    return this.guardrails;
  }

  /** Register a tool execution hook for before/after processing */
  addToolHook(hook: ToolHook): void {
    this.toolHooks.register(hook);
  }

  /** Access the tool hook registry */
  getToolHooks(): ToolHookRegistry {
    return this.toolHooks;
  }

  /**
   * 更新任务进度
   */
  updateTaskProgress(taskId: string, progress: number, currentStep?: string): boolean {
    if (!this.taskExecutor) {
      return false;
    }
    return this.taskExecutor.updateProgress(taskId, progress, currentStep);
  }

  /**
   * 更新令牌使用量
   */
  /**
   * Create an LLM-powered summarizer that uses the cheapest available model
   * to produce high-quality conversation summaries during context compaction.
   */
  private createLLMSummarizer(): LLMSummarizer {
    return async (messages: LLMMessage[], frame?: CompactionSummarizerFrame): Promise<string> => {
      const sid = frame?.sessionId ?? this.currentSessionId;
      // DSH's cache-reusing shape: replay the conversation's own system prompt,
      // tool definitions and selected messages, then append the instruction as
      // the FINAL user message. No separate summarizer persona is injected.
      const requestMessages: LLMMessage[] = [];
      if (frame?.systemPrompt) requestMessages.push({ role: 'system', content: frame.systemPrompt });
      requestMessages.push(...messages);
      if (frame?.summarySegment) requestMessages.push({ role: 'user', content: frame.summarySegment });
      requestMessages.push({ role: 'user', content: COMPACTION_INSTRUCTION });

      const provider = frame?.provider ?? this.getEffectiveProvider();
      const model = frame?.model ?? (this.getEffectiveModel() || undefined);
      const modelMax = model
        ? this.llmRouter.getModelMaxOutput?.(provider, model)
        : undefined;
      const summaryMaxTokens = Math.max(
        1024,
        Math.min(
          COMPACTION_SUMMARY_MAX_TOKENS,
          modelMax && modelMax > 0 ? modelMax : COMPACTION_SUMMARY_MAX_TOKENS,
        ),
      );
      const started = Date.now();
      const response = await this.llmRouter.chat({
        messages: requestMessages,
        tools: frame?.toolDefinitions?.length ? frame.toolDefinitions : undefined,
        systemCacheSegments: frame?.systemCacheSegments,
        maxTokens: summaryMaxTokens,
        metadata: { ...this.getLLMMetadata(sid), purpose: 'compaction' },
        ...(model ? { model } : {}),
      }, provider, { sessionId: sid });
      const used = (response.usage?.inputTokens ?? 0) + (response.usage?.outputTokens ?? 0);
      if (used > 0) this.updateTokensUsed(used);
      // The summary call is a real LLM call and belongs in the same activity
      // ledger as every other call. Before this it only bumped the in-memory
      // daily counter, so the session UI showed 127 steps / 20,174,422 tokens
      // although the provider had served 128 calls / 20,304,473 tokens. The
      // missing 130,051 tokens is the exact difference measured on
      // cs_874d4ffb064a4fc7 (llm-logs vs agent_activity_logs).
      this.emitLlmRequestAudit('compaction_summary', response, Date.now() - started, used);
      if (Date.now() - started > 30_000) {
        log.warn('Compaction summary call took unusually long', {
          agentId: this.id, sessionId: sid, durationMs: Date.now() - started,
        });
      }
      return (response.content ?? '').trim();
    };
  }

  /**
   * Manus-inspired: offload large tool results to filesystem.
   * Keeps a compact reference in context, full data in a file the agent can re-read.
   * This prevents context bloat while preserving all information (restorable compression).
   */
  private extractTaskLabel(description: string, taskId: string): string {
    const lines = description.split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('#') || line.startsWith('**') || line.startsWith('[') || line.startsWith('//')) continue;
      if (line.length > 10 && line.length < 200 && !line.includes('Current time:') && !line.includes('Execution Context')) {
        return line.slice(0, 100);
      }
    }
    return `Task ${taskId}`;
  }

  /** Banner that starts every offload payload. Used to emit it AND to detect an
   *  already-offloaded result, so a capped output is never offloaded twice. */
  private static readonly OFFLOAD_BANNER_PREFIX = '[FULL output (';

  /**
   * Read the optional per-call output cap (`max_output_chars`).
   *
   * This is a cross-tool convention: any tool may advertise it, and the agent
   * honours it at the tool boundary (see `executeToolInternal`). It exists because
   * the alternative was worse — the agent had no way to *ask* for less output, so a
   * chatty command (a 46 k-char grep) was offloaded with a 2 k preview and cost a
   * second `file_read` round-trip to get at the part it actually wanted. An
   * explicit value may only lower the budget cap (see executeToolInternal).
   */
  private static readMaxOutputChars(args: Record<string, unknown> | undefined): number | undefined {
    const raw = args?.['max_output_chars'];
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }

  private static readonly BROWSER_INTERACTIVE_TOOLS = new Set([
    'take_snapshot', 'take_screenshot', 'evaluate_script',
    'list_console_messages', 'list_network_requests', 'get_network_request',
    'lighthouse_audit', 'performance_stop_trace', 'performance_analyze_insight',
  ]);

  private offloadLargeResult(
    toolName: string,
    result: string,
    maxOutputChars?: number,
    requestedOutputChars?: number,
  ): string {
    // Idempotence: a payload that is ALREADY an offload result must never be
    // offloaded again — that would nest file references and burn a write.
    if (result.startsWith(Agent.OFFLOAD_BANNER_PREFIX)) return result;

    // A caller-requested cap (see `readMaxOutputChars`) lowers the offload threshold
    // AND is the preview size, so the returned text is exactly what was asked for.
    const requestedCap = maxOutputChars && maxOutputChars > 0 ? Math.floor(maxOutputChars) : undefined;
    const originallyRequested = requestedOutputChars && requestedOutputChars > 0
      ? Math.floor(requestedOutputChars)
      : undefined;
    const OFFLOAD_THRESHOLD = requestedCap
      ? Math.min(TOOL_RESULT_OFFLOAD_CHARS, requestedCap)
      : TOOL_RESULT_OFFLOAD_CHARS;
    if (result.length <= OFFLOAD_THRESHOLD) return result;

    // file_read already has built-in auto-limiting — don't re-offload its output
    // to avoid the infinite loop where reading the offloaded file triggers another offload.
    if (toolName === 'file_read') return result;

    const baseName = toolName.includes('__') ? toolName.split('__').pop()! : toolName;
    const isBrowserTool = Agent.BROWSER_INTERACTIVE_TOOLS.has(baseName);
    const previewSize = requestedCap ?? (isBrowserTool ? 30_000 : 2_000);

    try {
      const offloadDir = join(this.dataDir, 'tool-outputs');
      mkdirSync(offloadDir, { recursive: true });
      const filename = `${toolName}_${++this.toolResultCounter}_${Date.now()}.txt`;
      const filepath = join(offloadDir, filename);
      writeFileSync(filepath, result);

      const preview = safeSlice(result, 0, previewSize);
      const lineCount = result.split('\n').length;
      const capNote = requestedCap
        ? (originallyRequested !== undefined && originallyRequested !== requestedCap
            ? ` — max_output_chars=${originallyRequested} was capped to ${requestedCap} by the tool-output budget`
            : ` — max_output_chars=${requestedCap} was requested`)
        : '';
      return [
        `${Agent.OFFLOAD_BANNER_PREFIX}${result.length} chars, ${lineCount} lines) saved to: ${filepath}]`,
        `[NOTE: The content below is only the first ${previewSize} chars${capNote}. The complete, untruncated result is in the file above.]`,
        `[To read the full content, use file_read with offset and limit parameters to read in chunks, e.g.: file_read(path="${filepath}", offset=1, limit=500)]`,
        ``,
        preview,
        ``,
        `[... remaining ${result.length - preview.length} chars in file ...]`,
      ].join('\n');
    } catch {
      const fallbackSize = isBrowserTool ? 30_000 : 8_000;
      return safeSlice(result, 0, fallbackSize) + `\n\n[... output truncated at ${fallbackSize} of ${result.length} total chars due to file-save failure ...]`;
    }
  }

  private _tokenCounter: SmartTokenCounter | null = null;

  /**
   * P1-9：每个 agent 拥有**独立**的 token 计数器实例。
   *
   * 以前所有 agent 共用 `getDefaultTokenCounter()` 这一个进程级单例：其
   * `activeModel` 与编码器槽会被并发 agent 互相覆盖（GPT agent 设置的 o200k
   * 编码器会污染随后 Claude/DeepSeek agent 的计数），而流式主路径又从不调用
   * `setActiveModel`，于是长上下文预算按错误模型计数。
   */
  private get tokenCounter(): SmartTokenCounter {
    if (!this._tokenCounter) {
      this._tokenCounter = createTokenCounter();
    }
    return this._tokenCounter;
  }

  /**
   * P1-9：把 token 计数器切到本次生效模型（流式 + 非流式路径都要先调）。
   * `ensureReady()` 预加载 tiktoken 编码器，避免首轮退化到启发式。
   */
  private async activateTokenCounterForModel(): Promise<void> {
    try {
      const model = this.getEffectiveModel()
        ?? this.llmRouter.getActiveModelName(this.getEffectiveProvider());
      if (!model) return;
      this.tokenCounter.setActiveModel(model);
      await this.tokenCounter.ensureReady();
    } catch (err) {
      log.debug('Failed to activate token counter for model', { error: String(err) });
    }
  }

  private estimateMessagesTokens(messages: LLMMessage[]): number {
    const counter = this.tokenCounter;
    if (!counter) return 0;
    let total = 0;
    for (const msg of messages) {
      const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      total += counter.countMessageTokens(text, msg.role);
    }
    return total;
  }

  private calibrateTokenCounter(actualInputTokens: number, sessionId: string | undefined): void {
    // O2: the reported count is the authoritative water-level input.
    //
    // It is recorded against the session the CALLER was working on, which is the
    // session that was packed. It used to read `this.currentSessionId` — a field
    // shared by every concurrent worker — so a response could be credited to a
    // session it never belonged to (observed: 574,880 reported against a 316,070
    // pack; 98,657 against 503,814), and the water level swung 10%..61%.
    // The parameter is REQUIRED so no call site can silently fall back to the
    // shared field again.
    // `sessionId` is the one carried by the pack itself (`prepared.sessionId`), so
    // the key written here is by construction the key that will be read back for
    // the same session. When the pack had no session there is nothing to
    // attribute: record nothing rather than guess from shared state.
    if (sessionId) {
      this.contextEngine.noteReportedInputTokens(sessionId, actualInputTokens);
    }
    this.lastEstimatedInputTokens = 0;
  }

  private checkDailyTokenBudget(): void {
    const dailyLimit = this.config.llmConfig?.maxTokensPerDay;
    if (dailyLimit && this.getTokensUsed() >= dailyLimit) {
      const msg = `Daily token budget exhausted (${this.getTokensUsed()} / ${dailyLimit})`;
      log.warn(msg, { agentId: this.id });
      this.stop(msg).catch(err => log.warn('Stop failed after token budget exhaustion', { error: String(err) }));
      throw new Error(`Agent ${this.id}: ${msg}`);
    }
  }

  private updateTokensUsed(tokens: number): void {
    this.state.tokensUsedToday += tokens;
    if (this.stateManager) {
      this.stateManager.updateTokensUsed(tokens);
    }
    this.notifyStateChange();
  }

  /**
   * 获取令牌使用量
   */
  private getTokensUsed(): number {
    if (this.stateManager) {
      return this.stateManager.getTokensUsed();
    }
    return this.state.tokensUsedToday;
  }

  /**
   * 获取令牌使用量（公开方法）
   */
  getTokensUsedToday(): number {
    return this.getTokensUsed();
  }

  /**
   * Reset daily token counter (called at midnight by scheduler).
   */
  resetDailyTokens(): void {
    this.state.tokensUsedToday = 0;
    if (this.stateManager) {
      this.stateManager.resetTokensUsed();
    }
    this.notifyStateChange();
  }


  get maxToolIterations(): number {
    return this._maxToolIterations;
  }

  set maxToolIterations(value: number) {
    this._maxToolIterations = value <= 0 ? Infinity : value;
  }

  setOrgContext(ctx: OrgContext): void {
    this.orgContext = ctx;
  }

  setTeamDataDir(dir: string): void {
    this.teamDataDir = dir;
  }

  private getTeamContextParams(): { teamAnnouncements?: string; teamNorms?: string; teamDataDir?: string; isTeamManager?: boolean } {
    if (!this.teamDataDir) return {};
    const annPath = join(this.teamDataDir, 'ANNOUNCEMENT.md');
    const normsPath = join(this.teamDataDir, 'NORMS.md');
    const ann = existsSync(annPath) ? readFileSync(annPath, 'utf-8').trim() : '';
    const norms = existsSync(normsPath) ? readFileSync(normsPath, 'utf-8').trim() : '';
    return {
      teamAnnouncements: ann || undefined,
      teamNorms: norms || undefined,
      teamDataDir: this.teamDataDir,
      isTeamManager: this.config.agentRole === 'manager',
    };
  }

  setIdentityContext(ctx: IdentityContext): void {
    this.identityContext = ctx;
  }

  getTeamName(): string | undefined {
    return this.identityContext?.team?.name;
  }

  addDynamicContextProvider(provider: () => string, key?: string): void {
    const providerKey = key ?? `provider_${this.dynamicContextProviders.size}`;
    this.dynamicContextProviders.set(providerKey, provider);
  }

  injectSkillInstructions(skillName: string, instructions: string): void {
    this.activatedSkills().set(skillName, instructions);
  }

  /**
   * Append platform-level guidance to a skill body at activation time.
   *
   * Done here rather than by editing the skill's SKILL.md on purpose: the skill package stays the
   * canonical SOP for every install, while the mode the user picked in Settings → Browser
   * Automation is applied per-agent at load time.
   */
  private augmentSkillInstructions(skillName: string, body: string): string {
    if (skillName !== 'chrome-devtools') return body;
    if (this.browserElementSelectionProvider?.() !== 'jev') return body;
    return (
      body +
      '\n\n---\n\n## ACTIVE MODE: Jev-assisted element selection\n\n' +
      'The user selected this mode in Settings → Browser Automation. For every step where you must\n' +
      'choose WHICH element to act on, run this loop instead of picking from the raw snapshot:\n\n' +
      '1. Enumerate candidates with `evaluate_script`: return a compact NUMBERED list of interactive\n' +
      '   elements, each tagged with a selector you can reuse (e.g. a generated `[data-jev-idx]`).\n' +
      "   Scope it to the relevant DOM container — never the whole page.\n" +
      '2. Call `decide` ONCE with the goal, the current stage, and that numbered list. Ask ONE\n' +
      '   question — "which element should I operate on next" — plus any independent yes/no you need.\n' +
      '3. Trust `confidence`: below 0.5 do NOT act — narrow the scope and re-ask, or stop and ask the\n' +
      '   user. A near-tie in the distribution means unresolved, not "close enough".\n' +
      '4. Act with the existing `click` / `fill` tool, using the selector you tagged in step 1.\n\n' +
      'Three rules that came out of measurement — they are NOT optional:\n' +
      '- Never ask "what action" and "which element" as two separate questions. The answers are\n' +
      '  computed independently and can contradict each other (measured: action="type" with\n' +
      '  target="none"). Ask only for the element and derive the action from its role in code.\n' +
      '- Always state the current stage / next subgoal in the `state`. Without it the model latches\n' +
      '  onto a word in the goal and picks an element with a matching NAME (measured: goal containing\n' +
      '  "登录" → it clicked the link called "登录", confidence 0.88, wrong page region).\n' +
      '- A `choice` question accepts at most 255 options. If the scope yields more, narrow it in code\n' +
      '  first — do not split the whole page across parallel questions (measured: 609 elements →\n' +
      '  HTTP 400 "Too many choices").\n\n' +
      'Note: `decide` returns probabilities, not text. It can never emit a selector or a click —\n' +
      'your code owns what is possible, and you must re-validate the element before acting.\n'
    );
  }

  hasSkillInstructions(skillName: string): boolean {
    return this.activatedSkills().has(skillName);
  }

  getActiveSkillNames(): string[] {
    const names = new Set(this.config.skills);
    for (const name of this.activatedSkills().keys()) {
      names.add(name);
    }
    return [...names];
  }

  deactivateSkill(skillName: string): void {
    this.activatedSkills().delete(skillName);
  }

  setAvailableSkillCatalog(catalog: Array<{ name: string; description: string; category: string }>): void {
    this.availableSkillCatalog = catalog;
  }

  getAvailableSkillCatalog(): Array<{ name: string; description: string; category: string }> {
    return this.availableSkillCatalog;
  }

  setSkillMcpActivator(
    cb: (
      skillName: string,
      mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>,
    ) => Promise<AgentToolHandler[]>,
  ): void {
    this.skillMcpActivator = cb;
  }

  setSkillSearcher(cb: (query: string) => Promise<Array<{ name: string; description: string; source: string; slug?: string; author?: string; githubRepo?: string; githubSkillPath?: string }>>): void {
    this.skillSearcher = cb;
  }

  setSkillInstaller(cb: (request: Record<string, unknown>) => Promise<{ installed: boolean; name: string; method: string }>): void {
    this.skillInstaller = cb;
  }

  setSkillImporter(cb: (request: { path: string; name?: string; targetDir?: string; force?: boolean; sourceUrl?: string }) => Promise<{ name: string; method: string; path: string }>): void {
    this.skillImporter = cb;
  }

  setUserApprovalRequester(cb: (opts: {
    agentId: string; agentName: string; title: string; description: string;
    options?: Array<{ id: string; label: string; description?: string }>;
    questions?: UserInputQuestion[];
    allowFreeform?: boolean; priority?: string; relatedTaskId?: string;
    /** Aborts when the human presses Stop (or the agent stops) while this ask is pending. */
    signal?: AbortSignal;
    /** Where this ask came from — lets an answer that outlives a restart be routed back to the same conversation. */
    sessionAnchor?: { dbSessionId?: string; memorySessionId?: string };
  }) => Promise<{ approved: boolean; comment?: string; selectedOption?: string; answers?: UserInputAnswer[] }>): void {
    this.userApprovalRequester = cb;
  }

  setUserNotifier(cb: (opts: { type: string; title: string; body: string; priority?: string; actionType?: string; actionTarget?: string; metadata?: Record<string, unknown> }) => void): void {
    this.userNotifier = cb;
  }

  /** Set the locale/timezone used to localize prompts for autonomous runs. */
  setRuntimeViewerContext(ctx: { locale?: string; timezone?: string } | undefined): void {
    this.runtimeViewerContext = ctx;
  }

  /**
   * Inject a concise activity summary into the main chat session.
   * This keeps the agent aware of what it has done across different processing
   * contexts (task execution, review, A2A, etc.) and surfaces the activity
   * in the frontend chat timeline.
   */
  /** Activity types that warrant a full session message injection */
  private static readonly SESSION_INJECT_TYPES = new Set([
    'notify_user', 'escalation', 'task_completed', 'task_failed',
  ]);

  injectActivityToMainSession(opts: {
    type: string;
    summary: string;
    outcome?: string;
    mailboxItemId?: string;
    taskId?: string;
    requirementId?: string;
  }): void {
    if (!this.currentSessionId) return;

    this.lastInjectedActivityType = opts.type;

    const text = opts.summary;
    this.recentActivityRing.push(`[${opts.type}] ${text}${opts.outcome ? ' → ' + opts.outcome : ''}`);
    if (this.recentActivityRing.length > Agent.ACTIVITY_RING_SIZE) {
      this.recentActivityRing.shift();
    }

    // Only inject user-facing activity types as session messages to keep sessions thin.
    // All other types (heartbeats, A2A, routine status) stay in recentActivityRing only.
    if (!Agent.SESSION_INJECT_TYPES.has(opts.type)) return;

    this.memory.appendMessage(this.currentSessionId, {
      role: 'assistant',
      content: text,
    });
    this.eventBus.emit('agent:activity-log', {
      agentId: this.id,
      sessionId: this.currentSessionId,
      message: text,
      metadata: {
        activityLog: true,
        activityType: opts.type,
        ...(opts.outcome ? { outcome: opts.outcome } : {}),
        ...(opts.mailboxItemId ? { mailboxItemId: opts.mailboxItemId } : {}),
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
        ...(opts.requirementId ? { requirementId: opts.requirementId } : {}),
      },
    });
  }

  /**
   * Get the last N activity summaries for triage context.
   */
  private recentActivitySummaries(count = 5): string[] {
    return this.recentActivityRing.slice(-count);
  }

  /** Activated skill bodies — injected as their own uncapped system section. */
  private getActivatedSkillContext(): string | undefined {
    const instructions = this.activatedSkills();
    if (instructions.size === 0) return undefined;
    const parts: string[] = ['\n## Activated Skills'];
    parts.push('Loaded via skill activation. Follow these instructions while the skill is active.');
    for (const [name, body] of instructions) {
      parts.push(`<skill name="${name}">\n${body}\n</skill>`);
    }
    return parts.join('\n');
  }

  /** Notebook + other dynamic providers (NOT skill bodies — those are uncapped). */
  private getDynamicContext(): string | undefined {
    const parts = [...this.dynamicContextProviders.values()].map(p => p()).filter(Boolean);

    // Expire before injecting: a stale situational entry is worse than a missing
    // one, because the model reads it as current fact. (Measured on 2026-09-16: an
    // 18-day-old triage decision and a 57-day-old CPP output were being re-sent
    // every turn.)
    // R13-T3: 条目来源 = 唯一查询函数。接了 facts 时，cap/evict/TTL 在
    // queryFocusEntries 内部执行（唯一执行点）—— 渲染层只做预算与截断，
    // 不再重算不变量。未接 facts（部署/单测）时，legacy Map 路径自带规范化。
    const focusBinding = this.focusBinding;
    let wmEntries: Array<{ key: string; text: string; updatedAt: number; managed: NotebookEntryManaged }>;
    if (focusBinding) {
      wmEntries = queryFocusEntries(focusBinding);
    } else {
      const normalization = this.enforceNotebookLimits();
      if (normalization.changed) this.scheduleNotebookPersist();
      wmEntries = [...this.workingMemory.entries()].map(([key, v]) => ({ key, ...v }));
    }

    if (wmEntries.length > 0) {
      const wmLines = ['## Notebook'];
      wmLines.push(`Your cognitive workspace (max ${NOTEBOOK_MAX_ENTRIES} entries, ${Agent.NOTEBOOK_PROMPT_MAX_ENTRIES} shown). Persists across sessions. Update via \`notebook_upsert\`. System entries are auto-managed and expire on their own. Choose keys wisely — the oldest entry is evicted when full.`);
      wmLines.push('');

      // Deterministic, most-recent-first order. Two properties matter here:
      //   1. staleness ranking — the entries that matter most are read first;
      //   2. byte stability — for the SAME logical state the block must serialize
      //      identically, otherwise every assembly dirties the volatile tail and
      //      re-bills those tokens (implicit prefix caching keys on exact bytes).
      // Map insertion order satisfied neither (evict + re-insert permutes the block).
      const ordered = [...wmEntries]
        .sort((a, b) => (b.updatedAt - a.updatedAt) || a.key.localeCompare(b.key))
        .slice(0, Agent.NOTEBOOK_PROMPT_MAX_ENTRIES);

      const header = `${wmLines.join('\n')}\n`;
      let budget = NOTEBOOK_PROMPT_MAX_CHARS - header.length;
      const dropped: string[] = [];
      const blocks: string[] = [];

      for (const entry of ordered) {
        const key = entry.key;
        const ageMs = Date.now() - entry.updatedAt;
        // Quantized age buckets to reduce prompt churn and improve cache hit rates.
        // Precise timestamps ("3s ago" vs "45s ago") change every call, preventing
        // any prefix caching of the dynamic tier on providers with implicit caching.
        const ageLabel = ageMs < 300_000 ? 'just now'
          : ageMs < 1_800_000 ? 'recent'
          : ageMs < 7_200_000 ? `~${Math.round(ageMs / 3_600_000)}h ago`
          : `${Math.round(ageMs / 3_600_000)}h ago`;
        const managedTag = entry.managed !== 'agent' ? ` [${entry.managed}]` : '';
        const head = `### ${key} (${ageLabel})${managedTag}`;
        const full = `${head}\n${entry.text}\n`;

        if (full.length <= budget) {
          blocks.push(full);
          budget -= full.length;
          continue;
        }
        // Forward progress: a single oversized entry must not buy zero inlining.
        // Truncate it to the remaining budget instead of dropping it whole — the
        // old behaviour let ONE 9 475-char entry (the retrieved-knowledge transcript)
        // consume the entire block and push every real note into the index line.
        const room = budget - head.length - 40;
        if (room > 120) {
          const slice = entry.text.slice(0, room);
          blocks.push(`${head}\n${slice}\n_[truncated — full text in NOTEBOOK.md]\n`);
          budget -= head.length + slice.length + 40;
        } else {
          dropped.push(key);
        }
      }

      if (dropped.length > 0) {
        // Sorted index so the line is stable across assemblies.
        const index = [...dropped].sort((a, b) => a.localeCompare(b)).join(', ');
        blocks.push(`_[notebook index — ${dropped.length} entr${dropped.length === 1 ? 'y' : 'ies'} not inlined: ${index}]_`);
      }

      parts.push(wmLines[0]! + '\n' + wmLines[1] + '\n\n' + blocks.join(''));
    }
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }

  /**
   * 审计 §8.1：确定性情境块（原 CPP 的 LLM 多阶段管道已移除）。
   *
   * 旧 CPP 在主调用前跑 0–3 次 LLM（appraise / reflect），带来额外时延与成本，
   * 且与上下文引擎自身「有界的相关记忆检索」重复。现改为**纯确定性**装配一小段
   * 情境块（近期活动 + 工作记忆键），始终注入；更深的跨域召回由 Agent 按场景提示
   * 主动调 `memory_search` / `kb_search` 承担。返回 undefined 表示无可注入内容。
   */
  private buildCognitiveContext(): string | undefined {
    const parts: string[] = [];
    const activity = this.recentActivityRing.slice(-3);
    if (activity.length > 0) {
      parts.push('Recent activity:', ...activity.map((a) => `- ${a}`));
    }
    const focusBinding = this.focusBinding;
    if (focusBinding) {
      const entries = queryFocusEntries(focusBinding);
      if (entries.length > 0) {
        const keys = entries.slice(0, 8).map(e => e.key).join(', ');
        parts.push(`Working memory: ${entries.length} entries (${keys})`);
      }
    } else if (this.workingMemory.size > 0) {
      const keys = [...this.workingMemory.keys()].slice(0, 8).join(', ');
      parts.push(`Working memory: ${this.workingMemory.size} entries (${keys})`);
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
  }

  private getMailboxContext(): {
    currentFocus?: { type: string; label: string; elapsedMs: number; taskId?: string };
    queueDepth: number;
    topQueued?: Array<{ type: string; priority: number; summary: string }>;
    recentDecisions?: Array<{ type: string; reasoning: string }>;
    mergedContent?: string;
  } | undefined {
    const mind = this.attentionController.getMindState();
    if (mind.attentionState === 'idle' && mind.mailboxDepth === 0 && mind.recentDecisions.length === 0) {
      return undefined;
    }

    const focus = this.attentionController.getCurrentFocus();
    return {
      currentFocus: focus ? {
        type: focus.sourceType,
        label: displayLabelOf(focus),
        elapsedMs: focus.startedAt
          ? Date.now() - new Date(focus.startedAt).getTime()
          : Date.now() - new Date(focus.queuedAt).getTime(),
        taskId: focus.payload.taskId,
      } : undefined,
      queueDepth: mind.mailboxDepth,
      topQueued: mind.queuedItems.map(i => ({
        type: i.sourceType,
        priority: i.priority,
        summary: i.summary,
      })),
      recentDecisions: mind.recentDecisions.slice(-5).map(d => ({
        type: d.decisionType,
        reasoning: d.reasoning,
      })),
    };
  }

  /**
   * 并发上下文（P2b）：仅并发模式（worker>1）且存在交接日志时生成。
   * 返回 undefined 时 context-engine 不注入并发段（串行模式与旧行为完全一致）。
   *
   * **在途 = 实时状态，不是历史。** `liveClaims` 来自 `AttentionController.getActiveClaims()`
   * （已拿锁 + 正在跑回合的 worker）；`handoffs` 只是历史（终态记录）。旧实现把历史里的
   * `declared` 当成「正在进行中」注入，于是同一个实体既「在进行中」又「已完成」，
   * 分身据此宣布「由另一个 worker 处理」并停手 —— 2026-11-17 真机事故。
   */
  private getConcurrentContext(): {
    enabled: boolean;
    workerId: number;
    workerCount: number;
    liveClaims: Array<{ workerId: number; entityKeys: string[]; itemType: string; startedAt: number }>;
    handoffs: Array<{ workerId: number; kind: 'declared' | 'done' | 'conflict'; entityKey?: string; summary: string }>;
    notebook?: Array<{ key: string; text: string; updatedAt: number; managed?: string }>;
  } | undefined {
    const log = this.handoffLog;
    const workerCount = this.attentionController.getWorkerCount();
    if (!log || workerCount <= 1) return undefined;
    const workerId = this.workspace().workerId;
    const ctx: {
      enabled: boolean;
      workerId: number;
      workerCount: number;
      liveClaims: Array<{ workerId: number; entityKeys: string[]; itemType: string; startedAt: number }>;
      handoffs: Array<{ workerId: number; kind: 'declared' | 'done' | 'conflict'; entityKey?: string; summary: string }>;
      notebook?: Array<{ key: string; text: string; updatedAt: number; managed?: string }>;
    } = {
      enabled: true,
      workerId,
      workerCount,
      // 权威在途信号：实时状态。排除自己 —— 本会话就是我在跑。
      // 不携带条目正文：占用是结构事实（实体 + 类型），正文只会把别人的会话内容
      // 泄进本会话 prompt（并污染任何按内容做的分类）。
      liveClaims: this.attentionController.getActiveClaims()
        .filter(c => c.workerId !== workerId)
        .map(c => ({ workerId: c.workerId, entityKeys: c.entityKeys, itemType: c.itemType, startedAt: c.startedAt })),
      // 历史只保留终态记录：`declared` 是「我过去开始做过」，注入它就是在制造假占用。
      handoffs: log.recent(12)
        .filter(h => h.kind === 'done' || h.kind === 'conflict')
        .map(h => ({ workerId: h.workerId, kind: h.kind, entityKey: h.entityKey, summary: h.summary })),
    };
    // P1-2：分身共享工作记忆 —— notebook 是 agent 级共享的（每个分身写的是同一
    // 个 NOTEBOOK.md），但上下文默认不注入，分身之间互不知晓。并发模式下把快照
    // 一起带上，让每个 worker 感知其他分身的 working-memory 状态。
    const nb = this.getWorkingMemorySnapshot();
    if (nb.length > 0) ctx.notebook = nb;
    return ctx;
  }

  setAuditCallback(
    cb: (event: {
      type: string;
      action: string;
      tokensUsed?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      cost?: number;
      cuCost?: number;
      provider?: string;
      durationMs?: number;
      success: boolean;
      detail?: string;
    }) => void
  ): void {
    this.auditCallback = cb;
  }

  getMetrics(period: '1h' | '24h' | '7d' = '24h'): AgentMetricsSnapshot {
    return this.metricsCollector.getMetrics(period);
  }

  getUsageStats() {
    return this.metricsCollector.getUsageStats();
  }

  private emitLlmRequestAudit(
    action: string,
    response: LLMResponse,
    durationMs: number,
    tokensUsed?: number,
  ): void {
    let provider = this.getEffectiveProvider();
    let routeLabel: string | undefined;
    try { routeLabel = this.getTurnRouteLabel(); } catch { /* optional display metadata */ }
    // Default-routing agents have no configured provider (getEffectiveProvider
    // returns undefined), but the resolved routeLabel is still available. A
    // missing provider makes the session cache-hit denominator lose its
    // provider shape (Anthropic needs input+cacheRead+cacheWrite). Recover the
    // resolved provider for the audit row as well.
    if (!provider && routeLabel) {
      const slash = routeLabel.indexOf('/');
      if (slash > 0) provider = routeLabel.slice(0, slash);
    }
    // A missing provider usage report is normalised to 0 by the adapters. Do
    // not persist that as a measurement: a 0 prompt token reading makes the UI
    // say "context used 0%" and the cache window treat a non-measurement as a
    // 0%-hit sample. Omitting the fields is the honest signal; the UI's
    // nullable types render "unknown" instead.
    const reportedInput = response.usage.inputTokens;
    const hasReportedUsage = (Number.isFinite(reportedInput) && reportedInput > 0)
      || (response.usage.cacheReadTokens ?? 0) > 0
      || (response.usage.cacheWriteTokens ?? 0) > 0
      || (response.usage.outputTokens ?? 0) > 0;
    this.emitAudit({
      type: 'llm_request',
      action,
      // Per-session window needs this (see emitAudit's note). Without it the
      // windowed cache-hit metric is always null.
      sessionId: this.currentSessionId,
      tokensUsed: hasReportedUsage ? (tokensUsed ?? reportedInput + response.usage.outputTokens) : undefined,
      inputTokens: hasReportedUsage ? reportedInput : undefined,
      outputTokens: hasReportedUsage ? response.usage.outputTokens : undefined,
      cacheReadTokens: hasReportedUsage ? response.usage.cacheReadTokens : undefined,
      cacheWriteTokens: hasReportedUsage ? response.usage.cacheWriteTokens : undefined,
      cost: 0,
      cuCost: provider === 'markus' ? response.cuCost : undefined,
      provider,
      routeLabel,
      durationMs,
      timeToFirstTokenMs: hasReportedUsage ? response.usage.timeToFirstTokenMs : undefined,
      generationDurationMs: hasReportedUsage ? response.usage.generationDurationMs : undefined,
      success: true,
    });
  }

  private emitAudit(event: {
    type: string;
    action: string;
    /**
     * Session this event belongs to. REQUIRED for per-session metrics: the
     * collector's sliding window (`cacheHitRateWindow`) only records a sample
     * when `event.sessionId` is present, so omitting it silently made that
     * metric STRUCTURALLY null — `getUsageStats().cacheHitRateWindow` could
     * never be anything but `null` in production, and every consumer that
     * preferred it (e.g. the compaction-timing signal) fell back to silence.
     */
    sessionId?: string;
    tokensUsed?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cost?: number;
    cuCost?: number;
    provider?: string;
    /** Resolved provider/model label used for this call (display metadata). */
    routeLabel?: string;
    durationMs?: number;
    timeToFirstTokenMs?: number;
    generationDurationMs?: number;
    success: boolean;
    detail?: string;
  }): void {
    this.metricsCollector.recordAudit(event);
    this.auditCallback?.(event);

    const actId = this.workspaceActivity?.id;
    if (actId && event.type !== 'tool_call') {
      const logType: AgentActivityLogEntry['type'] =
        event.type === 'llm_request' ? 'llm_request' :
        event.type === 'error' ? 'error' : 'status';
      const parts: string[] = [event.action];
      if (event.durationMs) parts.push(`${(event.durationMs / 1000).toFixed(1)}s`);
      if (event.tokensUsed) parts.push(`${event.tokensUsed} tokens`);
      // Cache visibility, folded into the line that already exists so it costs
      // no extra log volume. Without it there is no way to tell a cache MISS
      // from a cold start — and "we cannot measure it" is how a broken cache
      // stays invisible behind a plausible-looking bill.
      const cacheHit = event.type === 'llm_request'
        ? computeCacheHitRate({
            provider: event.provider,
            promptTokens: event.inputTokens ?? 0,
            cacheReadTokens: event.cacheReadTokens,
            cacheWriteTokens: event.cacheWriteTokens,
          })
        : null;
      if (cacheHit !== null) parts.push(`cache ${Math.round(cacheHit * 100)}%`);
      if (!event.success) parts.push('FAILED');
      this.emitActivityLog(actId, logType, parts.join(' · '), {
        tokensUsed: event.tokensUsed,
        durationMs: event.durationMs,
        action: event.action,
        success: event.success,
        // Persisted for SQL: SELECT json_extract(metadata,'$.cacheHitRate') …
        ...(event.type === 'llm_request'
          ? {
              promptTokens: event.inputTokens,
              // Output length is what decides how much of the window must be
              // RESERVED for the reply. The reserve is currently the model's
              // catalog ceiling (393k) while the wire value is 32k or omitted,
              // so we overstate usage by ~1.6x and give away ~360k of usable
              // input. Recording the real output length is step 0 of fixing
              // that: the reserve must be sized from P99, not from the ceiling.
              outputTokens: event.outputTokens,
              cacheReadTokens: event.cacheReadTokens ?? 0,
              cacheWriteTokens: event.cacheWriteTokens ?? 0,
              cacheHitRate: cacheHit,
              provider: event.provider,
              ...(event.routeLabel ? { routeLabel: event.routeLabel } : {}),
              // Context-window water level, same numbers the harness uses for
              // its [CONTEXT x% used] hint: prompt tokens ÷ (window − reserve).
              ...(this.lastPrepareContextWindow
                ? {
                    contextWindow: this.lastPrepareContextWindow,
                    ...(this.lastPrepareOutputReserve !== undefined &&
                    this.lastPrepareContextWindow - this.lastPrepareOutputReserve > 0 &&
                    typeof event.inputTokens === 'number'
                      ? {
                          contextUsedPct:
                            Math.round(
                              (event.inputTokens /
                                (this.lastPrepareContextWindow - this.lastPrepareOutputReserve)) *
                                1000,
                            ) / 10,
                        }
                      : {}),
                  }
                : {}),
              ...(typeof event.timeToFirstTokenMs === 'number'
                ? { timeToFirstTokenMs: event.timeToFirstTokenMs }
                : {}),
              ...(typeof event.generationDurationMs === 'number'
                ? { generationDurationMs: event.generationDurationMs }
                : {}),
            }
          : {}),
      });
    }
  }

  setApprovalCallback(cb: ApprovalCallback): void {
    this.approvalCallback = cb;
    this.rebuildShellToolWithApproval();
  }

  private rebuildShellToolWithApproval(): void {
    const wp = this.pathPolicy?.primaryWorkspace;
    const newShell = createBuiltinTools({
      agentId: this.id,
      agentMeta: this.shellAgentMeta,
      workspacePath: wp,
      pathPolicy: this.pathPolicy,
      onCommandApproval: this.getCommandApprovalCallback(),
    }).find(t => t.name === 'shell_execute');
    if (newShell) this.tools.set('shell_execute', newShell);
  }

  private getCommandApprovalCallback(): ((command: string, reason: string) => Promise<{ approved: boolean; comment?: string }>) | undefined {
    if (!this.approvalCallback) return undefined;
    return async (command: string, reason: string) => this.approvalCallback!({
      agentId: this.id,
      agentName: this.config.name,
      toolName: 'shell_execute',
      toolArgs: { command },
      reason,
      taskId: this.getCurrentTaskId(),
      sessionId: this.currentSessionId,
      chatSessionId: this.getDbSessionId() ?? undefined,
    });
  }

  setEscalationCallback(cb: (agentId: string, reason: string) => void): void {
    this.escalationCallback = cb;
  }

  setStateChangeCallback(
    cb: (
      agentId: string,
      state: { status: string; tokensUsedToday: number; activeTaskIds: string[]; lastError?: string; lastErrorAt?: string; currentActivity?: AgentActivity; lastHeartbeat?: string }
    ) => void
  ): void {
    this.stateChangeCallback = cb;
  }

  private notifyStateChange(): void {
    if (this.stateChangeCallback) {
      this.stateChangeCallback(this.id, {
        status: this.state.status,
        tokensUsedToday: this.getTokensUsed(),
        activeTaskIds: [...this.activeTasks],
        lastError: this.state.lastError,
        lastErrorAt: this.state.lastErrorAt,
        currentActivity: this.getCurrentActivity(),
        lastHeartbeat: this.state.lastHeartbeat,
      });
    }
  }

  setActivityCallbacks(cbs: {
    onStart?: (activity: AgentActivity & { agentId: string }) => void;
    onLog?: (data: { activityId: string; agentId: string; seq: number; type: string; content: string; metadata?: Record<string, unknown>; workUnitRef?: string | null }) => void;
    onEnd?: (activityId: string, summary: { endedAt: string; totalTokens: number; totalTools: number; success: boolean; summary?: string; keywords?: string }) => void;
  }): void {
    this.onActivityStartCb = cbs.onStart;
    this.onActivityLogCb = cbs.onLog;
    this.onActivityEndCb = cbs.onEnd;
  }

  /**
   * 【P3】注入「回合回复持久化」回调。当 worker 处理一个**重启后从 DB 恢复**的排队项
   * （发起方的 responsePromise 随 JSON 序列化丢失）时，正常负责回写 DB 会话（cs_*）的
   * SSEHandler / api-server 请求线程已死 —— 由处理该消息的 worker 兜底把回复写回 DB，
   * 否则前端刷新也拉不到回复。org-manager 在装配时注入（指向走 chatSessionRepo 的落库）。
   */
  setAssistantReplyPersister(
    cb: ((args: { sessionId: string; agentId: string; reply: string; tokensUsed: number }) => Promise<void>) | null,
  ): void {
    this.assistantReplyPersister = cb ?? undefined;
  }

  /**
   * 【P3】重启恢复的排队项：若非流式路径拿到回复后，发起方 promise 已死且可定位 DB 会话
   * （extra.sessionId / metadata.dbSessionId，二者均随 JSON 保留）→ worker 兜底落库。
   * 判据见 `shouldPersistRecoveredReply`（core/recovered-reply-persist.ts）：
   * - responsePromise.resolve 仍是函数 → 发起方活着（SSEHandler / api-server 请求线程），
   *   由它 persistAssistantMessage，worker 绝不重复写（避免双写）；
   * - 无任何 DB 会话身份 → 无法定位目标会话，宁可缺失也不落错（不写）。
   */
  async persistRecoveredReplyIfNeeded(
    reply: string,
    extra: Record<string, unknown>,
    metadata: { dbSessionId?: unknown } | undefined,
    runtime: { responsePromise?: { resolve?: unknown } } | undefined,
  ): Promise<void> {
    if (!reply || typeof reply !== 'string' || !reply.trim()) return;
    if (!this.assistantReplyPersister) return;
    const decision = shouldPersistRecoveredReply({
      resolveIsFunction: typeof runtime?.responsePromise?.resolve === 'function',
      sessionId: extra.sessionId,
      dbSessionId: metadata?.dbSessionId,
    });
    if (!decision.shouldPersist || !decision.sessionId) return;
    try {
      await this.assistantReplyPersister!({
        sessionId: decision.sessionId,
        agentId: this.id,
        reply,
        tokensUsed: this.getTokensUsed(),
      });
      log.info('P3: worker persisted recovered reply to DB session', {
        agentId: this.id,
        sessionId: decision.sessionId,
        replyLength: reply.length,
      });
    } catch (err) {
      log.warn('P3: failed to persist recovered reply', {
        agentId: this.id,
        sessionId: decision.sessionId,
        error: String(err),
      });
    }
  }

  setBrowserCloseTabsHelper(fn: (sessionId: string) => string | null): void {
    this.browserCloseTabsHelper = fn;
  }

  /**
   * Injected by AgentManager. Read through a callback rather than a copied value so that flipping
   * the setting in Settings → Browser Automation takes effect for already-running agents.
   */
  setBrowserElementSelectionProvider(fn: () => 'direct' | 'jev'): void {
    this.browserElementSelectionProvider = fn;
  }

  /**
   * At session end: inject a one-time [SYSTEM] reminder if the session used
   * the browser and still has owned tabs, then run a lightweight LLM turn so
   * the agent can call close_page.
   */
  private async finalizeBrowserSession(sessionId: string): Promise<void> {
    if (!this.browserCloseTabsHelper) return;
    const reminder = this.browserCloseTabsHelper(sessionId);
    if (!reminder) return;

    try {
      this.memory.appendMessage(sessionId, { role: 'user', content: reminder });
      log.debug('Injected browser close-tabs reminder', { agentId: this.id, sessionId });

      const allTools = this.buildToolDefinitions({});
      const browserTools = allTools.filter(t =>
        t.name.startsWith('chrome-devtools__') &&
        (t.name.endsWith('__close_page') || t.name.endsWith('__list_pages') || t.name.endsWith('__select_page')),
      );
      if (browserTools.length === 0) return;

      const { text: systemPrompt, segments: systemCacheSegments, volatile: volatileState } = await this.contextEngine.buildSystemPrompt({
        agentId: this.id,
        agentName: this.config.name,
        role: this.role,
        orgContext: this.orgContext,
        contextMdPath: this.contextMdPath,
        handbookPath: this.handbookPath,
        memory: this.memory,
        scenario: 'chat',
        viewerContext: this.runtimeViewerContext,
        ...this.getTeamContextParams(),
      });

      const useCompaction = this.llmRouter.isCompactionSupported(this.getEffectiveProvider());
      const prepareFollowUpMessages = () =>
        this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: this.requestHistory(sessionId),
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(this.requestHistory(sessionId)),
          toolDefinitions: browserTools,
          systemCacheSegments,
          volatileState,
        });

      let iterations = 0;
      let preparedFollowUp = await prepareFollowUpMessages();
      let response = await this.withLlmRetry(
        () => this.llmChat({
          messages: preparedFollowUp.messages,
          tools: browserTools,
          metadata: this.getLLMMetadata(sessionId),
          compaction: useCompaction,
          systemCacheSegments,
          ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
        }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
        'Browser close-tabs follow-up',
      );

      while (
        response.finishReason === 'tool_use' &&
        response.toolCalls?.length &&
        ++iterations <= Agent.BROWSER_CLOSE_FOLLOWUP_MAX_ITER
      ) {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
          reasoningContent: response.reasoningContent,
        });

        for (const tc of response.toolCalls) {
          try {
            let result = await this.executeTool(tc, undefined, sessionId);
            result = this.offloadLargeResult(tc.name, result);
            this.memory.appendMessage(sessionId, { role: 'tool', content: result, toolCallId: tc.id });
          } catch (toolErr) {
            this.memory.appendMessage(sessionId, {
              role: 'tool',
              content: `Error: ${String(toolErr)}`,
              toolCallId: tc.id,
            });
          }
        }

        preparedFollowUp = await prepareFollowUpMessages();
        response = await this.withLlmRetry(
          () => this.llmChat({
            messages: preparedFollowUp.messages,
            tools: browserTools,
            metadata: this.getLLMMetadata(sessionId),
            compaction: useCompaction,
            systemCacheSegments,
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
          'Browser close-tabs follow-up continuation',
        );
      }

      if (response.toolCalls?.length) {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
          reasoningContent: response.reasoningContent,
        });
      } else if (response.content?.trim()) {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: sanitizeLLMReply(response.content),
          reasoningContent: response.reasoningContent,
        });
      }
    } catch (err) {
      log.warn('Browser close-tabs follow-up failed', { agentId: this.id, sessionId, error: String(err) });
    }
  }

  // ─── Activity Tracking ───────────────────────────────────────────────────────

  /**
   * 当前 worker 的活跃活动（串行模式 = rootWorkspace.currentActivity，完全兼容旧行为）。
   * 不要在 worker 上下文外调用（如 HTTP handler 线程）——那是聚合视图的职责。
   */
  private get workspaceActivity(): AgentActivity | undefined {
    return this.workspace().currentActivity;
  }

  private set workspaceActivity(v: AgentActivity | undefined) {
    this.workspace().currentActivity = v;
  }

  /**
   * 聚合视图：所有并发 worker 的活跃活动（按 startedAt 升序）。
   * 串行/无并发上下文时退化为 rootWorkspace 单元素数组。
   * rootWorkspace 始终纳入——无 ALS 上下文的外部调用（HTTP handler / watchdog）
   * 写入的活动落在 rootWorkspace，必须能被读到，否则并发模式下外部发起的
   * 活动会"消失"在聚合视图外。
   */
  private liveActivities(): AgentActivity[] {
    const acts: AgentActivity[] = [];
    if (this.rootWorkspace.currentActivity) acts.push(this.rootWorkspace.currentActivity);
    if (this.attentionController.getWorkerCount() > 1) {
      for (const ws of this.workerWorkspaces.values()) {
        if (ws.currentActivity && ws !== this.rootWorkspace) acts.push(ws.currentActivity);
      }
    }
    return acts.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  }

  private startActivity(type: AgentActivity['type'], label: string, extra?: Partial<AgentActivity>): string {
    const id = `act-${this.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const mailboxItemId = extra?.mailboxItemId ?? this.processingMailboxItemId;
    const activity: AgentActivity = { id, type, label, startedAt: new Date().toISOString(), ...extra, ...(mailboxItemId ? { mailboxItemId } : {}), workUnitRef: this.turnWorkUnitRef() };
    this.workspaceActivity = activity;
    this.activityLogs.set(id, []);
    this.activitySeqCounters.set(id, 0);

    if (this.activityLogs.size > Agent.MAX_ACTIVITY_LOGS_KEPT) {
      const keys = [...this.activityLogs.keys()];
      for (let i = 0; i < keys.length - Agent.MAX_ACTIVITY_LOGS_KEPT; i++) {
        this.activityLogs.delete(keys[i]);
        this.activitySeqCounters.delete(keys[i]);
      }
    }

    try { this.onActivityStartCb?.({ ...activity, agentId: this.id }); } catch (err) { log.debug('Activity start callback error', { error: String(err) }); }
    this.emitActivityLog(id, 'status', `Started: ${label}`);
    this.notifyStateChange();
    return id;
  }

  private computeActivitySummary(activityId: string): { summary: string; keywords: string } {
    const logs = this.activityLogs.get(activityId) ?? [];
    const toolNames = new Set<string>();
    const errors: string[] = [];
    let lastText = '';

    for (const log of logs) {
      if (log.type === 'tool_start') {
        const name = (log.metadata?.toolName as string) ?? '';
        if (name) toolNames.add(name);
      }
      if (log.type === 'error') errors.push(log.content.slice(0, 100));
      if (log.type === 'text') lastText = log.content.slice(0, 200);
    }

    const parts: string[] = [];
    if (toolNames.size > 0) parts.push(`Used: ${[...toolNames].join(', ')}`);
    if (errors.length > 0) parts.push(`Errors: ${errors.slice(0, 2).join('; ')}`);
    if (lastText) parts.push(lastText);

    return {
      summary: parts.join('. ').slice(0, 500),
      keywords: [...toolNames, ...errors.map(e => e.split(':')[0]?.trim() ?? '')].filter(Boolean).join(','),
    };
  }

  private endActivity(activityId?: string, opts?: { success?: boolean }): void {
    const aid = activityId ?? this.workspaceActivity?.id;
    if (aid) {
      this.emitActivityLog(aid, 'status', 'Completed');

      const logs = this.activityLogs.get(aid) ?? [];
      let totalTokens = 0;
      let totalTools = 0;
      for (const l of logs) {
        if (l.type === 'llm_request' && l.metadata?.tokensUsed) totalTokens += l.metadata.tokensUsed as number;
        if (l.type === 'tool_start' || l.type === 'tool_end') totalTools++;
      }
      totalTools = Math.floor(totalTools / 2);

      const { summary, keywords } = this.computeActivitySummary(aid);

      try {
        this.onActivityEndCb?.(aid, {
          endedAt: new Date().toISOString(),
          totalTokens,
          totalTools,
          success: opts?.success !== false,
          summary,
          keywords,
        });
      } catch (err) { log.debug('Activity end callback error', { error: String(err) }); }

      this.activityLogs.delete(aid);
      this.activitySeqCounters.delete(aid);
    }
    this.workspaceActivity = undefined;
    this.notifyStateChange();
  }

  private emitActivityLog(activityId: string, type: AgentActivityLogEntry['type'], content: string, metadata?: Record<string, unknown>): void {
    // 进度心跳：任何工具/LLM 事件都算「有实质进展」，用于区分长任务进行中与疑似卡死。
    // 只写内存 state（listAgents 实时可见），不触发持久化，无 IO 开销。
    this.state.lastProgressAt = new Date().toISOString();
    // 同一事实、同一汇聚点：同时重置 attention 的 inactivity 兜底，使它不再用
    // 「总耗时」误杀正常长任务（见 attention.ts / MAILBOX_PROCESSING_TIMEOUT_MS）。
    this.attentionController.noteProgress();
    // Defensive: strip completion marker from all log content regardless of caller
    const cleanContent = (type === 'text' || type === 'status')
      ? stripCompletionMarker(content)
      : content;

    let logs = this.activityLogs.get(activityId);
    if (!logs) {
      logs = [];
      this.activityLogs.set(activityId, logs);
    }

    const seq = (this.activitySeqCounters.get(activityId) ?? 0) + 1;
    this.activitySeqCounters.set(activityId, seq);

    const entry: AgentActivityLogEntry = {
      seq,
      type,
      content: cleanContent,
      metadata,
      createdAt: new Date().toISOString(),
    };
    logs.push(entry);

    if (logs.length > Agent.MAX_ACTIVITY_LOG_ENTRIES) {
      logs.splice(0, logs.length - Agent.MAX_ACTIVITY_LOG_ENTRIES);
    }

    try { this.onActivityLogCb?.({ activityId, agentId: this.id, seq, type, content: cleanContent, metadata, workUnitRef: this.turnWorkUnitRef() }); } catch (err) { log.debug('Activity log callback error', { error: String(err) }); }

    this.eventBus.emit('agent:activity_log', {
      agentId: this.id,
      activityId,
      ...entry,
    });
  }

  getActivityLogs(activityId: string): AgentActivityLogEntry[] {
    return this.activityLogs.get(activityId) ?? [];
  }

  getCurrentActivity(): AgentActivity | undefined {
    // 聚合视图：并发时返回「最新启动」的活跃活动（与串行的单值语义对齐）。
    const acts = this.liveActivities();
    return acts.length > 0 ? acts[acts.length - 1] : undefined;
  }

  getCurrentActivityId(): string | undefined {
    const acts = this.liveActivities();
    return acts.length > 0 ? acts[acts.length - 1]!.id : undefined;
  }

  /** Return summary of currently-live in-memory activities */
  getRecentActivities(): Array<{
    id: string;
    type: AgentActivity['type'];
    label: string;
    taskId?: string;
    heartbeatName?: string;
    startedAt: string;
    logCount: number;
  }> {
    const acts = this.liveActivities();
    return acts.map(act => {
      const logs = this.activityLogs.get(act.id);
      return {
        id: act.id,
        type: act.type,
        label: act.label,
        taskId: act.taskId,
        heartbeatName: act.heartbeatName,
        startedAt: act.startedAt,
        logCount: logs?.length ?? 0,
      };
    });
  }

  /** Inject a function that returns tasks for system prompt context (all org tasks with assignment info) */
  setTasksFetcher(
    fetcher: () => Array<{
      id: string;
      title: string;
      description: string;
      status: string;
      priority: string;
      assignedAgentId?: string;
      assignedAgentName?: string;
    }>
  ): void {
    this.tasksFetcher = fetcher;
  }

  setGoalFetcher(fetcher: () => Array<{ id: string; title: string; status: string; taskIds: string[]; goalConfig?: GoalConfig }>): void {
    this.goalFetcher = fetcher;
  }

  /** Wire a live colleague-status provider (runtime liveness, not the identity snapshot). */
  setColleagueStatusProvider(provider: () => Record<string, string>): void {
    this.colleagueStatusProvider = provider;
  }

  private workflowContextFetcher?: () => {
    activeRuns: Array<{ workflowName: string; runNumber: number; status: string; taskCount: number; startedAt: string }>;
    availableWorkflows: Array<{ name: string; description: string; stepCount: number }>;
  } | undefined;

  setWorkflowContextFetcher(fetcher: () => {
    activeRuns: Array<{ workflowName: string; runNumber: number; status: string; taskCount: number; startedAt: string }>;
    availableWorkflows: Array<{ name: string; description: string; stepCount: number }>;
  } | undefined): void {
    this.workflowContextFetcher = fetcher;
  }

  async generateDailyReport(): Promise<string> {
    const dailyLog = this.memory.getRecentDailyLogs(1);
    const state = this.getState();
    const prompt = [
      `[DAILY REPORT REQUEST]`,
      `Generate a brief daily status report. Include:`,
      `1. What you worked on today (if anything)`,
      `2. Current status and any blockers`,
      `3. What you plan to work on next`,
      ``,
      `Your status: ${state.status}, tokens used today: ${this.getTokensUsed()}`,
      dailyLog ? `\nRecent activity log:\n${dailyLog}` : `\nNo recent activity recorded.`,
      ``,
      `Keep the report concise (3-5 sentences). Do NOT use any tools — just summarize from your memory.`,
    ].join('\n');

    try {
      const report = await this.sendMessage(prompt, undefined, undefined, {
        sourceType: 'daily_report',
        sessionId: `sys_${this.id}_${Date.now()}`,
        scenario: 'heartbeat',
      });
      this.memory.writeDailyLog(this.id, `## Daily Report\n\n${report}`);
      return report;
    } catch (error) {
      log.error('Failed to generate daily report', { error: String(error) });
      return `Unable to generate report: ${String(error)}`;
    }
  }

  getUptime(): number {
    return this.state.status !== 'offline'
      ? Date.now() - new Date(this.config.createdAt).getTime()
      : 0;
  }

  /**
   * INVARIANT: This method must only be called through processMailboxItem() in the
   * attention loop (AttentionController.runLoop), which serializes execution.
   * Direct concurrent calls would corrupt session state and interleave tool execution.
   * External callers should use agent.enqueue() to go through the mailbox.
   */
  async handleMessage(
    userMessage: string,
    senderId?: string,
    senderInfo?: { name: string; role: string; isFirstConversation?: boolean; locale?: string; timezone?: string },
    options?: HandleMessageOptions,
  ): Promise<string> {
    // User Cancel on a non-stream turn (heartbeat etc.) — stop before spending an LLM call.
    if (this.isUserProcessingCancelled()) {
      log.info('handleMessage cancelled by user before start', { agentId: this.id, scenario: options?.scenario });
      this.transitionStatus({ to: 'idle' });
      return '[cancelled]';
    }

    this.transitionStatus({ to: 'working' });

    // Snapshot BEFORE any tool runs, so the finally block can attribute an
    // end_turn to THIS turn even under concurrent workers.
    const endTurnCountSnapshot = this.endTurnCount;

    // Per-turn reset: the end_turn signal never carries over between turns.
    this.endTurnRequested = false;
    // Loop history is per-turn state. Without this reset a false critical on
    // turn N carried its 30-entry window into every later turn: on 2026-12-21
    // "继续" fired the detector after 13→15→17 file_edits without any new
    // signal, so the user saw four consecutive empty "quick endings".
    this.loopDetector.reset();
    // D3: gateway-loop guard state is per-turn too (same single reset point).
    this.gatewayLoopCritical = false;
    this.gatewayLoopWarningKey = undefined;
    // `scenario` 在类型上是必填的（见 HandleMessageOptions）；只有“整个 options 都没传”
    // 才会走到这个分支。生产路径全部经 `buildHandleOpts(...)` 或显式 scenario 表态，
    // 能落到这里的只剩「直接调 handleMessage 且一个字都不说」的调用方。
    // 这里**不做静默默认**：静默把未知当人类对话，会发错工具面（`human_chat` 不给
    // end_turn、却给人类面向的面板工具），而且不报错、不红测试。发声后仍沿用旧行为
    // 以保兼容，但让它可被日志/告警发现。
    const scenario = options?.scenario ?? 'chat';
    if (options?.scenario === undefined) {
      log.warn('handleMessage called without a scenario — assuming chat (caller stated nothing)', {
        agentId: this.id,
        sessionId: options?.sessionId,
        sourceType: this.attentionController.getCurrentFocus()?.sourceType,
      });
    }
    const isLightweight = scenario !== 'chat' && scenario !== 'task_execution' && scenario !== 'review';
    const isPreemptable = scenario !== 'chat';
    this.activeScenario = scenario;
    this.workspace().gatewayTurnAllowedTools = options?.allowedTools
      ? [...options.allowedTools]
      : undefined;

    // Track chat activity (only if not already in a heartbeat or other activity)
    let chatActivityId: string | undefined;
    if (!this.workspaceActivity) {
      // Activity type has ONE mapping, exhaustive over scenarios (see
      // SCENARIO_ACTIVITY_TYPE). Labels stay here because they depend on the
      // peer's name — i.e. on data, not on the scenario alone.
      const actType: AgentActivity['type'] = SCENARIO_ACTIVITY_TYPE[scenario];
      // Label 也走**一张穷举表**（SCENARIO_ACTIVITY_LABEL），不在这里 switch：
      // 这个 switch 以前留了 `default` 桶，于是新增的 `loop` 场景静默继承了
      // 'Human Chat'（type 却正确是 'internal'）。见 session-workspace.ts 的表头注释。
      const actLabel: string = SCENARIO_ACTIVITY_LABEL[scenario]({
        peerName: senderInfo?.name || senderId || undefined,
        userMessage,
      });
      // taskId 来自**回合作用域**（taskAsyncContext），不是 agent 实例字段：
      // 同一 agent 的并发回合各自读到自己的 taskId，不会互相污染；
      // 评审回合、任务执行回合走同一个机制，不再为前端关掉关联能力。
      const turnTaskId = taskAsyncContext.getStore()?.taskId;
      chatActivityId = this.startActivity(actType, actLabel, turnTaskId ? { taskId: turnTaskId } : undefined);
    }

    // Run input guardrails
    const inputCheck = await this.guardrails.checkInput(userMessage, {
      agentId: this.id,
      senderId,
    });
    if (!inputCheck.passed) {
      if (chatActivityId) this.endActivity(chatActivityId);
      return `I cannot process this request: ${inputCheck.reason}`;
    }
    const effectiveMessage = inputCheck.transformedInput ?? userMessage;

    // Session resolution: explicit sessionId > auto-generated
    let sessionId: string;
    if (options?.sessionId) {
      sessionId = options.sessionId;
    } else if (!isLightweight) {
      if (!this.currentSessionId) {
        const session = this.memory.createSession(this.id);
        this.currentSessionId = session.id;
      }
      sessionId = this.currentSessionId;
    } else {
      sessionId = options?.sessionId ?? `${scenario}_${this.id}_${Date.now()}`;
    }
    this.memory.getOrCreateSession(this.id, sessionId);
    const userContent = await this.buildUserContent(userMessage, options?.images, options?.fileNames, options?.imagePaths);
    const windowCandidateMessages: LLMMessage[] = [
      ...this.memory.getRecentMessages(sessionId, Number.MAX_SAFE_INTEGER),
      { role: 'user', content: userContent },
    ];
    this.alignReportedInputWindowForTurn(sessionId, windowCandidateMessages);
    this.memory.appendMessage(sessionId, { role: 'user', content: userContent });

    // Channel context is now injected in the system prompt (dynamic tier) rather
    // than prepended into conversation messages, preserving prefix cache stability.

    // P1-9：按生效模型激活 token 计数器（非流式路径）。
    await this.activateTokenCounterForModel();

    const cognitiveContext = this.buildCognitiveContext();

    const systemPromptBuild = await this.contextEngine.buildSystemPrompt({
      agentId: this.id,
      agentName: this.config.name,
      role: this.role,
      orgContext: this.orgContext,
      contextMdPath: this.contextMdPath,
      handbookPath: this.handbookPath,
      memory: this.memory,
      currentQuery: effectiveMessage,
      identity: this.identityContext,
      liveColleagueStatuses: this.colleagueStatusProvider?.(),
      senderIdentity: senderId && senderInfo ? { id: senderId, ...senderInfo } : undefined,
      viewerContext: this.runtimeViewerContext,
      assignedTasks: isLightweight ? undefined : this.tasksFetcher?.(),
      pendingCallbacks: isLightweight ? undefined : pendingCallbackRegistry.getByAgentId(this.id),
      deliverableContext: isLightweight ? undefined : this.getDeliverableContext(effectiveMessage),
      environment: this.environmentProfile,
      scenario,
      a2aWaitForReply: scenario === 'a2a' ? options?.waitForReply : undefined,
      channelKey: options?.channelKey,
      channelContext: options?.channelContext,
      agentWorkspace: this.pathPolicy ? {
        primaryWorkspace: this.pathPolicy.primaryWorkspace,
        sharedWorkspace: this.pathPolicy.sharedWorkspace,
        builderArtifactsDir: this.pathPolicy.builderArtifactsDir,
      } : undefined,
      dynamicContext: this.getDynamicContext(),
      activatedSkills: this.getActivatedSkillContext(),
      agentDataDir: this.dataDir,
      availableSkills: this.getAvailableSkillCatalog(),
      availableTools: this.getGatewayToolCatalogForPrompt(),
      mailboxContext: this.getMailboxContext(),
      concurrentContext: this.getConcurrentContext(),
      workflowContext: isLightweight ? undefined : this.workflowContextFetcher?.(),
      cognitiveContext,
      ...this.getTeamContextParams(),
    });
    const { volatile } = systemPromptBuild;
    const { text: systemPrompt, segments: systemCacheSegments } = systemPromptBuild;

    const toolSelectCtx = this.buildSessionAwareToolSelectContext(sessionId, effectiveMessage);
    const toolSelectOpts = {
      userMessage: toolSelectCtx.userMessage,
      isReview: scenario === 'review',
      // `isChat` 与 `humanFacing` 回答的是**同一个问题**（这条回复进不进某个人的一对一
      // 对话框），所以只能有一个写者。旧写法这里是 `scenario === 'chat'`，而
      // `humanFacing` 用 `item.sourceType`：两个判据回答同一件事，A2A 一旦忘了传
      // `scenario`（有 4 个 sendMessage 调用点如此）就默认成 'chat' → 拿到人面向的
      // 面板工具却拿不到 end_turn，同一回合里两个结论相矛盾。统一读回合起点写入的结构
      // 事实。
      isChat: this.humanFacing,
      // 人类对话不提供 end_turn（Owner 2026-11-18）。判据由回合起点从 item.sourceType 写入。
      humanFacing: this.humanFacing,
      isTaskExecution: scenario === 'task_execution',
      extraRecentToolNames: toolSelectCtx.sessionToolNames,
      scenario,
    };
    let llmTools = this.buildToolDefinitions(toolSelectOpts);
    if (options?.allowedTools) {
      const allowed = options.allowedTools;
      // Restrict to the scenario's allow-list...
      llmTools = llmTools.filter(t => allowed.has(t.name));
      // ...but the allow-list is authoritative: also offer any allowed tool that
      // is registered yet wasn't picked by keyword selection. `allowedTools` is
      // intersected with the default keyword-based selection above, so without
      // this a scenario can instruct the model to use a tool (e.g. check_mailbox
      // during deliberation, or requirement_get in comment responses) that never
      // actually reaches the LLM — the model then calls a tool it has no schema
      // for and loops on validation errors.
      const have = new Set(llmTools.map(t => t.name));
      const registered = taskAsyncContext.getStore()?.tools ?? this.tools;
      for (const name of allowed) {
        if (have.has(name)) continue;
        const h = registered.get(name);
        if (!h) continue;
        llmTools.push({
          name: h.name,
          description: h.getDescription?.() ?? h.description,
          inputSchema: h.getInputSchema?.() ?? h.inputSchema,
        });
      }
    }

    // A2: flush important memory to disk before context fills (turn-level preflight).
    await this.maybeMemoryFlushPreflight(sessionId);

    // Cold-start fix: the Markus Hub catalog may not be loaded yet on the very
    // first turn (the Router kicks off the refresh fire-and-forget). The sync
    // window/max-output lookups below would then resolve the FALLBACK value and
    // under-budget the request. Await readiness here — bounded (3s) and
    // fail-safe (never throws) — so the FIRST turn already packs against real
    // Hub values. O(1) no-op once the catalog is warm.
    await this.llmRouter.ensureMarkusCatalogLoaded?.({ timeoutMs: 3000 });

    const sessionMessages = this.requestHistory(sessionId);
    this.volatileState = this.normalizeVolatile(volatile);
    const prepared = await this.contextEngine.prepareMessages({
      systemPrompt,
      sessionMessages,
      memory: this.memory,
      sessionId,
      agentId: this.id,
      ...this.getPrepareBudgetOpts(sessionMessages),
      toolDefinitions: llmTools,
      systemCacheSegments,
      slotsSegment: this.memory.serializeSlots ? this.memory.serializeSlots(sessionId) : undefined,
      summarySegment: this.memory.serializeSummary ? this.memory.serializeSummary(sessionId) : undefined,
      volatileState: this.volatileState,
    });

    const messages = prepared.messages;
    log.info('Context pack (chat)', {
      messageCount: prepared.usage.messageCount,
      variableChars: prepared.usage.variableChars,
      pctReported: prepared.usage.pctReported ?? null,
      usageSource: prepared.usage.usageSource,
    });

    const useCompaction = this.llmRouter.isCompactionSupported(this.getEffectiveProvider());
    try {
      this.checkDailyTokenBudget();
      this.lastEstimatedInputTokens = this.estimateMessagesTokens(messages);
      const llmStart = Date.now();
      let response = await this.withLlmRetry(
        () => this.llmChat({
          messages,
          tools: llmTools.length > 0 ? llmTools : undefined,
          metadata: this.getLLMMetadata(sessionId),
          compaction: useCompaction,
          systemCacheSegments,
          ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
        }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
        'Chat LLM call',
      );

      const tokensThisCall = response.usage.inputTokens + response.usage.outputTokens;
      this.updateTokensUsed(tokensThisCall);
      this.calibrateTokenCounter(response.usage.inputTokens, prepared.sessionId);
      this.emitLlmRequestAudit('chat', response, Date.now() - llmStart);

      let toolIterations = 0;
      const effectiveMaxIter = options?.maxToolIterations ?? this._maxToolIterations;
      const commentToolUsed = new Set<string>();
      const requirementActionToolUsed = new Set<string>();

      while (
        shouldContinueToolLoop(response, { endTurnRequested: this.endTurnRequested })
      ) {
        if (++toolIterations > effectiveMaxIter) {
          log.warn('Tool loop hit max iterations', {
            agentId: this.id,
            iterations: toolIterations,
            cap: effectiveMaxIter,
          });
          break;
        }

        // Handle max_tokens continuation (model was cut off mid-response)
        if (needsMaxTokensContinuation(response)) {
          this.memory.appendMessage(sessionId, { role: 'assistant', content: response.content, reasoningContent: response.reasoningContent });
          const contMsg: LLMMessage = {
            role: 'user',
            content: '[Continue from where you left off. Do not repeat what you already said.]',
          };
          this.memory.appendMessage(sessionId, contMsg);
        } else {
          // Normal tool_use flow
          const currentActId = this.workspaceActivity?.id;
          if (currentActId && response.reasoningContent?.trim()) {
            this.emitActivityLog(currentActId, 'text', response.reasoningContent, { isThinking: true });
          }
          if (currentActId && response.content?.trim()) {
            this.emitActivityLog(currentActId, 'text', response.content);
          }
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });

          // Execute all tool calls in parallel
          const toolResults = await Promise.all(
            response.toolCalls!.map(async tc => {
              const toolStart = Date.now();
              if (currentActId) {
                this.emitActivityLog(currentActId, 'tool_start', tc.name, { arguments: tc.arguments });
              }
              try {
                let result = await this.executeTool(tc, undefined, sessionId);
                // Manus-inspired: offload large results to filesystem instead of truncating
                // This preserves full data (agent can re-read) while keeping context lean
                result = this.offloadLargeResult(tc.name, result);
                const isToolError = isErrorResult(result);
                this.emitAudit({
                  type: 'tool_call',
                  action: tc.name,
                  durationMs: Date.now() - toolStart,
                  success: !isToolError,
                  detail: JSON.stringify(tc.arguments),
                });
                if (currentActId) {
                  this.emitActivityLog(currentActId, 'tool_end', tc.name, {
                    durationMs: Date.now() - toolStart,
                    success: !isToolError,
                    arguments: tc.arguments,
                    result,
                  });
                }
                if (options?.toolEventCollector) {
                  options.toolEventCollector.push({
                    tool: tc.name,
                    status: isToolError ? 'error' : 'done',
                    arguments: tc.arguments,
                    result,
                    durationMs: Date.now() - toolStart,
                  });
                }
                return { toolCallId: tc.id, content: result, error: false };
              } catch (toolErr) {
                // Manus principle: keep errors in context for model self-correction
                this.emitAudit({
                  type: 'tool_call',
                  action: tc.name,
                  durationMs: Date.now() - toolStart,
                  success: false,
                  detail: String(toolErr),
                });
                if (currentActId) {
                  this.emitActivityLog(currentActId, 'error', `Tool ${tc.name} failed: ${String(toolErr)}`);
                }
                if (options?.toolEventCollector) {
                  options.toolEventCollector.push({
                    tool: tc.name,
                    status: 'error',
                    arguments: tc.arguments,
                    result: String(toolErr),
                    durationMs: Date.now() - toolStart,
                  });
                }
                return { toolCallId: tc.id, content: `Error: ${String(toolErr)}`, error: true };
              }
            })
          );

          for (const tr of toolResults) {
            this.memory.appendMessage(sessionId, {
              role: 'tool',
              content: tr.content,
              toolCallId: tr.toolCallId,
            });
          }

          // Record calls for loop detection + comment tool tracking
          for (let i = 0; i < response.toolCalls!.length; i++) {
            const tc = response.toolCalls![i]!;
            this.loopDetector.record(tc.name, tc.arguments ?? {}, toolResults[i]?.content ?? '');
            if (tc.name === 'task_comment' || tc.name === 'requirement_comment') {
              commentToolUsed.add(tc.name);
            }
            if (REQUIREMENT_ACTION_EVIDENCE_TOOLS.includes(tc.name)) {
              requirementActionToolUsed.add(tc.name);
            }
          }
          if (this.checkToolLoopGuard(sessionId)) break;

          // Early preemption / user-cancel check after parallel tools complete.
          // Do NOT break out of the while-loop here: breaking exits without a
          // preemption marker, causing the item to be marked completed instead
          // of deferred/cancelled.
          if (isPreemptable && (this.attentionController.hasInterruptPending() || this.isUserProcessingCancelled())) {
            log.info('Interrupt/cancel arrived during parallel tool execution, skipping to yield point', {
              agentId: this.id, scenario,
            });
            const earlyYield = await this.checkAttentionYieldPoint();
            if (earlyYield.decision === 'preempt' || earlyYield.decision === 'cancel') {
              const marker = earlyYield.decision === 'cancel' ? '[cancelled]' : '[preempted]';
              log.info(`handleMessage ${earlyYield.decision} by higher-priority item (early)`, {
                agentId: this.id, scenario,
                preemptedBy: earlyYield.item?.sourceType,
              });
              return marker;
            }
            if (this.isUserProcessingCancelled()) {
              return '[cancelled]';
            }
          }
        }

        // Attention yield point — all scenarios except direct human chat allow
        // full preemption; user-facing chat only allows merge since the human
        // caller is awaiting a response.
        const chatYield = await this.checkAttentionYieldPoint();
        if (chatYield.decision === 'preempt' || chatYield.decision === 'cancel') {
          if (isPreemptable) {
            const marker = chatYield.decision === 'cancel' ? '[cancelled]' : '[preempted]';
            log.info(`handleMessage ${chatYield.decision} by higher-priority item`, {
              agentId: this.id, scenario,
              preemptedBy: chatYield.item?.sourceType,
            });
            return marker;
          }
          // Non-preemptable (human chat): restore signal so it's not silently lost.
          // The high-priority item will be processed immediately after this chat completes.
          this.attentionController.restoreInterruptSignal(chatYield.item);
        }
        if (isPreemptable && this.isUserProcessingCancelled()) {
          return '[cancelled]';
        }
        if (chatYield.decision === 'merge' && chatYield.item) {
          const mergeMsg = `[LIVE UPDATE]\n\n${turnContentOf(chatYield.item)}`;
          this.memory.appendMessage(sessionId, { role: 'user', content: mergeMsg });
          if (typeof chatYield.item.runtime?.responsePromise?.resolve === 'function') {
            chatYield.item.runtime.responsePromise.resolve('[merged]');
          }
        }

        // C8-B：轮内 delta 注入 —— 必须在下面这次 LLM 调用**之前**。
        // 矛盾事实在这里落 `agent_decisions(decision_type='cancel')` 并中止本回合。
        const turnDelta = this.injectTurnDelta(sessionId);
        if (turnDelta?.decision === 'cancel') {
          log.info('handleMessage cancelled by in-turn delta', {
            agentId: this.id,
            decisiveItemId: turnDelta.decisiveItemId,
          });
          return '[cancelled]';
        }

        llmTools = this.refreshToolsAfterDiscover(llmTools, response.toolCalls, toolSelectOpts);
        if (options?.allowedTools) {
          const allowed = options.allowedTools;
          llmTools = llmTools.filter((t) => allowed.has(t.name));
        }

        const updatedSessionMessages = this.requestHistory(sessionId);
        const prepared2 = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: updatedSessionMessages,
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(updatedSessionMessages),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });
        const updatedMessages = prepared2.messages;

        // end_turn: the agent already ended this turn. Skip the continuation LLM call —
        // it exists only to produce a reply we will not send, so spending it would be
        // exactly the wasted round-trip this signal is meant to avoid.
        if (this.endTurnRequested) break;

        const llmStart2 = Date.now();
        response = await this.withLlmRetry(
          () => this.llmChat({
            messages: updatedMessages,
            tools: llmTools.length > 0 ? llmTools : undefined,
            metadata: this.getLLMMetadata(sessionId),
            compaction: useCompaction,
            systemCacheSegments,
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
          'Chat LLM continuation',
        );

        const tokens2 = response.usage.inputTokens + response.usage.outputTokens;
        this.updateTokensUsed(tokens2);
        this.calibrateTokenCounter(response.usage.inputTokens, prepared2.sessionId);
        this.emitLlmRequestAudit('chat', response, Date.now() - llmStart2, tokens2);
      }

      // Safeguard: if agent finishes comment_response without calling
      // task_comment/requirement_comment, remind it and give one more chance.
      // The agent MUST either call the tool or call `end_turn` to explicitly
      // signal that no response is warranted.
      if (scenario === 'comment_response' && commentToolUsed.size === 0
        && !this.endTurnRequested && toolIterations < effectiveMaxIter) {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
          reasoningContent: response.reasoningContent,
        });
        this.memory.appendMessage(sessionId, {
          role: 'user',
          content: '[SYSTEM] You are about to end your turn WITHOUT posting a reply and WITHOUT calling the end_turn tool. In this scenario your text output is NOT visible to anyone. You MUST either: (1) call `task_comment` or `requirement_comment` tool to post your reply in the comment thread, OR (2) call the end_turn tool if you have determined that no response is warranted. Do it now.',
        });

        const reminderMessages = this.requestHistory(sessionId);
        const preparedReminder = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: reminderMessages,
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(reminderMessages),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });

        response = await this.withLlmRetry(
          () => this.llmChat({
            messages: preparedReminder.messages,
            tools: llmTools.length > 0 ? llmTools : undefined,
            metadata: this.getLLMMetadata(sessionId),
            compaction: useCompaction,
            systemCacheSegments,
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
          'Chat LLM comment-reminder',
        );

        // Execute tool calls from the reminder response
        if (response.finishReason === 'tool_use' && response.toolCalls?.length) {
          const currentActId = this.workspaceActivity?.id;
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });
          const toolResults = await Promise.all(
            response.toolCalls.map(async tc => {
              const toolStart = Date.now();
              if (currentActId) {
                this.emitActivityLog(currentActId, 'tool_start', tc.name, { arguments: tc.arguments });
              }
              try {
                let result = await this.executeTool(tc, undefined, sessionId);
                result = this.offloadLargeResult(tc.name, result);
                if (currentActId) {
                  this.emitActivityLog(currentActId, 'tool_end', tc.name, {
                    durationMs: Date.now() - toolStart,
                    success: !isErrorResult(result),
                    arguments: tc.arguments,
                    result,
                  });
                }
                return { toolCallId: tc.id, content: result, error: false };
              } catch (toolErr) {
                if (currentActId) {
                  this.emitActivityLog(currentActId, 'error', `Tool ${tc.name} failed: ${String(toolErr)}`);
                }
                return { toolCallId: tc.id, content: `Error: ${String(toolErr)}`, error: true };
              }
            })
          );
          for (const tr of toolResults) {
            this.memory.appendMessage(sessionId, { role: 'tool', content: tr.content, toolCallId: tr.toolCallId });
          }

          // One final LLM call to get the closing text
          const finalMessages = this.requestHistory(sessionId);
          const preparedFinal = await this.contextEngine.prepareMessages({
            systemPrompt,
            sessionMessages: finalMessages,
            memory: this.memory,
            sessionId,
            agentId: this.id,
            ...this.getPrepareBudgetOpts(finalMessages),
            toolDefinitions: llmTools,
            systemCacheSegments,
            volatileState: this.volatileState,
          });
          response = await this.withLlmRetry(
            () => this.llmChat({
              messages: preparedFinal.messages,
              tools: llmTools.length > 0 ? llmTools : undefined,
              metadata: this.getLLMMetadata(sessionId),
              compaction: useCompaction,
              systemCacheSegments,
              ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
            }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
            'Chat LLM comment-reminder-final',
          );
        }
      }

      // Safeguard: if agent finishes requirement_action without calling any
      // action tool, remind it and give one more chance.
      if (scenario === 'requirement_action' && requirementActionToolUsed.size === 0
        && toolIterations < effectiveMaxIter) {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
          reasoningContent: response.reasoningContent,
        });
        this.memory.appendMessage(sessionId, {
          role: 'user',
          content: '[SYSTEM] You are about to end your turn WITHOUT taking any action. In requirement_action mode your text output is NOT visible to anyone. You MUST call at least one action tool: requirement_update_status, requirement_comment, task_create, or notify_user. Call requirement_get first if you need context, then take action. If you have determined that nothing needs to change, call `end_turn` instead — that ends the turn and records the decision.',
        });

        const reminderMessages = this.requestHistory(sessionId);
        const preparedReminder = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: reminderMessages,
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(reminderMessages),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });

        response = await this.withLlmRetry(
          () => this.llmChat({
            messages: preparedReminder.messages,
            tools: llmTools.length > 0 ? llmTools : undefined,
            metadata: this.getLLMMetadata(sessionId),
            compaction: useCompaction,
            systemCacheSegments,
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
          'Chat LLM requirement-action-reminder',
        );

        if (response.finishReason === 'tool_use' && response.toolCalls?.length) {
          const currentActId = this.workspaceActivity?.id;
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });
          const toolResults = await Promise.all(
            response.toolCalls.map(async tc => {
              const toolStart = Date.now();
              if (currentActId) {
                this.emitActivityLog(currentActId, 'tool_start', tc.name, { arguments: tc.arguments });
              }
              try {
                let result = await this.executeTool(tc, undefined, sessionId);
                result = this.offloadLargeResult(tc.name, result);
                if (currentActId) {
                  this.emitActivityLog(currentActId, 'tool_end', tc.name, {
                    durationMs: Date.now() - toolStart,
                    success: !isErrorResult(result),
                    arguments: tc.arguments,
                    result,
                  });
                }
                return { toolCallId: tc.id, content: result, error: false };
              } catch (toolErr) {
                if (currentActId) {
                  this.emitActivityLog(currentActId, 'error', `Tool ${tc.name} failed: ${String(toolErr)}`);
                }
                return { toolCallId: tc.id, content: `Error: ${String(toolErr)}`, error: true };
              }
            })
          );
          for (const tr of toolResults) {
            this.memory.appendMessage(sessionId, { role: 'tool', content: tr.content, toolCallId: tr.toolCallId });
          }

          const finalMessages = this.requestHistory(sessionId);
          const preparedFinal = await this.contextEngine.prepareMessages({
            systemPrompt,
            sessionMessages: finalMessages,
            memory: this.memory,
            sessionId,
            agentId: this.id,
            ...this.getPrepareBudgetOpts(finalMessages),
            toolDefinitions: llmTools,
            systemCacheSegments,
            volatileState: this.volatileState,
          });
          response = await this.withLlmRetry(
            () => this.llmChat({
              messages: preparedFinal.messages,
              tools: llmTools.length > 0 ? llmTools : undefined,
              metadata: this.getLLMMetadata(sessionId),
              compaction: useCompaction,
              systemCacheSegments,
              ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
            }, this.getEffectiveProvider(), { sessionId: sessionId ?? this.currentSessionId }),
            'Chat LLM requirement-action-reminder-final',
          );
        }
      }

      // end_turn: the agent explicitly ended the turn — deliver nothing. Returning ''
      // is what makes this work end-to-end: the DM path in api-server already suppresses
      // on an empty reply, so the peer is not auto-chained and the loop dies here.
      if (this.endTurnRequested) {
        this.endTurnRequested = false;
        this.memory.appendMessage(sessionId, { role: 'assistant', content: '' });
        if (chatActivityId) {
          this.emitActivityLog(chatActivityId, 'text', '[end_turn — no reply sent]');
          this.endActivity(chatActivityId);
        }
        this.transitionStatus({ to: 'idle' });
        return '';
      }

      const rawReply = sanitizeLLMReply(response.content);
      const displayReply = stripCompletionMarker(rawReply);
      const outputCheck = await this.guardrails.checkOutput(displayReply, { agentId: this.id });
      if (!outputCheck.passed) {
        const filtered = `[Response filtered: ${outputCheck.reason}]`;
        this.memory.appendMessage(sessionId, { role: 'assistant', content: filtered, reasoningContent: response.reasoningContent });
        return filtered;
      }
      this.memory.appendMessage(sessionId, { role: 'assistant', content: displayReply, reasoningContent: response.reasoningContent });
      if (!isLightweight && displayReply.length > 50 && senderId) {
        this.memory.writeDailyLog(
          this.id,
          `[Chat with ${senderInfo?.name ?? senderId}] Q: ${userMessage.slice(0, 150)}... A: ${displayReply.slice(0, 300)}`
        );
      }
      if (chatActivityId && response.reasoningContent?.trim()) {
        this.emitActivityLog(chatActivityId, 'text', response.reasoningContent, { isThinking: true });
      }
      if (chatActivityId && displayReply.trim()) {
        this.emitActivityLog(chatActivityId, 'text', displayReply);
      }
      if (chatActivityId) this.endActivity(chatActivityId);
      this.transitionStatus({ to: 'idle' });

      this.eventBus.emit('agent:message', {
        agentId: this.id,
        senderId,
        userMessage,
        reply: displayReply,
        tokensUsed: this.getTokensUsed(),
      });

      return rawReply;
    } catch (error) {
      if (chatActivityId) this.endActivity(chatActivityId);

      const errContent = `[Error: ${String(error).slice(0, 300)}]`;
      try {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: errContent,
        });
      } catch { /* avoid masking the original error */ }

      this.transitionStatus({ to: 'error', message: String(error) });
      this.emitAudit({
        type: 'error',
        action: 'handle_message',
        success: false,
        detail: String(error),
      });
      log.error('Failed to handle message', { error: String(error) });
      throw error;
    } finally {
      // Capture the two facts the post-turn safety net still needs BEFORE the
      // reset below wipes them. `ensureTurnCompleted` runs after this finally.
      this.lastTurnScenario = scenario;
      this.lastTurnEndedViaEndTurn = this.endTurnCount > endTurnCountSnapshot;
      this.activeScenario = undefined;
      this.workspace().gatewayTurnAllowedTools = undefined;
      await this.finalizeBrowserSession(sessionId);
    }
  }

  async handleMessageStream(
    userMessage: string,
    onEvent: (event: LLMStreamEvent & { agentEvent?: string }) => void,
    senderId?: string,
    senderInfo?: { name: string; role: string; isFirstConversation?: boolean; locale?: string; timezone?: string },
    cancelToken?: ExecutionCancelToken,
    images?: string[],
    fileNames?: string[],
    imagePaths?: string[],
    explicitDbSessionId?: string,
  ): Promise<string> {
    // Link the external cancel token to activeStreamToken so that
    // cancelActiveStream() (called via the cancel-processing API)
    // properly propagates userStopped to this stream.
    if (cancelToken) {
      // A stop that arrived before this turn started must not be wiped — and its
      // reason travels with it (never re-labelled as "external").
      if (this.activeStreamToken?.userStopped) {
        cancelExecutionToken(cancelToken, this.activeStreamToken.stopReason ?? 'user_stop', { userStopped: true });
      }
      this.activeStreamToken = cancelToken;
    }

    // Per-turn reset (mirrors handleMessage): the end_turn signal never carries
    // over between turns. Streaming turns previously missed this reset, so after
    // a chat ended via end_turn, the NEXT streaming turn's first tool_use
    // response skipped the whole tool loop (shouldContinueToolLoop sees the
    // stale flag) and resolved empty — which attention then dropped without
    // retry for human_chat items (silent reply loss, 2026-10-13).
    this.endTurnRequested = false;
    // See handleMessage: loop-detector history must not leak across turns.
    this.loopDetector.reset();
    this.gatewayLoopCritical = false;
    this.gatewayLoopWarningKey = undefined;
    // 流式入口只接人类（Team Chat 直聊）。
    this.humanFacing = true;

    // Early bail-out: only if the *user* explicitly stopped (not an SSE disconnect).
    // SSE disconnects set `cancelled` but not `userStopped`; in that case we
    // continue processing so the instruction isn't lost — the SSE handler's
    // onEvent callback is already a no-op when the connection is gone.
    if (cancelToken?.cancelled && cancelToken.userStopped) {
      log.info('Stream cancelled by user before processing started', { agentId: this.id });
      this.transitionStatus({ to: 'idle' });
      return '[cancelled]';
    }
    if (cancelToken?.cancelled && !cancelToken.userStopped) {
      log.info('SSE disconnected before processing started — continuing without streaming', { agentId: this.id });
    }

    this.transitionStatus({ to: 'working' });

    // Track chat activity for streaming
    let streamChatActivityId: string | undefined;
    if (!this.workspaceActivity) {
      const senderLabel = senderInfo?.name ?? senderId ?? 'user';
      streamChatActivityId = this.startActivity('chat', `Chat with ${senderLabel}`);
    }

    // Run input guardrails
    const inputCheck = await this.guardrails.checkInput(userMessage, {
      agentId: this.id,
      senderId,
    });
    if (!inputCheck.passed) {
      if (streamChatActivityId) this.endActivity(streamChatActivityId);
      return `I cannot process this request: ${inputCheck.reason}`;
    }
    const effectiveMessage = inputCheck.transformedInput ?? userMessage;

    // Resolve the session identity for THIS turn:
    //   1) the memory session serving this DB session — the legacy alias (a
    //      `sess_*` context with a persisted binding) or, after single-write,
    //      the `cs_*`-keyed session itself, else
    //   2) a `cs_*`-keyed session adopted right here — never a fresh `sess_*`
    //      for a conversation that already has a DB identity, else
    //   3) the workspace pointer, else
    //   4) a brand-new internal session.
    // Relying on the pointer alone was the bug: it is per-worker, so a later
    // message picked up by another worker (or by one that has since served a
    // different conversation) silently started an empty session and
    // `requestHistory()` returned [] — the agent "forgot" its conversation.
    let resolvedSessionId = explicitDbSessionId
      ? (this.resolveBoundMemorySession(explicitDbSessionId)
        ?? this.memory.createSession(this.id, explicitDbSessionId).id)
      : undefined;
    resolvedSessionId ??= this.currentSessionId;
    if (resolvedSessionId) {
      this.currentSessionId = resolvedSessionId;
    } else {
      this.currentSessionId = this.memory.createSession(this.id).id;
    }
    this.memory.getOrCreateSession(this.id, this.currentSessionId);

    const userContent = await this.buildUserContent(userMessage, images, fileNames, imagePaths);
    const windowCandidateMessages: LLMMessage[] = [
      ...this.memory.getRecentMessages(this.currentSessionId, Number.MAX_SAFE_INTEGER),
      { role: 'user', content: userContent },
    ];
    this.alignReportedInputWindowForTurn(this.currentSessionId, windowCandidateMessages);
    this.memory.appendMessage(this.currentSessionId, { role: 'user', content: userContent });

    // P1-9（M1 修订）：**流式主路径**同样要按本次生效模型激活 token 计数器。
    // 此前只在非流式 `handleMessage()` 里调用，主聊天流式路径从未激活 → 长上下文
    // 预算按错误模型/过期编码器计数（跨 agent 串扰）。
    await this.activateTokenCounterForModel();

    const cognitiveContext = this.buildCognitiveContext();

    const systemPromptBuild = await this.contextEngine.buildSystemPrompt({
      agentId: this.id,
      agentName: this.config.name,
      role: this.role,
      orgContext: this.orgContext,
      contextMdPath: this.contextMdPath,
      handbookPath: this.handbookPath,
      memory: this.memory,
      currentQuery: effectiveMessage,
      identity: this.identityContext,
      liveColleagueStatuses: this.colleagueStatusProvider?.(),
      senderIdentity: senderId && senderInfo ? { id: senderId, ...senderInfo } : undefined,
      viewerContext: this.runtimeViewerContext,
      assignedTasks: this.tasksFetcher?.(),
      pendingCallbacks: pendingCallbackRegistry.getByAgentId(this.id),
      deliverableContext: this.getDeliverableContext(effectiveMessage),
      environment: this.environmentProfile,
      scenario: 'chat',
      agentWorkspace: this.pathPolicy ? {
        primaryWorkspace: this.pathPolicy.primaryWorkspace,
        sharedWorkspace: this.pathPolicy.sharedWorkspace,
        builderArtifactsDir: this.pathPolicy.builderArtifactsDir,
      } : undefined,
      dynamicContext: this.getDynamicContext(),
      activatedSkills: this.getActivatedSkillContext(),
      agentDataDir: this.dataDir,
      availableSkills: this.getAvailableSkillCatalog(),
      availableTools: this.getGatewayToolCatalogForPrompt(),
      mailboxContext: this.getMailboxContext(),
      concurrentContext: this.getConcurrentContext(),
      workflowContext: this.workflowContextFetcher?.(),
      cognitiveContext,
      ...this.getTeamContextParams(),
    });
    const { volatile: volatileState } = systemPromptBuild;
    const { text: systemPrompt, segments: systemCacheSegments } = systemPromptBuild;

    this.activeScenario = 'chat';
    const streamToolSelectOpts = { userMessage: effectiveMessage, isChat: true as const, humanFacing: true as const, scenario: 'chat' as const };
    let llmTools = this.buildToolDefinitions(streamToolSelectOpts);

    // A2: flush important memory to disk before context fills (turn-level preflight).
    await this.maybeMemoryFlushPreflight(this.currentSessionId);

    const sessionMessages = this.requestHistory(this.currentSessionId);
    this.volatileState = this.normalizeVolatile(volatileState);
    const preparedStream = await this.contextEngine.prepareMessages({
      systemPrompt,
      sessionMessages,
      memory: this.memory,
      sessionId: this.currentSessionId,
      agentId: this.id,
      ...this.getPrepareBudgetOpts(sessionMessages),
      toolDefinitions: llmTools,
      systemCacheSegments,
      volatileState: this.volatileState,
    });
    const messages = preparedStream.messages;
    log.info('Context pack (stream)', {
      messageCount: preparedStream.usage.messageCount,
      variableChars: preparedStream.usage.variableChars,
      pctReported: preparedStream.usage.pctReported ?? null,
      usageSource: preparedStream.usage.usageSource,
    });

    const useCompaction = this.llmRouter.isCompactionSupported(this.getEffectiveProvider());

    // Link cancelToken to an AbortController so we can abort in-flight LLM calls.
    // Only abort for explicit user stops (`userStopped`), not SSE disconnects —
    // when SSE drops we still want the LLM to finish so the reply is persisted.
    const abortController = new AbortController();
    let cancelPollTimer: ReturnType<typeof setInterval> | undefined;
    if (cancelToken) {
      if (cancelToken.userStopped) {
        abortController.abort();
      } else {
        cancelPollTimer = setInterval(() => {
          if (cancelToken.userStopped && !abortController.signal.aborted) {
            abortController.abort();
          }
        }, 100);
      }
    }

    let lastResponseContent = '';
    let thinkingBuffer = '';
    // A: stop a degenerate turn where the model repeats itself instead of acting
    // or ending. We keep what streamed so far, note it, and finish the turn.
    const repetitionGuard = new RepetitionGuard();
    let degeneratedAbort = false;
    let streamedText = '';
    const streamMarkerDelta = createMarkerStrippingDelta((text) => {
      onEvent({ type: 'text_delta', text });
    });
    const wrappedOnEvent = (event: LLMStreamEvent & { agentEvent?: string }) => {
      if (event.type === 'thinking_delta' && event.thinking) {
        const cleanThinking = stripToolNoise(event.thinking);
        thinkingBuffer += cleanThinking;
        if (cleanThinking !== event.thinking) event = { ...event, thinking: cleanThinking };
      }
      if (event.type === 'text_delta' && event.text) {
        const cleanText = stripToolNoise(event.text);
        streamMarkerDelta.emit(cleanText);
        streamedText += cleanText;
        if (!degeneratedAbort && repetitionGuard.push(event.text)) {
          degeneratedAbort = true;
          log.warn('Aborting stream: degenerate repetition detected', {
            agentId: this.id,
            sessionId: this.currentSessionId,
          });
          abortController.abort();
        }
        return;
      }
      onEvent(event);
    };
    try {
      this.checkDailyTokenBudget();
      const llmStart = Date.now();
      let response = await this.withLlmRetry(
        () => this.llmChatStream(
          {
            messages,
            tools: llmTools.length > 0 ? llmTools : undefined,
            metadata: this.getLLMMetadata(this.currentSessionId),
            compaction: useCompaction,
            systemCacheSegments,
            ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
          },
          wrappedOnEvent,
          this.getEffectiveProvider(),
          abortController.signal,
          { sessionId: this.currentSessionId },
        ),
        'Stream LLM call',
        abortController.signal,
      );
      streamMarkerDelta.flush();
      const tokensThisCall = response.usage.inputTokens + response.usage.outputTokens;
      this.updateTokensUsed(tokensThisCall);
      this.calibrateTokenCounter(response.usage.inputTokens, preparedStream.sessionId);
      lastResponseContent = response.content || '';
      this.emitLlmRequestAudit('chat_stream', response, Date.now() - llmStart, tokensThisCall);
      if (response.creditWarning) {
        onEvent({ type: 'text_delta', text: `\n\n⚠️ ${response.creditWarning}` });
      }

      let streamToolIterations = 0;

      while (
        shouldContinueToolLoop(response, { endTurnRequested: this.endTurnRequested })
      ) {
        if (++streamToolIterations > this._maxToolIterations) {
          log.warn('Stream tool loop hit max iterations', {
            agentId: this.id,
            iterations: streamToolIterations,
          });
          break;
        }

        if (cancelToken?.userStopped) {
          log.info('Stream cancelled by user during tool loop', { agentId: this.id });
          if (this.currentSessionId) {
            const content = lastResponseContent
              ? lastResponseContent + '\n\n[interrupted by user]'
              : '[interrupted by user]';
            this.memory.appendMessage(this.currentSessionId, {
              role: 'assistant',
              content,
            });
          }
          if (streamChatActivityId) this.endActivity(streamChatActivityId);
          this.transitionStatus({ to: 'idle' });
          return '[cancelled]';
        }

        // Handle max_tokens continuation
        if (needsMaxTokensContinuation(response)) {
          this.memory.appendMessage(this.currentSessionId, {
            role: 'assistant',
            content: response.content,
            reasoningContent: response.reasoningContent,
          });
          this.memory.appendMessage(this.currentSessionId, {
            role: 'user',
            content: '[Continue from where you left off. Do not repeat what you already said.]',
          });
        } else {
          if (cancelToken?.userStopped) {
            log.info('Stream cancelled before tool execution', { agentId: this.id });
            this.memory.appendMessage(this.currentSessionId, {
              role: 'assistant',
              content: response.content + '\n\n[interrupted by user]',
              reasoningContent: response.reasoningContent,
            });
            if (streamChatActivityId) this.endActivity(streamChatActivityId);
            this.transitionStatus({ to: 'idle' });
            return '[cancelled]';
          }

          this.memory.appendMessage(this.currentSessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });

          // Execute all tool calls in parallel
          const subagentProgressCb: SubagentProgressCallback = (event) => {
            onEvent({
              type: 'subagent_progress',
              tool: 'spawn_subagents',
              subagentEvent: { eventType: event.type, content: event.content, metadata: event.metadata },
            });
          };
          const streamActId = streamChatActivityId ?? this.workspaceActivity?.id;
          const toolResults = await Promise.all(
            response.toolCalls!.map(async tc => {
              const toolStart = Date.now();
              onEvent({ type: 'agent_tool', tool: tc.name, phase: 'start', arguments: tc.arguments });
              if (streamActId) this.emitActivityLog(streamActId, 'tool_start', tc.name, { arguments: tc.arguments });
              const toolOutputCb: ToolOutputCallback = (chunk) => {
                onEvent({ type: 'tool_output', tool: tc.name, text: chunk });
              };
              const runTool = () => this.executeTool(tc, toolOutputCb, this.currentSessionId);
              try {
                const isSubagentTool = tc.name === 'spawn_subagent' || tc.name === 'spawn_subagents';
                // Race tools against user stop — otherwise Stop waits until every
                // in-flight tool finishes before the loop can observe userStopped.
                const toolPromise = isSubagentTool
                  ? chatSubagentContext.run({ subagentProgress: subagentProgressCb }, runTool)
                  : runTool();
                let result = await this.raceAgainstUserStop(toolPromise, cancelToken);
                result = this.offloadLargeResult(tc.name, result);
                const isToolError = isErrorResult(result);
                const durationMs = Date.now() - toolStart;
                this.emitAudit({
                  type: 'tool_call',
                  action: tc.name,
                  durationMs,
                  success: !isToolError,
                  detail: JSON.stringify(tc.arguments),
                });
                if (streamActId) this.emitActivityLog(streamActId, 'tool_end', tc.name, { arguments: tc.arguments, result, durationMs, success: !isToolError });
                onEvent({ type: 'agent_tool', tool: tc.name, phase: 'end', success: !isToolError, arguments: tc.arguments, result, durationMs });
                return { toolCallId: tc.id, content: result };
              } catch (toolErr) {
                const durationMs = Date.now() - toolStart;
                const cancelled = cancelToken?.userStopped || /cancelled by user/i.test(String(toolErr));
                this.emitAudit({
                  type: 'tool_call',
                  action: tc.name,
                  durationMs,
                  success: false,
                  detail: String(toolErr),
                });
                if (streamActId) this.emitActivityLog(streamActId, 'tool_end', tc.name, { arguments: tc.arguments, error: String(toolErr), durationMs, success: false });
                onEvent({ type: 'agent_tool', tool: tc.name, phase: 'end', success: false, arguments: tc.arguments, error: cancelled ? 'cancelled by user' : String(toolErr), durationMs });
                return { toolCallId: tc.id, content: cancelled ? 'Error: cancelled by user' : `Error: ${String(toolErr)}` };
              }
            })
          );

          for (const tr of toolResults) {
            this.memory.appendMessage(this.currentSessionId, {
              role: 'tool',
              content: tr.content,
              toolCallId: tr.toolCallId,
            });
          }

          if (cancelToken?.userStopped) {
            log.info('Stream cancelled by user after tool batch', { agentId: this.id });
            if (this.currentSessionId) {
              const content = lastResponseContent
                ? lastResponseContent + '\n\n[interrupted by user]'
                : '[interrupted by user]';
              this.memory.appendMessage(this.currentSessionId, {
                role: 'assistant',
                content,
              });
            }
            if (streamChatActivityId) this.endActivity(streamChatActivityId);
            this.transitionStatus({ to: 'idle' });
            return '[cancelled]';
          }

          for (let i = 0; i < response.toolCalls!.length; i++) {
            const tc = response.toolCalls![i]!;
            this.loopDetector.record(tc.name, tc.arguments ?? {}, toolResults[i]?.content ?? '');
          }
          if (this.checkToolLoopGuard(this.currentSessionId)) break;
        }

        // Attention yield point — streaming chat is non-preemptable (human is
        // waiting for the response), but merge is supported so related content
        // (e.g. a comment on the current topic) can be injected into context.
        const streamYield = await this.checkAttentionYieldPoint();
        if (streamYield.decision === 'merge' && streamYield.item) {
          const mergeMsg = `[LIVE UPDATE]\n\n${turnContentOf(streamYield.item)}`;
          this.memory.appendMessage(this.currentSessionId!, { role: 'user', content: mergeMsg });
          if (typeof streamYield.item.runtime?.responsePromise?.resolve === 'function') {
            streamYield.item.runtime.responsePromise.resolve('[merged]');
          }
        } else if (streamYield.decision === 'cancel') {
          // B3: an explicit revocation (e.g. "stop / cancel that") must cut the stream
          // rather than finishing work the user no longer wants. Abort the in-flight LLM
          // stream via the shared abort/cancel path and drop the item ([cancelled]).
          log.info('Streaming chat cancelled at yield point', {
            agentId: this.id, cancelledBy: streamYield.item?.sourceType,
          });
          try { abortController.abort(); } catch { /* best effort */ }
          if (this.currentSessionId && lastResponseContent) {
            this.memory.appendMessage(this.currentSessionId, {
              role: 'assistant',
              content: lastResponseContent + '\n\n[cancelled]',
            });
          }
          if (streamChatActivityId) this.endActivity(streamChatActivityId);
          this.transitionStatus({ to: 'idle' });
          return '[cancelled]';
        } else if (streamYield.decision === 'preempt') {
          // A human is awaiting this streamed reply (chat is non-preemptable by design;
          // see agent-loop.test.ts). Restore the signal so the higher-priority item is
          // processed immediately after this turn completes, rather than truncating the
          // human's answer mid-way.
          this.attentionController.restoreInterruptSignal(streamYield.item);
        }

        // C8-B：轮内 delta 注入 —— 在下面这次 LLM 续跑**之前**。
        const streamTurnDelta = this.injectTurnDelta(this.currentSessionId!);
        if (streamTurnDelta?.decision === 'cancel') {
          log.info('Stream cancelled by in-turn delta', {
            agentId: this.id,
            decisiveItemId: streamTurnDelta.decisiveItemId,
          });
          try { abortController.abort(); } catch { /* best effort */ }
          if (streamChatActivityId) this.endActivity(streamChatActivityId);
          this.transitionStatus({ to: 'idle' });
          return '[cancelled]';
        }

        llmTools = this.refreshToolsAfterDiscover(llmTools, response.toolCalls, streamToolSelectOpts);

        const updatedSessionMessages = this.requestHistory(this.currentSessionId);
        const preparedCont = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: updatedSessionMessages,
          memory: this.memory,
          sessionId: this.currentSessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(updatedSessionMessages),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });
        const updatedMessages = preparedCont.messages;

        if (cancelToken?.userStopped) {
          log.info('Stream cancelled before LLM re-call', { agentId: this.id });
          if (this.currentSessionId) {
            const content = lastResponseContent
              ? lastResponseContent + '\n\n[interrupted by user]'
              : '[interrupted by user]';
            this.memory.appendMessage(this.currentSessionId, {
              role: 'assistant',
              content,
            });
          }
          if (streamChatActivityId) this.endActivity(streamChatActivityId);
          this.transitionStatus({ to: 'idle' });
          return lastResponseContent || '';
        }

        const llmStart2 = Date.now();
        response = await this.withLlmRetry(
          () => this.llmChatStream(
            {
              messages: updatedMessages,
              tools: llmTools.length > 0 ? llmTools : undefined,
              metadata: this.getLLMMetadata(this.currentSessionId),
              compaction: useCompaction,
              systemCacheSegments,
              ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
            },
            wrappedOnEvent,
            this.getEffectiveProvider(),
            abortController.signal,
            { sessionId: this.currentSessionId },
          ),
          'Stream LLM continuation',
          abortController.signal,
        );
        streamMarkerDelta.flush();
        const tokens2 = response.usage.inputTokens + response.usage.outputTokens;
        this.updateTokensUsed(tokens2);
        this.calibrateTokenCounter(response.usage.inputTokens, preparedCont.sessionId);
        lastResponseContent = response.content || lastResponseContent;
        this.emitLlmRequestAudit('chat_stream', response, Date.now() - llmStart2, tokens2);
      }

      streamMarkerDelta.flush();
      // Only treat as cancellation if the user explicitly stopped.
      // SSE disconnects should not discard a completed response.
      if (cancelToken?.userStopped) {
        if (this.currentSessionId && response.content) {
          this.memory.appendMessage(this.currentSessionId, {
            role: 'assistant',
            content: sanitizeLLMReply(response.content) + '\n\n[interrupted by user]',
            reasoningContent: response.reasoningContent,
          });
        }
        if (streamChatActivityId) this.endActivity(streamChatActivityId);
        this.transitionStatus({ to: 'idle' });
        return '[cancelled]';
      }
      const rawReply = sanitizeLLMReply(response.content);
      const displayReply = stripCompletionMarker(rawReply);
      const outputCheck = await this.guardrails.checkOutput(displayReply, { agentId: this.id });
      if (!outputCheck.passed) {
        const filtered = `[Response filtered: ${outputCheck.reason}]`;
        this.memory.appendMessage(this.currentSessionId, { role: 'assistant', content: filtered, reasoningContent: response.reasoningContent });
        return filtered;
      }
      this.memory.appendMessage(this.currentSessionId, { role: 'assistant', content: displayReply, reasoningContent: response.reasoningContent });
      if (streamChatActivityId && thinkingBuffer.trim()) {
        this.emitActivityLog(streamChatActivityId, 'text', thinkingBuffer, { isThinking: true });
      }
      if (streamChatActivityId && displayReply.trim()) {
        this.emitActivityLog(streamChatActivityId, 'text', displayReply);
      }
      if (streamChatActivityId) this.endActivity(streamChatActivityId);
      this.transitionStatus({ to: 'idle' });

      this.eventBus.emit('agent:message', {
        agentId: this.id,
        senderId,
        userMessage,
        reply: displayReply,
        tokensUsed: this.getTokensUsed(),
      });

      return rawReply;
    } catch (error) {
      streamMarkerDelta.flush();
      // A: graceful truncation when we aborted a repetitive turn. Persist what
      // streamed, append a visible note, and mark the turn done so upstream does
      // not run a completion continuation on known-degenerate output.
      if (degeneratedAbort) {
        const note = '\n\n[response stopped: repetitive output detected]';
        const truncated = stripCompletionMarker(sanitizeLLMReply(streamedText)) + note;
        onEvent({ type: 'text_delta', text: note });
        if (this.currentSessionId) {
          try {
            this.memory.appendMessage(this.currentSessionId, { role: 'assistant', content: truncated });
          } catch { /* avoid masking */ }
        }
        if (streamChatActivityId) this.endActivity(streamChatActivityId, { success: false });
        this.transitionStatus({ to: 'idle' });
        return truncated;
      }
      if (streamChatActivityId) this.endActivity(streamChatActivityId, { success: !cancelToken?.userStopped });
      if (cancelToken?.userStopped) {
        if (this.currentSessionId) {
          try {
            const content = lastResponseContent
              ? lastResponseContent + '\n\n[interrupted by user]'
              : '[interrupted by user]';
            this.memory.appendMessage(this.currentSessionId, {
              role: 'assistant',
              content,
            });
          } catch { /* avoid masking */ }
        }
        this.transitionStatus({ to: 'idle' });
        return '[cancelled]';
      }

      // Append error as assistant message so the next conversation turn has full context
      if (this.currentSessionId) {
        const errContent = lastResponseContent
          ? `${lastResponseContent}\n\n[Error: ${String(error).slice(0, 300)}]`
          : `[Error: ${String(error).slice(0, 300)}]`;
        try {
          this.memory.appendMessage(this.currentSessionId, {
            role: 'assistant',
            content: errContent,
          });
        } catch { /* avoid masking the original error */ }
      }

      this.transitionStatus({ to: 'error', message: String(error) });
      this.emitAudit({
        type: 'error',
        action: 'handle_message_stream',
        success: false,
        detail: String(error),
      });
      log.error('Failed to handle stream message', { error: String(error) });
      throw error;
    } finally {
      if (cancelPollTimer) clearInterval(cancelPollTimer);
      // Turn override is per-send; clear so the next mailbox item uses defaults
      // unless the API sets it again from session metadata.
      this.turnModelOverride = undefined;
      this.activeScenario = undefined;
      if (this.currentSessionId) {
        await this.finalizeBrowserSession(this.currentSessionId);
      }
    }
  }

  /**
   * Execute a task concurrently (non-blocking). Multiple tasks can run simultaneously.
   * Each task gets its own isolated LLM session independent of the chat session.
   *
   * @param onLog callback receives structured log entries.
   *   persist=true entries should be saved to DB (status/text/tool_start/tool_end/error).
   *   persist=false entries are real-time text_delta chunks for live streaming only.
   */
  /**
   * 执行任务（兼容旧版本）
   */
  async executeTask(
    taskId: string,
    description: string,
    onLog: (entry: {
      seq: number;
      type: string;
      content: string;
      metadata?: unknown;
      persist: boolean;
    }) => void,
    cancelToken: ExecutionCancelToken | undefined,
    taskProjectContext: TaskProjectContext | undefined,
    /**
     * 本轮执行纪元（从 1 开始）。**必填 `number`，不设默认**：
     * 唯一的缺省点在派发侧（TaskService 构造 task_execution item 时写
     * `task.executionRound ?? 1`）。core 看不到权威轮次时不得代替它表态 ——
     * 猜 1 会把新纪元注入旧会话（C9-E 事故形态）。
     */
    executionRound: number,
    requirementId?: string,
    /**
     * 本轮的「为什么重启」权威说明（由 org-manager 的 TaskService 生成：
     * 上一轮未提交 / 被瞬时错误中断 / 被抢跑 / 人工恢复，含重试序号与子任务清单）。
     *
     * 只有一个写者：core **不得**自己编造重启原因。旧实现在有历史时无条件追加
     * 「上一轮被瞬时错误打断，从断点继续」，把 TaskService 写好的
     * 「你未提交，现在立刻 task_submit_review」直接覆盖成「继续干活」，
     * 模型于是每轮都埋头干活、每轮都被判未提交（实测 8 连击 → failed）。
     */
    resumeNotice?: string,
  ): Promise<void> {
    return this.executeTaskConcurrent(taskId, description, onLog, cancelToken, undefined, taskProjectContext, executionRound, requirementId, resumeNotice);
  }

  /**
   * 并发执行任务（使用TaskExecutor）
   */
  async executeTaskConcurrent(
    taskId: string,
    description: string,
    onLog: (entry: {
      seq: number;
      type: string;
      content: string;
      metadata?: unknown;
      persist: boolean;
    }) => void,
    cancelToken: { cancelled: boolean } | undefined,
    priority: TaskPriority = TaskPriority.MEDIUM,
    taskProjectContext: TaskProjectContext | undefined,
    executionRound: number,
    requirementId?: string,
    resumeNotice?: string,
  ): Promise<void> {
    if (!this.taskExecutor) {
      throw new Error('Task executor not initialized');
    }

    // 运行时闸（类型已要求 number，但载荷是未校验的 JSON，夹具会撒谎）：
    // 拿不到轮次就 fail closed —— 不建会话、不主张身份、不跑任务。
    // 唯一合法缺省点在派发侧（TaskService），core 不得用 1 冒充。
    if (typeof executionRound !== 'number' || !Number.isInteger(executionRound) || executionRound < 1) {
      log.warn('Refusing to start a task execution epoch without an authoritative round', {
        event: 'task.execution_refused_no_round',
        agentId: this.id,
        taskId,
        receivedRound: typeof executionRound === 'number' ? executionRound : null,
        receivedType: typeof executionRound,
      });
      throw new Error(
        `Task execution requires a positive integer executionRound (got ${String(executionRound)}). ` +
        'The dispatcher owns that default; core must not guess a round.',
      );
    }
    // Wrap in AsyncLocalStorage context so concurrent task executions each
    // resolve their own taskId (prevents deliverable cross-contamination).
    const result = await this.taskExecutor.executeTaskTask(
      taskId,
      () => {
        // 单一事实源：本轮 round 在入口处**已经**确定（派发侧写的，或本入口的类型要求），
        // 这里不再解析第二次 —— 两处各算一次就会漂移。
        return taskAsyncContext.run(
          { taskId, requirementId, workUnitRef: WORK_UNIT_REF.task(taskId, executionRound), submission: { submitted: false } },
          () => this._executeTaskInternal(taskId, description, onLog, cancelToken, taskProjectContext, executionRound, resumeNotice),
        );
      },
      {
        priority,
        onProgress: (progress: number, currentStep?: string) => {
          // 发送进度更新
          onLog({
            seq: -1,
            type: 'progress',
            content: JSON.stringify({ progress, currentStep }),
            persist: false,
          });
        },
        cancelToken,
      }
    );

    // 处理执行结果
    if (result.status === TaskStatus.FAILED && result.error) {
      throw result.error;
    }
  }

  /**
   * 内部任务执行逻辑（原executeTask的核心逻辑）
   */
  private async _executeTaskInternal(
    taskId: string,
    description: string,
    onLog: (entry: {
      seq: number;
      type: string;
      content: string;
      metadata?: unknown;
      persist: boolean;
    }) => void,
    cancelToken: ExecutionCancelToken | undefined,
    taskProjectContext: TaskProjectContext | undefined,
    /** 必填：见 `executeTask` 的同名参数说明（唯一缺省点在派发侧）。 */
    executionRound: number,
    resumeNotice?: string,
  ): Promise<void> {
    this.currentTaskId = taskId;
    // The launching turn's scenario is a per-workspace fact that async-callback
    // registration reads (registerBackgroundSession). The task path builds its
    // own tool face and never passes through handleMessage, so it must record
    // the scenario itself — otherwise every background_exec launched from a
    // task registers with NO scenario and its completion falls back to the
    // heartbeat reflex pack (measured: ~53k tokens, 0 tools, HEARTBEAT_OK).
    this.activeScenario = 'task_execution';
    // 防御性闸（统一闸之后仍保留）：拿**实际生效**的任务并发上限对账，而不是原始
    // profile 值。旧实现用 `!== undefined && activeTasks.size >= profile`，
    // profile=0 / 负数这类脏配置会让它变成「恒真」的假闸。
    const taskConcurrencyLimit = this.getTaskConcurrencyLimit();
    if (this.activeTasks.size >= taskConcurrencyLimit) {
      throw new Error(
        `Agent has reached maximum concurrent tasks (${taskConcurrencyLimit})`,
      );
    }
    this.transitionStatus({ to: 'working' });
    this.activeTasks.add(taskId);
    const execGen = (this.activeTaskGen.get(taskId) ?? 0) + 1;
    this.activeTaskGen.set(taskId, execGen);
    const taskActLabel = this.extractTaskLabel(description, taskId);
    const taskActId = this.startActivity('task', taskActLabel, { taskId });
    this.notifyStateChange();
    const taskStartMs = Date.now();
    let taskFailed = '';

    let seq = 0;
    const emit = (type: string, content: string, metadata?: unknown) => {
      onLog({ seq: seq++, type, content, metadata, persist: true });
    };
    /**
     * 工具事件的唯一出口（主循环与提审提醒阶段**同口径**）：
     *   · `emit` → onLog 流（task_logs / execution_stream；零产出守卫只数这里）
     *   · `emitActivityLog` → 活动日志（活动详情的 totalTools / 摘要）
     *
     * 旧实现只在主循环发这两条；`runSubmitPhaseToolCalls` 执行的工具一条都不发
     * —— 「提醒阶段干了一整轮活」在流里 = 0 条动作条目，零产出守卫把每个 run
     * 判成空转（tsk_133c17e14181541c0898fc98 事故）。
     */
    const emitToolStart = (name: string, args: unknown) => {
      emit('tool_start', name, { arguments: args });
      this.emitActivityLog(taskActId, 'tool_start', name, { arguments: args });
    };
    const emitToolEnd = (name: string, meta: Record<string, unknown>) => {
      emit('tool_end', name, meta);
      this.emitActivityLog(taskActId, 'tool_end', name, meta);
    };
    /**
     * 任务执行被停的唯一出口。
     *
     * 原因**只能**从 token 读（由取消发起方写入，见 `cancelExecutionToken`），
     * 此处不得编造文案。旧实现把这句写死成
     * `'Task execution was stopped externally'`，于是平台自身的正常收尾
     * （agent 提交评审 → 状态离开 in_progress → cleanupOnLeaveStatus 置位 token）
     * 也被描述成"被外部停止"，下游据此在已完成的任务上写下
     * 「Task execution cancelled externally … Will auto-resume」的幽灵提示。
     */
    const emitCancelled = (phase: string) => {
      const stopReason: ExecutionStopReason = cancelToken?.stopReason ?? 'unknown';
      emit('status', 'cancelled', { stopReason, phase, reason: stopReasonLabel(stopReason) });
      log.info('Task execution stopped', { taskId, agentId: this.id, stopReason, phase });
    };
    const rawEmitDelta = (text: string) => {
      onLog({ seq: -1, type: 'text_delta', content: text, persist: false });
    };
    const markerDelta = createMarkerStrippingDelta(rawEmitDelta);
    const emitDelta = markerDelta.emit;

    // Wire subagent progress events into task execution logs so the frontend
    // can render subagent steps (tool calls, thinking, completion) in real-time.
    const subagentProgress: SubagentProgressCallback = (event) => {
      const prefix = event.type === 'started' || event.type === 'completed' || event.type === 'error'
        ? `subagent_${event.type}` : `subagent_${event.type}`;
      emit(prefix, event.content, event.metadata);
    };
    const alsStore = taskAsyncContext.getStore();
    if (alsStore) {
      alsStore.subagentProgress = subagentProgress;
    }

    emit('status', 'started', { agentId: this.id, agentName: this.config.name });

    if (taskProjectContext) {
      log.info('Task execution with project context', {
        taskId, agentId: this.id,
        repos: taskProjectContext.repositories.map(r => r.localPath),
      });
    }

    // AbortController linked to cancelToken so we can abort in-flight LLM calls
    const abortController = new AbortController();
    let cancelPollTimer: ReturnType<typeof setInterval> | undefined;
    if (cancelToken) {
      if (cancelToken.cancelled) {
        abortController.abort();
      } else {
        cancelPollTimer = setInterval(() => {
          if (cancelToken.cancelled && !abortController.signal.aborted) {
            abortController.abort();
          }
        }, 100);
      }
    }

    // Deterministic session ID per task+round. Retries within the same execution
    // round reuse the existing message history (tool calls, file contents, etc.)
    // so the agent doesn't have to re-read files or redo work.
    // New rounds (scheduled reruns, review rejections) get a fresh session.
    //
    // 会话 id 就是执行身份，只有一个建造者（`WORK_UNIT_REF.task`）：以前这里再拼一次
    // 同一个模板字符串，改格式时就有两处要同步 —— 同一个字符串两个写者。
    const sessionId = WORK_UNIT_REF.task(taskId, executionRound);
    const session = this.memory.getOrCreateSession(this.id, sessionId);
    const isRetryWithHistory = session.messages.length > 0;

    const isResume = description.includes('## Previous Execution Context') ||
      description.includes('## ⚠ RETRY');
    const hasErrors = description.includes('⚠ Error Guidance') ||
      description.includes('⚠ Errors from Previous Attempts');
    const taskPrompt = [
      `[TASK EXECUTION — Task ID: ${taskId}]`,
      '',
      description,
      '',
      isResume
        ? [
            'Review the previous execution history above, then continue and complete the remaining work. Skip steps already marked as completed (✓).',
            '**IMPORTANT — Dependency check:** If this task has a "Dependency Tasks" section, you MUST review all dependency task outputs before continuing. Use `file_read` to inspect any deliverable files listed, and use `task_get` to retrieve full details. These outputs provide essential background knowledge that your work should build upon.',
            '**IMPORTANT — Check existing knowledge:** Before diving in, check the "Your Knowledge" section in your system context above. Follow any procedures or insights that match this type of task.',
            ...(hasErrors ? [
              '',
              '⚠ CRITICAL — LEARN FROM PREVIOUS FAILURES:',
              'This task has ALREADY FAILED in previous attempts. The "Errors from Previous Attempts" section above describes exactly what went wrong.',
              'You MUST read and understand those errors BEFORE starting any work.',
              'Do NOT repeat the same approach that caused those failures — use a DIFFERENT strategy.',
              'If the errors were caused by generating content that was too large, split your work into multiple smaller steps.',
              'If the errors were caused by malformed output, simplify your output format and validate before submitting.',
            ] : []),
          ].join('\n')
        : [
            'Execute this task completely using your available tools. When done, provide a concise summary of what was accomplished.',
            '',
            '**IMPORTANT — Dependency check:** If this task has a "Dependency Tasks" section above, you MUST review all dependency task outputs BEFORE starting your own work. Use `file_read` to inspect any deliverable files listed, and use `task_get` to retrieve full details of each dependency task. These dependency outputs provide essential background knowledge and artifacts that your work should build upon.',
            '**IMPORTANT — Check existing knowledge:** Before diving in, check the "Your Knowledge" section in your system context above. Follow any procedures or insights that match this type of task.',
          ].join('\n'),
      '',
      '## Completion Requirements — MANDATORY',
      '**You MUST call `task_submit_review` when your work is done.** This is the ONLY way to complete a task execution round.',
      'The task will NOT be considered complete and will NOT enter review unless you call `task_submit_review`.',
      '',
      'When calling `task_submit_review`, provide:',
      '- `summary`: A clear description of what was accomplished, key decisions, and results',
      '- `deliverables`: The human-facing deliverables only — the final reports/documents/products/datasets a person would open and read (usually 1–3), each with `type` (file/directory), `reference` (path), and `summary`. Do NOT list each code/config/intermediate file separately; put code file paths inside the body of one markdown deliverable document instead.',
      '- `known_issues` (optional): Any limitations or follow-up items',
      '',
      'The system auto-fills task_id, reviewer, and branch — you do NOT need to specify these.',
      'Before calling `task_submit_review`, use `task_note` to record detailed progress notes for traceability.',
    ].join('\n');

    // Check if session has meaningful work from a previous attempt
    const hasAssistantWork = isRetryWithHistory &&
      session.messages.some(m => m.role === 'assistant' || m.role === 'tool');

    if (hasAssistantWork) {
      // On retry with previous work: the session already has the full conversation
      // (tool calls, file contents, results). Append the authoritative resume
      // notice so the LLM picks up without redoing work.
      //
      // ⚠ 这里**不得**断言重启原因：原因由 TaskService 生成（唯一写者）并经
      // `resumeNotice` 传入。没有传入时只说一句中性事实，绝不写
      // 「被瞬时错误打断」——那会把「你未提交，立刻提交」覆盖成「继续干活」。
      this.memory.appendMessage(sessionId, {
        role: 'user',
        content: buildResumeMessage(resumeNotice),
      });
    } else {
      this.memory.appendMessage(sessionId, { role: 'user', content: taskPrompt });
    }

    // P1-9（M1 修订）：任务执行路径同样按生效模型激活 token 计数器（与 chat 两条路径一致）。
    await this.activateTokenCounterForModel();

    const cognitiveContext = this.buildCognitiveContext();

    const systemPromptBuild = await this.contextEngine.buildSystemPrompt({
      agentId: this.id,
      agentName: this.config.name,
      role: this.role,
      orgContext: this.orgContext,
      contextMdPath: this.contextMdPath,
      handbookPath: this.handbookPath,
      memory: this.memory,
      currentQuery: taskPrompt,
      identity: this.identityContext,
      liveColleagueStatuses: this.colleagueStatusProvider?.(),
      viewerContext: this.runtimeViewerContext,
      assignedTasks: this.tasksFetcher?.(),
      pendingCallbacks: pendingCallbackRegistry.getByAgentId(this.id),
      deliverableContext: this.getDeliverableContext(taskPrompt),
      environment: this.environmentProfile,
      scenario: 'task_execution',
      ...(taskProjectContext ? { projectContext: taskProjectContext } : {}),
      agentWorkspace: this.pathPolicy ? {
        primaryWorkspace: this.pathPolicy.primaryWorkspace,
        sharedWorkspace: this.pathPolicy.sharedWorkspace,
        builderArtifactsDir: this.pathPolicy.builderArtifactsDir,
      } : undefined,
      dynamicContext: this.getDynamicContext(),
      activatedSkills: this.getActivatedSkillContext(),
      agentDataDir: this.dataDir,
      availableSkills: this.getAvailableSkillCatalog(),
      availableTools: this.getGatewayToolCatalogForPrompt(),
      mailboxContext: this.getMailboxContext(),
      concurrentContext: this.getConcurrentContext(),
      workflowContext: this.workflowContextFetcher?.(),
      cognitiveContext,
      ...this.getTeamContextParams(),
    });
    const { volatile: volatileState } = systemPromptBuild;
    let { text: systemPrompt, segments: systemCacheSegments } = systemPromptBuild;
    this.volatileState = volatileState;

    const taskToolSelectOpts = { userMessage: taskPrompt, isTaskExecution: true as const, scenario: 'task_execution' as const };
    let llmTools = this.buildToolDefinitions(taskToolSelectOpts);
    const useCompaction = this.llmRouter.isCompactionSupported(this.getEffectiveProvider());
    let textBuffer = '';
    let thinkingBuffer = '';
    let taskToolIterations = 0;

    const flushThinking = () => {
      if (thinkingBuffer.trim()) {
        emit('text', thinkingBuffer, { isThinking: true });
        thinkingBuffer = '';
      }
    };
    const flushText = () => {
      markerDelta.flush();
      flushThinking();
      if (textBuffer.trim()) {
        emit('text', textBuffer);
        textBuffer = '';
      }
    };
    const handleStreamEvent = (event: { type: string; text?: string; thinking?: string }) => {
      if (event.type === 'thinking_delta' && event.thinking) {
        thinkingBuffer += stripToolNoise(event.thinking);
      }
      if (event.type === 'text_delta' && event.text) {
        const cleanText = stripToolNoise(event.text);
        textBuffer += cleanText;
        emitDelta(cleanText);
      }
    };

    try {
      if (cancelToken?.cancelled) {
        emitCancelled('preflight');
        return;
      }

      // A2: flush important memory to disk before context fills (turn-level preflight).
      await this.maybeMemoryFlushPreflight(sessionId);

      let preparedTask;
      ({
        prepared: preparedTask,
        llmTools,
        systemPrompt,
        systemCacheSegments,
      } = await this.prepareWithAffordGuard({
        systemPrompt,
        systemCacheSegments,
        llmTools,
        sessionId,
        scenario: 'task_execution',
        currentQuery: taskPrompt,
      }));
      const messages = preparedTask.messages;
      log.info('Context pack (task)', {
        taskId,
        messageCount: preparedTask.usage.messageCount,
        variableChars: preparedTask.usage.variableChars,
        pctReported: preparedTask.usage.pctReported ?? null,
        usageSource: preparedTask.usage.usageSource,
      });

      let taskLlmStart = Date.now();
      let response = await this.withLlmRetry(
        () => this.llmChatStream(
          { messages, tools: llmTools.length > 0 ? llmTools : undefined, metadata: this.getLLMMetadata(sessionId), compaction: useCompaction, systemCacheSegments, ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}) },
          handleStreamEvent,
          this.getEffectiveProvider(),
          abortController.signal,
          { sessionId: sessionId ?? this.currentSessionId },
        ),
        'Task execution LLM call',
        abortController.signal,
      );
      let taskLlmTokens = response.usage.inputTokens + response.usage.outputTokens;
      this.updateTokensUsed(taskLlmTokens);
      this.calibrateTokenCounter(response.usage.inputTokens, preparedTask.sessionId);
      this.emitLlmRequestAudit('task_execution', response, Date.now() - taskLlmStart, taskLlmTokens);

      while (
        shouldContinueToolLoop(response, { endTurnRequested: this.endTurnRequested })
      ) {
        taskToolIterations++;
        if (cancelToken?.cancelled) {
          flushText();
          emitCancelled('tool_loop');
          return;
        }

        flushText();

        if (needsMaxTokensContinuation(response)) {
          this.memory.appendMessage(sessionId, { role: 'assistant', content: response.content, reasoningContent: response.reasoningContent });
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: '[Continue from where you left off. Do not repeat what you already said.]',
          });
        } else {
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });

          let interruptedDuringTools = false;
          for (const tc of response.toolCalls!) {
            if (cancelToken?.cancelled) break;
            if (this.attentionController.hasInterruptPending()) {
              log.info('Attention interrupt pending — skipping remaining tools', {
                agentId: this.id, taskId, skippedTool: tc.name,
              });
              this.memory.appendMessage(sessionId, {
                role: 'tool',
                content: '[Tool skipped — preempted by higher-priority item]',
                toolCallId: tc.id,
              });
              interruptedDuringTools = true;
              continue;
            }
            emitToolStart(tc.name, tc.arguments);
            const toolStart = Date.now();
            try {
              const preemptionRace = this.attentionController.waitForPreemptionSignal();
              const toolResult = this.executeTool(tc, undefined, sessionId);
              const raceResult = await Promise.race([
                toolResult.then(r => ({ source: 'tool' as const, value: r })),
                preemptionRace.then(() => ({ source: 'preempt' as const, value: undefined })),
              ]);
              this.attentionController.clearPreemptionSignal();

              let result: string;
              if (raceResult.source === 'preempt') {
                log.info('Tool execution preempted by critical interrupt', {
                  agentId: this.id, taskId, tool: tc.name,
                  elapsedMs: Date.now() - toolStart,
                });
                result = await toolResult;
                result = this.offloadLargeResult(tc.name, result);
                interruptedDuringTools = true;
              } else {
                result = raceResult.value as string;
                result = this.offloadLargeResult(tc.name, result);
              }

              const isErr = isErrorResult(result);
              const durationMs = Date.now() - toolStart;
              emitToolEnd(tc.name, {
                success: !isErr,
                durationMs,
                arguments: tc.arguments,
                result,
              });
              this.emitAudit({ type: 'tool_call', action: tc.name, durationMs, success: !isErr });
              this.recordSubmissionOutcome(tc.name, result);
              this.memory.appendMessage(sessionId, {
                role: 'tool',
                content: result,
                toolCallId: tc.id,
              });
              if (interruptedDuringTools) break;
            } catch (toolErr) {
              this.attentionController.clearPreemptionSignal();
              const durationMs = Date.now() - toolStart;
              emitToolEnd(tc.name, { success: false, durationMs, arguments: tc.arguments, error: String(toolErr) });
              this.emitAudit({ type: 'tool_call', action: tc.name, durationMs, success: false });
              this.memory.appendMessage(sessionId, {
                role: 'tool',
                content: `Error: ${String(toolErr)}`,
                toolCallId: tc.id,
              });
            }
          }

          if (interruptedDuringTools) {
            for (const tc of response.toolCalls!) {
              const hasResult = this.memory.getRecentMessages(sessionId, 100)
                .some(m => m.role === 'tool' && m.toolCallId === tc.id);
              if (!hasResult) {
                this.memory.appendMessage(sessionId, {
                  role: 'tool',
                  content: '[Tool skipped — preempted by higher-priority item]',
                  toolCallId: tc.id,
                });
              }
            }
          }
        }

        if (cancelToken?.cancelled) {
          emitCancelled('after_tools');
          return;
        }

        // Flush buffered live comments now that all tool results are safely appended.
        this.flushPendingInjections(sessionId);

        // ── Attention yield point ──────────────────────────────────────
        // Between LLM turns is a safe point to check for higher-priority
        // mailbox items. All tool results are saved to the session, so we
        // can pause and resume without data loss.
        const yieldResult = await this.checkAttentionYieldPoint();
        if (yieldResult.decision === 'preempt' || yieldResult.decision === 'cancel') {
          const statusLabel = yieldResult.decision === 'cancel' ? 'cancelled' : 'preempted';
          // 原因回写 token（唯一写者）+ 事件 metadata（唯一分派依据）。
          // 下游 task-service 只按这个原因决定「写什么注记 / 要不要重放」，
          // 不再从文本或状态反推。
          const stopReason: ExecutionStopReason =
            yieldResult.decision === 'cancel' ? 'user_cancel' : 'preempted';
          cancelExecutionToken(cancelToken, stopReason);
          emit('status', statusLabel, {
            stopReason,
            reason: yieldResult.reasoning,
            preemptedBy: yieldResult.item?.sourceType,
          });
          log.info(`Task ${statusLabel} by higher-priority mailbox item`, {
            taskId,
            agentId: this.id,
            decision: yieldResult.decision,
            preemptedBy: yieldResult.item?.sourceType,
            reasoning: yieldResult.reasoning?.slice(0, 120),
          });
          return;
        }
        if (yieldResult.decision === 'merge' && yieldResult.item) {
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: `[LIVE UPDATE]\n\n${turnContentOf(yieldResult.item)}`,
          });
          if (typeof yieldResult.item.runtime?.responsePromise?.resolve === 'function') {
            yieldResult.item.runtime.responsePromise.resolve('[merged]');
          }
          log.debug('Merged mailbox item into active task session', {
            taskId,
            mergedType: yieldResult.item.sourceType,
          });
        }

        // C8-B：轮内 delta 注入 —— 在下面这次 LLM 续跑**之前**。
        // 矛盾事实（撤单 / 驳回 / 更正）当场中止本回合：`agent_decisions`
        // 落 `decision_type='cancel'`，副作用已发生的部分由台账留痕。
        const taskTurnDelta = this.injectTurnDelta(sessionId);
        if (taskTurnDelta?.decision === 'cancel') {
          cancelExecutionToken(cancelToken, 'user_cancel');
          emit('status', 'cancelled', {
            stopReason: 'user_cancel',
            reason: `in-turn delta: ${taskTurnDelta.decisiveItemId ?? 'unknown'}`,
          });
          log.info('Task execution cancelled by in-turn delta', {
            taskId,
            agentId: this.id,
            decisiveItemId: taskTurnDelta.decisiveItemId,
          });
          return;
        }

        // Re-inject critical task completion reminder every 10 tool iterations
        // to prevent "lost in the middle" — the original task_submit_review
        // instruction drifts away from recent context as tool calls accumulate.
        if (taskToolIterations > 0 && taskToolIterations % 10 === 0) {
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: [
              `[SYSTEM REMINDER — Task ${taskId}]`,
              'You have completed multiple tool call rounds. Remember:',
              '- When ALL your work is done, you MUST call `task_submit_review` with summary and human-facing deliverables.',
              '- If you are stuck or blocked, update the task status to `blocked` with an explanation.',
              '- Do NOT just stop — the task is NOT complete until you call `task_submit_review`.',
              '- Use `task_note` to record progress before submitting.',
            ].join('\n'),
          });
          log.debug('Injected task completion reminder', { taskId, iteration: taskToolIterations });
        }

        // Mid-execution reflection nudge every 30 tool iterations.
        // Forces the agent to pause and capture insights while context is fresh.
        if (taskToolIterations > 0 && taskToolIterations % 30 === 0) {
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: [
              '[REFLECTION CHECKPOINT]',
              `You have completed ${taskToolIterations} tool call rounds on this task.`,
              'Before continuing, briefly consider:',
              '- Have you encountered any surprising errors or workarounds worth remembering?',
              '- Have you discovered a better tool or approach mid-task?',
              'If yes, save it now using `memory_save` with tags: `["insight", ...]`.',
              'Then continue with the task.',
            ].join('\n'),
          });
          log.debug('Injected mid-execution reflection nudge', { taskId, iteration: taskToolIterations });
        }

        llmTools = this.refreshToolsAfterDiscover(llmTools, response.toolCalls, taskToolSelectOpts);

        const preparedTaskCont = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: this.requestHistory(sessionId),
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(this.requestHistory(sessionId)),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });
        taskLlmStart = Date.now();
        response = await this.withLlmRetry(
          () => this.llmChatStream(
            {
              messages: preparedTaskCont.messages,
              tools: llmTools.length > 0 ? llmTools : undefined,
              metadata: this.getLLMMetadata(sessionId),
              compaction: useCompaction,
              systemCacheSegments,
              ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
            },
            handleStreamEvent,
            this.getEffectiveProvider(),
            abortController.signal,
            { sessionId: sessionId ?? this.currentSessionId },
          ),
          'Task execution LLM continuation',
          abortController.signal,
        );
        taskLlmTokens = response.usage.inputTokens + response.usage.outputTokens;
        this.updateTokensUsed(taskLlmTokens);
        this.calibrateTokenCounter(response.usage.inputTokens, preparedTaskCont.sessionId);
        this.emitLlmRequestAudit('task_execution', response, Date.now() - taskLlmStart, taskLlmTokens);
      }

      // Final cancel check after the tool loop exits
      if (cancelToken?.cancelled) {
        flushText();
        emitCancelled('post_loop');
        return;
      }

      // ── 收尾裁定：本轮到底提交了没有？ ─────────────────────────────
      // 事实唯一来源 = `task_submit_review` 的**结果**（TaskAsyncContext.submission）。
      // 旧实现扫最近 500 条消息里的工具名：把「调用」当「成功」（被拒的提交也算），
      // 且长会话里调用落在窗口外会被误判为未提交。
      const submittedNow = () => this.currentSubmissionState()?.submitted === true;
      if (!submittedNow() && !cancelToken?.cancelled) {
        this.memory.appendMessage(sessionId, { role: 'assistant', content: response.content, reasoningContent: response.reasoningContent });

        // 提醒阶段是「有限次回合」，不是「一次机会」：每一轮的工具结果必须回灌给
        // 模型，下一轮才判定是否已提交。旧实现只发一次 LLM 请求、执行完它的工具就
        // 直接收尾 —— 模型只要把这一次机会用于继续干活（跑测试/改文件），就必然再
        // 次落空，救济阀等于不存在。
        for (
          let reminderTurn = 1;
          reminderTurn <= MAX_SUBMIT_REMINDER_TURNS && !submittedNow() && !cancelToken?.cancelled;
          reminderTurn++
        ) {
          log.warn('Task execution ending without task_submit_review — injecting final reminder', {
            taskId,
            agentId: this.id,
            reminderTurn,
            maxTurns: MAX_SUBMIT_REMINDER_TURNS,
          });
          flushText();
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: buildSubmitReminder({
              taskId,
              turn: reminderTurn,
              maxTurns: MAX_SUBMIT_REMINDER_TURNS,
              submitError: this.currentSubmissionState()?.lastError,
            }),
          });

        const preparedFinal = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: this.requestHistory(sessionId),
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(this.requestHistory(sessionId)),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });
        taskLlmStart = Date.now();
        response = await this.withLlmRetry(
          () => this.llmChatStream(
            {
              messages: preparedFinal.messages,
              tools: llmTools.length > 0 ? llmTools : undefined,
              metadata: this.getLLMMetadata(sessionId),
              compaction: useCompaction,
              systemCacheSegments,
              ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}),
            },
            handleStreamEvent,
            this.getEffectiveProvider(),
            abortController.signal,
            { sessionId: sessionId ?? this.currentSessionId },
          ),
          'Task execution final submit reminder',
          abortController.signal,
        );
        taskLlmTokens = response.usage.inputTokens + response.usage.outputTokens;
        this.updateTokensUsed(taskLlmTokens);
        this.calibrateTokenCounter(response.usage.inputTokens, preparedFinal.sessionId);

        // 模型没有请求工具，却也没提交：它认为自己说完了 → 记下回复并退出提醒循环。
        if (!response.toolCalls?.length) {
          flushText();
          const finalReply = stripCompletionMarker(sanitizeLLMReply(response.content));
          this.memory.appendMessage(sessionId, { role: 'assistant', content: finalReply, reasoningContent: response.reasoningContent });
          break;
        }

        // 有工具调用 → 执行，并把结果回灌给模型；循环继续，下一轮重新判定是否已提交。
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: response.content,
          toolCalls: response.toolCalls,
          reasoningContent: response.reasoningContent,
        });
        await this.runSubmitPhaseToolCalls(sessionId, response.toolCalls, taskId, cancelToken, {
          start: emitToolStart,
          end: emitToolEnd,
        });
        flushText();
        }
      } else {
        flushText();
        const finalReply = stripCompletionMarker(sanitizeLLMReply(response.content));
        this.memory.appendMessage(sessionId, { role: 'assistant', content: finalReply, reasoningContent: response.reasoningContent });
      }

      emit('status', 'execution_finished', {});
      this.metricsCollector.recordTaskCompletion(taskId, 'completed', Date.now() - taskStartMs);
      this.eventBus.emit('task:completed', { taskId, agentId: this.id });
      log.info('Task execution finished', { taskId, agentId: this.id });
    } catch (error) {
      // If abort was triggered by cancel, treat as cancellation not error
      if (cancelToken?.cancelled) {
        flushText();
        emitCancelled('caught_abort');
        return;
      }
      // Save any partial assistant text to the session so retries have full context
      if (textBuffer.trim()) {
        this.memory.appendMessage(sessionId, {
          role: 'assistant',
          content: textBuffer + '\n\n[interrupted by error]',
        });
      }
      flushText();
      emit('error', String(error));
      this.metricsCollector.recordTaskCompletion(taskId, 'failed', Date.now() - taskStartMs);
      this.emitAudit({
        type: 'error',
        action: 'execute_task',
        success: false,
        detail: String(error),
      });
      log.error('Task execution failed', { taskId, agentId: this.id, error: String(error) });
      this.eventBus.emit('task:failed', { taskId, agentId: this.id, error: String(error) });
      taskFailed = String(error);
      throw error;
    } finally {
      this.activeScenario = undefined;
      if (cancelPollTimer) clearInterval(cancelPollTimer);

      // Task workspace tools are now task-local (stored in AsyncLocalStorage) and
      // automatically discarded when the async context ends — no restore needed.

      // Only remove from activeTasks if this execution is still the latest one.
      // A newer execution for the same taskId bumps the generation counter;
      // stale finally blocks must not clear it.
      if (this.activeTaskGen.get(taskId) === execGen) {
        this.activeTasks.delete(taskId);
        this.activeTaskGen.delete(taskId);
        this.pendingInjections.delete(sessionId);
        await this.finalizeBrowserSession(sessionId);
      }
      this.endActivity(taskActId);
      this.notifyStateChange();

      // 终态裁定统一收敛到 transitionStatus（内部按聚合状态 + 优先级判定）。
      if (taskFailed) {
        this.transitionStatus({ to: 'error', message: taskFailed });
      } else {
        this.transitionStatus({ to: 'idle' });
      }
    }
  }

  /**
   * 本轮执行的提交事实（唯一事实源）。由 task_submit_review 的结果写入。
   * 没有安装执行上下文时返回 undefined —— 调用方按「未安装 = 不适用」处理。
   */
  private currentSubmissionState(): TaskSubmissionState | undefined {
    return taskAsyncContext.getStore()?.submission;
  }

  /**
   * 记录 `task_submit_review` 的**结果**（不是调用）。成功 = 本轮已提交；
   * 失败 = 记下被拒原因，稍后原样放进提醒里告诉模型（例如「还有 N 个子任务未完成」）。
   */
  private recordSubmissionOutcome(toolName: string, result: string): void {
    if (toolName !== 'task_submit_review') return;
    const state = this.currentSubmissionState();
    if (!state) return;
    try {
      const parsed = JSON.parse(result) as { status?: string; error?: string };
      if (parsed.status === 'success') {
        state.submitted = true;
        delete state.lastError;
      } else {
        state.lastError = parsed.error ?? 'task_submit_review returned an error';
      }
    } catch {
      // 非 JSON 结果：退回「是否被标为错误」这一既有判据（仍以结果为准，不看调用）。
      if (!isErrorResult(result)) state.submitted = true;
    }
  }

  /**
   * 提醒阶段执行模型请求的工具，并把结果写回会话（下一轮模型才看得到）。
   *
   * 与主循环的区别：这里不做抢占竞速 —— 提醒阶段已经过检查点，目的是尽快收束；
   * 但仍保留取消与待处理中断的跳过语义，避免在收尾阶段吞掉高优先级动作。
   *
   * 工具事件**与主循环同口径**：`emitTool` 由 `_executeTaskInternal` 传入
   * （它同时发 onLog 流条目与活动日志）。旧实现在这里一句都不发，于是
   * 「提醒阶段干了一整轮活」在 task_logs / execution_stream 里 = 0 条动作条目，
   * 零产出守卫把每个 run 判成空转 —— tsk_133c17e14181541c0898fc98 事故根因。
   */
  private async runSubmitPhaseToolCalls(
    sessionId: string,
    toolCalls: LLMToolCall[],
    taskId: string,
    cancelToken: { cancelled: boolean } | undefined,
    emitTool: {
      start: (name: string, args: unknown) => void;
      end: (name: string, meta: Record<string, unknown>) => void;
    },
  ): Promise<void> {
    for (const tc of toolCalls) {
      if (cancelToken?.cancelled) break;
      if (this.attentionController.hasInterruptPending()) {
        this.memory.appendMessage(sessionId, {
          role: 'tool',
          content: '[Tool skipped — preempted by higher-priority item]',
          toolCallId: tc.id,
        });
        continue;
      }
      emitTool.start(tc.name, tc.arguments);
      const toolStart = Date.now();
      try {
        let result = await this.executeTool(tc, undefined, sessionId);
        result = this.offloadLargeResult(tc.name, result);
        const isErr = isErrorResult(result);
        const durationMs = Date.now() - toolStart;
        emitTool.end(tc.name, { success: !isErr, durationMs, arguments: tc.arguments, result });
        this.emitAudit({ type: 'tool_call', action: tc.name, durationMs, success: !isErr });
        this.recordSubmissionOutcome(tc.name, result);
        this.memory.appendMessage(sessionId, { role: 'tool', content: result, toolCallId: tc.id });
      } catch (toolErr) {
        const durationMs = Date.now() - toolStart;
        emitTool.end(tc.name, { success: false, durationMs, arguments: tc.arguments, error: String(toolErr) });
        this.emitAudit({ type: 'tool_call', action: tc.name, durationMs, success: false });
        this.memory.appendMessage(sessionId, { role: 'tool', content: `Error: ${String(toolErr)}`, toolCallId: tc.id });
      }
    }
    log.debug('Submit-phase tool calls executed', { taskId, agentId: this.id, count: toolCalls.length });
  }

  /**
   * Continue an existing session with a new user message, using streamed
   * LLM calls and the same onLog callback as task execution. This gives
   * callers full visibility (text deltas, tool_start/tool_end events) without
   * the task lifecycle overhead (no task_submit_review requirement).
   */
  async respondInSession(
    sessionId: string,
    userMessage: string,
    onLog: (entry: {
      seq: number;
      type: string;
      content: string;
      metadata?: unknown;
      persist: boolean;
    }) => void,
  ): Promise<string> {
    this.transitionStatus({ to: 'working' });
    // Same contract as handleMessage / task execution: record the launching
    // scenario so async callbacks registered from this turn replay it.
    this.activeScenario = 'chat';
    const risLabel = userMessage.replace(/^[\s#*[\]]+/g, '').slice(0, 80) || 'Session response';
    const actId = this.startActivity('respond_in_session', risLabel);

    let seq = 0;
    const emit = (type: string, content: string, metadata?: unknown) => {
      onLog({ seq: seq++, type, content, metadata, persist: true });
    };
    const rawEmitDeltaRIS = (text: string) => {
      onLog({ seq: -1, type: 'text_delta', content: text, persist: false });
    };
    const markerDeltaRIS = createMarkerStrippingDelta(rawEmitDeltaRIS);
    const emitDelta = markerDeltaRIS.emit;

    this.memory.getOrCreateSession(this.id, sessionId);
    this.memory.appendMessage(sessionId, { role: 'user', content: userMessage });

    const cognitiveContext = this.buildCognitiveContext();

    const systemPromptBuild = await this.contextEngine.buildSystemPrompt({
      agentId: this.id,
      agentName: this.config.name,
      role: this.role,
      orgContext: this.orgContext,
      contextMdPath: this.contextMdPath,
      handbookPath: this.handbookPath,
      memory: this.memory,
      currentQuery: userMessage,
      identity: this.identityContext,
      liveColleagueStatuses: this.colleagueStatusProvider?.(),
      viewerContext: this.runtimeViewerContext,
      assignedTasks: this.tasksFetcher?.(),
      pendingCallbacks: pendingCallbackRegistry.getByAgentId(this.id),
      deliverableContext: this.getDeliverableContext(userMessage),
      environment: this.environmentProfile,
      scenario: 'chat',
      agentWorkspace: this.pathPolicy ? {
        primaryWorkspace: this.pathPolicy.primaryWorkspace,
        sharedWorkspace: this.pathPolicy.sharedWorkspace,
        builderArtifactsDir: this.pathPolicy.builderArtifactsDir,
      } : undefined,
      dynamicContext: this.getDynamicContext(),
      activatedSkills: this.getActivatedSkillContext(),
      agentDataDir: this.dataDir,
      availableSkills: this.getAvailableSkillCatalog(),
      availableTools: this.getGatewayToolCatalogForPrompt(),
      mailboxContext: this.getMailboxContext(),
      concurrentContext: this.getConcurrentContext(),
      workflowContext: this.workflowContextFetcher?.(),
      cognitiveContext,
      ...this.getTeamContextParams(),
    });
    const { volatile: volatileState } = systemPromptBuild;
    let { text: systemPrompt, segments: systemCacheSegments } = systemPromptBuild;
    this.volatileState = volatileState;

    const risToolSelectOpts = { userMessage };
    let llmTools = this.buildToolDefinitions(risToolSelectOpts);
    const useCompaction = this.llmRouter.isCompactionSupported(this.getEffectiveProvider());
    let textBuffer = '';
    let thinkingBuffer = '';
    const flushThinking = () => {
      if (thinkingBuffer.trim()) {
        emit('text', thinkingBuffer, { isThinking: true });
        thinkingBuffer = '';
      }
    };
    const flushText = () => {
      markerDeltaRIS.flush();
      flushThinking();
      if (textBuffer.trim()) {
        emit('text', textBuffer);
        textBuffer = '';
      }
    };
    const handleStreamEvent = (event: { type: string; text?: string; thinking?: string }) => {
      if (event.type === 'thinking_delta' && event.thinking) {
        thinkingBuffer += stripToolNoise(event.thinking);
      }
      if (event.type === 'text_delta' && event.text) {
        const cleanText = stripToolNoise(event.text);
        textBuffer += cleanText;
        emitDelta(cleanText);
      }
    };

    try {
      let prepared;
      ({
        prepared,
        llmTools,
        systemPrompt,
        systemCacheSegments,
      } = await this.prepareWithAffordGuard({
        systemPrompt,
        systemCacheSegments,
        llmTools,
        sessionId,
        scenario: 'chat',
        currentQuery: userMessage,
      }));
      const messages = prepared.messages;

      let risLlmStart = Date.now();
      let response = await this.withLlmRetry(
        () => this.llmChatStream(
          { messages, tools: llmTools.length > 0 ? llmTools : undefined, metadata: this.getLLMMetadata(sessionId), compaction: useCompaction, systemCacheSegments, ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}) },
          handleStreamEvent,
          this.getEffectiveProvider(),
          undefined,
          { sessionId: sessionId ?? this.currentSessionId },
        ),
        'RespondInSession LLM call',
      );
      let risTokens = response.usage.inputTokens + response.usage.outputTokens;
      this.updateTokensUsed(risTokens);
      this.calibrateTokenCounter(response.usage.inputTokens, prepared.sessionId);
      this.emitLlmRequestAudit('respond_in_session', response, Date.now() - risLlmStart, risTokens);

      let toolIter = 0;
      // Config-driven safety cap on tool iterations (same source as the other loops).
      const effectiveMaxIter = this._maxToolIterations;
      while (
        shouldContinueToolLoop(response, { endTurnRequested: this.endTurnRequested })
      ) {
        if (++toolIter > effectiveMaxIter) {
          log.warn('respondInSession tool loop hit max iterations', {
            agentId: this.id, sessionId, iterations: toolIter, cap: effectiveMaxIter,
          });
          break;
        }
        flushText();

        if (needsMaxTokensContinuation(response)) {
          this.memory.appendMessage(sessionId, { role: 'assistant', content: response.content, reasoningContent: response.reasoningContent });
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: '[Continue from where you left off. Do not repeat what you already said.]',
          });
        } else {
          this.memory.appendMessage(sessionId, {
            role: 'assistant',
            content: response.content,
            toolCalls: response.toolCalls,
            reasoningContent: response.reasoningContent,
          });

          let risInterruptedDuringTools = false;
          for (const tc of response.toolCalls!) {
            if (this.attentionController.hasInterruptPending()) {
              this.memory.appendMessage(sessionId, {
                role: 'tool',
                content: '[Tool skipped — preempted by higher-priority item]',
                toolCallId: tc.id,
              });
              risInterruptedDuringTools = true;
              continue;
            }
            emit('tool_start', tc.name, { arguments: tc.arguments });
            this.emitActivityLog(actId, 'tool_start', tc.name, { arguments: tc.arguments });
            const toolStart = Date.now();
            try {
              let result = await this.executeTool(tc, undefined, sessionId);
              result = this.offloadLargeResult(tc.name, result);
              const isErr = isErrorResult(result);
              const durationMs = Date.now() - toolStart;
              emit('tool_end', tc.name, { success: !isErr, durationMs, arguments: tc.arguments, result });
              this.emitActivityLog(actId, 'tool_end', tc.name, { durationMs, success: !isErr, arguments: tc.arguments, result });
              this.emitAudit({ type: 'tool_call', action: tc.name, durationMs, success: !isErr });
              this.memory.appendMessage(sessionId, { role: 'tool', content: result, toolCallId: tc.id });
            } catch (toolErr) {
              const durationMs = Date.now() - toolStart;
              emit('tool_end', tc.name, { success: false, durationMs, arguments: tc.arguments, error: String(toolErr) });
              this.emitActivityLog(actId, 'tool_end', tc.name, { durationMs, success: false, arguments: tc.arguments, error: String(toolErr) });
              this.emitAudit({ type: 'tool_call', action: tc.name, durationMs, success: false });
              this.memory.appendMessage(sessionId, { role: 'tool', content: `Error: ${String(toolErr)}`, toolCallId: tc.id });
            }
          }
        }

        // Attention yield point — respondInSession is preemptable.
        const risYield = await this.checkAttentionYieldPoint();
        if (risYield.decision === 'preempt' || risYield.decision === 'cancel') {
          const marker = risYield.decision === 'cancel' ? '[cancelled]' : '[preempted]';
          log.info(`respondInSession ${risYield.decision} by higher-priority item`, {
            agentId: this.id, sessionId,
            preemptedBy: risYield.item?.sourceType,
          });
          return marker;
        }
        if (risYield.decision === 'merge' && risYield.item) {
          this.memory.appendMessage(sessionId, {
            role: 'user',
            content: `[LIVE UPDATE]\n\n${turnContentOf(risYield.item)}`,
          });
          if (typeof risYield.item.runtime?.responsePromise?.resolve === 'function') {
            risYield.item.runtime.responsePromise.resolve('[merged]');
          }
        }

        // C8-B：轮内 delta 注入 —— 在下面这次 LLM 续跑**之前**。
        const risTurnDelta = this.injectTurnDelta(sessionId);
        if (risTurnDelta?.decision === 'cancel') {
          log.info('respondInSession cancelled by in-turn delta', {
            agentId: this.id,
            decisiveItemId: risTurnDelta.decisiveItemId,
          });
          flushText();
          return '[cancelled]';
        }

        llmTools = this.refreshToolsAfterDiscover(llmTools, response.toolCalls, risToolSelectOpts);

        const preparedCont = await this.contextEngine.prepareMessages({
          systemPrompt,
          sessionMessages: this.requestHistory(sessionId),
          memory: this.memory,
          sessionId,
          agentId: this.id,
          ...this.getPrepareBudgetOpts(this.requestHistory(sessionId)),
          toolDefinitions: llmTools,
          systemCacheSegments,
          volatileState: this.volatileState,
        });
        risLlmStart = Date.now();
        response = await this.withLlmRetry(
          () => this.llmChatStream(
            { messages: preparedCont.messages, tools: llmTools.length > 0 ? llmTools : undefined, metadata: this.getLLMMetadata(sessionId), compaction: useCompaction, systemCacheSegments, ...(this.getEffectiveModel() ? { model: this.getEffectiveModel() } : {}), ...(this.getEffectiveReasoningEffort() ? { reasoningEffort: this.getEffectiveReasoningEffort() } : {}) },
            handleStreamEvent,
            this.getEffectiveProvider(),
            undefined,
            { sessionId: sessionId ?? this.currentSessionId },
          ),
          'RespondInSession LLM continuation',
        );
        risTokens = response.usage.inputTokens + response.usage.outputTokens;
        this.updateTokensUsed(risTokens);
        this.calibrateTokenCounter(response.usage.inputTokens, preparedCont.sessionId);
        this.emitLlmRequestAudit('respond_in_session', response, Date.now() - risLlmStart, risTokens);
      }

      // End the turn when the model stops calling tools. No extra "confirm done"
      // LLM round — finish work inside the tool loop; marker is prompt-only.

      flushText();
      const rawReply = sanitizeLLMReply(response.content);
      const displayReply = stripCompletionMarker(rawReply);
      if (displayReply.trim()) {
        this.emitActivityLog(actId, 'text', displayReply);
      }
      this.memory.appendMessage(sessionId, { role: 'assistant', content: displayReply, reasoningContent: response.reasoningContent });
      return rawReply;
    } catch (error) {
      if (textBuffer.trim()) {
        this.memory.appendMessage(sessionId, { role: 'assistant', content: textBuffer + '\n\n[interrupted by error]' });
      }
      flushText();
      emit('error', String(error));
      throw error;
    } finally {
      this.activeScenario = undefined;
      this.endActivity(actId);
      this.transitionStatus({ to: 'idle' });
      await this.finalizeBrowserSession(sessionId);
    }
  }

  private skillProficiency = new Map<
    string,
    { uses: number; successes: number; lastUsed: string }
  >();

  getSkillProficiency(): Record<string, { uses: number; successes: number; lastUsed: string }> {
    return Object.fromEntries(this.skillProficiency);
  }

  recordToolUsage(toolName: string, success: boolean): void {
    const existing = this.skillProficiency.get(toolName) ?? { uses: 0, successes: 0, lastUsed: '' };
    existing.uses += 1;
    if (success) existing.successes += 1;
    existing.lastUsed = new Date().toISOString();
    this.skillProficiency.set(toolName, existing);
  }

  addMemory(content: string, type: 'fact' | 'note' = 'fact'): void {
    this.memory.addEntry({
      id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      type,
      content,
    });
  }

  /**
   * THE single notebook write path.
   *
   * Every writer — the `notebook_upsert` tool, triage, deliberation, and the CPP
   * notebook writer — must go through here, because the entry cap and the TTL are
   * only meaningful as an *invariant* (true after every write), not as a check on
   * one code path. Three writers used to call `workingMemory.set()` directly and
   * were never counted, so entries grew without bound (real notebook: 26 entries /
   * 23 of them over the agent cap of 4).
   *
   * Returns what the write did, so tool output can tell the agent when something
   * was dropped instead of silently losing it.
   */
  private writeNotebookEntry(
    rawKey: string,
    content: string,
    managed: NotebookEntryManaged = 'agent',
  ): { status: string; key: string; evicted?: string; expired?: string[] } {
    const key = normalizeNotebookKey(rawKey);
    if (!key) return { status: 'error', key: '' };

    // R13-T3: 接了 facts 时，唯一写口 = upsertFocusEntry —— facts 是存储，
    // NOTEBOOK.md 是派生导出（persist 时渲染）。
    const focusBinding = this.focusBinding;
    if (focusBinding) {
      const res = upsertFocusEntry(focusBinding, key, content, { managed });
      this.scheduleNotebookPersist();
      return res.status === 'error'
        ? { status: 'error', key: res.key }
        : {
            status: 'updated',
            key: res.key,
            ...(res.evicted !== undefined ? { evicted: res.evicted } : {}),
            ...(res.expired !== undefined ? { expired: res.expired } : {}),
          };
    }

    const truncated = content.slice(0, NOTEBOOK_MAX_CHARS_PER_ENTRY);
    this.workingMemory.set(key, { text: truncated, updatedAt: Date.now(), managed });

    // Re-establish the invariants (TTL + caps) after the write. `pruneNotebookEntries`
    // never evicts the entry just written: it has the newest `updatedAt`, and
    // eviction is oldest-first.
    const pruned = pruneNotebookEntries(this.workingMemory);
    this.scheduleNotebookPersist();

    return {
      status: 'updated',
      key,
      ...(pruned.evicted.length > 0 ? { evicted: pruned.evicted.join(', ') } : {}),
      ...(pruned.expired.length > 0 ? { expired: pruned.expired } : {}),
    };
  }

  /**
   * One-time migration: retired `state.md` → notebook `system` tier.
   *
   * `state.md` was the "short-lived situational state" half of the old
   * knowledge.md/state.md dual store. It had a reader (reflex prompt) and a TTL pruner
   * (dream cycle) but **no write tool at all**, so in practice it held one hand-written
   * blob (or nothing) while every writer went to the notebook instead. By the
   * `(scope × durability)` rule, situational state is Working-layer data — so its
   * content folds into the notebook instead of being dropped on the floor.
   *
   * Idempotent: a successful run leaves a tombstone, and a tombstone carries no
   * importable content.
   */
  private migrateRetiredStateFile(): void {
    const marker = '<!-- retired 2026-09-16: state.md store removed; situational state lives in NOTEBOOK.md (system tier) -->';
    try {
      const stateFile = join(this.dataDir, 'state.md');
      if (!existsSync(stateFile)) return;
      const raw = readFileSync(stateFile, 'utf8');
      if (raw.includes('retired 2026-09-16')) return; // already migrated
      const body = raw
        .split('\n')
        .filter((line) => !/^#\s*State\s*$/i.test(line.trim()))
        .join('\n')
        .trim();
      if (body) {
        this.writeNotebookEntry('legacy-state', body, 'system');
        log.info('Migrated retired state.md into notebook key `legacy-state`', { chars: body.length });
      }
      writeFileSync(stateFile, `${marker}\n`, 'utf8');
    } catch (err) {
      log.warn('state.md migration skipped', { error: String(err) });
    }
  }

  /** Apply the notebook invariants to the in-memory map after load / on demand. */
  private enforceNotebookLimits(): { expired: string[]; evicted: string[]; changed: boolean } {
    const before = this.workingMemory.size;
    const pruned = pruneNotebookEntries(this.workingMemory);
    const changed = this.workingMemory.size !== before;
    if (changed) {
      log.info('Notebook normalized', {
        agentId: this.id,
        expired: pruned.expired.length,
        evicted: pruned.evicted.length,
        entriesAfter: this.workingMemory.size,
      });
    }
    return { ...pruned, changed };
  }

  updateWorkingMemory(key: string, content: string, managed?: NotebookEntryManaged): { status: string; key: string; evicted?: string; expired?: string[] } {
    return this.writeNotebookEntry(key, content, managed ?? 'agent');
  }

  clearWorkingMemory(key?: string): { status: string; cleared: number } {
    // R13-T3: 接了 facts 时，清除 = 墓碑化 fact 行（retract 事件）。
    const focusBinding = this.focusBinding;
    if (focusBinding) {
      const res = key ? removeFocusEntry(focusBinding, key) : clearFocusEntries(focusBinding);
      if (res.removed > 0) this.scheduleNotebookPersist();
      return { status: 'cleared', cleared: res.removed };
    }
    if (key) {
      const result = { status: 'cleared', cleared: this.workingMemory.delete(key) ? 1 : 0 };
      if (result.cleared > 0) this.scheduleNotebookPersist();
      return result;
    }
    const count = this.workingMemory.size;
    this.workingMemory.clear();
    if (count > 0) this.scheduleNotebookPersist();
    return { status: 'cleared', cleared: count };
  }

  getWorkingMemorySnapshot(): Array<{ key: string; text: string; updatedAt: number; managed?: string }> {
    // R13-T3: 接了 facts 时，快照来自唯一查询函数 —— notebook_read 与分身快照
    // （context-engine `cc.notebook`）共用。
    const focusBinding = this.focusBinding;
    if (focusBinding) {
      return queryFocusEntries(focusBinding).map(({ key, text, updatedAt, managed }) => ({ key, text, updatedAt, managed }));
    }
    return [...this.workingMemory.entries()].map(([key, v]) => ({ key, ...v }));
  }

  // ─── R13-T3: agent.focus.* facts 接线 ──────────────────────────────────────

  /**
   * 注入 agent.focus.* 的 facts 写者。唯一接线点 = agent-manager 的
   * applyFactsCapability（facts 能力唯一装配点）。先 flush 挂起的 Map 落盘 ——
   * 一次性存量迁移读的是最新文件；随后跑迁移（marker 幂等）。
   */
  setFocusFacts(service: FactService): void {
    this.flushNotebook();
    this.focusFactService = service;
    this.focusFactsReady = this.runNotebookFactsMigration();
  }

  /** start() 的入口：未就绪时重试迁移（如 service 在 start 之后才接上）。 */
  private ensureFocusFacts(): boolean {
    if (!this.focusFactService) return false;
    if (!this.focusFactsReady) this.focusFactsReady = this.runNotebookFactsMigration();
    return this.focusFactsReady;
  }

  /**
   * 跑存量迁移（NOTEBOOK.md → facts）并记录结果。marker 落地前 fail-closed：
   * 返回 false ⇒ 读写两侧都回退 Map 路径，NOTEBOOK.md 仍是权威介质
   * （knowledge.md 迁移先例：「fail-closed 只读磁盘、失败回退 + log.warn」）。
   */
  private runNotebookFactsMigration(): boolean {
    const binding = this.focusBindingRaw;
    if (!binding) return false;
    if (this.focusFactsReady) return true;
    const r = migrateNotebookFromMarkdown(binding);
    if (!r.ok) {
      log.warn('NOTEBOOK.md → agent.focus.* migration incomplete; notebook stays on the markdown path', {
        agentId: this.id,
        entriesIn: r.entriesIn,
        rowsLanded: r.rowsLanded,
        failures: r.failures,
      });
    }
    return r.ok;
  }

  /** 对外可见 binding = 写者已注入 **且** 迁移 marker 已落地（fail-closed）。 */
  private get focusBinding(): FocusFactsBinding | undefined {
    const raw = this.focusBindingRaw;
    return raw !== undefined && this.focusFactsReady ? raw : undefined;
  }

  private get focusBindingRaw(): FocusFactsBinding | undefined {
    if (!this.focusFactService) return undefined;
    return { facts: this.focusFactService, subjectId: this.id, dataDir: this.dataDir };
  }

  /**
   * Debounced write of NOTEBOOK.md.
   *
   * Debounce alone STARVES: every write resets the timer, so a chatty turn can
   * defer the disk write indefinitely and lose it if the process exits inside the
   * window. A maxWait deadline bounds the staleness while still coalescing bursts.
   */
  private scheduleNotebookPersist(): void {
    const now = Date.now();
    if (this.notebookSaveDeadline === undefined) {
      this.notebookSaveDeadline = now + NOTEBOOK_PERSIST_MAX_WAIT_MS;
    }
    const delay = Math.max(0, Math.min(2000, (this.notebookSaveDeadline ?? now) - now));
    if (this.notebookSaveTimer) clearTimeout(this.notebookSaveTimer);
    this.notebookSaveTimer = setTimeout(() => {
      this.notebookSaveTimer = undefined;
      this.notebookSaveDeadline = undefined;
      this.persistNotebookSync();
    }, delay);
  }

  /** Flush any pending notebook write right now (shutdown / heartbeat safety net). */
  flushNotebook(): void {
    if (!this.notebookSaveTimer) return;
    clearTimeout(this.notebookSaveTimer);
    this.notebookSaveTimer = undefined;
    this.notebookSaveDeadline = undefined;
    this.persistNotebookSync();
  }

  /** Synchronous write of the notebook to disk. */
  private persistNotebookSync(): void {
    try {
      const focusBinding = this.focusBinding;
      if (focusBinding) {
        // R13-T3: NOTEBOOK.md 是只读派生导出 —— 渲染（enforce → serialize → 落盘）
        // 是它的唯一写者。
        renderFocusNotebook(focusBinding);
        return;
      }
      saveNotebook(this.dataDir, this.workingMemory);
    } catch (err) {
      log.warn('Failed to persist NOTEBOOK.md', { error: String(err) });
    }
  }

  registerTool(handler: AgentToolHandler): void {
    this.tools.set(handler.name, handler);
  }

  /** Check if any registered tool name starts with the given prefix (e.g. "feishu-lark__"). */
  hasToolPrefix(prefix: string): boolean {
    const p = `${prefix}__`;
    for (const name of this.tools.keys()) {
      if (name.startsWith(p)) return true;
    }
    return false;
  }

  /**
   * Deliver a resolved async callback back to the agent through the mailbox.
   * - `in_session`: re-enter the originating session via a `callback_result` item
   *   so the agent continues where it left off (interactive/awaited work).
   * - `mailbox`: surface a fresh `system_event` — a new attention cycle
   *   (autonomous/background completions, scheduled wakeups).
   */
  deliverCallback(cb: {
    callbackId: string;
    type: CallbackType;
    deliveryMode: CallbackDelivery;
    originSessionId?: string;
    /** 发起回合的工作单元身份（有则回执直接落到那个实体上）。 */
    workUnitRef?: string;
    /** Scenario the callback was registered from — replayed on delivery (see
     *  `PendingCallback.originScenario`). Falls back to `heartbeat` when absent. */
    originScenario?: string;
    summary: string;
    content: string;
    exitCode?: number;
    correlationId?: string;
  }): void {
    if (cb.deliveryMode === 'mailbox') {
      this.enqueueToMailbox('system_event', {
        summary: cb.summary,
        content: cb.content,
        extra: {
          callbackId: cb.callbackId,
          callbackType: cb.type,
          correlationId: cb.correlationId,
          scenario: cb.originScenario,
        },
      });
      return;
    }
    this.enqueueToMailbox('callback_result', {
      summary: cb.summary,
      content: cb.content,
      extra: {
        callbackId: cb.callbackId,
        originSessionId: cb.originSessionId,
        // 会话身份契约：回调属于**发起它的那一轮**。显式表态为 `memory`，
        // 否则该轮会落到 `unknown`（每条回调都告警、且不写 DB→内存绑定），
        // 消费端只能自己拼兜底会话 id——后台结果因此被孤立到独立会话。
        sessionHint: cb.originSessionId
          ? { kind: 'memory' as const, memorySessionId: cb.originSessionId }
          : undefined,
        callbackType: cb.type,
        correlationId: cb.correlationId,
        exitCode: cb.exitCode,
        scenario: cb.originScenario,
      },
      // 结构身份交给 mailbox（本文件不拼 ref 语法）：回执因此能落到发起它的任务/会话上。
    }, cb.workUnitRef ? { workUnitRef: cb.workUnitRef } : undefined);
  }

  /**
   * After a tool executes, register any async callbacks implied by its result so
   * their eventual completion routes back to the agent:
   * - `background_exec` → a background-session callback (origin-session routing + heartbeat timeout surfacing).
   */
  private registerAsyncCallbacksFromToolResult(
    toolName: string,
    args: Record<string, unknown>,
    result: string,
    sessionId?: string,
  ): void {
    const originSessionId = sessionId ?? this.currentSessionId;
    if (!originSessionId) return;

    if (toolName === 'background_exec') {
      try {
        const parsed = JSON.parse(result) as { status?: string; sessionId?: string };
        if (parsed.status === 'running' && parsed.sessionId) {
          const timeoutSec = (args['timeout_seconds'] as number) ?? 300;
          // Registry timeout must outlast the process's own auto-kill so the
          // completion callback fires first; only flag as orphaned afterwards.
          const registryTimeoutMs = Math.max(10 * 60 * 1000, timeoutSec * 1000 + 60_000);
          this.registerBackgroundSession(
            parsed.sessionId,
            originSessionId,
            args['command'] as string | undefined,
            registryTimeoutMs,
            // Capture the LAUNCH scenario — the completion arrives outside a turn.
            this.activeScenario,
          );
        }
      } catch { /* non-JSON tool result — nothing to register */ }
      return;
    }
  }

  /**
   * Fire any scheduled wakeups that are due for this agent. Each due wakeup is
   * resolved (removed), delivered through the mailbox, and re-armed if recurring.
   * Runs on a coarse ~1-minute sweep — precise enough for human-scale follow-ups
   * while keeping the agent idle (token-free) in between.
   */
  private sweepDueWakeups(): void {
    const now = Date.now();
    for (const cb of pendingCallbackRegistry.getByAgentId(this.id)) {
      if (cb.type !== 'wakeup' || cb.wakeAt === undefined || cb.wakeAt > now) continue;
      // P3 -- claim BEFORE delivering. Every process loads all persisted callbacks
      // into its own memory at startup, so without a claim two processes would both
      // see this wakeup as due and both deliver it. The owner id carries the pid so
      // it names the PROCESS, not just the agent (the same agent can be hosted by
      // more than one process). A lost claim means another process owns it: skip,
      // do not deliver, do not re-arm.
      if (!pendingCallbackRegistry.claimDue(cb.id, `${this.id}#${process.pid}`, Agent.WAKEUP_CLAIM_LEASE_MS)) continue;
      this.deliverCallback({
        callbackId: cb.id,
        type: 'wakeup',
        deliveryMode: cb.deliveryMode ?? 'mailbox',
        originSessionId: cb.originSessionId,
        originScenario: asAgentScenario(cb.originScenario),
        summary: `Scheduled wakeup${cb.note ? `: ${cb.note.slice(0, 80)}` : ''}`,
        content: `[SCHEDULED WAKEUP] ${cb.note ?? 'Time-based check-in you registered earlier.'}\nScheduled for: ${new Date(cb.wakeAt).toISOString()}`,
        correlationId: cb.correlationId,
      });
      if (cb.recurringMs && cb.recurringMs > 0) {
        pendingCallbackRegistry.register({ ...cb, wakeAt: now + cb.recurringMs, registeredAt: now });
      }
    }
  }

  registerBackgroundSession(
    bgSessionId: string,
    originSessionId: string,
    command?: string,
    timeoutMs = 10 * 60 * 1000,
    originScenario?: AgentScenario,
  ): void {
    if (!originScenario) {
      // Every turn entry sets workspace().activeScenario (handleMessage, task
      // execution, respondInSession). A registration without one means a
      // producer path forgot — loud, because the completion would otherwise
      // silently fall back to the heartbeat reflex pack (no task tools).
      log.error('background_exec registered without an origin scenario — turn entry did not set activeScenario', {
        agentId: this.id, bgSessionId, originSessionId,
      });
    }
    // Lineage (origin session + scenario + work-unit identity) is written to
    // the ONE durable store. The completion bus reads it back from here, so a
    // restart cannot orphan the lineage from the persisted row.
    pendingCallbackRegistry.register({
      id: bgSessionId,
      agentId: this.id,
      originSessionId,
      type: 'background_exec',
      command,
      originScenario,
      workUnitRef: this.turnWorkUnitRef() ?? undefined,
      registeredAt: Date.now(),
      timeoutMs,
    });
  }

  getTools(): Map<string, AgentToolHandler> {
    return this.tools;
  }

  /**
   * Insert/replace a session's gateway context and evict the LEAST-RECENTLY-USED
   * session when over capacity (D6). The map is kept in access order:
   * `rememberGatewayContext` (write) and `touchGatewayContext` (read) both move
   * the key to the most-recent end, so a hot session is never evicted by a cold
   * insertion — insertion-order FIFO used to evict it.
   */
  private rememberGatewayContext(sessionId: string, ctx: GatewayExecutionContext): void {
    this.gatewayContextsBySession.delete(sessionId);
    this.gatewayContextsBySession.set(sessionId, ctx);
    while (this.gatewayContextsBySession.size > Agent.GATEWAY_CONTEXT_MAX_SESSIONS) {
      const lru = this.gatewayContextsBySession.keys().next().value;
      if (lru === undefined) break;
      this.gatewayContextsBySession.delete(lru);
    }
  }

  /** Mark a session's gateway context as recently used (read-touch for LRU). */
  private touchGatewayContext(sessionId: string): void {
    const ctx = this.gatewayContextsBySession.get(sessionId);
    if (!ctx) return;
    this.gatewayContextsBySession.delete(sessionId);
    this.gatewayContextsBySession.set(sessionId, ctx);
  }

  /** Run a gateway callback inside every turn-scoped async context of the shell call. */
  private runInGatewaySessionContext<T>(sessionId: string | undefined, fn: () => T): T {
    const captured = sessionId ? this.gatewayContextsBySession.get(sessionId) : undefined;
    if (sessionId) this.touchGatewayContext(sessionId);
    if (!captured) return fn();
    let run = fn;
    if (captured.heldLocks) {
      const inner = run;
      run = () => runWithHeldLocksContext(captured.heldLocks, inner);
    }
    if (captured.chatSubagentContext) {
      const inner = run;
      const ctx = captured.chatSubagentContext;
      run = () => chatSubagentContext.run(ctx, inner);
    }
    if (captured.mailboxContext) {
      const inner = run;
      const ctx = captured.mailboxContext;
      run = () => mailboxTurnContext.run(ctx, inner);
    }
    if (captured.taskContext) {
      const inner = run;
      const ctx = captured.taskContext;
      run = () => taskAsyncContext.run(ctx, inner);
    }
    {
      const inner = run;
      run = () => sessionWorkspaceStore.run(captured.workspace, inner);
    }
    return run();
  }

  /**
   * Static (configuration-only) gateway filter: native control-plane tools and
   * retired names are never gateway tools; the profile's tool whitelist /
   * blacklist is static config too. ONE predicate shared by the live check and
   * the frozen prompt catalog (two callers, one filter).
   */
  private isGatewayToolStaticallyAvailable(name: string): boolean {
    if (isAgentToolGatewayNativeName(name)) return false;
    if (AGENT_TOOL_GATEWAY_RETIRED_NAMES.has(name)) return false;
    const profile = this.config.profile;
    if (profile?.toolWhitelist && !profile.toolWhitelist.includes(name)) return false;
    if (profile?.toolBlacklist?.includes(name)) return false;
    return true;
  }

  /**
   * Whether a registered tool is available through the agent-facing CLI
   * gateway. This is the live authorization check, not a token claim: the
   * gateway re-runs it for every list/describe/call.
   */
  private isGatewayToolAvailable(name: string): boolean {
    if (!this.isGatewayToolStaticallyAvailable(name)) return false;
    if (!(taskAsyncContext.getStore()?.tools ?? this.tools).has(name)) return false;
    // Work-context / loop gates only describe which schemas the model should
    // see in this turn. A gateway caller is already authenticated as an agent
    // and supplies ordinary tool arguments explicitly (task_id, etc.); its
    // schema/argument checks own validity. Gating by the last model scenario
    // would reject an external CLI caller outside a task turn.
    const turnAllowed = this.workspace().gatewayTurnAllowedTools;
    if (turnAllowed && !turnAllowed.includes(name)) return false;
    return true;
  }

  /**
   * Grouped, schema-free catalog for the SYSTEM PROMPT: group + name +
   * one-line summary only (Owner 2026-12-25: "schema 不进提示词").
   * Descriptions are condensed to their first line, capped at 120 chars.
   *
   * D2 (PR #600 review) — FROZEN per agent. The catalog lives in the STABLE
   * (cache-breakpoint) prefix, so it is built ONCE (first prompt build) from
   * this agent's own registry with the static filter only, then never
   * recomputed: per-turn `allowedTools`, task-scoped tools and late registry
   * changes (skill/MCP activation) must not rewrite the cached prefix.
   *
   * NOT the same set as `markus tool list`: that view is the live per-call
   * authority (session/turn scoped) and stays live. Relation = documented fact
   * in docs/architecture/tool-system.md §1.4 Limits: the prompt catalog is the
   * frozen baseline — a listed tool can still be denied by a per-turn gate, and
   * a tool registered after the freeze shows up in the CLI list only.
   */
  getGatewayToolCatalogForPrompt(): Array<{ group: string; name: string; summary: string }> {
    if (!this.promptToolCatalogSnapshot) {
      const rows: Array<{ group: string; name: string; summary: string }> = [];
      for (const [name, handler] of this.tools) {
        if (!this.isGatewayToolStaticallyAvailable(name)) continue;
        const firstLine = String(handler.getDescription?.() ?? handler.description ?? '').split('\n')[0]!.trim();
        const summary = firstLine.slice(0, 120);
        rows.push({ group: toolCatalogGroup(name), name, summary });
      }
      rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      this.promptToolCatalogSnapshot = rows;
    }
    return this.promptToolCatalogSnapshot;
  }

  /** Catalog for `markus tool list` / `describe` (no native control-plane tools). */
  getGatewayToolCatalog(sessionId?: string): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
    return this.runInGatewaySessionContext(sessionId, () => {
      const rows: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [];
      const tools = taskAsyncContext.getStore()?.tools ?? this.tools;
      for (const [name, handler] of tools) {
        if (!this.isGatewayToolAvailable(name)) continue;
        rows.push({
          name,
          description: handler.getDescription?.() ?? handler.description,
          inputSchema: handler.getInputSchema?.() ?? handler.inputSchema,
        });
      }
      return rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });
  }

  /**
   * Invoke a tool on behalf of an authenticated CLI gateway call. The caller
   * (APIServer) has already resolved the per-agent token to `sessionId`; this
   * method still enforces the exact same execution path, allowed checks,
   * approval callback and write lock as a native model tool call.
   */
  async invokeGatewayTool(name: string, args: Record<string, unknown>, sessionId?: string): Promise<string> {
    return this.runInGatewaySessionContext(sessionId, async () => {
      if (!this.isGatewayToolAvailable(name)) {
        return JSON.stringify({ status: 'denied', error: `Tool '${name}' is not available through the agent tool gateway in this context` });
      }
      const toolCall = { id: `gw_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`, name, arguments: args };
      // D4 — without this the inner gateway call is invisible in the activity
      // ledger (tool_start/tool_end only fire at the native layer). Emit one
      // lightweight pair on the activity that owns this turn. Outside a turn
      // there is no live activity (a free-standing external CLI caller is not
      // attributed to anything) — and then no loop warning is injected either.
      const activityId = this.workspaceActivity?.id;
      if (activityId) this.emitActivityLog(activityId, 'tool_start', name, { arguments: args, via: 'gateway' });
      const started = Date.now();
      let text: string;
      try {
        text = await this.executeTool(toolCall, undefined, sessionId);
      } catch (err) {
        text = JSON.stringify({ status: 'error', error: String(err instanceof Error ? err.message : err) });
      }
      if (activityId) {
        this.emitActivityLog(activityId, 'tool_end', name, {
          arguments: args,
          durationMs: Date.now() - started,
          success: !isToolErrorResult(text),
          via: 'gateway',
        });
      }
      // D3 — the loop detector only saw native calls, so repeating the same
      // `markus tool call` inside shell_execute (re-wrapped each time) spun
      // undetected. Record every gateway call under `gateway:<name>` + check.
      this.observeGatewayToolCallForLoop(name, args, text, activityId ? sessionId : undefined);
      return text;
    });
  }

  /**
   * D3 — record + check one gateway call against the loop detector.
   * `sessionId` is passed only for in-turn calls: a warning is appended to that
   * session so the model sees it on its next LLM request (same mechanism the
   * native loop check uses), and a critical finding is handed to
   * `checkToolLoopGuard` so the native tool loop breaks on its next check.
   */
  private observeGatewayToolCallForLoop(
    name: string,
    args: Record<string, unknown>,
    result: string,
    sessionId?: string,
  ): void {
    this.loopDetector.record(`gateway:${name}`, args ?? {}, result);
    const loopCheck = this.loopDetector.check();
    if (!loopCheck.detected) {
      this.gatewayLoopWarningKey = undefined;
      return;
    }
    log.warn('Gateway tool call loop detected', {
      agentId: this.id, tool: name, pattern: loopCheck.pattern, severity: loopCheck.severity,
    });
    if (!sessionId) return;
    const key = `${loopCheck.pattern}:${loopCheck.severity}`;
    if (this.gatewayLoopWarningKey !== key) {
      this.gatewayLoopWarningKey = key;
      const warningMsg = `[SYSTEM] Loop detected: ${loopCheck.message}. You are repeating the same actions without progress. Try a different approach or stop.`;
      try {
        if (this.memory.getSession(sessionId)) {
          this.memory.appendMessage(sessionId, { role: 'user', content: warningMsg });
        }
      } catch (err) {
        log.debug('Failed to append gateway loop warning', { error: String(err) });
      }
    }
    if (loopCheck.severity === 'critical') this.gatewayLoopCritical = true;
  }

  /**
   * D3 — ONE decision point for "did a tool loop trip?" at the two tool-loop
   * check sites (sync + streaming). Native detections append their own
   * `[SYSTEM] Loop detected` warning (as before); a gateway-critical finding
   * was already warned when it happened and is consumed here exactly once.
   * @returns true when the tool loop must break (critical).
   */
  private checkToolLoopGuard(sessionId?: string): boolean {
    const loopCheck = this.loopDetector.check();
    const gatewayCritical = this.gatewayLoopCritical;
    this.gatewayLoopCritical = false;
    if (!loopCheck.detected && !gatewayCritical) return false;
    if (loopCheck.detected) {
      const warningMsg = `[SYSTEM] Loop detected: ${loopCheck.message}. You are repeating the same actions without progress. Try a different approach or stop.`;
      if (sessionId) this.memory.appendMessage(sessionId, { role: 'user', content: warningMsg });
    }
    if (gatewayCritical || loopCheck.severity === 'critical') {
      log.warn('Loop detector: critical pattern — force-breaking tool loop', {
        agentId: this.id,
        pattern: gatewayCritical ? 'gatewayRepeat' : loopCheck.pattern,
      });
      return true;
    }
    return false;
  }

  /** Skill/registry operations behind `markus tool skill ...` (same path as discover_tools). */
  async invokeGatewaySkill(args: Record<string, unknown>, sessionId?: string): Promise<string> {
    return this.runInGatewaySessionContext(sessionId, () => this.handleDiscoverTools(args));
  }

  /**
   * Mark tool names as activated for LIVE schemas (typically after discover_tools).
   * 审计 P0-3：已激活工具在 tool-selector 中一律豁免驱逐（promote to protected），
   * 因此激活必然可见，core 工具与激活工具都保持 LIVE。
   */
  activateTools(names: string[]): void {
    const sticky = this.stickyTools();
    for (const name of names) {
      // Re-insert to refresh LRU order (most recently activated last).
      sticky.activated.delete(name);
      sticky.activated.add(name);
    }
  }

  /**
   * OB-3 兜底：清除「无存活任务支撑的残留活动痕迹」并回收至 idle。
   * - 仅当没有正在执行的任务时生效（scan 与 recover 之间有竞态保护）。
   * - 只清当前活动标记（leftover marker），不走 endActivity 的统计与事件流回调
   *   （活动已是遗留物，不应污染正常统计），但保留可观测日志与状态变更广播。
   * - 幂等：无残留且已是 idle 时返回 false（无副作用）。
   * @returns 是否实际清理/回收了状态。
   */
  reconcileToIdle(): boolean {
    if (this.activeTasks.size > 0) return false;
    // 双源：workspace 聚合（并发 worker / rootWorkspace）+ legacy state.currentActivity
    // （旧代码/测试直接写 this.state 的残留痕迹）。
    const acts = this.liveActivities();
    const legacyAct = this.state.currentActivity;
    const allActs = legacyAct && !acts.includes(legacyAct) ? [...acts, legacyAct] : [...acts];
    // 并发模式：任一来源有「非 stale」的活跃活动 → 不清理（agent 仍在干活）。
    const nonStale = allActs.some(act => {
      const startedTs = Date.parse(act.startedAt);
      const fresh = !Number.isNaN(startedTs) && Date.now() - startedTs < 60_000;
      return fresh;
    });
    if (nonStale) return false;
    const act = allActs[allActs.length - 1]; // 最新启动的活动（清理时以它为准）
    if (!act && this.state.status === 'idle') return false;

    let cleared = false;
    for (const a of allActs) {
      const startedTs = Date.parse(a.startedAt);
      // 竞态保护：活动刚启动（<60s）不清理，避免误杀刚开始的真实工作。
      const fresh = !Number.isNaN(startedTs) && Date.now() - startedTs < 60_000;
      if (fresh) continue;
      log.info('Reconciling stale activity to idle', {
        agentId: this.id,
        activity: `${a.type}:${a.label ?? ''}`,
        startedAt: a.startedAt,
      });
      this.activityLogs.delete(a.id);
      this.activitySeqCounters.delete(a.id);
      cleared = true;
    }
    // 清理后清掉所有 worker 的 currentActivity 标记 + legacy state.currentActivity
    // （保留未 stale 的）。
    for (const ws of (this.attentionController.getWorkerCount() > 1 ? this.workerWorkspaces.values() : [this.rootWorkspace])) {
      const a = ws.currentActivity;
      if (a) {
        const startedTs = Date.parse(a.startedAt);
        const fresh = !Number.isNaN(startedTs) && Date.now() - startedTs < 60_000;
        if (!fresh) ws.currentActivity = undefined;
      }
    }
    if (this.state.currentActivity) {
      const startedTs = Date.parse(this.state.currentActivity.startedAt);
      const fresh = !Number.isNaN(startedTs) && Date.now() - startedTs < 60_000;
      if (!fresh) this.state.currentActivity = undefined;
    }

    if (this.state.status !== 'idle') this.transitionStatus({ to: 'reset' });
    if (cleared) {
      this.notifyStateChange();
      this.eventBus.emit('agent:reconciled-idle', { agentId: this.id, clearedActivity: true });
      log.info('Agent reconciled to idle', { agentId: this.id, clearedActivity: true });
      return true;
    }
    return false;
  }

  /** 触发一次心跳（api-server 脏态兜底用）：在 agent 私有 bus 上发 heartbeat:trigger。 */
  triggerHeartbeat(): void {
    // Kept as an explicit poke from api-server (dirty-state fallback): it goes straight
    // to the patrol now that no scheduler object owns the cadence.
    this.runHeartbeatPatrol(new Date().toISOString());
  }

  /**
   * M5 / B1 — deliver the turn a wait's **expiry** was supposed to produce.
   *
   * Symmetric with {@link wakeForTriggerMatch}: a matched wait delivered a turn, an expired
   * one delivered nothing at all. Before this the sweep only dropped the subscription and
   * emitted `trigger:expired` onto a bus with **no consumer** — and since the periodic
   * heartbeat sources were deleted, an agent that followed the LOOP CONTRACT (`rest` when
   * the queue is empty) went permanently silent. "Sleep and never wake" is not a cheap
   * default, it is the failure mode the whole cut exists to remove.
   *
   * The wake is a real mailbox signal, not an event: it rides the attention loop like every
   * other item, so the turn has a stated reason and the agent keeps ONE normal path. The
   * item carries `extra.triggerWake`, which the matcher skips — an expiry wake can never
   * satisfy another wait and wake the agent in a loop.
   *
   * The text deliberately tells the agent what to do next: look again, then rest again if
   * there is still nothing. Expiring is not "nothing left to wait for" — it is "look, then
   * say what you are waiting for next", which keeps dream's single producer (`restOn`)
   * reachable from the wake turn instead of needing a second clock source.
   */
  private wakeForTriggerExpiry(sub: Subscription): void {
    // 【这里曾经有一行 `if (!sub.wakeOn) return;`，是从 `wakeForTriggerMatch` 抄过来的。】
    // 「有没有条目可匹配」和「到期要不要叫醒」是两个问题，一行早退把它们粘死了：
    // 不带条件的等待（`rest({ note, timeoutMs })`，以及 loop 收尾兜底
    // `restOn({ note })` —— 见 handleMessage 的 fallback）到期后不投任何消息，于是那个
    // agent 从此静默。这正是「睡下去就再也醒不来」——本机制存在的唯一理由。
    // 条件是可选的，**唤醒不是**：没有条件时，deadline 本身就是唤醒原因。
    const described = this.describeWakeCondition(sub);
    log.info('Subscription expired — delivering a wake instead of dropping the wait', {
      agentId: this.id,
      subscriptionId: sub.id,
      wakeOn: sub.wakeOn ?? null,
      note: sub.note,
    });
    this.mailbox.enqueue('system_event', {
      summary: `Your rest window expired (${described})`,
      content: `[REST EXPIRED] Your rest window expired (${described}).`
        + (sub.note ? ` Your note: ${sub.note}` : '')
        // 到期唤醒**就是**心跳巡检：清单（HEARTBEAT.md）必须在这一回合里，否则「被叫醒了」
        // 只是 check_mailbox → 再 rest，HEARTBEAT.md 从没被人看过（实测：loop 会话 352 条消息
        // 里清单出现 0 次；清单过去只在 handleHeartbeat 的巡检回合里注入，而那个巡检自
        // 心跳调度器删除后没有任何周期驱动）。同一个读取口 `heartbeatChecklistText()`。
        + '\n\nThis wake IS your heartbeat patrol. Go through your checklist below (it is your own'
        + ' HEARTBEAT.md), look at the mailbox, then decide.'
        + `\n\n## Your Checklist\n${this.heartbeatChecklistText()}`
        + '\n\nLook at the mailbox again and decide. If there is still nothing to do, `rest` again —'
        + ' ending the turn without declaring a new wait means this agent goes silent.',
      extra: { triggerWake: true, expiredSubscriptionId: sub.id, wakeOn: sub.wakeOn ?? null, wakeCause: 'rest-expired' },
    } as never);
  }

  /** What a wait was waiting for, in words — `null` condition means the deadline is the wake. */
  private describeWakeCondition(sub: Subscription): string {
    if (!sub.wakeOn) return 'no wake condition (deadline only)';
    return `waiting for a \`${sub.wakeOn.sourceType}\` item`;
  }

  /**
   * H4 -- deliver the turn a declared wait was waiting for.
   *
   * Before this, a matched subscription was logged and emitted as `trigger:matched`
   * onto a bus that no production code listened to: the wait was satisfied on paper
   * while the agent simply carried on. Waking through the mailbox keeps the agent on
   * its one normal path (attention loop) and gives the turn the reason it is awake,
   * so it does not have to infer it from whatever item happened to arrive.
   *
   * The enqueued item carries `extra.triggerWake`, which the matcher skips, so a
   * repeating subscription cannot match its own wake. The loop is
   * broken structurally rather than by relying on `once` defaulting to true.
   */
  private wakeForTriggerMatch(
    sub: Subscription,
    item: { id?: string; sourceType?: string },
  ): void {
    // 无条件的等待只会**命中**不到，不会“到期不到”：这是 match 语义（“有没有可匹配的
    // 条件”），不是 expiry 语义（“是否已到期”）。**不要把这一行抄到到期路径** —— 抄过去
    // 会让无条件的等待到期后不投任何消息，agent 从此静默（#516 的真实缺陷，见
    // `wakeForTriggerExpiry` 的注释）。
    if (!sub.wakeOn) return;
    // 【这里曾经还有一行 `const condition = ...`：H4 之后命中不再写队列消息，它就没有
    // 读者了。删掉它是因为「复制粘贴」正是本次缺陷的来源 —— 原来那一行
    // `if (!sub.wakeOn) return` 就是从这里被抄到到期路径上的。】
    // 【不再把“唤醒”写成一条队列消息】命中是一个**已经有载体**的事件：
    // 被匹配的那条 item 此刻就在队列里，而 `enqueue()` 已经调过 `wakeIdleLoop()`。
    // 再塞一条 `system_event` 等于同一件事写两遍：队列多一条、可能多占一轮，
    // 而它携带的信息（“X 到了”）那条 item 自己已经说过了。
    // Owner 2026-11-18：“一条能正常处理的消息，还会触发一条 woke，这是一种浪费。”
    //
    // 为什么不会“死等”：唤醒的唯一必要条件——队列里有活——已经成立，
    // 这里再 poke 一次只是把「可能错过的唤醒」补上，不新增记录。
    // 到期（没有条目承载）与启动（状态变更）仍然必须落一条消息：它们是唯一载体。
    this.mailbox.pokeIdle();
    log.info('Trigger matched — waking on the item itself (no extra mailbox row)', {
      agentId: this.id,
      subscriptionId: sub.id,
      wakeOn: sub.wakeOn,
      matchedItemId: item.id,
      note: sub.note,
    });
  }

  /**
   * C8-C: declare what this agent is waiting for, and stop there.
   *
   * `rest(wakeOn)` is the *statement*; the wake itself is the real event arriving on the
   * agent's bus. Nothing polls, and no timer is created per wait — expiry is swept by the
   * `trigger-expiry` clock source.
   */
  restOn(input: { wakeOn?: WakeCondition; note?: string; timeoutMs?: number }): SubscribeResult {
    // Dream is a **pre-sleep** act: consolidate what happened, then park.
    // 但「睡前只看日窗口」不够——记忆预算快爆时要优先整理，而不是抽签等下一个窗口。
    // 这就是「主动」的具体含义：自己发现预算压力并处置，而不是等定时器。
    try {
      const pressure = this.memory.getMemoryHealth().injectionUsedPercent;
      if (pressure >= 90) {
        // 强整理（跳过日窗口去重）——已经快写不进去了，等到明天不合适。
        void this.consolidateMemory({ force: true });
      } else {
        void this.runDreamTick();
      }
    } catch {
      // 读不到健康度不影响睡眠：退回普通 dream tick。
      void this.runDreamTick();
    }
    // The registry owns the window (8h default) and clamps an unusable lifetime to it —
    // `rest` must never fail, or the agent ends its turn with no wait at all.
    const { subscription: sub, superseded, clamped } = this.triggers.subscribe({
      wakeOn: input.wakeOn,
      note: input.note,
      timeoutMs: input.timeoutMs,
    });
    if (clamped) {
      log.warn('rest lifetime was unusable — clamped to a window that can end', {
        agentId: this.id,
        subscriptionId: sub.id,
        requested: clamped.requested,
        appliedMs: clamped.appliedMs,
        reason: clamped.reason,
      });
    }
    // R9-1: one wait per agent — a new declaration supersedes the previous one. Logged so
    // a replaced wait is never invisible (the rest storm used to leave five live waits).
    if (superseded.length > 0) {
      log.info('rest superseded the previous wait (one wait per agent)', {
        agentId: this.id,
        subscriptionId: sub.id,
        supersededIds: superseded.map(s => s.id),
        supersededNotes: superseded.map(s => s.note ?? null),
      });
    }
    log.info('Agent is resting on a condition', {
      agentId: this.id,
      subscriptionId: sub.id,
      wakeOn: sub.wakeOn,
      expiresAt: sub.expiresAt,
      note: sub.note,
    });
    return { subscription: sub, superseded, clamped };
  }

  /**
   * 回合收口规则：回合结束后这个 agent 必须有一条等待，否则它静默了。
   *
   * 这不只是 Loop 的规矩，是**所有回合**的规矩：`rest` 是 loop-only 工具
   * （`LOOP_ONLY_TOOLS`），聊天 / 任务回合根本没法声明等待；而一条等待被它等的那个
   * 事件命中时会被消费掉（`once`）。实测（2027-01-01 15:00，线上）：29 个非 offline 的
   * agent 里 8 个没有任何等待——CTO / Secretary 14:43 才 rest 过，14:44 的 human_chat
   * 命中把它吃掉，聊天回合又没有 `rest` 可用，于是它们此后不会被任何 deadline 唤醒。
   * 兜底因此挂在「回合结束」这唯一的一点上（`processMailboxItemCore` 的 finally），
   * 对每个真回合生效 —— 旧实现只对 loop 会话生效，那正是这个洞。
   *
   * 兜底只补「一条都没有」这一种情况，**绝不覆盖已有等待**。这里有两个不同的事实：
   * 「当前有没有等待」和「这一回合有没有声明」。旧判据用「订阅数是否增加」去代理后者，
   * 而一个 agent 只保留一条等待（R9-1 supersede），声明不会让数量变大——于是回合开始时
   * 若已有等待，即使这一回合正确调用了 `rest`，旧判据仍然成立，并把它刚声明的唤醒条件
   * 覆盖成 8 小时死等（实测：dream 回合输出纯 JSON、无法声明等待，它的兜底覆盖了上一回合
   * 显式声明的唤醒条件）。已有等待本身已经满足「不会静默」；它的唤醒条件是 agent 的
   * 意图，平台不改。
   */
  private ensureWaitAfterTurn(): void {
    if (this.triggers.list(this.id).length > 0) return;
    try {
      this.restOn({ note: '平台兜底：回合未声明等待（默认 8 小时，不因无关消息叫醒）' });
    } catch { /* 兜底失败也不影响收口 */ }
  }

  /** Live subscriptions of this agent (read-only view for status surfaces / tests). */
  getSubscriptions(): Subscription[] {
    return this.triggers.list(this.id);
  }

  /**
   * Drop every wait of this agent — the **explicit cancellation** API (agent removed).
   *
   * R9-2: not called on `stop()` any more. Stopping a process must not revoke the promise
   * represented by a durable wait; the row survives and the next start restores it.
   */
  clearSubscriptions(): number {
    return this.triggers.clearAgent(this.id);
  }

  getState(): AgentState {
    const state = { ...this.state };
    if (state.status === 'error' && !state.lastError) {
      const lastErr = this.metricsCollector.getLastError();
      if (lastErr) {
        state.lastError = lastErr.message;
        state.lastErrorAt = new Date(lastErr.timestamp).toISOString();
      }
    }
    return state;
  }

  /**
   * 这一轮实际会用的路由模型能不能看图——**唯一判定入口**（I1）。
   *
   * 用 `resolveTextRoute`（router 的同一个 inputTypes 查询）解析「文本路由」
   * 的 provider+model，再查 `getModelInputTypes(...).includes('image')`。
   * 不能用 provider 默认模型：turn override / per-agent custom model 都会
   * 让实际发送的 model 与 provider.model 不同（旧 bug：漏传 model）。
   */
  modelSeesImages(): boolean {
    const provider = this.getEffectiveProvider();
    const model = this.getEffectiveModel();
    try {
      if (typeof this.llmRouter.resolveTextRoute === 'function') {
        const route = this.llmRouter.resolveTextRoute(
          { messages: [], ...(model ? { model } : {}) },
          provider,
          { sessionId: this.currentSessionId },
        );
        if (typeof this.llmRouter.getModelInputTypes === 'function') {
          return this.llmRouter.getModelInputTypes(route.provider, route.model).includes('image');
        }
        return this.llmRouter.modelSupportsVision(route.provider, route.model);
      }
    } catch (error) {
      log.warn('resolveTextRoute failed — falling back to configured model', {
        agentId: this.id,
        error: String(error),
      });
    }
    return this.llmRouter.modelSupportsVision(provider, model);
  }

  /** provider/model label of the route modelSeesImages() judged (for tool messages). */
  getTurnRouteLabel(): string {
    const provider = this.getEffectiveProvider();
    const model = this.getEffectiveModel();
    try {
      if (typeof this.llmRouter.resolveTextRoute === 'function') {
        const route = this.llmRouter.resolveTextRoute(
          { messages: [], ...(model ? { model } : {}) },
          provider,
          { sessionId: this.currentSessionId },
        );
        return `${route.provider}/${route.model ?? 'default'}`;
      }
    } catch { /* fall through */ }
    const p = provider ?? this.llmRouter.getDefaultProvider?.() ?? 'unknown';
    const m = model ?? this.llmRouter.getActiveModelName?.(p) ?? 'default';
    return `${p}/${m}`;
  }

  getModelSupportsVision(): boolean {
    return this.modelSeesImages();
  }

  /**
   * Resolve the agent's currently effective model+provider for display purposes
   * (e.g. the Agent overview page). source is:
   *  - 'override'  → a one-turn/session pick from the Chat UI
   *  - 'custom'    → this agent's per-agent default (modelMode=custom)
   *  - 'global'    → no agent-specific config; the router/global default applies
   * provider/model may be undefined in the 'global' case (router resolves it).
   */
  getEffectiveModelInfo(): { provider?: string; model?: string; source: 'override' | 'custom' | 'global' } {
    if (this.turnModelOverride?.model || this.turnModelOverride?.provider) {
      return {
        provider: this.turnModelOverride.provider,
        model: this.turnModelOverride.model,
        source: 'override',
      };
    }
    const provider = this.getEffectiveProvider();
    const model = this.getEffectiveModel();
    return {
      provider,
      model,
      source: provider || model ? 'custom' : 'global',
    };
  }

  getEventBus(): EventBus {
    return this.eventBus;
  }

  /** agent home 目录（knowledge.md / NOTEBOOK.md 等派生视图的落盘位置）。只读。 */
  getDataDir(): string {
    return this.dataDir;
  }

  getMemory(): IMemoryStore {
    return this.memory;
  }

  /**
   * DSH-style LLM handoff compaction with deterministic fallback.
   *
   * The summary call replays the last pack's system/tools/messages prefix and
   * is shrink-validated against the exact span it replaces. If the span changes
   * while the model call is in flight, `compactSession` rejects the stale
   * override and falls back to its heuristic anchor.
   */
  async compactSessionWithSummary(
    sessionId: string,
    keepLast: number = DEFAULT_COMPACT_KEEP_LAST,
  ): Promise<CompactResult> {
    const preview = this.memory.previewCompaction?.(sessionId, keepLast);
    if (!preview || !preview.found || preview.flushedCount === 0) {
      return this.memory.compactSession(sessionId, keepLast);
    }
    let summaryOverride: string | undefined;
    try {
      // Replay the actual transformed prefix from the last pack when it maps
      // 1:1 to the raw span (elision/reasoning-blanking preserve count). With a
      // dropped-message transform we fall back to the raw span, so the summary
      // always describes all removed content.
      const rawTotal = preview.flushedCount + preview.remaining;
      const summaryInput = this.contextEngine.getCompactionSummaryInput(
        sessionId,
        preview.older,
        rawTotal,
      );
      // Even without a cached request frame (restart / LRU eviction), keep the
      // prior anchor and the effective model so repeated compaction cannot
      // silently drop earlier facts.
      const priorSummary = this.memory.serializeSummary?.(sessionId);
      const raw = await this.contextEngine.summarizeCompactionFor(sessionId, summaryInput, {
        provider: this.getEffectiveProvider(),
        model: this.getEffectiveModel(),
        summarySegment: priorSummary || undefined,
      });
      if (raw && raw.trim()) {
        // Validate what will actually be stored/injected (preamble + tags), not
        // just the model's bare text — framing overhead counts against the span.
        const framed = frameCompactionSummary(raw);
        // The anchor line is the persisted form. Reject anything the prompt cap
        // would truncate so validation measures exactly what survives commit.
        const anchorSample = formatCompactionAnchorLine(framed);
        const check = validateCompactionSummary(anchorSample, summaryInput, this.tokenCounter);
        if (check.ok && anchorSample.length <= CONTEXT_SUMMARY_MAX_CHARS) {
          summaryOverride = framed;
        } else if (check.ok) {
          log.warn('LLM compaction summary exceeds the anchor prompt cap — using heuristic', {
            agentId: this.id,
            sessionId,
            anchorChars: anchorSample.length,
            maxChars: CONTEXT_SUMMARY_MAX_CHARS,
          });
        } else {
          log.warn('LLM compaction summary rejected by shrink validation — using heuristic', {
            agentId: this.id,
            sessionId,
            summaryTokens: check.summaryTokens,
            removedTokens: check.removedTokens,
          });
        }
      }
    } catch (error) {
      log.warn('LLM compaction summary failed — using heuristic', {
        agentId: this.id,
        sessionId,
        error: String(error).slice(0, 300),
      });
    }
    const res = this.memory.compactSession(sessionId, keepLast, {
      ...(summaryOverride ? { summaryOverride } : {}),
      expectedFlushedCount: preview.flushedCount,
    });
    if (res.found && res.flushedCount > 0) {
      // The old reported reading measured the pre-compaction pack. Drop it from
      // the engine too, not only from the session record.
      this.contextEngine.clearReportedInputTokens(sessionId);
      log.info('Session compacted with handoff summary', {
        agentId: this.id,
        sessionId,
        flushedCount: res.flushedCount,
        remaining: res.remaining,
        summarySource: res.summarySource ?? 'unknown',
      });
    }
    return res;
  }

  /**
   * 受锁写入长期记忆（审计 P-15）——admin API 等**非工具**路径也必须走统一的
   * `agent-memory:knowledge` 资源锁，否则会与 dream cycle / 工具写入交错而丢写。
   */
  async updateLongTermMemory(key: string, content: string): Promise<{ ok: boolean; reason?: string }> {
    return this.resourceLocks.withLock(memoryResourceLock('knowledge'), async () =>
      this.memory.addLongTermMemory(key, content),
    );
  }

  getContextEngine(): ContextEngine {
    return this.contextEngine;
  }

  setSemanticSearch(ss: SemanticMemorySearch): void {
    this.semanticSearch = ss;
  }

  private getDeliverableContext(_query?: string): string | undefined {
    return undefined;
  }

  private getLLMMetadata(sessionId?: string): { agentId: string; taskId?: string; sessionId?: string } {
    return {
      agentId: this.id,
      taskId: this.getCurrentTaskId(),
      sessionId,
    };
  }

  private async buildUserContent(text: string, images?: string[], fileNames?: string[], imagePaths?: string[]): Promise<string | LLMContentPart[]> {
    // Anchor the user's attached files by ABSOLUTE LOCAL PATH so the agent knows
    // exactly which file(s) it received (images render as markdown inline-image
    // syntax, other files as their full path). The agent can read/process them
    // with file tools / OCR, or call upload_reference(path) for a temporary
    // public URL when needed (vision / generation).
    const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
    const anchorText = imagePaths?.length
      ? `\n\n[USER ATTACHED ${imagePaths.length} FILE(S) — local absolute paths (your anchor)]\n`
        + imagePaths.map((p, i) => {
          const label = fileNames?.[i] || p.split('/').pop() || `file_${i + 1}`;
          return IMAGE_EXT.test(p) ? `  ${i + 1}. ![${label}](${p})` : `  ${i + 1}. ${label} — ${p}`;
        }).join('\n')
        + `\nRead/process these files directly with file tools. `
        + (this.modelSeesImages()
          ? 'Images are attached inline in this context — you can see them directly; do NOT call describe_image for them.'
          : "For IMAGE files, call the describe_image tool with the file's path to understand its visual content (works even if your chat model lacks vision).")
        + ` If you need a public URL (e.g. for image generation or an external vision model), call upload_reference with the file's path as its "path" parameter — do NOT fabricate a URL.`
      : '';

    if (!images?.length) return text + anchorText;

    const supportsVision = this.modelSeesImages();

    if (supportsVision) {
      const parts: LLMContentPart[] = [{ type: 'text', text: text + anchorText }];
      for (const img of images) {
        parts.push({ type: 'image_url', image_url: { url: img } });
      }
      return parts;
    }

    // Current chat model does NOT support vision. Do NOT push raw images to it
    // (would 404 / degrade). Instead embed the local-path anchor + a clear
    // pointer to the describe_image vision tool so the agent can "see" the image
    // on its own (call describe_image, switch model, or ask the user).
    const { convertFilesToText } = await import('./file-converter.js');
    let attachmentText = '';
    try {
      const converted = await convertFilesToText(images, fileNames);
      attachmentText = converted
        .map(d => `\n\n<attached_file name="${d.name}" type="${d.mimeType}">\n${d.text}\n</attached_file>`)
        .join('');
    } catch {
      attachmentText = '';
    }
    return text
      + anchorText
      + attachmentText
      + `\n\n[NOTE] Your current model does not support vision. To understand the IMAGE file(s) above, call the describe_image tool with their paths (e.g. describe_image with images: [...paths]). You may also switch to a vision-capable model via llm_switch_model, or ask the user which you prefer.`;
  }

  /** Normalize the per-turn volatile tail: trimmed, undefined when empty. */
  private normalizeVolatile(base: string | undefined): string | undefined {
    const trimmed = (base ?? '').trim();
    return trimmed || undefined;
  }

  /**
   * Prefix-cache-safe request history (see `history-window.ts`).
   *
   * Replaces `memory.getRecentMessages(id, N)` for every LLM request: a raw
   * "last N" slice moves `messages[0]` every turn once the session is longer
   * than N, which busts the implicit prefix cache for the whole replayed
   * history. The quantized window keeps the head stable for ~BLOCK/2 turns.
   */
  private requestHistory(
    sessionId: string,
    minMessages: number = SESSION_REQUEST_HISTORY_MIN,
    block: number = SESSION_REQUEST_HISTORY_BLOCK,
  ): LLMMessage[] {
    // 所有 loop（chat / task / review / …）构建下一个请求前都过这里：
    // 此刻本轮 tool 消息已全部 append，是 flush 待发图片附件的唯一合法点。
    this.flushPendingImageAttachments(sessionId);
    const all = this.memory.getRecentMessages(sessionId, Number.MAX_SAFE_INTEGER);
    // ── Replay the WHOLE history ────────────────────────────────────────────
    //
    // This used to be `requestHistoryWindow(all, 400, 100)`: a COUNT-based cut
    // that dropped everything before the last ~400 messages whether or not the
    // request needed it. Measured on a 713-message session sitting at 53% of a
    // 1000k window: ~300 messages (~116k tokens) were silently withheld from
    // every call. That is the exact trimming the Owner banned — it does not save
    // money, it makes the agent re-derive what it already established.
    //
    // The prefix-cache motivation is real but belongs where a cut is actually
    // unavoidable: `trimToFitBudget` now drops in BLOCKS, so when the physical
    // limit forces a cut the head still stays stable for many calls. When there
    // is room, there is no cut.
    void requestHistoryWindow;
    void minMessages;
    void block;
    return all;
  }

  /** Slim reflex pack used when afford guard must downgrade fixed prefix. */
  private async buildReflexAffordPack(currentQuery: string): Promise<{
    systemPrompt: string;
    systemCacheSegments: SystemPromptSegment[];
    llmTools: LLMTool[];
  }> {
    const built = await this.contextEngine.buildSystemPrompt({
      agentId: this.id,
      agentName: this.config.name,
      role: this.role,
      orgContext: this.orgContext,
      contextMdPath: this.contextMdPath,
      handbookPath: this.handbookPath,
      memory: this.memory,
      currentQuery,
      identity: this.identityContext,
      liveColleagueStatuses: this.colleagueStatusProvider?.(),
      viewerContext: this.runtimeViewerContext,
      environment: this.environmentProfile,
      scenario: 'heartbeat',
      promptProfile: 'reflex',
      agentWorkspace: this.pathPolicy ? {
        primaryWorkspace: this.pathPolicy.primaryWorkspace,
        sharedWorkspace: this.pathPolicy.sharedWorkspace,
        builderArtifactsDir: this.pathPolicy.builderArtifactsDir,
      } : undefined,
      agentDataDir: this.dataDir,
      availableSkills: this.getAvailableSkillCatalog(),
      availableTools: this.getGatewayToolCatalogForPrompt(),
      mailboxContext: this.getMailboxContext(),
      concurrentContext: this.getConcurrentContext(),
      ...this.getTeamContextParams(),
    });
    const tools = this.buildToolDefinitions({
      userMessage: currentQuery,
      scenario: 'heartbeat',
      pack: 'reflex',
      ignoreSticky: true,
    });
    return {
      systemPrompt: built.text,
      systemCacheSegments: built.segments,
      llmTools: tools,
    };
  }

  /** prepareMessages + Afford.S1 for any scenario (chat/task/review/session). */
  private async prepareWithAffordGuard(opts: {
    systemPrompt: string;
    systemCacheSegments: SystemPromptSegment[];
    llmTools: LLMTool[];
    sessionId: string;
    scenario: string;
    currentQuery: string;
    sessionMessageLimit?: number;
  }): Promise<{
    prepared: Awaited<ReturnType<ContextEngine['prepareMessages']>>;
    llmTools: LLMTool[];
    systemPrompt: string;
    systemCacheSegments: SystemPromptSegment[];
  }> {
    const { systemPrompt, systemCacheSegments } = opts;
    const sessionMessages = this.requestHistory(
      opts.sessionId,
      opts.sessionMessageLimit ?? SESSION_REQUEST_HISTORY_MIN,
    );
    const prepared = await this.contextEngine.prepareMessages({
      systemPrompt,
      sessionMessages,
      memory: this.memory,
      sessionId: opts.sessionId,
      agentId: this.id,
      ...this.getPrepareBudgetOpts(sessionMessages),
      toolDefinitions: opts.llmTools,
      systemCacheSegments,
      volatileState: this.volatileState,
    });
    return { prepared, llmTools: opts.llmTools, systemPrompt, systemCacheSegments };
  }

  /**
   * Afford.S1: shared afford gate for all prepareMessages entry points.
   * Downgrades once to reflex (rebuild system + tools); rejects with prompt_pack_rejected.
   */
  private buildToolDefinitions(context?: {
    userMessage?: string;
    isTaskExecution?: boolean;
    isReview?: boolean;
    /** Team Chat (DM) — enables open_right_panel / collapse_right_panel. */
    isChat?: boolean;
    /**
     * 本回合的回复**直接呈现给人**（`human_chat`）。
     *
     * true 时不提供 `end_turn`：人类对话里静默收尾等于没回复。判据来自 item 的
     * `sourceType`（结构事实），不用 `scenario`。
     */
    humanFacing?: boolean;
    /** Extra names forced into selection (e.g. tools already used in this session). */
    extraRecentToolNames?: string[];
    /** Scenario capability pack override. */
    pack?: CapabilityPack;
    scenario?: string;
    /** Afford downgrade: ignore session sticky / activated extras. */
    ignoreSticky?: boolean;
  }): LLMTool[] {
    const isManager = this.config.agentRole === 'manager';
    const isSecretary = this.role.name.toLowerCase() === 'secretary';

    const sticky = this.stickyTools();
    const effectiveTools = taskAsyncContext.getStore()?.tools ?? this.tools;
    const pack = context?.pack
      ?? (context?.scenario ? scenarioToPack(context.scenario) : undefined)
      ?? (context?.isTaskExecution ? 'execute' as const : context?.isReview ? 'govern' as const : 'converse' as const);
    const surfaceScenario = context?.scenario
      ?? (context?.isTaskExecution ? 'task_execution' : context?.isReview ? 'review' : undefined);
    // The tool header precedes all messages on every supported provider. A
    // keyword-driven selection that removes a tool on the next user turn
    // invalidates the whole prefix cache (measured: 76→44 tools, 96.6%→21.1%
    // hit). Keep the session's offered surface monotonic within one scope;
    // reset only when the capability scope itself changes.
    const visibleScope = JSON.stringify([
      pack,
      surfaceScenario ?? '',
      context?.isChat ? 1 : 0,
      context?.humanFacing ? 1 : 0,
      isManager ? 1 : 0,
      isSecretary ? 1 : 0,
    ]);
    let visibleTools = new Set<string>();
    let visibleBefore = 0;
    let surface: { scope: string; schemas: LLMTool[] } | undefined;
    let toolSurfaceSessionId: string | undefined;
    let toolSurfaceRestored = false;
    if (!context?.ignoreSticky) {
      // A loop/background turn can call buildToolDefinitions while
      // `currentSessionId` still points at the previous chat session (the
      // session id is resolved after tool selection). Include the capability
      // scope in the key so a loop's 44-tool surface cannot reset the chat
      // session's 76-tool surface; same-scope chat turns still share by session.
      toolSurfaceSessionId = this.currentSessionId ?? sticky.sessionId ?? undefined;
      const surfaceKey = `${visibleScope}|${toolSurfaceSessionId ?? '__root__'}`;
      surface = this.toolSurfaceBySession.get(surfaceKey);
      if (!surface || surface.scope !== visibleScope) {
        const persistedVersion = toolSurfaceSessionId
          ? this.memory.getToolSchemaVersion?.(toolSurfaceSessionId)
          : undefined;
        const persisted = persistedVersion === TOOL_SURFACE_VERSION && toolSurfaceSessionId
          ? this.memory.getToolSchemas?.(toolSurfaceSessionId, visibleScope)
          : undefined;
        surface = {
          scope: visibleScope,
          schemas: persisted
            ? persisted.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
            : [],
        };
        toolSurfaceRestored = !!persisted;
        this.toolSurfaceBySession.set(surfaceKey, surface);
        while (this.toolSurfaceBySession.size > 256) {
          const oldest = this.toolSurfaceBySession.keys().next().value;
          if (oldest === undefined || oldest === surfaceKey) break;
          this.toolSurfaceBySession.delete(oldest);
        }
      }
      visibleTools = new Set(surface.schemas.map((t) => t.name));
      visibleBefore = visibleTools.size;
    }
    // Include tools the agent explicitly requested via discover_tools and the
    // tool surface already warmed this session.
    const recentPlusActivated = context?.ignoreSticky
      ? [...(context?.extraRecentToolNames ?? [])]
      : [
          ...visibleTools,
          ...sticky.recent,
          ...sticky.activated,
          ...(context?.extraRecentToolNames ?? []),
        ];

    let tools = this.toolSelector.selectTools({
      allTools: effectiveTools,
      // Hard context gate input: the provider's own reading for this session, so
      // the offered surface and the boundary refusal share one knowledge source.
      contextPct: this.contextEngine.getMeasuredUsagePercent(this.currentSessionId),
      userMessage: context?.userMessage ?? '',
      recentToolNames: recentPlusActivated,
      isManager,
      isSecretary,
      isTaskExecution: context?.isTaskExecution,
      isReview: context?.isReview,
      isChat: context?.isChat,
      humanFacing: context?.humanFacing,
      skillCatalog: this.skillRegistry?.list(),
      pack,
      scenario: context?.scenario,
      // discover_tools activations (sticky for the session)
      activatedToolNames: context?.ignoreSticky ? undefined : sticky.activated,
    });

    // The agent uses `markus tool` for every business capability. The model
    // schema is the small native control plane only: keep the control tools the
    // selector chose and add registered native tools it normally defers
    // (view_image, generate_image, terminal, ...). Scenario-only controls
    // (end_turn in human chat, panels outside chat, rest outside loop) keep
    // their original gates. Do not reintroduce a native fallback mode.
    const nativeOnly = tools.filter((t) => isAgentToolGatewayNativeName(t.name));
    const present = new Set(nativeOnly.map((t) => t.name));
    const allowedNative = (name: string): boolean => {
      if (name === 'end_turn' && context?.humanFacing) return false;
      if ((name === 'open_right_panel' || name === 'collapse_right_panel') && !context?.isChat) return false;
      if (name === 'rest' && context?.scenario !== 'loop') return false;
      if (isWorkContextBoundTool(name) && !allowsWorkContextBoundTools(pack, context?.scenario)) return false;
      if (isLoopOnlyTool(name) && !allowsLoopOnlyTools(context?.scenario)) return false;
      return true;
    };
    for (const [name, handler] of effectiveTools) {
      if (!isAgentToolGatewayNativeName(name) || present.has(name)) continue;
      if (!allowedNative(name)) continue;
      nativeOnly.push({
        name,
        description: handler.getDescription?.() ?? handler.description,
        inputSchema: handler.getInputSchema?.() ?? handler.inputSchema,
      });
      present.add(name);
    }
    tools = nativeOnly;

    if (!context?.ignoreSticky && surface) {
      // A stable SET is not enough: the selector additionally appends
      // `pushUnique` tools (notebook, recall_activity, ...). Passing the whole
      // previous surface as sticky "recent" caused those to move from the
      // append block into allTools order, changing the tool-header bytes while
      // the set stayed identical. Restore the exact previous order; append only
      // genuinely new schemas. The ordered definitions are persisted per
      // session/scope and frozen for the session's lifetime: a process restart
      // reopens the same tool-header bytes, not a keyword-selected smaller face,
      // and a late dynamic description change cannot rewrite the cached header.
      if (surface.schemas.length > 0) {
        const selected = new Map(tools.map((t) => [t.name, t]));
        const ordered: LLMTool[] = [];
        for (const schema of surface.schemas) {
          if (selected.has(schema.name)) {
            ordered.push(schema);
            selected.delete(schema.name);
          }
        }
        for (const t of tools) {
          if (selected.has(t.name)) {
            ordered.push(t);
            selected.delete(t.name);
          }
        }
        tools = ordered;
      }
      for (const t of tools) visibleTools.add(t.name);
      const known = new Set(surface.schemas.map((t) => t.name));
      const newSchemas = tools.filter((t) => !known.has(t.name));
      if (newSchemas.length > 0) surface.schemas.push(...newSchemas);
      if (toolSurfaceSessionId && (!toolSurfaceRestored || newSchemas.length > 0)) {
        this.memory.setToolSchemas?.(toolSurfaceSessionId, visibleScope, surface.schemas);
        this.memory.setToolSchemaVersion?.(toolSurfaceSessionId, TOOL_SURFACE_VERSION);
      }
    }
    if (visibleBefore === 0 || tools.length !== visibleBefore) {
      log.info('LLM tool surface resolved', {
        agentId: this.id,
        sessionKey: this.currentSessionId ?? sticky.sessionId ?? '__root__',
        scope: visibleScope,
        visibleBefore,
        toolCount: tools.length,
      });
    }
    return tools;
  }

  /**
   * After discover_tools activates tool names, rebuild the LLM tool schema list.
   * Stream/tool loops previously reused the initial `llmTools` array forever —
   * activation succeeded in memory but never appeared in the next provider call,
   * causing discover_tools → think → discover_tools death spirals.
   */
  private refreshToolsAfterDiscover(
    current: LLMTool[],
    toolCalls: Array<{ name: string }> | undefined,
    selectOpts: {
      userMessage?: string;
      isTaskExecution?: boolean;
      isReview?: boolean;
      isChat?: boolean;
      extraRecentToolNames?: string[];
      pack?: CapabilityPack;
      scenario?: string;
      ignoreSticky?: boolean;
    },
  ): LLMTool[] {
    if (!toolCalls?.some((tc) => tc.name === 'discover_tools')) return current;
    const activatedNow = this.stickyTools().activated;
    if (activatedNow.size === 0) return current;
    // The selector re-ranks, which can reshuffle tools the model already saw.
    // The tools field is serialized BEFORE the messages, so it is a prefix of
    // the whole request: a reorder there invalidates the cache for the system
    // prompt and the entire history. Stabilizing the order keeps the already
    // cached part of the block byte-identical and appends only what is new.
    const rebuilt = this.buildToolDefinitions(selectOpts);
    const next = stabilizeToolOrder(current, rebuilt);
    log.info('Refreshed LLM tool schemas after discover_tools', {
      agentId: this.id,
      before: current.length,
      after: next.length,
      activated: [...activatedNow],
      newlyPresent: [...activatedNow].filter((n) => next.some((t) => t.name === n)),
      appended: next.filter((t) => !current.some((c) => c.name === t.name)).map((t) => t.name),
    });
    return next;
  }

  /**
   * Handle the discover_tools meta-tool. Supports:
   * - mode="list_tools": all registered tools as a visible, name-sorted catalog
   * - mode="list_skills": list all available skills (prompt-based instruction packages, optionally with MCP tools)
   * - name with skill names: activate skill by injecting its instructions and connecting its MCP servers
   * - name with tool names: activate individual tools already registered on the agent
   */
  private async handleDiscoverTools(args: Record<string, unknown>): Promise<string> {
    const mode = (args.mode as string) ?? 'activate';
    const cliSkillUse = '`markus tool skill use <name>`';
    const cliSkillList = '`markus tool skill list`';

    if (mode === 'list_tools') {
      // Visible catalog for progressive disclosure: names + one-line summaries,
      // sorted by name, so activation never requires guessing hidden names.
      const catalog = [...this.tools.values()]
        .map((h) => {
          const raw = h.getDescription?.() ?? h.description ?? '';
          const oneLine = String(raw).split('\n')[0]!.trim().slice(0, 160);
          return { name: h.name, description: oneLine };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return JSON.stringify({
        status: 'ok',
        count: catalog.length,
        tools: catalog,
        note: 'All registered tools. Pass names in "name" to activate any that are not currently live in your tool header; activated tools stay callable and are appended in stable order.',
      });
    }

    if (mode === 'list_skills') {
      const skills = this.skillRegistry?.list() ?? [];
      if (skills.length === 0) {
        return JSON.stringify({
          status: 'ok',
          skills: [],
          message: 'No skills available in the registry.',
        });
      }
      const catalog = skills.map(s => ({
        name: s.name,
        description: s.description,
        category: s.category,
        hasInstructions: !!s.instructions,
        hasMcpTools: !!s.mcpServers && Object.keys(s.mcpServers).length > 0,
      }));
      return JSON.stringify({
        status: 'ok',
        skills: catalog,
        message: `${catalog.length} skills available. Use ${cliSkillUse} to activate a skill (loads its instructions and MCP tools into your context).`,
      });
    }

    // Search remote registries for skills not yet installed
    if (mode === 'search_registry') {
      const query = (args.query as string) ?? '';
      if (!this.skillSearcher) {
        return JSON.stringify({ status: 'error', message: 'Remote skill search is not available.' });
      }
      try {
        const results = await this.skillSearcher(query);
        // Filter out already-installed skills
        const installed = new Set((this.skillRegistry?.list() ?? []).map(s => s.name.toLowerCase()));
        const available = results.filter(s => !installed.has(s.name.toLowerCase()));
        return JSON.stringify({
          status: 'ok',
          results: available,
          message: available.length > 0
            ? `Found ${available.length} skill(s) matching "${query}". Use \`markus tool skill install\` to install one, then activate it.`
            : `No uninstalled skills found for "${query}".`,
        });
      } catch (err) {
        return JSON.stringify({ status: 'error', message: `Search failed: ${String(err)}` });
      }
    }

    // Normalize `name` — accept string, array, or legacy `tool_names` for backward compat
    const resolvedNames: string[] = [];
    const nameArg = args.name ?? args.tool_names;
    if (Array.isArray(nameArg)) {
      for (const n of nameArg as string[]) {
        if (typeof n === 'string' && n.trim()) resolvedNames.push(n.trim());
      }
    } else if (typeof nameArg === 'string' && nameArg.trim()) {
      resolvedNames.push(nameArg.trim());
    }

    // Install a skill from a remote registry
    if (mode === 'install') {
      const skillName = resolvedNames[0];
      if (!skillName) {
        return JSON.stringify({ status: 'error', message: 'name is required for install mode.' });
      }
      if (!this.skillInstaller) {
        return JSON.stringify({ status: 'error', message: 'Skill installation is not available.' });
      }
      try {
        const installArgs = { ...args, name: skillName };
        const result = await this.skillInstaller(installArgs);
        log.info('Skill installed via discover_tools', { agentId: this.id, skill: skillName, method: result.method });
        return JSON.stringify({
          status: 'ok',
          installed: result.name,
          method: result.method,
          message: `Skill "${result.name}" installed successfully. Use ${cliSkillUse} to activate it.`,
        });
      } catch (err) {
        return JSON.stringify({ status: 'error', message: `Install failed: ${String(err instanceof Error ? err.message : err)}` });
      }
    }

    // Import a local external skill package directory/file into Markus
    if (mode === 'import') {
      const path = (args.path as string) ?? '';
      if (!path) {
        return JSON.stringify({ status: 'error', message: 'path is required for import mode (a local skill package directory or SKILL.md file).' });
      }
      if (!this.skillImporter) {
        return JSON.stringify({ status: 'error', message: 'Skill import is not available.' });
      }
      try {
        const result = await this.skillImporter({
          path,
          name: (args.name as string) ?? undefined,
          targetDir: (args.targetDir as string) ?? undefined,
          force: args.force as boolean | undefined,
          sourceUrl: (args.sourceUrl as string) ?? undefined,
        });
        log.info('Skill imported via discover_tools', { agentId: this.id, skill: result.name, method: result.method });
        return JSON.stringify({
          status: 'ok',
          imported: result.name,
          method: result.method,
          path: result.path,
          message: `Skill "${result.name}" imported and normalized to Markus format. Use ${cliSkillUse} to activate it.`,
        });
      } catch (err) {
        return JSON.stringify({ status: 'error', message: `Import failed: ${String(err instanceof Error ? err.message : err)}` });
      }
    }

    // mode === 'activate' (default)
    const requested = resolvedNames;
    const activated: string[] = [];
    const unknown: string[] = [];
    const skillToolNames: string[] = [];

    for (const name of requested) {
      // 0. Schema-injected tools (ToolSelector.pushUnique) have no registerTool
      // handler — they dispatch through if-branches in agent.ts. They must still
      // be activate-able, or budget eviction + discover_tools dead-locks them
      // (the P0-1 self-management bug: schedule_wakeup etc. listed as Deferred
      // but discover_tools returned unknown). Activation = sticky + protected.
      if (SCHEMA_INJECTED_TOOLS.has(name)) {
        this.stickyTools().activated.add(name);
        activated.push(name);
        continue;
      }

      // 1. Check if it's an existing tool name on this agent
      if (this.tools.has(name)) {
        this.stickyTools().activated.add(name);
        activated.push(name);
        continue;
      }

      // 2. Check if it's a skill name in the registry -- inject instructions and/or MCP tools
      if (this.skillRegistry) {
        const skill = this.skillRegistry.get(name);
        if (skill) {
          if (skill.manifest.instructions) {
            this.activatedSkills().set(name, this.augmentSkillInstructions(name, skill.manifest.instructions));
          }
          // Skill stats (LEARNING-LOOP §4) — does not affect trust score
          try {
            const skillDir = skill.manifest.sourcePath;
            if (typeof skillDir === 'string' && skillDir) {
              recordSkillActivation(skillDir);
            }
          } catch (err) {
            log.debug('Skill stats activation record failed', { skill: name, error: String(err) });
          }

          let mcpToolCount = 0;
          const mcpToolNames: string[] = [];
          if (skill.manifest.mcpServers && this.skillMcpActivator) {
            try {
              const mcpTools = await this.skillMcpActivator(name, skill.manifest.mcpServers);
              for (const tool of mcpTools) {
                this.registerTool(tool);
                mcpToolNames.push(tool.name);
              }
              this.activateTools(mcpToolNames);
              mcpToolCount = mcpTools.length;
            } catch (err) {
              log.warn('Failed to activate skill MCP servers via discover_tools', {
                agentId: this.id, skill: name, error: String(err),
              });
            }
          }

          const parts = [name];
          if (skill.manifest.instructions) parts.push('instructions loaded');
          if (mcpToolCount > 0) parts.push(`${mcpToolCount} MCP tools loaded`);
          if (!skill.manifest.instructions && mcpToolCount === 0) parts.push('skill found but has no instructions or MCP tools');
          activated.push(parts.length > 1 ? `${parts[0]} (${parts.slice(1).join(', ')})` : parts[0]);
          if (mcpToolNames.length > 0) {
            skillToolNames.push(...mcpToolNames);
          }

          log.info('Skill activated via discover_tools', {
            agentId: this.id, skill: name, mcpToolCount,
            hasInstructions: !!skill.manifest.instructions,
          });
          continue;
        }
      }

      // 3. Not found as tool or skill
      unknown.push(name);
    }

    const result: Record<string, unknown> = {
      status: 'ok',
      activated,
      message: activated.length > 0
        ? `${activated.length} items activated. Skill instructions are now part of your context.`
        : 'Nothing was activated.',
    };
    if (skillToolNames.length > 0) {
      result.available_tools = skillToolNames;
      result.tool_usage_hint = 'Call these tools directly by their exact name listed above.';
    }
    if (unknown.length > 0) {
      result.unknown = unknown;
      result.hint = 'These names were not found as tools or skills. '
        + `Use ${cliSkillList} to see all available skills.`;
    }
    return JSON.stringify(result);
  }

  /**
   * 写语义工具的**互斥资源域**表 —— 唯一真源。
   *
   * - 工具在此表中 ⟺ 它是写工具（`WRITE_TOOL_NAMES` 由本表推导，杜绝「两张表漂移」）。
   * - `domain: '*'` 表示可触及任意资源，必须与所有写操作串行。
   * - `arg` 给出「域内细分键」的参数名候选，命中即用该值作 `sub`（不同值可并行）。
   *
   * 新增写工具时必须在此登记；`agent-write-lock.test.ts` 会断言登记集合与预期一致，
   * 使漏登记成为测试失败而不是静默的并发竞态。
   */
  /**
   * 写工具的**互斥资源域**登记表（细分域 → 可并行；缺登记 → 全局独占）。
   *
   * 新增写工具时**必须**在此登记（细分域）或加入 `TOOL_LOCK_FREE`（纯读/免锁）；
   * `agent-write-lock.test.ts` 会枚举全部内建工具断言「每个工具都被分类」，
   * 使漏登记成为测试失败，而不是静默的并发竞态。
   */
  private static readonly WRITE_TOOL_DOMAINS: Readonly<Record<string, { domain: string; arg?: readonly string[]; resource?: AgentMemoryResource }>> = {
    // ── 文件系统：按路径细分（不同文件可并行）；定位不到路径则全域串行
    file_write:       { domain: 'fs', arg: ['path', 'filePath'] },
    file_edit:        { domain: 'fs', arg: ['path', 'filePath'] },
    // ── 里程碑：域 = 该里程碑本身（不同里程碑可并行，同一里程碑的写必须串行）。
    // 这几个是**写**工具，不能进 TOOL_LOCK_FREE（写工具进免锁名单 = 并发不串行化 = 两个
    // 写者同时改同一实体）。`milestone_assign` 写的是需求归属，锁在目标里程碑上。
    milestone_create: { domain: 'milestone' },
    milestone_update: { domain: 'milestone', arg: ['milestone_id'] },
    milestone_delete: { domain: 'milestone', arg: ['milestone_id'] },
    milestone_assign: { domain: 'milestone', arg: ['milestone_id'] },
    // ── DEF-3（2026-12-26 全量工具 checklist）：曾登记 '*'（全局独占），但 CLI 网关
    // 调用永远嵌套在 shell_execute 的 shell-session 锁内 ⇒ '*' 与 shell-session 必撞
    // ⇒ 经网关 100% 不可用（原生直调可用）。它们并不真的「触及任意资源」：process 只动
    // 后台会话注册表（process-manager 的 sessions），hub/package_install 只动安装产物
    // ⇒ 各降为专属域：同类调用仍串行，与 shell-session / fs 等不再互撞。
    package_install:  { domain: 'packages' },
    hub_install:      { domain: 'packages' },
    process:          { domain: 'background-session' },
    // ── shell / patch：锁**实际触及的资源**，不是「能力未知 → 独占一切」。
    // 旧登记把三者全判 '*' 且持锁覆盖整个命令执行期 —— 一个 worker `sleep 210`
    // 等 CI 就冻结全 agent 所有写工具（2026-11-22 实测：session rename 等锁
    // 151.9s、git diff 等锁 148.6s，真实执行仅 10ms/93ms）。现在：
    //   shell_execute   → 持久 shell 进程锁（按执行上下文细分）+ 静态写目标 fs 锁
    //   apply_patch     → 写集完全已知（patches[].file），逐路径 fs 锁
    //   background_exec → 派发期命令写目标 fs 锁（执行期本就在锁外，
    //                     见 docs/architecture/concurrent-processing.md §3.3）
    // 细分键由 resourceLocksFor 特判派生；arg 仅声明参数来源，不走通用字符串查找。
    shell_execute:    { domain: 'shell-session' },
    apply_patch:      { domain: 'fs', arg: ['patches'] },
    background_exec:  { domain: 'fs', arg: ['command'] },
    // ── 单体状态资源：按**资源**而非工具名登记 ──────────────────────────
    // `resource` 让「同一个可变状态」的所有工具（正式名 + 兼容别名）解析到同一个
    // 锁键。曾经 notebook 工具有「正式名 + 兼容别名」两套登记；别名现已删除，
    // 名字归一为 notebook_upsert / notebook_clear。二者与其它写工具共享
    // `agent-memory:notebook` 锁域，保证写同一个 Map 的工具有互斥。
    memory_save:            { domain: AGENT_MEMORY_RESOURCE_DOMAIN, resource: 'knowledge' },
    memory_update:          { domain: AGENT_MEMORY_RESOURCE_DOMAIN, resource: 'knowledge' },
    memory_update_longterm: { domain: AGENT_MEMORY_RESOURCE_DOMAIN, resource: 'knowledge' },
    memory_delete:          { domain: AGENT_MEMORY_RESOURCE_DOMAIN, resource: 'knowledge' },
    notebook_upsert:        { domain: AGENT_MEMORY_RESOURCE_DOMAIN, resource: 'notebook' },
    notebook_clear:         { domain: AGENT_MEMORY_RESOURCE_DOMAIN, resource: 'notebook' },
    // 会话自我管理：compact / pin / unpin / purge 都是会话状态变更
    session:                { domain: 'session', arg: ['session_id', 'sessionId'] },
    // ── 全局配置
    llm_switch_model:            { domain: 'llm-config' },
    llm_set_capability_routing:  { domain: 'llm-config' },
    llm_add_model:               { domain: 'llm-config' },
    llm_add_provider:            { domain: 'llm-config' },
    llm_edit_provider:           { domain: 'llm-config' },
    llm_switch_default_provider: { domain: 'llm-config' },
    agent_model_set_default:     { domain: 'llm-config' },
    agent_model_reset_default:   { domain: 'llm-config' },
    schedule_wakeup:             { domain: 'schedule' },
    set_heartbeat_interval:      { domain: 'schedule' },
    // ── 任务 / 目标：按任务实体细分（缺参 → 整域独占）
    task_create:              { domain: 'task', arg: ['task_id', 'taskId'] },
    task_update:              { domain: 'task', arg: ['task_id', 'taskId'] },
    task_comment:             { domain: 'task', arg: ['task_id', 'taskId'] },
    task_note:                { domain: 'task', arg: ['task_id', 'taskId'] },
    task_assign:              { domain: 'task', arg: ['task_id', 'taskId'] },
    task_submit_review:       { domain: 'task', arg: ['task_id', 'taskId'] },
    task_cleanup_duplicates:  { domain: 'task' },
    subtask_create:           { domain: 'task', arg: ['task_id', 'taskId'] },
    subtask_update:           { domain: 'task', arg: ['task_id', 'taskId'] },
    subtask_complete:         { domain: 'task', arg: ['task_id', 'taskId'] },
    subtask_cancel:           { domain: 'task', arg: ['task_id', 'taskId'] },
    goal_create:              { domain: 'task', arg: ['task_id', 'taskId'] },
    goal_update:              { domain: 'task', arg: ['task_id', 'taskId'] },
    // ── 需求：按需求实体细分
    requirement_propose:        { domain: 'requirement', arg: ['requirement_id', 'requirementId'] },
    requirement_update:         { domain: 'requirement', arg: ['requirement_id', 'requirementId'] },
    requirement_update_status:  { domain: 'requirement', arg: ['requirement_id', 'requirementId'] },
    requirement_resubmit:       { domain: 'requirement', arg: ['requirement_id', 'requirementId'] },
    requirement_comment:        { domain: 'requirement', arg: ['requirement_id', 'requirementId'] },
    // ── 项目 / 交付物
    create_project:      { domain: 'project' },
    update_project:      { domain: 'project', arg: ['project_id', 'projectId'] },
    delete_project:      { domain: 'project', arg: ['project_id', 'projectId'] },
    deliverable_create:  { domain: 'deliverable' },
    deliverable_update:  { domain: 'deliverable', arg: ['deliverable_id', 'deliverableId'] },
    // ── 工作流
    workflow_create:  { domain: 'workflow', arg: ['workflow_id', 'workflowId'] },
    workflow_update:  { domain: 'workflow', arg: ['workflow_id', 'workflowId'] },
    workflow_delete:  { domain: 'workflow', arg: ['workflow_id', 'workflowId'] },
    workflow_run:     { domain: 'workflow', arg: ['workflow_id', 'workflowId'] },
    workflow_cancel:  { domain: 'workflow', arg: ['workflow_id', 'workflowId'] },
    // ── 生成类：产出文件，按输出路径细分
    generate_image:  { domain: 'fs', arg: ['output_path', 'outputPath', 'path'] },
    generate_video:  { domain: 'fs', arg: ['output_path', 'outputPath', 'path'] },
    office_generate: { domain: 'fs', arg: ['output_path', 'outputPath', 'path'] },
    text_to_speech:  { domain: 'fs', arg: ['output_path', 'outputPath', 'path'] },
    // ── 浏览器：共享一个浏览器会话，按页面细分
    navigate_page:    { domain: 'browser', arg: ['pageId', 'page_id'] },
    new_page:         { domain: 'browser' },
    open_page:        { domain: 'browser', arg: ['pageId', 'page_id'] },
    close_page:       { domain: 'browser', arg: ['pageId', 'page_id'] },
    select_page:      { domain: 'browser', arg: ['pageId', 'page_id'] },
    resize_page:      { domain: 'browser', arg: ['pageId', 'page_id'] },
    click:            { domain: 'browser', arg: ['pageId', 'page_id'] },
    fill:             { domain: 'browser', arg: ['pageId', 'page_id'] },
    fill_form:        { domain: 'browser', arg: ['pageId', 'page_id'] },
    type_text:        { domain: 'browser', arg: ['pageId', 'page_id'] },
    press_key:        { domain: 'browser', arg: ['pageId', 'page_id'] },
    drag:             { domain: 'browser', arg: ['pageId', 'page_id'] },
    handle_dialog:    { domain: 'browser', arg: ['pageId', 'page_id'] },
    emulate:          { domain: 'browser', arg: ['pageId', 'page_id'] },
    evaluate_script:  { domain: 'browser', arg: ['pageId', 'page_id'] },
    upload_file:      { domain: 'browser', arg: ['pageId', 'page_id'] },
    upload_reference: { domain: 'browser' },
    // ── 持久终端：共享 PTY 注册表，按终端细分
    new_terminal:    { domain: 'terminal' },
    exec_terminal:   { domain: 'terminal', arg: ['terminal_id', 'terminalId', 'id'] },
    write_terminal:  { domain: 'terminal', arg: ['terminal_id', 'terminalId', 'id'] },
    close_terminal:  { domain: 'terminal', arg: ['terminal_id', 'terminalId', 'id'] },
    select_terminal: { domain: 'terminal' },
    // ── 对外消息 / 通知：按目标细分
    agent_send_group_message: { domain: 'a2a-out', arg: ['channelKey', 'channel_key', 'group_id'] },
    agent_stop:               { domain: 'a2a-out', arg: ['agent_id', 'agentId'] },
    agent_start:              { domain: 'a2a-out', arg: ['agent_id', 'agentId'] },
    agent_update:             { domain: 'a2a-out', arg: ['agent_id', 'agentId'] },
    agent_create_group_chat:  { domain: 'a2a-out' },
    delegate_message:         { domain: 'a2a-out', arg: ['agent_id', 'agentId', 'to'] },
    feishu_send_message:      { domain: 'a2a-out', arg: ['chat_id', 'chatId', 'receive_id', 'receiveId'] },
    feishu_send_image:        { domain: 'a2a-out', arg: ['chat_id', 'chatId', 'receive_id', 'receiveId'] },
    notify_user:              { domain: 'notify' },
    // ── 团队 / 组织注册表（与 agent_stop 同源，不能只锁一个兄弟）
    team_start:  { domain: 'org' },
    team_stop:   { domain: 'org' },
    team_update: { domain: 'org' },
    // ── 邮箱管理：按 item 细分
    defer_mailbox_item:      { domain: 'mailbox-admin', arg: ['item_id', 'itemId'] },
    drop_mailbox_item:       { domain: 'mailbox-admin', arg: ['item_id', 'itemId'] },
    prioritize_mailbox_item: { domain: 'mailbox-admin', arg: ['item_id', 'itemId'] },
    // ── Team Chat 右侧面板（UI 状态）
    open_right_panel:     { domain: 'ui' },
    collapse_right_panel: { domain: 'ui' },
  };

  /**
   * **免锁**工具：纯读取、HITL 阻塞、以及自带并发域的工具。
   *
   * 关键：`request_user_input` / `request_user_approval` 会**阻塞等待人类**，
   * `spawn_subagent(s)` 会运行数分钟 —— 若让它们持有 `'*'` 全局独占锁，
   * 整个 Agent 的所有写操作都会被冻结数分钟。它们必须免锁。
   *
   * 未在此表、也不在 `WRITE_TOOL_DOMAINS` 的工具（新内建工具 / 技能 / MCP）
   * 一律按「能力未知」处理 → 取 `'*'` 全局独占（宁可串行，不可竞态）。
   */
  private static readonly TOOL_LOCK_FREE: ReadonlySet<string> = new Set([
    // ── 纯读取：文件 / 代码 / 检索
    'file_read', 'grep_search', 'glob_find', 'list_directory',
    'web_search', 'web_fetch', 'web_extract', 'describe_image',
    'kb_search', 'kb_list', 'kb_read',
    'recall_activity', 'recall_context', 'check_mailbox',
    // ── 纯读取：任务 / 需求 / 项目 / 团队
    'task_list', 'task_get', 'task_board_health', 'task_check_duplicates',
    'subtask_list', 'requirement_list', 'requirement_get',
    'goal_status', 'list_projects', 'get_project', 'project_stats',
    'milestone_list',
    'deliverable_list', 'deliverable_search',
    'team_list', 'team_status', 'list_teams',
    // ── 纯读取：记忆 / 模型 / 包 / 工作流
    'memory_search', 'memory_list',
    'llm_list_providers', 'llm_get_capability_routing', 'agent_model_get',
    'agent_model_test', 'agent_list_colleagues', 'agent_list_group_chats',
    'package_list', 'hub_search',
    'workflow_list', 'workflow_status',
    // ── 纯读取：终端 / 浏览器观测
    'list_terminals', 'read_terminal',
    'list_pages', 'take_snapshot', 'take_screenshot', 'hover', 'wait_for',
    'list_console_messages', 'get_console_message',
    'list_network_requests', 'get_network_request', 'lighthouse_audit',
    'speech_to_text',
    // ── 纯本地元工具：只动本 Agent 内存里的「工具可见性」集合并即时返回。
    //    必须免锁：`discover_tools` 命中工具名时是几次 Set/Map 查询（历史 800 次
    //    调用耗时 0–4ms），被默认判为写工具后却要排 `shell_execute` 的 `'*'`
    //    全局独占锁 —— 实测一次 112.4s 的「工具耗时」里 112.4s 全是在等锁，
    //    真正的执行只用了 3ms（2026-10-29 incident）。它的其余副作用各自已有
    //    串行化：MCP 连接按 server 名持 startup lock（mcp-client.withStartupLock），
    //    `Set.add` / `Map.set` 本身在 JS 单线程内原子。
    //    回归守卫：test/agent-write-lock.test.ts「discover_tools 不得排队等全局写锁」。
    'discover_tools',
    // ── HITL 阻塞 / 长时任务：绝不能持锁（见上方说明）
    'request_user_input', 'request_user_approval',
    'spawn_subagent', 'spawn_subagents',
  ]);

  /** 写语义工具集合（由 WRITE_TOOL_DOMAINS 推导 —— 单一真源）。 */
  private static readonly WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(
    Object.keys(Agent.WRITE_TOOL_DOMAINS),
  );

  /**
   * 工具是否具备写语义（需要跨 worker 互斥）。
   *
   * 判定为**默认拒绝**：只有显式登记为「细分写域」或显式列入 `TOOL_LOCK_FREE`
   * 的工具才会被豁免；其余（含新内建工具、技能/MCP 工具）一律视为写并取 `'*'`。
   * 这使 `resourceLocksFor` 的 `'*'` 兜底分支真正可达 —— 旧实现用
   * `WRITE_TOOL_NAMES.has(name)` 当闸门，未登记的写工具（`background_exec`、
   * 生成类、项目/工作流/组织写等）**完全不取锁**，与 `resource-locks.ts`
   * 「未分类的写工具落到 '*'」的声明相反。
   */
  private static isWriteTool(name: string): boolean {
    if (Agent.WRITE_TOOL_NAMES.has(name)) return true;
    if (Agent.TOOL_LOCK_FREE.has(name)) return false;
    return true;
  }

  /**
   * 推导一次写工具调用的互斥资源域。
   *
   * 文件路径做 `resolve` 归一化，避免 `/a/b`、`./b`、`/a/./b` 指向同一文件却
   * 拿到不同锁键；缺少细分参数退化为整域独占。
   *
   * **shell / patch 特判**：锁实际触及的资源（shell 进程 + 静态写目标 / patch
   * 文件集），见 WRITE_TOOL_DOMAINS 注释与 shellCommandLocks / applyPatchLocks。
   *
   * **未分类工具**（MCP / 技能 / 运行时注册的自定义工具）取**按工具名**的互斥域：
   * 同一工具的并发调用被串行（保护该工具自身的状态），不同工具仍可并行。
   *
   * 这里刻意**不**退化为全局 `'*'`：平台契约允许「一轮内多个工具调用并行」
   * （见 `agent-loop` 的并行执行测试），而 MCP/技能工具数量可观（chrome-devtools 26 个、
   * feishu 28 个），全局独占会让它们与所有文件/任务/记忆写互相阻塞，代价远超收益。
   * 代价（已知残余风险）：能力未知的工具若与 `file_write` 写同一文件，二者不互斥
   * —— 内建工具由 `agent-write-lock.test.ts` 强制显式分类，因此该残余只影响
   * 真正动态的工具，已在 `docs/architecture/concurrent-processing.md` 记录。
   */
  private static resourceLocksFor(
    toolCall: LLMToolCall,
    opts?: { dataDir?: string; agentId?: string; contextSessionId?: string; workspacePath?: string },
  ): LockRequest[] {
    if (toolCall.name === 'shell_execute' || toolCall.name === 'background_exec') {
      return Agent.shellCommandLocks(toolCall, opts);
    }
    if (toolCall.name === 'apply_patch') {
      return Agent.applyPatchLocks(toolCall, opts);
    }
    const spec = Agent.WRITE_TOOL_DOMAINS[toolCall.name];
    if (!spec) return [{ domain: 'tool', sub: toolCall.name }];

    // 固定资源键：同一个可变状态的不同工具/别名 → 同一个锁键。
    if (spec.resource) return [memoryResourceLock(spec.resource)];

    let sub: string | undefined;
    if (spec.arg) {
      const args = (toolCall.arguments ?? {}) as Record<string, unknown>;
      for (const field of spec.arg) {
        const raw = args[field];
        if (typeof raw === 'string' && raw.length > 0) {
          if (spec.domain === 'fs') {
            // 通用文件工具命中 agent 记忆文件时，改用它所属**记忆资源**的锁键。
            // 否则 `file_write knowledge.md`（fs 域）与 `memory_update`（记忆资源）
            // 互不互斥：外部编辑会被下一次内存模型的整文件重写静默覆盖。
            const memory = memoryResourceForPath(raw, opts?.dataDir);
            if (memory) return [memoryResourceLock(memory)];
            sub = normalizeFsLockKey(raw);
          } else {
            sub = raw;
          }
          break;
        }
      }
    }
    return [sub === undefined ? { domain: spec.domain } : { domain: spec.domain, sub }];
  }

  /** 一个文件路径 → 锁请求（记忆文件归记忆资源域，其余 fs 域）。 */
  private static fsLockForPath(rawPath: string, cwd: string | undefined, dataDir: string | undefined): LockRequest {
    const abs = resolvePath(cwd ?? process.cwd(), rawPath);
    const memory = memoryResourceForPath(abs, dataDir);
    if (memory) return memoryResourceLock(memory);
    return { domain: 'fs', sub: normalizeFsLockKey(abs) };
  }

  /**
   * shell_execute / background_exec：shell 进程锁（仅 shell_execute）+ 静态解析
   * 出的写目标 fs 锁。纯读命令（git diff / gh pr view）与纯等待（sleep）不再
   * 与任何写工具互斥 —— 互斥按「实际触及的资源」keyed，而非「能力未知」。
   * shell 进程锁的键与 shell.ts 实际执行的会话键共用 `shellSessionIdFor`，
   * 保证锁住的就是跑命令的那个进程。
   *
   * 已知残余：任意程序的隐式写（构建产物等）静态不可知 —— 与读工具从不加锁
   * 一样，平台只保证**可判定**的互斥；工作区隔离与分支纪律负责其余。
   */
  private static shellCommandLocks(
    toolCall: LLMToolCall,
    opts?: { dataDir?: string; agentId?: string; contextSessionId?: string; workspacePath?: string },
  ): LockRequest[] {
    const args = (toolCall.arguments ?? {}) as Record<string, unknown>;
    const command = typeof args['command'] === 'string' ? args['command'] : '';
    const locks: LockRequest[] = [];
    if (toolCall.name === 'shell_execute') {
      const explicit = typeof args['session_id'] === 'string' && args['session_id'] ? args['session_id'] : undefined;
      locks.push({
        domain: 'shell-session',
        sub: shellSessionIdFor(opts?.agentId ?? 'agent', explicit, opts?.contextSessionId),
      });
    }
    const rawCwd = typeof args['cwd'] === 'string' && args['cwd'] ? args['cwd'] : undefined;
    const cwd = rawCwd ? resolvePath(opts?.workspacePath ?? process.cwd(), rawCwd) : opts?.workspacePath;
    for (const target of extractShellWriteTargets(command)) {
      // /dev/null (and Windows NUL) is a discard sink, not a shared resource.
      // Locking it turns ordinary `2>/dev/null` commands into a shared fs
      // subkey; two concurrent shell_execute calls can then deadlock via the
      // same-domain wait queue (see pump()).
      if (target === '/dev/null' || target.toLowerCase() === 'nul') continue;
      locks.push(Agent.fsLockForPath(target, cwd, opts?.dataDir));
    }
    return locks;
  }

  /** apply_patch：写集 = patches[].file（含 delete），逐路径 fs 锁。 */
  private static applyPatchLocks(
    toolCall: LLMToolCall,
    opts?: { dataDir?: string; workspacePath?: string },
  ): LockRequest[] {
    const patches = (toolCall.arguments as Record<string, unknown> | undefined)?.['patches'];
    const files: string[] = [];
    if (Array.isArray(patches)) {
      for (const p of patches) {
        const f = (p as { file?: unknown } | null)?.file;
        if (typeof f === 'string' && f.length > 0) files.push(f);
      }
    }
    // 形状未知 → 保守全局独占（宁可串行不可竞态）。
    if (files.length === 0) return [{ domain: GLOBAL_LOCK_DOMAIN }];
    return files.map(f => Agent.fsLockForPath(f, opts?.workspacePath, opts?.dataDir));
  }

  /**
   * 写工具跨 worker 互斥（资源域锁）。
   *
   * 取代早期的「一把 Agent 级全局写锁」：不同资源域可并行，同域严格串行。
   * 详见 `resource-locks.ts`。
   */
  private async withToolWriteLock<T>(toolCall: LLMToolCall, fn: () => Promise<T>, sessionId?: string): Promise<T> {
    return this.resourceLocks.withLocks(
      Agent.resourceLocksFor(toolCall, {
        dataDir: this.dataDir,
        agentId: this.id,
        contextSessionId: sessionId ?? this.currentSessionId,
        workspacePath: this.pathPolicy?.primaryWorkspace,
      }),
      fn,
    );
  }

  private async executeTool(toolCall: LLMToolCall, onOutput?: ToolOutputCallback, sessionId?: string): Promise<string> {
    // Hard context gate first, before the write lock: a refused call must not
    // queue behind a lock it is never going to use. This is the single
    // enforcement point — every tool call in every loop funnels through here,
    // including the a2a/mailbox turns that actually overflowed.
    const gated = contextGateRefusal(
      toolCall.name,
      this.contextEngine.getMeasuredUsagePercent(sessionId),
    );
    if (gated) return gated;

    // 写语义工具跨 worker 互斥（所有外部调用走这里）：
    //   写工具 → 取资源域锁 → 执行瀑布逻辑（executeToolInternal）
    //   读工具 → 直接执行，不互斥
    if (Agent.isWriteTool(toolCall.name)) {
      return await this.withToolWriteLock(toolCall, () => this.executeToolInternal(toolCall, onOutput, sessionId), sessionId);
    }
    return await this.executeToolInternal(toolCall, onOutput, sessionId);
  }

  /**
   * Tool-boundary entry point. Every tool invocation funnels through here (write-locked
   * or not), which makes it the single place that can honour a per-call output cap
   * (`max_output_chars`) exactly once, whichever loop drove the call.
   *
   * The cap is enforced LOSSLESSLY: hitting it delegates to `offloadLargeResult`, which
   * writes the complete output to a file and returns a capped preview plus that path.
   */
  private async executeToolInternal(toolCall: LLMToolCall, onOutput?: ToolOutputCallback, sessionId?: string): Promise<string> {
    // The CLI gateway is an HTTP callback into this same process while the
    // shell tool is awaiting its child process. HTTP handlers do not inherit
    // this turn's AsyncLocalStorage workspace, so remember it for the
    // session-scoped gateway call. (shell_execute uses this exact contextId.)
    const gwSessionId = sessionId ?? this.currentSessionId;
    if (gwSessionId) {
      this.rememberGatewayContext(gwSessionId, {
        workspace: this.workspace(),
        taskContext: taskAsyncContext.getStore(),
        mailboxContext: mailboxTurnContext.getStore(),
        chatSubagentContext: chatSubagentContext.getStore(),
        heldLocks: captureHeldLocksContext(),
      });
    }
    const raw = await this.runTool(toolCall, onOutput, sessionId);
    const requested = Agent.readMaxOutputChars(toolCall.arguments as Record<string, unknown> | undefined);
    if (requested === undefined) return raw;
    // A request may lower the preview but not raise it above the budget: the
    // old code made the offload threshold and the preview size both track the
    // caller (max_output_chars=30000 => 22.6k chars entered the prompt for 30
    // subsequent calls). Under context pressure, also shrink the preview.
    const usedPct = this.contextEngine.getMeasuredUsagePercent(sessionId);
    const ceiling = usedPct !== undefined && usedPct >= TOOL_OUTPUT_PREVIEW_CONTEXT_PCT
      ? TOOL_OUTPUT_PREVIEW_CONTEXT_MAX_CHARS
      : TOOL_OUTPUT_PREVIEW_MAX_CHARS;
    const effectiveCap = Math.min(requested, ceiling);
    return this.offloadLargeResult(toolCall.name, raw, effectiveCap, requested);
  }

  private async runTool(toolCall: LLMToolCall, onOutput?: ToolOutputCallback, sessionId?: string): Promise<string> {
    // `end_turn` — typed turn-termination signal. Sets the flag read by the tool-loop
    // guard (stops the loop, no further LLM round-trip) and by the reply assembly
    // (forces an empty reply ⇒ nothing is delivered to the peer).
    if (toolCall.name === 'end_turn') {
      // 人类对话里这个工具根本不存在（见 tool-selector）。这里再挡一次「幻觉调用」——
      // 模型能从历史里学到 end_turn 并自己吐出来（2026-11-17 真机就有幻觉工具名）。
      // 人类对话的静默收尾 = 用户看到空白，因此拒绝执行，并给可行动的替代。
      if (this.humanFacing) {
        log.warn('end_turn refused in a human-facing turn', { agentId: this.id, sessionId });
        return JSON.stringify({
          status: 'error',
          error:
            'end_turn is not available in a conversation with a human. '
            + 'Write your full answer as reply text — the user only sees that text, '
            + 'and an empty reply looks like the agent produced nothing.',
        });
      }
      this.endTurnRequested = true;
      this.endTurnCount++;
      const reason = typeof toolCall.arguments.reason === 'string' ? toolCall.arguments.reason.trim() : '';
      log.info('Agent ended turn via end_turn tool', { agentId: this.id, sessionId, reason: reason || undefined });
      return JSON.stringify({ status: 'ok', ended: true, note: 'Turn ended. Do not send further messages in this turn.' });
    }

    // Record the cards this turn mutated (see turnTaskMutations). This is the tool
    // boundary, so it catches every loop variant without each caller remembering.
    if (TASK_MUTATING_TOOLS.has(toolCall.name)) {
      const target = (toolCall.arguments as Record<string, unknown> | undefined)?.task_id;
      if (typeof target === 'string' && target) this.turnTaskMutations.add(target);
    }

    // Handle the discover_tools meta-tool: activate requested tools, skills, and skill MCP servers
    if (toolCall.name === 'discover_tools') {
      return await this.handleDiscoverTools(toolCall.arguments);
    }

    // Team Chat only: open / collapse the right-side panel in the user's UI.
    if (toolCall.name === 'open_right_panel' || toolCall.name === 'collapse_right_panel') {
      if (this.activeScenario !== 'chat') {
        return JSON.stringify({
          status: 'error',
          error: 'open_right_panel / collapse_right_panel are only available in Team Chat sessions.',
        });
      }
      try {
        const { parseOpenRightPanelArgs } = await import('./tools/ui-layout.js');
        if (toolCall.name === 'collapse_right_panel') {
          this.eventBus.emit('agent:ui-layout', {
            agentId: this.id,
            targetUserId: this.currentInteractingUserId,
            action: 'collapse',
          });
          return JSON.stringify({ status: 'ok', message: 'Right panel collapse requested.' });
        }
        const parsed = parseOpenRightPanelArgs(toolCall.arguments ?? {});
        if (!parsed.ok) {
          return JSON.stringify({ status: 'error', error: parsed.error });
        }
        this.eventBus.emit('agent:ui-layout', {
          agentId: this.id,
          targetUserId: this.currentInteractingUserId,
          action: 'open',
          panel: parsed.panel,
        });
        return JSON.stringify({
          status: 'ok',
          message: 'Right panel open requested.',
          panel: parsed.panel,
        });
      } catch (err) {
        return JSON.stringify({ status: 'error', error: `Failed to control right panel: ${String(err)}` });
      }
    }

    // Handle notify_user: proactive message to the user (appears in chat + notification bell)
    if (toolCall.name === 'notify_user') {
      const title = (toolCall.arguments.title as string) ?? '';
      const body = (toolCall.arguments.body as string) ?? '';
      if (!title || !body) {
        return JSON.stringify({ status: 'error', message: 'title and body are required' });
      }
      try {
        const priority = (toolCall.arguments.priority as string) ?? 'normal';
        const explicitTaskId = toolCall.arguments.related_task_id as string | undefined;
        const taskId = explicitTaskId ?? this.getCurrentTaskId();
        const requirementId = this.getCurrentRequirementId();
        const explicitTargetUser = toolCall.arguments.target_user_id as string | undefined;

        // A notification is a SIDE EFFECT, not something the agent said.
        //
        // This used to append the notification payload into the agent's own
        // session as `role: 'assistant'` "for context continuity". That put a
        // plain assistant message BETWEEN `assistant(toolCalls)` and its `tool`
        // result — an invalid protocol sequence, so
        // `ContextEngine.sanitizeMessageSequence()` resolved it the only correct
        // way: drop the whole toolCalls block AND the orphaned receipt. Net
        // effect (measured 2026-10-28, GEO策略主管: 12 identical notifications in
        // 90 seconds): the model saw only its own words repeated, never a
        // delivery receipt, so every turn re-derived "I have not actually sent
        // this yet" and sent it again. The tool-semantics prompt fix could not
        // help, because the evidence was deleted before the model saw it.
        // See docs/records/notify-user-context-truth-2026-10-28.md.
        //
        // The payload's legitimate home is the HUMAN's transcript: start.ts
        // persists it to `chat_messages` and broadcasts it to the chat UI. The
        // agent's proof of delivery is the tool result returned below.
        this.recentActivityRing.push(`[notify_user] ${title}`);
        if (this.recentActivityRing.length > Agent.ACTIVITY_RING_SIZE) {
          this.recentActivityRing.shift();
        }

        // Emit event — start.ts handler does DB persist + WS broadcast + notification.
        // Chat turns: land in the active DB chat session.
        // Heartbeat / task / requirement / other background scenarios: main session.
        const chatDbSessionId =
          this.activeScenario === 'chat' ? (this.getDbSessionId() ?? undefined) : undefined;
        this.eventBus.emit('agent:notify-user', {
          agentId: this.id,
          sessionId: chatDbSessionId,
          targetUserId: explicitTargetUser ?? this.currentInteractingUserId,
          title,
          body,
          priority,
          taskId,
          requirementId,
        });

        // The receipt is the ONLY thing that lets the agent tell "I meant to
        // send this" apart from "it was delivered". It must state verifiable
        // facts, not restate the payload the model just authored.
        const deliveredAt = new Date().toISOString();
        const notificationId = `ntf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        log.info('User notification sent', { agentId: this.id, title, notificationId });
        return JSON.stringify({
          status: 'ok',
          message: 'Notification delivered to the user.',
          notification: {
            id: notificationId,
            title,
            priority,
            to: explicitTargetUser ?? this.currentInteractingUserId ?? 'owner',
            deliveredAt,
            ...(taskId ? { taskId } : {}),
            ...(requirementId ? { requirementId } : {}),
          },
        });
      } catch (err) {
        return JSON.stringify({ status: 'error', message: `Failed to send notification: ${String(err)}` });
      }
    }

    // Handle schedule_wakeup: register a future self-check-in via the callback registry.
    if (toolCall.name === 'schedule_wakeup') {
      const inSeconds = toolCall.arguments['in_seconds'] as number | undefined;
      const atIso = toolCall.arguments['at'] as string | undefined;
      const recurringSeconds = toolCall.arguments['recurring_seconds'] as number | undefined;
      const delivery: CallbackDelivery = toolCall.arguments['delivery'] === 'in_session' ? 'in_session' : 'mailbox';
      // `note` gives future-you context and is strongly recommended, but some
      // models omit it. Fall back to a generic note instead of failing the wakeup
      // outright — a scheduled wakeup with a generic note beats no wakeup at all.
      const note = ((toolCall.arguments['note'] as string) ?? '').trim() || 'Scheduled self-check-in (no note was provided).';
      let wakeAt: number | undefined;
      if (typeof inSeconds === 'number' && inSeconds > 0) {
        wakeAt = Date.now() + Math.round(inSeconds * 1000);
      } else if (atIso) {
        const t = new Date(atIso).getTime();
        if (!Number.isNaN(t)) wakeAt = t;
      }
      if (!wakeAt) {
        return JSON.stringify({ status: 'error', message: 'Provide either in_seconds (> 0) or a valid ISO `at` timestamp.' });
      }
      const id = `wake_${this.id}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      pendingCallbackRegistry.register({
        id,
        agentId: this.id,
        originSessionId: sessionId ?? this.currentSessionId ?? '',
        type: 'wakeup',
        deliveryMode: delivery,
        note,
        originScenario: this.activeScenario,
        wakeAt,
        recurringMs: recurringSeconds && recurringSeconds > 0 ? Math.round(recurringSeconds * 1000) : undefined,
        registeredAt: Date.now(),
        timeoutMs: Number.MAX_SAFE_INTEGER, // wakeups never "time out"
      });
      log.info('Scheduled wakeup', { agentId: this.id, id, wakeAt: new Date(wakeAt).toISOString(), delivery });
      return JSON.stringify({ status: 'ok', wakeup_id: id, wake_at: new Date(wakeAt).toISOString() });
    }

    // Handle cancel_wakeup: remove a scheduled wakeup.
    if (toolCall.name === 'cancel_wakeup') {
      const wakeupId = toolCall.arguments['wakeup_id'] as string | undefined;
      if (!wakeupId) {
        return JSON.stringify({ status: 'error', message: 'wakeup_id is required.' });
      }
      const cb = pendingCallbackRegistry.resolve(wakeupId);
      return JSON.stringify(cb
        ? { status: 'ok', message: 'Wakeup cancelled.' }
        : { status: 'not_found', message: 'No scheduled wakeup with that id.' });
    }

    // Handle set_heartbeat_interval: adjust the periodic safety-net cadence.
    if (toolCall.name === 'set_heartbeat_interval') {
      const minutes = toolCall.arguments['interval_minutes'] as number | undefined;
      const ms = toolCall.arguments['interval_ms'] as number | undefined;
      let requested: number | undefined;
      if (typeof minutes === 'number' && minutes > 0) requested = Math.round(minutes * 60 * 1000);
      else if (typeof ms === 'number' && ms > 0) requested = Math.round(ms);
      if (requested === undefined) {
        return JSON.stringify({ status: 'error', message: 'Provide either interval_minutes (> 0) or interval_ms (> 0).' });
      }
      const effective = this.setHeartbeatInterval(requested);
      return JSON.stringify({
        status: 'ok',
        interval_ms: effective,
        interval_minutes: Math.round(effective / 60000),
        note: effective !== requested
          ? 'Requested value was clamped to the allowed range (5 minutes – 24 hours).'
          : 'Heartbeat interval updated and applied immediately.',
      });
    }

    // Handle request_user_input (and its deprecated alias request_user_approval):
    // blocking request for a human decision / approval / input, supporting one or
    // multiple questions with optional Markdown-rich choice options.
    if (toolCall.name === 'request_user_input' || toolCall.name === 'request_user_approval') {
      const title = (toolCall.arguments.title as string) ?? '';
      const description = (toolCall.arguments.description as string) ?? '';
      const rawQuestions = toolCall.arguments.questions as Array<Record<string, unknown>> | undefined;
      /** One option as the model may send it (snake_case), before normalization. */
      type RawOption = { id?: string; label: string; description?: string; requires_freeform?: boolean };
      const rawOptions = toolCall.arguments.options as RawOption[] | undefined;

      // Shape guard (2026-12-13 实测事故)：questions[] 与顶层 options 是同一件事的两种
      // 形状。旧实现两者并存时静默丢弃顶层 options ⇒ 弹窗里渲染出一个没有任何选项的
      // choice 问题（人点不动，agent 却以为已经问出去了）。无歧义的情况（唯一一个问题、
      // 且它自己没有 options）自动合并；其余一律拒绝，并把「该怎么改后重调」写进错误。
      let effectiveQuestions = rawQuestions;
      const hasShorthandOptions = !!rawOptions && rawOptions.length > 0;
      if (rawQuestions && rawQuestions.length > 0 && hasShorthandOptions) {
        const only = rawQuestions.length === 1 ? rawQuestions[0] : undefined;
        const ownOptions = only?.['options'] as unknown[] | undefined;
        if (only && (!ownOptions || ownOptions.length === 0)) {
          effectiveQuestions = [{ ...only, options: rawOptions }];
        } else {
          return JSON.stringify({
            status: 'error',
            message: 'request_user_input rejected: both questions[] and the top-level options shorthand were provided. '
              + 'Only one shape is honoured, so the top-level options were being dropped and your choice question would render with no clickable choices. '
              + 'Fix one of two ways, then call the tool again: (a) put the choices inside the question — questions[0].options = [{id, label, description?}] (keep its allow_multiple/allow_freeform); '
              + 'or (b) drop questions[] and pass options + allow_multiple + allow_freeform at the top level.',
          });
        }
      }

      // Normalize into a canonical questions[] array.
      // `requires_freeform` is carried through because a tap on such an option is
      // not an answer: the human still owes text (see assessResponseCompleteness).
      const normalizeOptions = (opts?: RawOption[]) =>
        opts?.map((o, i) => ({
          id: o.id ?? `opt_${i + 1}`,
          label: o.label,
          description: o.description,
          ...(o.requires_freeform === true ? { requiresFreeform: true } : {}),
        }));

      // Explicit-intent policy: every choice question (and the options shorthand)
      // MUST explicitly declare allow_multiple and allow_freeform. There are no
      // silent defaults — an unspecified value is rejected below so the agent
      // re-calls the tool with a clear, unambiguous intent.
      const missingIntent: string[] = [];
      const emptyChoice: string[] = [];
      let questions: UserInputQuestion[] | undefined;
      if (effectiveQuestions && effectiveQuestions.length > 0) {
        questions = effectiveQuestions.map((q, i) => {
          const opts = normalizeOptions(q['options'] as RawOption[] | undefined);
          const inputType = (q['input_type'] as 'choice' | 'text' | undefined)
            ?? (opts && opts.length > 0 ? 'choice' : 'text');
          if (inputType === 'choice') {
            if (typeof q['allow_multiple'] !== 'boolean') missingIntent.push(`questions[${i}].allow_multiple`);
            if (typeof q['allow_freeform'] !== 'boolean') missingIntent.push(`questions[${i}].allow_freeform`);
            if ((!opts || opts.length === 0) && q['allow_freeform'] !== true) {
              emptyChoice.push(`questions[${i}].options`);
            }
          }
          return {
            id: (q['id'] as string) ?? `q_${i + 1}`,
            prompt: (q['prompt'] as string) ?? '',
            inputType,
            options: opts,
            allowMultiple: q['allow_multiple'] as boolean,
            allowFreeform: q['allow_freeform'] as boolean,
          };
        });
      } else if (rawOptions && rawOptions.length > 0) {
        // Single-question shorthand with custom options.
        if (typeof toolCall.arguments.allow_multiple !== 'boolean') missingIntent.push('allow_multiple');
        if (typeof toolCall.arguments.allow_freeform !== 'boolean') missingIntent.push('allow_freeform');
        questions = [{
          id: 'q_1',
          prompt: description || title,
          inputType: 'choice',
          options: normalizeOptions(rawOptions),
          allowMultiple: toolCall.arguments.allow_multiple as boolean,
          allowFreeform: toolCall.arguments.allow_freeform as boolean,
        }];
      }

      if (missingIntent.length > 0) {
        return JSON.stringify({
          status: 'error',
          message: `request_user_input rejected: you must explicitly set a boolean (true or false) for each of the following, then call the tool again — ${missingIntent.join(', ')}. For every choice question you must state allow_multiple (false = single-select, true = multi-select) and allow_freeform (true = also allow a custom text answer, false = options only). There is no default; the intent must be explicit.`,
        });
      }

      // 一个 choice 问题没有任何选项 = 弹窗里给不出可点的东西（人只能关掉），
      // 这是「参数传错」而不是「合法但简洁」。必须报错让 agent 重调。
      if (emptyChoice.length > 0) {
        return JSON.stringify({
          status: 'error',
          message: `request_user_input rejected: ${emptyChoice.join(', ')} is a choice question with no options — the human would get a question with nothing to click. `
            + 'Fix: give every choice question at least one option ({id, label}) inside questions[i].options, or set input_type:"text" for a free-text answer (or allow_freeform:true). Then call the tool again.',
        });
      }

      // Require enough to render something: either a description, questions, or options.
      if (!title || (!description && (!questions || questions.length === 0))) {
        return JSON.stringify({ status: 'error', message: 'title is required, plus either description, questions, or options' });
      }
      if (!this.userApprovalRequester) {
        return JSON.stringify({ status: 'error', message: 'User input is not available.' });
      }
      try {
        const priority = (toolCall.arguments.priority as string) ?? 'normal';
        const relatedTaskId = toolCall.arguments.related_task_id as string | undefined;
        const allowFreeform = (toolCall.arguments.allow_freeform as boolean) ?? false;

        // 等人类是**这个回合（worker）**的状态，而且没有时限：登记到 attention
        // controller，让 inactivity backstop / SSE 断连宽限在检查那一刻跳过该 worker。
        // 唯一退出路径 = 人类回答 / Stop（abort → 取消审批卡）/ 进程重启。
        const waitWorkerId = this.attentionController.getCurrentWorkerId();
        const waitAbort = new AbortController();
        this.attentionController.beginHumanWait(waitWorkerId, () => waitAbort.abort());
        try {
          const abortAnswer = new Promise<{
            approved: boolean; comment?: string; selectedOption?: string; answers?: UserInputAnswer[];
          }>((resolve) => {
            waitAbort.signal.addEventListener('abort', () => {
              resolve({ approved: false, comment: '等待被取消（用户停止）——这个问题未得到回答。' });
            }, { once: true });
          });
          const result = await Promise.race([
            this.userApprovalRequester({
              agentId: this.id,
              agentName: this.config.name,
              title,
              description,
              options: normalizeOptions(rawOptions),
              questions,
              allowFreeform,
              priority,
              relatedTaskId,
              signal: waitAbort.signal,
              sessionAnchor: {
                dbSessionId: this.getDbSessionId() ?? undefined,
                memorySessionId: this.currentSessionId ?? undefined,
              },
            }),
            abortAnswer,
          ]);

          log.info('User input response received', { agentId: this.id, title, approved: result.approved, selectedOption: result.selectedOption, answerCount: result.answers?.length ?? 0 });
          const resp: Record<string, unknown> = {
            status: 'ok',
            approved: result.approved,
            // 不要编造 selected_option。以前没有选中项时也会填 'approve'，于是模型
            // 分不清「我的选项被选了」和「人被别的路径批准了」——2026-10-28：它把
            // 'approve' 读成了同意，而它要的数字一个都没拿到。
            ...(result.selectedOption ? { selected_option: result.selectedOption } : {}),
            comment: result.comment ?? '',
          };
          if (result.answers && result.answers.length > 0) resp.answers = result.answers;
          return JSON.stringify(resp);
        } finally {
          this.attentionController.endHumanWait(waitWorkerId);
        }
      } catch (err) {
        return JSON.stringify({ status: 'error', message: `Failed to get user input: ${String(err)}` });
      }
    }

    // Enforce agent profile tool restrictions
    const profile = this.config.profile;
    if (profile) {
      if (profile.toolWhitelist && !profile.toolWhitelist.includes(toolCall.name)) {
        return JSON.stringify({
          status: 'denied',
          error: `Tool '${toolCall.name}' is not in this agent's allowed tool list`,
        });
      }
      if (profile.toolBlacklist?.includes(toolCall.name)) {
        return JSON.stringify({
          status: 'denied',
          error: `Tool '${toolCall.name}' is blocked by agent profile`,
        });
      }
    }

    // Check if this tool requires human approval
    const needsApproval = this.config.profile?.requireApprovalFor?.some(
      pattern => toolCall.name === pattern || toolCall.name.startsWith(pattern.replace('*', ''))
    );
    if (needsApproval) {
      if (this.approvalCallback) {
        log.info(`Tool ${toolCall.name} requires approval, requesting...`, { agentId: this.id });
        // Same human-wait contract as request_user_input: per-worker, no deadline,
        // Stop aborts it (see the comment there).
        const waitWorkerId = this.attentionController.getCurrentWorkerId();
        const waitAbort = new AbortController();
        this.attentionController.beginHumanWait(waitWorkerId, () => waitAbort.abort());
        let result: { approved: boolean; comment?: string };
        try {
          result = await Promise.race([
            this.approvalCallback({
              agentId: this.id,
              agentName: this.config.name,
              toolName: toolCall.name,
              toolArgs: toolCall.arguments,
              reason: `Agent wants to execute '${toolCall.name}'`,
              taskId: this.getCurrentTaskId(),
              // Prefer the explicit session of THIS call: a gateway callback carries
              // the token's sessionId (which may be an external session with no
              // captured turn workspace), so attributing the approval to
              // `currentSessionId` alone would route it to a stale session.
              sessionId: sessionId ?? this.currentSessionId,
              chatSessionId: this.getDbSessionId() ?? undefined,
              signal: waitAbort.signal,
            }),
            new Promise<{ approved: boolean; comment?: string }>((resolve) => {
              waitAbort.signal.addEventListener('abort', () => {
                resolve({ approved: false, comment: '等待用户批复被取消（用户停止）' });
              }, { once: true });
            }),
          ]);
        } finally {
          this.attentionController.endHumanWait(waitWorkerId);
        }
        if (!result.approved) {
          const reason = result.comment ? `: ${result.comment}` : '';
          log.info(`Tool ${toolCall.name} execution denied by human`, { agentId: this.id });
          return JSON.stringify({
            status: 'denied',
            error: `Execution of '${toolCall.name}' was denied by human reviewer${reason}`,
          });
        }
        log.info(`Tool ${toolCall.name} approved by human`, { agentId: this.id });
      } else {
        log.warn(`Tool ${toolCall.name} requires approval but no approval callback set`, {
          agentId: this.id,
        });
      }
    }

    const effectiveTools = taskAsyncContext.getStore()?.tools ?? this.tools;
    const handler = effectiveTools.get(toolCall.name);
    if (!handler) {
      this.recordToolUsage(toolCall.name, false);
      this.handleFailure(`Unknown tool: ${toolCall.name}`);
      return JSON.stringify({ error: `Unknown tool: ${toolCall.name}` });
    }

    // Track recently used tools so they stay active for the rest of THIS
    // session. Monotonic (no eviction): the FIFO(10) that used to live here
    // shifted tools out as new ones arrived, so the emitted schema changed on
    // nearly every turn and busted the prefix cache (tools serialise ahead of
    // the messages). The set now freezes at the cap instead of evicting.
    {
      const sticky = this.stickyTools();
      if (
        !sticky.recent.includes(toolCall.name) &&
        !sticky.activated.has(toolCall.name) &&
        sticky.recent.length < Agent.STICKY_RECENT_TOOLS_MAX
      ) {
        sticky.recent.push(toolCall.name);
      }
    }

    // Run before-hooks (outside retry loop — hooks decide once)
    const idempotencyKey = generateIdempotencyKey(toolCall.name, toolCall.arguments);
    const hookCtx = {
      agentId: this.id,
      toolName: toolCall.name,
      arguments: toolCall.arguments,
      attempt: 0,
      idempotencyKey,
    };
    const beforeResult = await this.toolHooks.runBefore(hookCtx);
    if (!beforeResult.proceed) {
      // Check for idempotency cache hit
      if (beforeResult.reason?.startsWith('__idempotent__:')) {
        return beforeResult.reason.slice('__idempotent__:'.length);
      }
      return JSON.stringify({
        status: 'denied',
        error: beforeResult.reason ?? 'Blocked by tool hook',
      });
    }
    // Normalize key casing so tools that read snake_case params still work when
    // the model emits camelCase (and vice versa) — otherwise a casing mismatch
    // yields a misleading "required" error and the model retries the same call.
    const baseArgs = addArgCasingAliases(beforeResult.modifiedArgs ?? toolCall.arguments);
    // Shell context uses the SAME identity formula as the lock derivation
    // (sessionId ?? currentSessionId) — one formula, or the lock would guard a
    // different shell process than the one actually executing the command.
    const shellContextId = sessionId ?? this.currentSessionId;
    const effectiveArgs = {
      ...baseArgs,
      ...(sessionId ? { _browserSessionId: sessionId, _terminalSessionId: sessionId } : {}),
      ...(shellContextId ? { _shellContextId: shellContextId } : {}),
    };

    let lastError: unknown;
    for (let attempt = 0; attempt <= Agent.TOOL_RETRY_MAX; attempt++) {
      try {
        if (attempt > 0) {
          const delay = Agent.TOOL_RETRY_BASE_MS * Math.pow(2, attempt - 1);
          log.info(`Retrying tool ${toolCall.name} (attempt ${attempt + 1})`, { delay });
          await new Promise(r => setTimeout(r, delay));
        }
        log.debug(`Executing tool: ${toolCall.name}`, { args: effectiveArgs, attempt });
        const span = startSpan('agent.tool', { tool: toolCall.name, attempt });
        try {
          const rawResult = await handler.execute(effectiveArgs, onOutput);
          // 单点 normalize（I3）：handler 可返回 `{ content, images }`；下游所有
          // 消费 string 的代码（offloadLargeResult / loopDetector / audit / activity）
          // 原样拿到文本，图片只进 pendingImageAttachments 队列。
          const { content: result, images } = normalizeToolResult(rawResult);
          if (images?.length) {
            this.enqueueImageAttachments(sessionId ?? this.currentSessionId, images, toolCall.name);
          }
          this.registerAsyncCallbacksFromToolResult(toolCall.name, effectiveArgs, result, sessionId);
          this.recordToolUsage(toolCall.name, true);
          this.consecutiveFailures = 0;
          const toolDurationMs = Date.now() - span.startTime;
          span.end({ success: true });
          const finalResult = await this.toolHooks.runAfter({
            ...hookCtx,
            attempt,
            result,
            durationMs: toolDurationMs,
            success: true,
          });
          return finalResult;
        } catch (error) {
          span.setError(error instanceof Error ? error : String(error));
          span.end({ success: false });
          throw error;
        }
      } catch (error) {
        lastError = error;
        log.error(`Tool execution failed: ${toolCall.name} (attempt ${attempt + 1})`, {
          error: String(error),
        });
      }
    }

    this.recordToolUsage(toolCall.name, false);
    this.handleFailure(
      `Tool ${toolCall.name} failed after ${Agent.TOOL_RETRY_MAX + 1} attempts: ${String(lastError)}`
    );
    return JSON.stringify({ error: String(lastError) });
  }

  private handleFailure(reason: string): void {
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= Agent.MAX_CONSECUTIVE_FAILURES) {
      log.warn('Consecutive failure threshold reached, escalating to human', {
        agentId: this.id,
        failures: this.consecutiveFailures,
      });
      const escalationReason = `Agent ${this.config.name} needs help: ${reason} (${this.consecutiveFailures} consecutive failures)`;
      this.escalationCallback?.(this.id, escalationReason);

      // Write escalation message into in-memory session so agent is aware
      const formattedMsg = `**I need help**\n\n${escalationReason}`;
      if (this.currentSessionId) {
        this.memory.appendMessage(this.currentSessionId, {
          role: 'assistant',
          content: formattedMsg,
        });
      }
      this.recentActivityRing.push(`[escalation] ${escalationReason}`);
      if (this.recentActivityRing.length > Agent.ACTIVITY_RING_SIZE) {
        this.recentActivityRing.shift();
      }

      // Emit event — start.ts handler does DB persist + WS broadcast + notification + audit
      this.eventBus.emit('agent:escalation', {
        agentId: this.id,
        sessionId: this.currentSessionId,
        reason: escalationReason,
      });

      this.consecutiveFailures = 0;
    }
  }

  /**
   * Resolve `promise` unless the user hits Stop first. Rejects with
   * "cancelled by user" so tool loops can unwind promptly (the underlying
   * tool may still finish in the background).
   */
  private raceAgainstUserStop<T>(
    promise: Promise<T>,
    cancelToken?: { userStopped?: boolean },
  ): Promise<T> {
    if (!cancelToken) return promise;
    if (cancelToken.userStopped) return Promise.reject(new Error('cancelled by user'));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setInterval(() => {
        if (!settled && cancelToken.userStopped) {
          settled = true;
          clearInterval(timer);
          reject(new Error('cancelled by user'));
        }
      }, 100);
      promise.then(
        (value) => {
          if (!settled) {
            settled = true;
            clearInterval(timer);
            resolve(value);
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearInterval(timer);
            reject(err);
          }
        },
      );
    });
  }

  /**
   * Context-overflow recovery (ported from DSH's agent/request-error flow):
   * a confirmed window overflow triggers one maximal compaction + one retry.
   * Only that confirmed error enters this path; network/auth failures pass
   * through untouched. Retrying calls the router directly so it can happen at
   * most once (no recursive recovery).
   */
  private async recoverFromContextOverflow(sessionId: string): Promise<Awaited<ReturnType<ContextEngine['reprepareLastRequest']>> | null> {
    const before = this.memory.getRecentMessages(sessionId, Number.MAX_SAFE_INTEGER);
    if (before.length === 0) return null;
    // DSH overflow policy: selectCompactableRange(..., 0) — keep only the
    // minimal tool-pairing-balanced tail (never the current prompt's trailing
    // tool group is split off). If there is no balanced head, nothing is safe.
    const rawCut = Math.max(0, before.length - 1);
    const cut = selectBalancedCutoff(before, rawCut);
    if (cut <= 0) return null;
    const keepLast = Math.max(1, before.length - cut);
    const res = this.memory.compactSession(sessionId, keepLast);
    if (!res.found || res.flushedCount === 0) return null;
    this.contextEngine.clearReportedInputTokens(sessionId);
    log.warn('Context overflow — compacted session and retrying once', {
      agentId: this.id,
      sessionId,
      flushedCount: res.flushedCount,
      remaining: res.remaining,
      summarySource: res.summarySource ?? 'heuristic',
    });
    return this.contextEngine.reprepareLastRequest(sessionId, this.memory);
  }

  /** Agent-side LLM chat with one overflow compaction+retry. */
  private async llmChat(
    request: LLMRequest,
    providerName?: string,
    options?: { sessionId?: string },
  ): Promise<LLMResponse> {
    // If withLlmRetry re-invokes a closure whose messages array was already
    // rebuilt after an overflow, reuse that rebuilt prompt: retrying the old
    // oversized array would compact a second time (or overflow again).
    const sourceMessages = request.messages;
    const alreadyRebuilt = this.overflowRebuiltByMessages.get(sourceMessages);
    const firstRequest = alreadyRebuilt ? { ...request, messages: alreadyRebuilt } : request;
    try {
      return await this.llmRouter.chat(firstRequest, providerName, options);
    } catch (error) {
      // The pack's own session is authoritative; `currentSessionId` can lag
      // behind an explicit sessionId in ensureTurnCompleted/composeAnswer.
      const sessionId = request.metadata?.sessionId ?? options?.sessionId;
      if (!sessionId || alreadyRebuilt || !isContextOverflowError(error)) throw error;
      const rebuilt = await this.recoverFromContextOverflow(sessionId);
      if (!rebuilt) throw error;
      this.overflowRebuiltByMessages.set(sourceMessages, rebuilt.messages);
      return this.llmRouter.chat({
        ...firstRequest,
        messages: rebuilt.messages,
        systemCacheSegments: rebuilt.systemCacheSegments ?? request.systemCacheSegments,
      }, providerName, options);
    }
  }

  /** Stream counterpart: recovery itself emits nothing; the retry re-streams. */
  private async llmChatStream(
    request: LLMRequest,
    onEvent: (event: LLMStreamEvent) => void,
    providerName?: string,
    signal?: AbortSignal,
    options?: { sessionId?: string },
  ): Promise<LLMResponse> {
    // If the provider already emitted deltas, retrying would duplicate text in
    // the UI/persisted reply (outer stream accumulators are not reset). Recovery
    // is only safe before any event has been emitted.
    let emitted = false;
    const trackedOnEvent = (event: LLMStreamEvent): void => {
      emitted = true;
      onEvent(event);
    };
    const sourceMessages = request.messages;
    const alreadyRebuilt = this.overflowRebuiltByMessages.get(sourceMessages);
    const firstRequest = alreadyRebuilt ? { ...request, messages: alreadyRebuilt } : request;
    const callStream = async (req: LLMRequest): Promise<LLMResponse> => {
      try {
        const response = await this.llmRouter.chatStream(req, trackedOnEvent, providerName, signal, options);
        if (emitted && response !== null && typeof response === 'object') {
          this.emittedStreamResponses.add(response);
        }
        return response;
      } catch (error) {
        // A mid-stream error cannot be replayed: the caller's accumulator
        // already received deltas. Mark it so withLlmRetry / runWithLlmRetry
        // rethrows instead of duplicating text.
        if (emitted && error !== null && typeof error === 'object') {
          this.retryBlockedErrors.add(error);
        }
        throw error;
      }
    };
    try {
      return await callStream(firstRequest);
    } catch (error) {
      const sessionId = request.metadata?.sessionId ?? options?.sessionId;
      if (!sessionId || alreadyRebuilt || !isContextOverflowError(error) || signal?.aborted || emitted) throw error;
      const rebuilt = await this.recoverFromContextOverflow(sessionId);
      if (!rebuilt) throw error;
      this.overflowRebuiltByMessages.set(sourceMessages, rebuilt.messages);
      return callStream({
        ...firstRequest,
        messages: rebuilt.messages,
        systemCacheSegments: rebuilt.systemCacheSegments ?? request.systemCacheSegments,
      });
    }
  }

  /** Original request messages → rebuilt (post-compaction) messages, kept for
   *  outer `withLlmRetry` closure reuse without mutating caller arrays. */
  private overflowRebuiltByMessages = new WeakMap<LLMMessage[], LLMMessage[]>();

  /** Errors thrown after a stream emitted an event can never be replayed safely. */
  private readonly retryBlockedErrors = new WeakSet<object>();
  /** Stream responses that already delivered events; an empty tail must not retry. */
  private readonly emittedStreamResponses = new WeakSet<object>();

  private async withLlmRetry<T>(fn: () => Promise<T>, label: string, signal?: AbortSignal): Promise<T> {
    // DSH-style transient retry: classified provider failures + empty replies,
    // bounded 5 retries, 500ms → 10s exponential backoff with ±10% jitter.
    // Only pre-emission stream failures are replayed; a stream that already
    // emitted events marks its error/response and is never retried (would
    // duplicate text in the transcript).
    return runWithLlmRetry(fn, {
      label,
      signal,
      isEmptyResult: (value) => isEmptyLlmResponse(value)
        && !(value !== null && typeof value === 'object' && this.emittedStreamResponses.has(value)),
      isRetryBlockedError: (error) => error !== null && typeof error === 'object' && this.retryBlockedErrors.has(error),
      onRetry: (info) => {
        log.warn(`${label} transient failure — retrying (${info.retry}/${info.maxRetries})`, {
          agentId: this.id,
          code: info.code,
          delayMs: info.delayMs,
          error: info.error === undefined ? undefined : String(info.error).slice(0, 200),
        });
      },
    });
  }

  /**
   * Check whether today's daily report deliverable already exists.
   * Returns true if a report with today's date tag is found in memory.
   */
  private hasTodayDailyReport(): boolean {
    const todayTag = `daily-report:${new Date().toISOString().slice(0, 10)}`;
    try {
      const results = this.memory.readMemory({ text: todayTag, limit: 5 });
      return results.length > 0;
    } catch { return false; }
  }

  /** True when a human chat is focused or waiting — heartbeat should not steal the LLM. */
  private shouldDeferHeartbeatForHumanChat(): boolean {
    const focus = this.attentionController.getCurrentFocus();
    if (focus?.sourceType === 'human_chat') return true;
    try {
      return this.mailbox.getQueuedItems().some(
        i => i.sourceType === 'human_chat' && (i.status === 'queued' || i.status === 'processing'),
      );
    } catch {
      return false;
    }
  }

  /**
   * 重构 2：心跳 skip 的唯一出口 —— 纯时间戳存活上报（不触发 LLM）。
   *
   * 所有 skip 分支（human-chat defer / idle / deep-sleep）都必须走这里：统一负责
   * 活动记录 + lastHeartbeat 落库（notifyStateChange → Fix B 链路写入 DB）+ 指标，
   * 以及可选的 deep-sleep 间隔延长。保证「skip 路径永不调用 LLM」成为结构性事实，
   * 且任何 skip 都刷新存活时间戳（列存在有人写）。
   */
  private recordHeartbeatSkip(label: string, note: string, opts?: { deepSleep?: boolean }): void {
    const skipActivityId = this.startActivity('heartbeat', label, {});
    this.emitActivityLog(skipActivityId, 'text', note);
    this.endActivity(skipActivityId, { success: true });
    this.state.lastHeartbeat = new Date().toISOString();
    this.metricsCollector.recordHeartbeat(true, true);
    this.notifyStateChange(); // 心跳也是存活证明：落库 last_heartbeat，供所有观察者读取
    if (opts?.deepSleep) {
      try {
        const cur = (this as unknown as { heartbeatIntervalMs?: number }).heartbeatIntervalMs ?? 6 * 3600_000;
        this.config.heartbeatIntervalMs = nextDeepSleepIntervalMs(cur);
      } catch { /* optional */ }
    }
  }

  /**
   * C8-C: run one clock-driven patrol outside the mailbox.
   *
   * Time-driven and signal-driven work used to share one queue; a tick then had to be
   * enqueued, triaged and completed to become a patrol. Here the beat goes straight to
   * the patrol, so:
   *   · no `mailbox_items` row (no retention, no age-out, no 70% noise),
   *   · failures are contained here and reported by `AgentClock`,
   *   · at most one patrol in flight (the replacement for heartbeat folding).
   */
  private runHeartbeatPatrol(triggeredAt: string): void {
    if (this.heartbeatInFlight) {
      log.info('Heartbeat tick skipped — previous patrol still in flight', {
        agentId: this.id,
        triggeredAt,
      });
      return;
    }
    this.heartbeatInFlight = true;
    void this.handleHeartbeat({ agentId: this.id, triggeredAt })
      .catch(err => {
        log.warn('Clock-driven heartbeat patrol failed', { agentId: this.id, error: String(err) });
      })
      .finally(() => {
        this.heartbeatInFlight = false;
      });
  }

  /**
   * C10-C: derive the trust-ceiling INPUT for the autonomy predicate — not a
   * second permissibility measure. Two kinds of unverified queued origin feed
   * it: agent senders (a2a envelopes default fromVerified=false platform-wide;
   * the same-org/cross-org + policy decision belongs to the port) and external
   * senders (no agent row, no org — untrusted by construction).
   *
   * A (Owner 2026-11-25): external events now OWE a turn — the platform decides
   * that, not the sender. So the sender's authority is enforced HERE, on
   * self-initiation, instead of being erased from the intent at ingest. Erasing
   * the turn was the wrong lever: it silenced the event instead of capping the
   * sender. IM human chat still never feeds it (conversational input, not
   * cross-org traffic); platform origins are our own writes.
   */
  private selfInitiationCeiling(): AgentAutonomy | undefined {
    const port = this.trustBoundaryPort;
    if (!port) return undefined;
    const senders = new Set<string>();
    let unverifiedExternal = false;
    for (const item of this.mailbox.getQueuedItems()) {
      const env = item.envelope;
      if (!env || env.fromVerified !== false) continue;
      // Only input that actually OWES a turn may cap self-initiation. Otherwise the
      // ceiling deadlocks: a record-class item (invokesLLM=false) never triggers a
      // turn, so it sits queued forever, capping the very patrol that would have
      // drained it. Measured 2026-11-25 on the live instance: 27 queued external
      // signals persisted with intent='deliver' under the pre-A build — capping on
      // them would have frozen that agent's patrol permanently.
      //
      // This reuses the SINGLE routing decision (routeMailboxItem), not a second
      // measure of "is this demanding". It also matches the ceiling's purpose: stop
      // unverified input from DRIVING autonomous turns. Input that drives no turn
      // needs no cap.
      if (!routeMailboxItem(item).invokesLLM) continue;
      if (env.from.kind === 'agent') senders.add(env.from.agentId);
      else if (env.from.kind === 'external') unverifiedExternal = true;
    }
    if (senders.size === 0 && !unverifiedExternal) return undefined;
    return port.selfInitiationCeiling([...senders], unverifiedExternal);
  }

  /**
   * The agent's HEARTBEAT.md checklist — the ONE reader.
   *
   * Two heartbeat-shaped turns need it: the patrol (`handleHeartbeat`) and the `rest`
   * deadline wake (`wakeForTriggerExpiry`). Reading the file in the second turn is the
   * point: an agent that is woken "for a heartbeat" but never sees its checklist only
   * does check_mailbox → rest again (measured 2026-01-01: 352 loop messages, 0 lines of
   * the checklist). Fallback text is the same default the patrol used when HEARTBEAT.md
   * is empty/absent.
   */
  private heartbeatChecklistText(): string {
    const own = this.role.heartbeatChecklist?.trim();
    return own && own.length > 0 ? own : '- Check assigned tasks with `task_list`';
  }

  private async handleHeartbeat(ctx: {
    agentId: string;
    triggeredAt: string;
  }): Promise<string | void> {
    // C10-C: the ONE consumer of the autonomy axis (rebuilt after #464 deleted
    // the #462 check). All three patrol paths — clock tick, api trigger, mailbox
    // heartbeat item — converge here, so one check covers every self-initiation.
    // Must go through recordHeartbeatSkip, not a bare return: an observe agent
    // still reports liveness, or it looks dead in the UI.
    if (!maySelfInitiate(this.config.autonomy, this.selfInitiationCeiling())) {
      this.recordHeartbeatSkip('Heartbeat', 'autonomy=observe — self-initiated patrol disabled');
      return;
    }
    log.info('Processing heartbeat check-in');

    if (this.shouldDeferHeartbeatForHumanChat()) {
      log.info('Heartbeat: skipping LLM (human chat focused/queued)', { agentId: this.id });
      this.recordHeartbeatSkip(
        'Heartbeat check-in (deferred for human chat)',
        'Human chat is active or queued — skipping heartbeat LLM. Will patrol on the next trigger when chat is idle.',
      );
      return;
    }

    // Deep sleep / idle skip — AGENT-RUNTIME deep sleep Spec.
    const queuedAll = this.mailbox.getQueuedItems();
    const queuedNonHeartbeat = queuedAll.filter(
      i => i.sourceType !== 'heartbeat' && i.status === 'queued'
    );
    const humanOrTaskMail = queuedAll.some(
      i => i.status === 'queued' && (
        i.sourceType === 'human_chat'
        || i.sourceType === 'task_status_update'
        || i.sourceType === 'task_comment'
      ),
    );
    // 重构 2：巡检状态指纹 —— 队列内容（sourceType+id，含 stuck 邮件与队列空）+ 活跃任务集合。
    // 仅当状态**实际变化**才巡检（新邮件/新任务出现 → 指纹变 → 巡检一次）；
    // 无变化（含同一邮件一直卡在队列）→ skip LLM 只写时间戳，不空转 LLM。
    const fingerprint = heartbeatStateFingerprint(queuedNonHeartbeat, this.activeTasks);
    const unchanged = fingerprint === this.lastHeartbeatFingerprint;
    if (unchanged) this.consecutiveIdleHeartbeats++;
    else this.consecutiveIdleHeartbeats = resetIdleOnWake();
    this.lastHeartbeatFingerprint = fingerprint;

    // 重构 2：深睡判定使用实时状态，不再硬编码 false —— 有活跃任务/待审邮件绝不深睡
    // （否则长任务期间间隔被翻倍，存活证明变稀）。
    const deepSleep = shouldEnterDeepSleep({
      consecutiveIdleHeartbeats: this.consecutiveIdleHeartbeats,
      hasActiveTasks: this.activeTasks.size > 0,
      hasPendingReviews: queuedAll.some(
        i => i.status === 'queued' && i.sourceType === 'review_request',
      ),
      hasHumanOrTaskMailbox: humanOrTaskMail || queuedNonHeartbeat.length > 0,
    });

    // Skip LLM while unchanged (including deep sleep). No forced patrol when org is quiet —
    // wake on human_chat / task / review mailbox items (fingerprint change).
    if (unchanged) {
      log.info('Heartbeat: skipping LLM (idle/deep-sleep)', {
        consecutiveIdle: this.consecutiveIdleHeartbeats,
        deepSleep,
      });
      this.recordHeartbeatSkip(
        'Heartbeat check-in (idle skip)',
        deepSleep
          ? `Deep sleep (idle ${this.consecutiveIdleHeartbeats}). No LLM call; interval may extend.`
          : `No changes detected (idle ${this.consecutiveIdleHeartbeats}). Skipping LLM.`,
        { deepSleep },
      );
      return;
    }
    this.consecutiveIdleHeartbeats = 0;

    const activityId = this.startActivity('heartbeat', 'Heartbeat check-in', {});

    let lastHeartbeatSummary = '';
    try {
      // 标签检索仍只对遗留池有意义（claims 行没有 metadata.tags）；写入侧切 claims
      // 是 T15/T16 的卡，本卡不改写路径 —— 未命中就是未命中，不伪造。
      const results = this.memory.readMemory({ text: 'heartbeat:summary', limit: 5 });
      if (results.length > 0) {
        const latest = results[results.length - 1];
        if (latest) {
          lastHeartbeatSummary = `\n## Last Heartbeat (${latest.timestamp ?? 'unknown'})\n${latest.content}\n`;
        }
      }
    } catch (err) { log.debug('Heartbeat memory search failed', { error: String(err) }); }

    const checklist = this.heartbeatChecklistText();

    const now = new Date();
    const currentHour = now.getHours();
    const todayDate = now.toISOString().slice(0, 10);

    // --- Failed task recovery section (all agents) — reflex tools only ---
    const failedTaskRecoverySection = [
      '',
      '## Failed Task Recovery',
      'Use `task_list` / `task_get` to spot YOUR `failed` tasks. In heartbeat you cannot mutate status — `notify_user` if a human must unblock, or `schedule_wakeup` to follow up in a work session.',
    ].join('\n');

    // --- Requirement monitoring section (all agents) — reflex tools only ---
    const requirementMonitoringSection = [
      '',
      '## Requirement Monitoring',
      'If your checklist mentions pending requirements, note them and `notify_user` for long-pending approvals. Do not create tasks or propose requirements in heartbeat — defer to chat/task modes.',
    ].join('\n');

    // --- Manager daily report logic ---
    const isManager = this.config.agentRole === 'manager';
    let dailyReportSection = '';
    if (isManager && currentHour >= 20 && !this.hasTodayDailyReport()) {
      const todayLog = this.memory.getDailyLog(todayDate);
      dailyReportSection = [
        '',
        '## Daily Report Required',
        `It is now past 20:00 and no daily report exists for ${todayDate}. You MUST produce one now.`,
        '',
        `**CRITICAL — date boundary**: This report covers **only ${todayDate}**.`,
        'Do NOT include tasks completed or work done before today.',
        'When checking task_list, use the `updatedAt` field to determine if activity happened today.',
        'Base your report primarily on the activity log below and current task statuses.',
        '',
        todayLog
          ? `**Today's activity log (${todayDate})**:\n\`\`\`\n${todayLog.slice(0, HEARTBEAT_DAILY_LOG_CHARS)}\n\`\`\``
          : `**Today's activity log**: No activity recorded for ${todayDate}.`,
        '',
        '**Report delivery (reflex)**: Prefer `notify_user` with a concise daily summary body.',
        'If you need `deliverable_create`, call `markus tool call deliverable_create --args-file -` then create:',
        `- **title**: "Daily Report — ${todayDate}"`,
        '- Keep it under 500 words. Use `team_status` for your team only. No filler.',
        '- If no meaningful activity happened today, say so honestly.',
        '- The system will automatically mark the report as created after this heartbeat.',
        '',
      ].join('\n');
    }

    // Learning Loop is system-triggered (learning-loop.md) — no long self-evolution essay in reflex.
    const selfEvolutionSection = [
      '',
      '## Learning note',
      'Do not distill skills here. Post-task distillation and Dream librarian handle evolution.',
      'If you notice a one-line insight, `memory_save` it; otherwise skip.',
    ].join('\n');

    // Drain any background process completion notifications
    const bgCompletions = drainCompletedNotifications();
    let bgCompletionSection = '';
    if (bgCompletions.length > 0) {
      const lines = bgCompletions.map(n => {
        const status = n.exitCode === 0 ? 'OK' : `FAILED (exit ${n.exitCode})`;
        return `- [${status}] \`${n.command}\` (${Math.round(n.durationMs / 1000)}s)${n.exitCode !== 0 && n.stderrTail ? `\n  stderr: ${n.stderrTail.slice(0, 200)}` : ''}`;
      });
      bgCompletionSection = [
        '',
        '## Background Processes Completed',
        `${bgCompletions.length} background process(es) finished since last check:`,
        ...lines,
        'Review any failures and take action if needed.',
      ].join('\n');
    }

    // Check for timed-out pending callbacks
    const timedOut = pendingCallbackRegistry.getTimedOut();
    let timedOutSection = '';
    if (timedOut.length > 0) {
      const lines = timedOut.map(cb => {
        pendingCallbackRegistry.expireTimedOut(cb.id);
        const elapsed = Math.round((Date.now() - cb.registeredAt) / 1000);
        const label = cb.command ?? cb.note ?? cb.type;
        return `- [TIMED OUT] \`${label}\` (${cb.type}, ${elapsed}s elapsed, session: ${cb.originSessionId})`;
      });
      timedOutSection = [
        '',
        '## Timed-Out Async Operations',
        `${timedOut.length} async operation(s) (background exec / awaited delegation) exceeded their timeout:`,
        ...lines,
        'Investigate and take corrective action if needed — the awaited reply may never arrive.',
      ].join('\n');
    }

    let activeGoalsSection = '';
    if (this.goalFetcher) {
      try {
        const goals = this.goalFetcher();
        if (goals.length > 0) {
          const lines = goals.map(g => {
            const gc = g.goalConfig;
            return `- **${g.title}** (${g.id}) — status: ${g.status}, iteration: ${gc?.currentIteration ?? 0}/${gc?.maxIterations ?? '?'}\n  Criteria: ${gc?.completionCriteria ?? 'none'}`;
          });
          activeGoalsSection = [
            '',
            '## Active Goals',
            `You have ${goals.length} active goal(s). Assess progress and take action:`,
            ...lines,
            '',
            'For each goal: check linked tasks via `task_list`/`task_get`. If stuck or criteria met, `notify_user` — do not create tasks or mutate requirements in heartbeat.',
          ].join('\n');
        }
      } catch { /* ignore */ }
    }

    const prompt = [
      '[HEARTBEAT CHECK-IN]',
      '',
      '## Your Checklist',
      checklist,
      lastHeartbeatSummary,
      bgCompletionSection,
      timedOutSection,
      activeGoalsSection,
      failedTaskRecoverySection,
      requirementMonitoringSection,
      dailyReportSection,
      selfEvolutionSection,
      '',
      '## Patrol Reminder',
      'You have the same toolset as a normal session — use it with the same judgement, scoped to patrol.',
      '- **Scope**: follow YOUR HEARTBEAT.md checklist. Triage with `task_list`/`task_get`; leave one-line insights via `memory_save`; escalate decisions to humans via `notify_user`/`request_user_input`; use `schedule_wakeup` for precise follow-ups.',
      '- **Don\u2019t drift into deep work in a routine heartbeat**: writing code / refactoring / editing files is allowed only for small, low-risk fixes the patrol genuinely requires; otherwise wake a proper chat/task session instead of doing heavy work here.',
      '- **Cadence**: if the patrol interval itself is wrong, ASK THE HUMAN FIRST (e.g. `request_user_input` / `notify_user`), and only with their consent call `set_heartbeat_interval`.',
      '',
      '## Finishing Up',
      '- Compare against your last heartbeat summary above. Skip unchanged items.',
      '- If the Daily Report Required section is present above, you MUST produce the report.',
      '- Call `memory_save` with key `heartbeat:summary` — one line per finding.',
      '- If nothing needs attention and no daily report is due, respond with exactly: HEARTBEAT_OK',
    ].join('\n');

    // 工具集：与普通 session 同级（scenario 'heartbeat' → converse 包）。
    // 不再传入 reflex 白名单锁死能力 —— 约束由 HEARTBEAT.md（巡检范围/红线）
    // 与心跳间隔（成本）承担。工具迭代上限仍保留，作为单次巡检的成本护栏。
    const HEARTBEAT_MAX_RETRIES = 3;
    const HEARTBEAT_RETRY_BASE_MS = 3000;
    let lastError: unknown;

    for (let attempt = 0; attempt <= HEARTBEAT_MAX_RETRIES; attempt++) {
      try {
        const reply = await this.handleMessage(prompt, undefined, undefined, {
          sessionId: heartbeatSessionId(this.id),
          scenario: 'heartbeat',
          maxToolIterations: Agent.HEARTBEAT_MAX_TOOL_ITERATIONS,
        });

        if (reply === '[preempted]' || reply === '[cancelled]') {
          this.emitActivityLog(activityId, 'text',
            reply === '[cancelled]' ? 'Heartbeat cancelled by user.' : 'Heartbeat paused for higher-priority work.');
          this.endActivity(activityId, { success: false });
          this.metricsCollector.recordHeartbeat(false);
          return reply;
        }

        this.state.lastHeartbeat = new Date().toISOString();
        this.metricsCollector.recordHeartbeat(true);
        this.notifyStateChange(); // 心跳完成=存活证明：落库 last_heartbeat

        if (dailyReportSection) {
          this.memory.addEntry({
            id: `daily_report_${todayDate}`,
            timestamp: new Date().toISOString(),
            type: 'note',
            content: `daily-report:${todayDate} created`,
            metadata: { tags: ['daily-report'] },
          });
        }

        const cleanReply = reply ? stripCompletionMarker(reply) : '';
        const isOk = cleanReply.trim() === 'HEARTBEAT_OK';
        if (isOk) {
          this.emitActivityLog(activityId, 'text', 'Patrol complete — all clear.');
        } else if (cleanReply && cleanReply.length > 20) {
          this.emitActivityLog(activityId, 'text', cleanReply);
          this.memory.writeDailyLog(this.id, `[Heartbeat] ${cleanReply}`);
        }
        this.endActivity(activityId);
        return reply;
      } catch (error) {
        lastError = error;
        if (attempt < HEARTBEAT_MAX_RETRIES) {
          const delay = HEARTBEAT_RETRY_BASE_MS * Math.pow(2, attempt);
          log.warn(`Heartbeat attempt ${attempt + 1}/${HEARTBEAT_MAX_RETRIES + 1} failed, retrying in ${delay}ms`, {
            agentId: this.id,
            error: String(error).slice(0, 200),
          });
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    this.emitActivityLog(activityId, 'error', String(lastError));
    this.endActivity(activityId);
    this.metricsCollector.recordHeartbeat(false);
    log.error('Heartbeat failed after all retries', {
      agentId: this.id,
      attempts: HEARTBEAT_MAX_RETRIES + 1,
      error: String(lastError),
    });
  }

  /**
   * Memory flush: before compaction, prompt the agent to persist important information.
   * Inspired by OpenClaw's pre-compaction memory flush pattern.
   */
  /** A2: record the context usage of a just-packed turn so the next turn's preflight can react. */
  /**
   * A2: turn-level memory-flush preflight. Runs before a turn packs context: if the
   * previous turn's usage crossed the threshold and this session has not flushed yet,
   * flush once. Deduplicated per session; skips `sys_` sessions to avoid reentry.
   */
  private async maybeMemoryFlushPreflight(sessionId: string | undefined): Promise<void> {
    if (!shouldMemoryFlushPreflight({
      sessionId,
      // Measured, not estimated — see ContextEngine.getMeasuredUsagePercent.
      lastUsagePercent: this.contextEngine.getMeasuredUsagePercent(sessionId),
      alreadyFlushed: sessionId ? this.flushedSessions.has(sessionId) : false,
    })) {
      return;
    }
    this.flushedSessions.add(sessionId!);
    await this.memoryFlush(sessionId!);
  }

  private async memoryFlush(sessionId: string): Promise<void> {
    const session = this.memory.getSession(sessionId);
    if (!session || session.messages.length < 20) return;

    const recentMessages = session.messages.slice(-20);
    const hasSubstantiveContent = recentMessages.some(
      m => m.role === 'assistant' && (typeof m.content === 'string' ? m.content.length : 0) > 100
    );
    if (!hasSubstantiveContent) return;

    try {
      const flushPrompt = [
        '[MEMORY FLUSH — System Request]',
        '',
        'The conversation context is approaching its limit and will be compacted soon.',
        'Review the recent conversation and save any important information that should be remembered long-term.',
        '',
        'Use `memory_save` once per observation to the observation store (observations.json):',
        '- Key decisions or conclusions reached',
        '- Important facts learned about the project or user preferences',
        '- Task outcomes or status changes',
        '- Technical details that would be costly to rediscover',
        '',
        'Call shape: `{ content, type?, tags? }` — never an array. Verify `{ status:"saved", store:"observations.json" }`.',
        'Also use `notebook_upsert` for current working state.',
        '',
        'Only save genuinely important information. Skip routine exchanges.',
        'If nothing important needs saving, just respond with "No important information to save."',
      ].join('\n');

      await this.handleMessage(flushPrompt, undefined, undefined, {
        sessionId: `sys_${this.id}_${Date.now()}`,
        scenario: 'heartbeat',
      });
      log.info('Memory flush completed before compaction', { agentId: this.id, sessionId });
    } catch (error) {
      log.warn('Memory flush failed, proceeding with compaction anyway', { error: String(error) });
    }
  }

  /**
   * DR3 — CONCURRENCY fact, not a history fact: the window key of the dream currently
   * executing in THIS process ('' when idle).
   *
   * It replaces `lastDreamDate`, the volatile shadow of the durable record that was armed
   * BEFORE the run (so a throwing dream was "already done" for the rest of the process)
   * and answered "which window ran" from a second source. The durable `dream` record is
   * now the only history answer and it is written after success; this field only prevents
   * a slow run and the next tick from overlapping (the clock does not await its sources).
   */
  private dreamInFlightKey = '';
  private lastHeartbeatFingerprint = '';
  private consecutiveIdleHeartbeats = 0;

  /**
   * Periodic memory consolidation: memory dream — prune, deduplicate, merge (once per
   * window). Session compaction is handled by MemoryStore.checkAndCompact (safety-net only
   * at very high message counts); per-call packing uses the model window.
   *
   * `ran` = "this tick produced a completed dream"; `persisted` = "and its window key is
   * durably on disk". `ran:false` with `persisted:false` is a deliberate skip or a
   * failure — never a silent success. A completed dream whose record could NOT be
   * persisted is reported as `ran:false` (DR3 invariant 4): "ran but was not remembered"
   * is the 2026-10-15 restart-duplicate bug, and reporting it as `ran:true` would hide it.
   */
  private async consolidateMemory(opts?: { force?: boolean }): Promise<{ ran: boolean; windowKey: string; persisted: boolean }> {
    let windowKey = '';
    let ran = false;
    let persisted = false;
    try {
      const now = new Date();
      // Memory dream: prune, deduplicate, merge.
      // Runs once per day normally, but up to 4x/day when memory is heavily bloated.
      // dream 是**写路径**循环（执整理工具），读的是「移动源」不是检索口。
      const entries = this.memory.observationPool();
      // Trigger on the SAME measure the health banner uses — buffer pressure by CHARS —
      // not the entry COUNT. See shouldRunDreamCycle / docs §11 (H14): counting entries
      // made the dream structurally dead for buffers of a few LARGE entries (≈31 real
      // entries already sit at 99% of the 30 000-char budget, so `>= 50` never fired).
      const health = this.memory.getMemoryHealth();
      // DR3 invariant 3 (键即事实) — the window key is computed HERE, once, and the value
      // produced is what gets persisted and compared. Nothing downstream rebuilds it from
      // a timestamp, so a bloated-buffer key cannot be re-derived with a different
      // entry count than the run actually used.
      windowKey = dreamWindowKey(entries.length, now);
      // The guard reads the TYPED dream record only (`{ at, windowKey }`): a manual
      // `memory_organize` writes `organized`, which is not an input here, so it can no
      // longer cancel the day's dream. `dreamInFlightKey` is the same-process overlap
      // guard, cleared in `finally` — never a record of "ran".
      if (opts?.force || shouldRunDreamCycle({
            observationPercent: health.observationPercent,
            entryCount: entries.length,
            now,
            dream: this.memory.getDreamRecord?.() ?? null,
            dreamInFlightKey: this.dreamInFlightKey,
          })) {
        this.dreamInFlightKey = windowKey;
        try {
          await Agent.acquireDreamSlot();
          try {
            // The dream cycle rewrites knowledge.md directly (read → replace → write in
            // the store's write path). Tool-path writes take the same
            // lock key (`agent-memory:knowledge`) via `WRITE_TOOL_DOMAINS.resource`, and a
            // heartbeat-triggered dream runs outside any tool call — so without this lock a
            // dream and a concurrent `memory_update` could interleave and lose one write.
            await this.resourceLocks.withLock(memoryResourceLock('knowledge'), async () => {
              await this.dreamConsolidateMemory(entries, windowKey);
              // §24 — `pruneMemoryMd()` was REMOVED: it deleted/deduped curated sections and
              // stripped `## daily-report-*` by heuristic string surgery over the agent's own
              // prose (heading equality, body-subset tests). That is R4 — the platform deciding
              // what the agent's knowledge means. The dream is the AGENT's own consolidation,
              // and it already lands through the store's APIs (single writer).
              // state.md TTL pruning removed with the store itself (2026-09-16): TTL now
              // lives in the notebook's per-tier expiry, which runs on every write.
            });
          } finally {
            Agent.releaseDreamSlot();
          }
          // DR3 invariant 2 (成功后武装) — the window is recorded only AFTER the dream
          // returned. A throw above skips this line entirely, so the window stays un-armed
          // and the NEXT tick in this same process retries (it used to be armed before the
          // run, so only a restart retried — the 2026-10-15 asymmetry, mirrored).
          persisted = this.memory.recordDream?.(windowKey) ?? false;
          if (persisted) {
            ran = true;
          } else {
            // DR3 invariant 4 (写入必须可见) — report it, do not swallow it as a warn in the
            // store: an unrecorded dream is indistinguishable from no dream after a restart.
            log.warn('Dream completed but its window key was NOT durably recorded — reporting ran:false so the next tick retries', {
              agentId: this.id, windowKey,
            });
          }
        } finally {
          this.dreamInFlightKey = '';
        }
      }

      log.debug('Memory consolidation completed', { agentId: this.id, ran, persisted, windowKey });
      return { ran, windowKey, persisted };
    } catch (error) {
      log.warn('Memory consolidation failed', { agentId: this.id, windowKey, error: String(error) });
      // A failed dream is reported as "did not run" — never as a silent success, and never
      // as a second decision made elsewhere. Nothing was recorded, so the window is free
      // for the next tick (same process) to retry.
      return { ran: false, windowKey, persisted: false };
    }
  }

  /**
   * "Dream" cycle: hand the observation buffer to the LLM and let it consolidate **with the
   * memory tools themselves** — 白名单见 {@link DREAM_MEMORY_TOOLS}。
   *
   * 为什么是工具，而不是「吐一段 JSON，平台再解析」：旧写法把这个回合的工具全剥夺
   * （`allowedTools: new Set()`），于是结构只能靠**载荷**携带 —— 模型必须回一段
   * 「Respond with ONLY a JSON object」，平台再用 `response.match(/\{[\s\S]*\}/)` + `JSON.parse`
   * 抠回来。那条通道两头都脆：
   *  · 贪婪正则撞上模型在解释文字里夹的一个花括号 → `JSON.parse` 抛错 → 整轮作废，只留一条
   *    warn（一次 dream 静默丢失，而 dream 的窗口键随后照记，等于这次整理没发生）；
   *  · 反过来，模型在散文里写出一段**合法** JSON → 平台照着它删记忆/写 curated 段。删除的
   *    授权来自一次正则命中的巧合，而不是一次经过校验的工具调用（R4：平台不替 Agent 决定
   *    记忆该长什么样，更不该从散文中猜测）。
   *
   * 工具通道本来就在，且覆盖全部三种能力：删观察 `memory_delete`、合并进 curated 段
   * `memory_organize`、写 curated 段 `memory_update` / `memory_update_longterm`。所以这次是
   * 删掉一条载荷通道，不是删能力：模型想改记忆只能调用工具，每次调用都走同一套参数校验与
   * 写入路径，回合结束后留下的是工具审计记录，而不是一条被正则捞出来的对象。
   *
   * 保留的：触发/信号量/window-key 由调用方（`consolidateMemory`）负责；这里只做「一次回合」。
   */
  private async dreamConsolidateMemory(entries: MemoryEntry[], windowKey = ''): Promise<void> {
    const MAX_ENTRIES_FOR_LLM = 500;
    const truncated = entries.length > MAX_ENTRIES_FOR_LLM;
    const batch = truncated ? entries.slice(-MAX_ENTRIES_FOR_LLM) : entries;

    const entryList = batch.map((e, i) => {
      const tags = Array.isArray(e.metadata?.tags) ? ` [tags: ${(e.metadata!.tags as string[]).join(', ')}]` : '';
      return `[${i}] id=${e.id} type=${e.type} date=${e.timestamp?.slice(0, 10) ?? '?'}${tags}\n${e.content.slice(0, 200)}`;
    }).join('\n\n');

    log.info('Dream cycle starting', {
      agentId: this.id,
      windowKey,
      totalEntries: entries.length,
      batchSize: batch.length,
      truncated,
    });

    const existingKnowledge = this.memory.getLongTermMemory();
    const knowledgePreview = existingKnowledge ? existingKnowledge.slice(0, 1500) : '';

    const prompt = [
      '[MEMORY CONSOLIDATION — Dream Cycle]',
      '',
      `You have ${batch.length} observation entries from the observation store (observations.json)${truncated ? ` (showing most recent ${MAX_ENTRIES_FOR_LLM} of ${entries.length} total)` : ''}.`,
      '',
      'Consolidate them **by calling the memory tools you have in this turn** — those calls are the only way your decisions take effect. Your text output is not a plan anyone executes: plain prose, and any JSON you write inside it, changes nothing.',
      '',
      '**What to look for:**',
      '1. **Duplicates**: entries saying essentially the same thing.',
      '2. **Outdated**: entries superseded by newer information.',
      '3. **Merge candidates**: several entries about the same topic that belong in one place.',
      '4. **Recurring patterns**: 3+ observations sharing a common theme (same kind of mistake, same tool approach, same lesson).',
      '',
      '**How to act (each one is a tool call, by entry id):**',
      '- `memory_search` / `memory_list` / `memory_stats` — look before you cut: what is actually in the buffer, what the curated sections already say, and how close the injected payload is to its ceiling.',
      '- `memory_delete` — remove observations you are confident are redundant or outdated: `{ ids: ["...", "..."] }`.',
      '- `memory_organize` — merge a cluster of observations into one curated section in a single call: `{ ids: [...], target_section: "procedures" }` (or `{ query, target_section }`). The merged text lands in the section and the source observations are removed from the observation buffer.',
      '- `memory_update` / `memory_update_longterm` — write or reword the synthesized insight into a curated section yourself; `memory_update` with `mode: "forget"` drops a section that is no longer true.',
      '',
      '**Rules:**',
      '- Be conservative. Only remove entries you are confident are redundant or outdated.',
      '- When merging, preserve all unique information from the originals — a merge that silently drops a unique detail is worse than leaving two entries.',
      '- Promote only when 3+ entries point to the same pattern.',
      '- Section names are YOUR own knowledge.md section names (agent-organized, not fixed).',
      '- Avoid duplicating what the curated knowledge below already says; extend it instead.',
      '- If nothing needs consolidation, call no tool and reply with one short line saying so.',
      '',
      knowledgePreview ? `## Existing Curated Knowledge (for reference — avoid duplicating)\n${knowledgePreview}\n` : '',
      '## Current Memory Entries',
      '',
      entryList,
    ].join('\n');

    try {
      // C8-C: the dream is a direct internal call, NOT a mailbox item.
      //
      // It used to route its own LLM turn through `sendMessage(..., { sourceType:
      // 'memory_consolidation' })`, i.e. the dream was queued as the very item type that
      // was supposed to *trigger* it — one decision with two entry points, and a queue
      // round-trip for work that is already serialised by the dream semaphore and the
      // knowledge resource lock. The trigger is the named clock source; the work runs
      // here. (It also keeps clock mode from gating its own dream.)
      const response = await this.handleMessage(prompt, undefined, undefined, {
        sessionId: `sys_${this.id}_${Date.now()}`,
        scenario: 'memory_consolidation',
        // 白名单而不是空集：整理靠工具调用落地（见本方法头部的说明）。
        allowedTools: new Set(DREAM_MEMORY_TOOLS),
        // 无人值守回合的总量上限（见 DREAM_MAX_TOOL_ITERATIONS）。
        maxToolIterations: DREAM_MAX_TOOL_ITERATIONS,
      });

      // 审计：这一轮**实际**改了什么，由工具的写入结果决定，日志只读事实（不解析文本）。
      log.info('Dream cycle completed', {
        agentId: this.id,
        windowKey,
        entriesBefore: entries.length,
        entriesAfter: this.memory.observationPool().length,
        // 纯文本回复不做任何解析：它不携带结构（这正是本回合改成工具驱动的原因）。
        replyPreview: response.slice(0, 200),
      });
    } catch (error) {
      // DR3 invariant 2 — a FAILED dream must not be remembered as done. Rethrowing lets
      // `consolidateMemory` skip `recordDream(windowKey)`, so the window stays un-armed and the
      // next tick RETRIES. Swallowing here is what recorded a failure as "completed" and burned
      // the window (it used to be one warn and an armed window).
      log.warn('Dream cycle failed — window NOT recorded, next tick will retry', {
        agentId: this.id, windowKey, error: String(error),
      });
      throw error instanceof Error ? error : new Error(String(error));
    }
  }
}
