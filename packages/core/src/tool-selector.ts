import { createLogger, type LLMTool } from '@markus/shared';
import type { SkillManifest } from './skills/types.js';
import {
  type CapabilityPack,
  ACTION_TOOL_IDS,
  actionToolGuardEnabled,
  allowsWorkContextBoundTools,
  allowsLoopOnlyTools,
  isLoopOnlyTool,
  CONVERSE_FORBIDDEN_DEFAULT,
  getReflexAllowlist,
  isSkillOrMcpToolName,
  isWorkContextBoundTool,
  TASK_EXECUTION_EXTRA_TOOLS,
  TOOL_DEF_CORE_KEEP,
  TOOL_DEF_PROTECTED,
} from './capability-packs.js';
import { applyContextGateToTools } from './context-gate.js';

const log = createLogger('tool-selector');

/**
 * Tool group definitions. Each group has activation keywords that trigger
 * its tools to be included in the LLM context.
 *
 * Tool names must correspond to actual tools from createBuiltinTools() or
 * other tool providers (A2A, task, memory, etc.).
 */

export interface ToolGroup {
  name: string;
  keywords: string[];
  toolNames: string[];
}

const TOOL_GROUPS: ToolGroup[] = [
  {
    name: 'shell',
    keywords: ['shell', 'command', 'terminal', 'run', 'execute', 'bash', 'npm', 'pip', 'install', 'build', 'test',
      'git', 'commit', 'branch', 'merge', 'pull', 'push', 'diff', 'repo',
      '命令', '终端', '执行', '运行', '编译', '安装', '测试', '仓库', '代码库', '提交', '分支'],
    toolNames: ['shell_execute'],
  },
  {
    name: 'code',
    keywords: ['code', 'search', 'file', 'read', 'write', 'edit', 'project', 'structure', 'directory',
      '代码', '文件', '搜索', '目录', '编辑', '读取', '写入', '项目结构'],
    toolNames: ['file_read', 'file_write', 'file_edit', 'grep_search', 'glob_find', 'list_directory', 'apply_patch'],
  },
  {
    name: 'browser',
    keywords: ['browser', 'web', 'url', 'http', 'navigate', 'page', 'fetch', 'scrape',
      '浏览器', '网页', '网站', '链接'],
    toolNames: ['web_fetch', 'web_search', 'web_extract'],
  },
  {
    name: 'llm-settings',
    keywords: ['model', 'provider', 'llm', 'switch model', 'change model', 'default model', 'api key',
      'openai', 'anthropic', 'claude', 'gpt', 'gemini', 'deepseek', 'openrouter', 'trustedrouter', 'ollama',
      '模型', '切换模型', '换模型', '大模型', '提供商', '默认模型', '模型配置', '模型路由'],
    toolNames: ['llm_list_providers', 'llm_switch_model', 'llm_switch_default_provider',
      'llm_add_provider', 'llm_edit_provider', 'llm_add_model', 'llm_set_capability_routing'],
  },
  {
    name: 'image-generation',
    keywords: ['image', 'picture', 'photo', 'draw', 'paint', 'illustration', 'generate image', 'dall-e', 'dalle',
      'stable diffusion', 'flux', 'midjourney', 'cogview', 'imagen',
      '图片', '画图', '生成图', '画一', '图像', '插图', '绘画', '绘图', '照片'],
    toolNames: ['generate_image'],
  },
  {
    name: 'audio-video',
    keywords: ['speech', 'voice', 'audio', 'tts', 'stt', 'transcribe', 'speak', 'read aloud',
      'video', 'animate', 'clip',
      '语音', '朗读', '转语音', '听写', '转文字', '视频', '动画'],
    toolNames: ['text_to_speech', 'speech_to_text', 'generate_video'],
  },
  {
    name: 'decision',
    // Domain terms only. Deliberately excludes high-frequency conversational
    // words ("which one", "should i", "是否", "哪个") — those would surface
    // `decide` on nearly every turn and burn the tool-def budget for nothing.
    // `discover_tools` remains the escape hatch for unlisted phrasings.
    keywords: ['classify', 'classification', 'categorize', 'categorise', 'triage', 'routing', 'route to',
      'score', 'scoring', 'prioritize', 'prioritise', 'judgement', 'judgment', 'likelihood', 'probability',
      'calibrated', 'confidence score',
      'guardrail', 'safety check', 'prompt injection', 'jailbreak', 'manipulat', 'on-topic', 'intent',
      'sentiment', 'decision model', 'jev', 'typesafe',
      '分类', '归类', '打标签', '分诊', '路由', '分派', '打分', '评分', '优先级',
      '判断', '判定', '概率', '置信度', '护栏', '安全检测', '注入', '越狱', '操控',
      '意图识别', '情感分析', '决策模型'],
    toolNames: ['decide'],
  },
  {
    name: 'a2a-extended',
    keywords: ['delegate', 'broadcast', 'group', 'channel', 'chat',
      '委派', '广播', '群聊', '频道', '群组'],
    toolNames: ['agent_send_group_message', 'agent_create_group_chat', 'agent_list_group_chats',
      'recall_context'],
  },
  {
    name: 'manager',
    keywords: ['team', 'delegate', 'status', 'manage', 'assign', 'route', 'stop', 'start', 'wake', 'shutdown',
      '团队', '管理', '委派', '分配', '路由', '停止', '启动', '唤醒', '关闭'],
    toolNames: ['team_list', 'team_status', 'delegate_message', 'agent_stop', 'agent_start'],
  },
  {
    name: 'secretary',
    keywords: ['stop', 'start', 'wake', 'shutdown', 'team', 'manage', 'hire', 'create team',
      '停止', '启动', '唤醒', '关闭', '团队', '管理', '招聘', '建队', '创建团队'],
    toolNames: ['list_teams', 'team_stop', 'team_start'],
  },
  {
    // 工作治理一族（项目 → 里程碑 → 需求 → 任务）。
    //
    // 为什么是一组而不是拆开：它们是一条链上的相邻动作 —— 你说“这个阶段还差什么”，下一步
    // 就是挂/改需求；你说“把这个需求排到第二阶段”，就要写 milestone；你说“这项目”就要先
    // get_project 才知道 milestone 属于谁。拆成两组的结果是“只给一半工具”（2026-11-28 实证）。
    //
    // 项目工具此前在选面层**完全无归宿**（既不在任何组，也不在 BASE）→ 只能靠 discover_tools。
    // task_* 的几个同时也在 BASE_TOOL_NAMES —— 重复无害（Set 并集）。
    name: 'work',
    keywords: ['project', 'projects', 'requirement', 'requirements', 'task', 'tasks', 'subtask', 'backlog', 'sprint', 'kanban',
      'milestone', 'milestones', 'phase', 'phases', 'checkpoint', 'roadmap',
      '项目', '需求', '任务', '子任务', '看板', '待办', '排期', '里程碑', '阶段', '检查点', '节点', '路线图'],
    toolNames: [
      'list_projects', 'get_project', 'create_project', 'update_project', 'delete_project', 'project_stats',
      'requirement_propose', 'requirement_list', 'requirement_get', 'requirement_update',
      'requirement_update_status', 'requirement_resubmit', 'requirement_comment',
      'milestone_list', 'milestone_create', 'milestone_update', 'milestone_delete', 'milestone_assign',
      'task_create', 'task_list', 'task_get', 'task_update', 'task_note', 'task_assign',
      'task_comment', 'task_submit_review',
      'subtask_create', 'subtask_complete', 'subtask_cancel', 'subtask_list',
    ],
  },
  {
    name: 'deliverables',
    keywords: ['deliverable', 'deliverables', 'output', 'artifact', 'convention', 'architecture decision',
      'gotcha', 'troubleshooting', 'best practice', 'lesson', 'pattern', 'report', 'document',
      'knowledge base', 'knowledge', 'kb', 'synced document',
      '产出物', '产出', '交付物', '知识', '知识库', '贡献', '约定', '架构决策', '最佳实践', '经验'],
    toolNames: ['deliverable_create', 'deliverable_search', 'deliverable_list', 'deliverable_update',
      'kb_search', 'kb_list', 'kb_read'],
  },
  {
    name: 'office',
    keywords: ['office', 'word', 'docx', 'excel', 'xlsx', 'spreadsheet', 'powerpoint', 'pptx', 'pdf',
      'generate document', 'generate report', 'create word', 'create excel', 'create powerpoint',
      '办公', '文档', '表格', '演示', '幻灯片', '报告', '生成文档', '生成报告', '生成表格', '生成演示', '生成PDF'],
    toolNames: ['office_generate'],
  },
  {
    name: 'packages',
    keywords: ['builder', 'artifact', 'deploy', 'skill', 'package', 'hub', 'hire', 'install agent', 'install team',
      '部署', '工件', '技能包', '招聘', '安装', 'builder-artifacts'],
    toolNames: ['package_list', 'package_install', 'hub_search', 'hub_install'],
  },
  {
    name: 'coding',
    keywords: [
      'code', 'coding', 'program', 'develop', 'implement', 'refactor',
      'debug', 'fix bug', 'feature', 'repository', 'repo',
      'claude code', 'codex', 'cursor',
      '编程', '编码', '开发', '实现', '重构', '调试',
    ],
    toolNames: ['invoke_coding_tool', 'coding_tool_apply'],
  },
];

/**
 * Converse/execute base tools (spawn_subagents / deliverable_create are
 * discover-only per AGENT-RUNTIME §2.3 — not in the default set).
 */
const BASE_TOOL_NAMES = new Set([
  'agent_list_colleagues',
  'task_create',
  'task_list',
  'task_update',
  'task_comment',
  'requirement_comment',
  'memory_save',
  'memory_search',
  'deliverable_search',
  'spawn_subagent',
  'session',
]);

/**
 * Large, situational tool packs that stay VISIBLE in the catalog but do not
 * join a human chat's tool header merely because a word matched. Keyword
 * selection previously surfaced 32 extra tools from words like "task",
 * "project", "model", "document" — 76 tools / ~22k tokens for a read-only
 * session that used 3. They remain listed in discover_tools and activate
 * through it (then stay appended in stable order for the session).
 *
 * Task-creation tools, kb reads, deliverable_search and requirement_comment
 * are core and stay in the baseline; only the governance/settings long tail is
 * deferred here.
 */
export const CHAT_DEFERRED_TOOL_NAMES = new Set<string>([
  // Project / milestone / requirement governance (task_* is core)
  'list_projects', 'get_project', 'create_project', 'update_project', 'delete_project', 'project_stats',
  'requirement_propose', 'requirement_list', 'requirement_get', 'requirement_update',
  'requirement_update_status', 'requirement_resubmit',
  'milestone_list', 'milestone_create', 'milestone_update', 'milestone_delete', 'milestone_assign',
  // LLM/provider settings
  'llm_list_providers', 'llm_switch_model', 'llm_switch_default_provider', 'llm_add_provider',
  'llm_edit_provider', 'llm_add_model', 'llm_set_capability_routing',
  'agent_model_get', 'agent_model_reset_default', 'agent_model_set_default', 'agent_model_test',
  // Package / hub installs
  'package_list', 'package_install', 'hub_search', 'hub_install',
  // Group-chat / recall extras
  'agent_send_group_message', 'agent_create_group_chat', 'agent_list_group_chats', 'recall_context',
  // Deliverable write/list extras (deliverable_search is core)
  'deliverable_create', 'deliverable_list', 'deliverable_update',
  // Optional media/office/coding/decision capabilities
  'office_generate', 'generate_image', 'text_to_speech', 'speech_to_text', 'generate_video',
  'decide', 'invoke_coding_tool', 'coding_tool_apply',
]);

export class ToolSelector {
  private groups: ToolGroup[];
  private baseToolNames: Set<string>;
  constructor(customGroups?: ToolGroup[]) {
    this.groups = customGroups ?? TOOL_GROUPS;
    this.baseToolNames = new Set(BASE_TOOL_NAMES);
  }

  selectTools(opts: {
    allTools: Map<string, { name: string; description: string; inputSchema: Record<string, unknown>; getDescription?(): string; getInputSchema?(): Record<string, unknown> }>;
    userMessage: string;
    recentToolNames?: string[];
    isManager?: boolean;
    /** Secretary always gets org team + package hire tools (not keyword-gated). */
    isSecretary?: boolean;
    isTaskExecution?: boolean;
    isReview?: boolean;
    /** Team Chat (DM) — enables right-panel layout tools. */
    isChat?: boolean;
    /**
     * 本回合的回复**直接呈现给人**（`human_chat`）。
     *
     * 为 true 时**不提供** `end_turn`：人类对话里静默收尾 == 没回复（用户只看到空白）。
     * 判据必须是 item 的 `sourceType`，不能用 `scenario`（A2A 有不传 scenario、默认
     * `'chat'` 的调用点）。
     */
    humanFacing?: boolean;
    skillCatalog?: SkillManifest[];
    /** Scenario capability pack (AGENT-RUNTIME §2). Default converse. */
    pack?: CapabilityPack;
    /** AgentScenario name — used with pack to allow work-context-bound tools. */
    scenario?: string;
    /**
     * Tools activated via discover_tools this session — must stay in the schema
     * (never evicted). Without this, activation is a no-op after budget eviction
     * and the model spins on discover_tools forever.
     */
    activatedToolNames?: Iterable<string>;
    /**
     * Measured context usage (%) for this session, from the provider's own report.
     * At/above the hard gate the offered surface collapses to the levers that
     * shrink or end the turn — see `context-gate.ts`.
     */
    contextPct?: number;
    /**
     * C8-D single switch — explicit override of `MARKUS_ACTION_TOOL_GUARD`.
     * `false` restores the legacy face: action tools are neither forced into the
     * selection nor protected from budget eviction.
     */
    actionToolGuard?: boolean;
  }): LLMTool[] {
    const pack: CapabilityPack = opts.pack
      ?? (opts.isTaskExecution ? 'execute' : opts.isReview ? 'govern' : 'converse');
    const scenario = opts.scenario
      ?? (opts.isTaskExecution ? 'task_execution' : opts.isReview ? 'review' : undefined);
    const allowWorkCtx = allowsWorkContextBoundTools(pack, scenario);
    // `rest` 只属于决策 loop：别的场景欠人回复/欠任务结果，不该停泊 8 小时。
    const allowLoopOnly = allowsLoopOnlyTools(scenario);
    // C8-D: one switch for "action tools are always reachable". Off ⇒ legacy face.
    const actionGuard = opts.actionToolGuard ?? actionToolGuardEnabled();
    const selected = new Set<string>();

    if (pack === 'reflex') {
      for (const name of getReflexAllowlist(!!opts.isManager)) {
        if (opts.allTools.has(name)) selected.add(name);
      }
    } else {
      for (const name of this.baseToolNames) {
        if (opts.allTools.has(name)) selected.add(name);
      }
      // Always-on Markus core (shell/file/task/…) — progressive disclosure applies
      // to skill/MCP schemas, not to these. Never leave them deferred behind Feishu.
      for (const name of TOOL_DEF_CORE_KEEP) {
        if (opts.allTools.has(name)) selected.add(name);
      }
      // C8-D: action tools are not "situational extras". An agent that cannot
      // create / update / submit work, read its own ledger or queue, or answer a
      // human cannot do the job at all, so they are forced into the face
      // regardless of keywords. Reflex is excluded on purpose: a patrol tick is
      // not a work unit, and WORK_ENTITY lifecycle tools stay session-gated.
      if (actionGuard) {
        for (const name of ACTION_TOOL_IDS) {
          if (opts.allTools.has(name)) selected.add(name);
        }
      }
    }

    const activated = new Set(opts.activatedToolNames ?? []);

    // Manager/secretary package unions — not in reflex (discover only).
    if (pack !== 'reflex' && opts.isManager) {
      for (const group of this.groups) {
        if (group.name === 'manager' || group.name === 'packages') {
          for (const name of group.toolNames) {
            if (opts.allTools.has(name)) selected.add(name);
          }
        }
      }
    }

    if (pack !== 'reflex' && opts.isSecretary) {
      for (const group of this.groups) {
        if (group.name === 'secretary' || group.name === 'packages') {
          for (const name of group.toolNames) {
            if (opts.allTools.has(name)) selected.add(name);
          }
        }
      }
    }

    if (opts.isTaskExecution) {
      for (const group of this.groups) {
        if (['code', 'shell', 'coding'].includes(group.name)) {
          for (const name of group.toolNames) {
            if (opts.allTools.has(name)) selected.add(name);
          }
        }
      }
      for (const name of [
        'task_get', 'task_note', 'task_assign',
        'subtask_create', 'subtask_complete', 'subtask_cancel', 'subtask_list',
        'task_submit_review',
        'requirement_get', 'requirement_update', 'requirement_resubmit',
        // 里程碑在工作执行回合也要可见：任务属于某个阶段时需要读写它（同一治理族）。
        'milestone_list', 'milestone_assign',
        // Prompt-mandated names that no keyword group can surface (see
        // TASK_EXECUTION_EXTRA_TOOLS): background_exec / process / deliverable_create.
        ...TASK_EXECUTION_EXTRA_TOOLS,
      ]) {
        if (opts.allTools.has(name)) selected.add(name);
      }
    }

    if (opts.isReview) {
      for (const group of this.groups) {
        if (['code', 'shell'].includes(group.name)) {
          for (const name of group.toolNames) {
            if (opts.allTools.has(name)) selected.add(name);
          }
        }
      }
      for (const name of [
        'task_get', 'task_note',
        'requirement_get',
      ]) {
        if (opts.allTools.has(name)) selected.add(name);
      }
    }

    // Keyword / recent are accelerators — skipped for reflex (slim patrol pack).
    if (pack !== 'reflex') {
      const contextLower = (opts.userMessage ?? '').toLowerCase();
      const deferChatExtras =
        opts.scenario === 'chat' && opts.humanFacing && !opts.isManager && !opts.isSecretary;
      for (const group of this.groups) {
        // Only skip keyword activation when the WHOLE group is already in — a
        // partially-present group must still be able to add the rest (e.g.
        // deliverable_search is base-always-on, so a keyword hit must still
        // surface kb_search/list/read).
        if (group.toolNames.length > 0 && group.toolNames.every(n => selected.has(n))) continue;
        const matched = group.keywords.some(kw => contextLower.includes(kw));
        if (matched) {
          for (const name of group.toolNames) {
            if (!opts.allTools.has(name)) continue;
            // Explicit activation or a previously-sticky recent tool always wins.
            if (deferChatExtras && CHAT_DEFERRED_TOOL_NAMES.has(name) && !activated.has(name)) continue;
            selected.add(name);
          }
          log.debug('Tool group activated by keyword', { group: group.name });
        }
      }

      // Sticky recent: Markus tools only. Skill/MCP schemas enter LIVE solely via
      // discover_tools activation — never by sticky/recent alone.
      // Work-context-bound tools (submit/subtask/note) sticky only in entity
      // sessions (execute / review / comment / requirement / workflow) — not chat.
      if (opts.recentToolNames) {
        for (const name of opts.recentToolNames) {
          if (!opts.allTools.has(name)) continue;
          if (isSkillOrMcpToolName(name) && !activated.has(name)) continue;
          if (isWorkContextBoundTool(name) && !allowWorkCtx) continue;
          if (isLoopOnlyTool(name) && !allowLoopOnly) continue;
          selected.add(name);
        }
      }
      for (const name of activated) {
        if (!opts.allTools.has(name)) continue;
        if (isWorkContextBoundTool(name) && !allowWorkCtx) continue;
        if (isLoopOnlyTool(name) && !allowLoopOnly) continue;
        selected.add(name);
      }
    }

    const result: LLMTool[] = [];
    // Cache-friendly: emit selected tools in REGISTRY order (allTools is a Map
    // that preserves registration order), NOT in the per-turn insertion order of
    // the `selected` Set (= userMessage keyword hits, session recentToolNames,
    // discover_tools activations). A deterministic, order-stable tool schema is
    // what keeps the implicit prefix-cache (OpenAI/DeepSeek/OpenRouter) key
    // stable across turns — identical tool sets produce byte-identical JSON even
    // when the activation *order* differed between turns.
    for (const name of opts.allTools.keys()) {
      if (!selected.has(name)) continue;
      // Defense in depth: skill/MCP never LIVE unless explicitly activated
      if (isSkillOrMcpToolName(name) && !activated.has(name)) continue;
      // Defense in depth: work-context tools stay out of free chat / reflex
      if (isWorkContextBoundTool(name) && !allowWorkCtx) continue;
      // Defense in depth: `rest` is a loop statement. This is the single choke
      // point every path funnels through, so protected/activated/sticky entries
      // cannot smuggle it into a chat or task schema.
      if (isLoopOnlyTool(name) && !allowLoopOnly) continue;
      const tool = opts.allTools.get(name);
      if (tool) {
        result.push({
          name: tool.name,
          description: tool.getDescription?.() ?? tool.description,
          inputSchema: tool.getInputSchema?.() ?? tool.inputSchema,
        });
      }
    }

    const seen = new Set(result.map(t => t.name));

    result.push(this.buildDiscoverTool(opts.allTools, opts.skillCatalog));
    seen.add('discover_tools');

    const pushUnique = (tool: LLMTool) => {
      if (!seen.has(tool.name)) {
        seen.add(tool.name);
        result.push(tool);
      }
    };

    pushUnique({
      name: 'notify_user',
      description:
        'Send a ONE-WAY notification to a human team member (appears in the agent chat + notification bell). '
        + 'SEMANTICS: notify = inform, do NOT expect a reply. Use it for status updates, reports, alerts and findings — '
        + 'the user reads it whenever they get to it, and you must NOT wait for it.\n'
        + 'If you need an answer or a decision before you can continue (an authorization, a scope call, a choice, '
        + '"I am blocked until someone signs off"), do NOT use this tool — use `request_user_input`, which blocks and returns the answer.\n'
        + 'Do NOT repeat a notification you already sent: a second copy of the same message adds no information and does not make '
        + 'an answer arrive sooner. If you are waiting on a reply, the right move is `request_user_input`, not another notification.\n'
        + 'NEVER use this to answer a message that arrived in a group channel: the channel shows nothing and the human only gets a private ping. Reply there with `agent_send_group_message` (channel_key is given in your GROUP CHAT section).\n'
        + 'The tool result carries a `notification.id` — that id IS the proof of delivery. If your history already holds one for the '
        + 'same content, it was delivered: do not send it again, and never re-derive "I only wrote text, it was not actually sent" '
        + 'when a receipt is present.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short headline (1 line)' },
          body: { type: 'string', description: 'Full message content. Be thorough — this is what the recipient reads in chat.' },
          priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'Default: normal' },
          related_task_id: { type: 'string', description: 'If related to a task, include the task ID for deep-linking' },
          target_user_id: { type: 'string', description: 'User ID to send the message to. If omitted, sends to the user you are currently interacting with (or the team owner).' },
        },
        required: ['title', 'body'],
      },
    });

    // Turn-termination signal for conversations where the agent's text reply is
    // auto-delivered to a peer (agent↔agent DM). Silence must be a *typed* action:
    // telling the model to "reply [NO_RESPONSE]" invites it to paraphrase the
    // decision into prose — and that prose IS a message, which re-triggers the peer
    // and restarts the loop it was meant to end. A tool call cannot be paraphrased.
    //
    // 人类对话里不提供这个工具（Owner 2026-11-18）。**排除点在函数末尾统一执行**：
    // end_turn 同时存在于 `TOOL_DEF_PROTECTED` / `TOOL_DEF_CORE_KEEP` / `ACTION_TOOL_IDS`
    // 三个强制加入路径，逐个堵 = 同一不变量多个执行点（漏一个就失效）。
    pushUnique({
      name: 'end_turn',
      description:
        'End this turn WITHOUT sending any message to the conversation. '
        + 'Use it ONLY in an agent-to-agent conversation when the exchange is complete — you have no new fact, no question, and no correction. '
        + 'Never use it in a conversation with a human: there your reply IS the deliverable, so stay silent and the user sees nothing. '
        + 'This is the ONLY correct way to stop a back-and-forth loop: do NOT write a reply saying you have nothing to add, and do NOT write an acknowledgement. '
        + 'Call end_turn and write no message text.',
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Optional short note on why the exchange is complete. Recorded locally for audit; never sent to the peer.' },
        },
      },
    });

    // Team Chat only: open/collapse the right-side preview panel (deliverable / file / url).
    if (opts.isChat) {
      pushUnique({
        name: 'open_right_panel',
        description:
          'Open the user\'s Team Chat right-side panel and show content. Use to display a webpage, a local file, or a deliverable while chatting. '
          + 'Provide exactly one of: url, path, or deliverable_id. Collapse with collapse_right_panel (does not destroy tabs).',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Webpage URL to open in the embedded browser (e.g. https://example.com)' },
            path: { type: 'string', description: 'Local/workspace file path to preview' },
            deliverable_id: { type: 'string', description: 'Deliverable ID to preview' },
            title: { type: 'string', description: 'Optional tab title' },
          },
        },
      });
      pushUnique({
        name: 'collapse_right_panel',
        description:
          'Collapse (hide) the Team Chat right-side panel without closing/destroying its tabs. '
          + 'The user can restore them later. Use after you no longer need the panel visible.',
        inputSchema: { type: 'object', properties: {} },
      });
    }

    // Shared schema for request_user_input (and its deprecated alias request_user_approval).
    // Supports one OR multiple questions, and Markdown in question prompts and option labels.
    const userInputSchema = {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Short headline shown to the user' },
        description: { type: 'string', description: 'Optional overall context (Markdown supported). For a single simple decision you may put the full prompt here.' },
        questions: {
          type: 'array',
          description: 'One or more questions to ask. When omitted, a single decision derived from title/description (plus options, if any, else Approve/Reject) is shown. The UI lets the user page through all questions and submit once all required ones are answered.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Stable id used to key this question\'s answer. Auto-generated if omitted.' },
              prompt: { type: 'string', description: 'The question text. Markdown supported (use it for rich formatting, code, lists).' },
              input_type: { type: 'string', enum: ['choice', 'text'], description: 'choice = pick from options; text = freeform answer. Defaults to choice when options are given, otherwise text.' },
              options: {
                type: 'array',
                description: 'Choices for a choice question. label and description support Markdown, so options can carry rich content.',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    description: { type: 'string' },
                    requires_freeform: {
                      type: 'boolean',
                      description: 'Set true when picking this option is NOT yet an answer — the user must also type something (e.g. "give you the numbers" requires `3 / 1 / 1`). Channels that cannot collect text will not offer it as a one-tap button, and a selection without the typed value is refused rather than silently accepted.',
                    },
                  },
                  required: ['label'],
                },
              },
              allow_multiple: { type: 'boolean', description: 'REQUIRED for choice questions (no default): set false for single-select or true for multi-select. The call is rejected if this is omitted for a choice question.' },
              allow_freeform: { type: 'boolean', description: 'REQUIRED for choice questions (no default): set true to also allow a freeform text answer in addition to the options, or false for options-only. The call is rejected if this is omitted for a choice question.' },
            },
            required: ['prompt'],
          },
        },
        options: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              description: { type: 'string' },
            },
            required: ['label'],
          },
          description: 'Shorthand for a single choice question (back-compat). Prefer questions[] for anything richer. If omitted and no questions are given, defaults to Approve/Reject.',
        },
        allow_multiple: { type: 'boolean', description: 'REQUIRED when using the `options` shorthand (no default): set false for single-select or true for multi-select. The call is rejected if omitted.' },
        allow_freeform: { type: 'boolean', description: 'REQUIRED when using the `options` shorthand (no default): set true to also allow a custom text response in addition to options, or false for options-only. The call is rejected if omitted.' },
        related_task_id: { type: 'string', description: 'If related to a task, include the task ID for deep-linking' },
        priority: { type: 'string', enum: ['normal', 'high', 'urgent'], description: 'Default: normal' },
      },
      required: ['title'],
    };

    pushUnique({
      name: 'request_user_input',
      description:
        'Request input or a decision from a human and BLOCK until they respond. '
        + 'USE THIS WHENEVER YOU CANNOT CONTINUE WITHOUT AN ANSWER / AUTHORIZATION — e.g. "I am blocked, I need one line of approval", '
        + 'a scope call, an ambiguous choice, a fact only the human has. This is the ONLY correct tool for a question you need answered: '
        + '`notify_user` does not block and will not bring an answer back, so asking through it leaves you permanently blocked and invites repeated pings. '
        + 'Supports MULTIPLE questions via questions[], and Markdown in prompts/option labels. '
        + 'If neither questions nor options are provided, defaults to Approve/Reject (reject requires a reason). '
        + 'Do NOT use it for routine status updates — those are `notify_user` (or nothing if the system already notified). '
        + 'Do NOT use it to approve requirements or tasks — those already have system Approve/Reject buttons (and creation already notifies the human).',
      inputSchema: userInputSchema,
    });

    // Deprecated alias `request_user_approval` remains dispatch-compatible
    // (old prompts/tests can still call it) but is no longer advertised: its
    // duplicated schema cost 3.5k chars (~0.9k tokens) on EVERY request for a
    // name the system prompt never instructs the model to use.

    pushUnique({
      name: 'schedule_wakeup',
      description: 'Schedule a future self-check-in ("wake me up later"). Prefer this over relying on frequent heartbeats: register a wakeup for the exact time you need to follow up (e.g. re-check a task in 2h, remind yourself tomorrow at 9am), then stop working. When it fires you receive a mailbox item and can act. This saves tokens by avoiding constant polling. Provide EITHER in_seconds OR an ISO `at` timestamp.',
      inputSchema: {
        type: 'object',
        properties: {
          in_seconds: { type: 'number', description: 'Fire after this many seconds from now. Use for relative delays (e.g. 7200 = 2 hours).' },
          at: { type: 'string', description: 'ISO 8601 timestamp to fire at (absolute time). Use in the user\'s timezone when relevant.' },
          note: { type: 'string', description: 'Optional but strongly recommended — why you are waking up / what to do when it fires, since future-you needs the context. If omitted, a generic note is used.' },
          recurring_seconds: { type: 'number', description: 'If set (>0), re-arm the wakeup this many seconds after each firing (recurring reminder). Omit for a one-shot.' },
          delivery: { type: 'string', enum: ['mailbox', 'in_session'], description: 'mailbox (default) = a fresh attention cycle; in_session = resume the current conversation. Use mailbox for autonomous follow-ups.' },
        },
        required: [],
      },
    });

    pushUnique({
      name: 'cancel_wakeup',
      description: 'Cancel a previously scheduled wakeup by its id (returned from schedule_wakeup). Use when a follow-up is no longer needed.',
      inputSchema: {
        type: 'object',
        properties: {
          wakeup_id: { type: 'string', description: 'The wakeup id returned by schedule_wakeup.' },
        },
        required: ['wakeup_id'],
      },
    });

    pushUnique({
      name: 'set_heartbeat_interval',
      description: 'Adjust your own heartbeat (periodic safety-net patrol) interval. The heartbeat is a coarse fallback — prefer schedule_wakeup for precise follow-ups. Increase the interval to save tokens when you are idle; decrease it if you need to patrol more often. The value is clamped to a safe range (5 minutes – 24 hours) and applied immediately. Provide EITHER interval_minutes OR interval_ms.',
      inputSchema: {
        type: 'object',
        properties: {
          interval_minutes: { type: 'number', description: 'New patrol interval in minutes (e.g. 360 = every 6 hours). Preferred, human-readable form.' },
          interval_ms: { type: 'number', description: 'New patrol interval in milliseconds. Use interval_minutes instead unless you need sub-minute precision.' },
        },
      },
    });

    pushUnique({
      name: 'recall_activity',
      description: [
        'Look up your own past execution history.',
        '• Recent: {} or { "limit": 10 }',
        '• Details: { "activity_id": "act-..." }',
        '• Search: { "query": "keywords" }',
      ].join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          activity_id: { type: 'string', description: 'If set, return detailed logs for this activity.' },
          query: { type: 'string', description: 'If set (no activity_id), search summaries by keywords. Omit both to list recent.' },
          task_id: { type: 'string', description: 'Optional list filter: only this task.' },
          type: { type: 'string', description: 'Optional list filter: activity kind (chat, task, heartbeat).' },
          limit: { type: 'number', description: 'Max results for list/search (default 5, max 20).' },
          operation: {
            type: 'string',
            enum: ['list', 'get', 'search'],
            description: 'Optional legacy override. Prefer activity_id / query / empty args.',
          },
        },
        required: [],
      },
    });

    // check_mailbox / defer / drop / prioritize are available via DELIBERATION_ALLOWED_TOOLS
    // only — they are NOT always-on during normal processing to prevent the agent
    // from getting distracted by the full backlog instead of focusing on the
    // current item.

    pushUnique({
      name: 'notebook_upsert',
      description: 'Upsert a keyed entry in your notebook (working memory). Use to track priorities, context, decisions.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Label for this entry' },
          content: { type: 'string', description: 'The content to store' },
        },
        required: ['key', 'content'],
      },
    });

    pushUnique({
      name: 'notebook_clear',
      description: 'Remove a notebook entry by key, or clear all agent entries.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Key to clear. Omit to clear all.' },
          all: { type: 'boolean', description: 'Set true to clear all entries' },
        },
      },
    });

    // Converse: spawn_subagents / deliverable_create are discover-only.
    // 审计 P1-12：此 splice 发生在 activated 注入之后，旧实现会把「已被 discover_tools
    // 显式激活」的工具也无条件剔除（激活成功却永远拿不到）。已激活者必须放行。
    if (pack === 'converse' || pack === 'govern') {
      for (let i = result.length - 1; i >= 0; i--) {
        const n = result[i]?.name;
        if (n && CONVERSE_FORBIDDEN_DEFAULT.has(n) && !activated.has(n)) result.splice(i, 1);
      }
    }

    // Reflex: keep only allowlist + protected HITL/discover (drop extras pushed below).
    if (pack === 'reflex') {
      const allow = getReflexAllowlist(!!opts.isManager);
      for (const p of TOOL_DEF_PROTECTED) allow.add(p);
      for (let i = result.length - 1; i >= 0; i--) {
        const n = result[i]?.name;
        if (n && !allow.has(n)) result.splice(i, 1);
      }
    }

    // No budget eviction (Owner 2026-11-20; mechanism removed in PR #471).
    // The tool face is a FIXED segment: availability is a hard invariant, not a
    // budget line. Context pressure compresses the VARIABLE segment (history)
    // downstream; the face is never shrunk. External skill/MCP tools stay out
    // until discover_tools activation (progressive disclosure above), and
    // activation is sticky for the session.
    log.debug('Tool selection complete', {
      total: opts.allTools.size,
      selected: result.length,
      pack,
      groups: this.groups.filter(g => g.toolNames.some(n => selected.has(n))).map(g => g.name),
    });

    // 人类对话的唯一排除点：静默收尾 = 用户看到空白，所以 human_chat 回合的工具面里
    // 不允许出现 end_turn（执行侧还有第二道闸，见 Agent.runTool 的 humanFacing 分支）。
    const face = opts.humanFacing ? result.filter((t) => t.name !== 'end_turn') : result;
    return applyContextGateToTools(face, opts.contextPct);
  }

  /**
   * Build the discover_tools meta-tool description.
   * Lists optional tools and available skills (prompt-based instruction packages).
   *
   * CACHE CONTRACT (invariant I3, `docs/architecture/prompt-engineering.md` §2.1.1): this
   * description MUST be a pure function of the tool REGISTRY and the skill
   * catalog — never of the per-turn selection. The `tools` array serialises ahead
   * of `system` + `messages` in the provider prompt, so one byte of drift here
   * invalidates the whole cached prefix (system prompt + replayed history) on
   * every subsequent turn.
   *
   * This used to take `alreadySelected` and advertise the *unloaded* remainder
   * (`allTools − alreadySelected`), so the embedded sample names and the `… +N`
   * tail tracked the per-turn keyword selection and drifted on nearly every call
   * — the observed session carried a `… +57` whose N changed constantly. The set
   * is now registry-derived (minus the always-LIVE core), which only changes when
   * a tool/skill is genuinely installed or removed — a rare, legitimate cache reset.
   */
  private buildDiscoverTool(
    allTools: Map<string, { name: string; description: string }>,
    skillCatalog?: SkillManifest[],
  ): LLMTool {
    const parts: string[] = [];
    parts.push('Discover and activate tools/skills by name (schemas for inactive ones are omitted here).');

    if (skillCatalog && skillCatalog.length > 0) {
      const maxSkills = 30;
      const shown = skillCatalog.slice(0, maxSkills);
      parts.push(`\nSkills available (activate by name to load instructions into your context):`);
      for (const skill of shown) {
        // Keep the catalog visible without spending ~100 chars per skill on
        // repeated "(has instructions)" status + a full description. Details
        // remain available through mode="list_skills".
        const desc = skill.description.slice(0, 48);
        parts.push(`  [${skill.name}] ${desc}${skill.instructionsLoadError ? ' (load error)' : ''}`);
      }
      if (skillCatalog.length > maxSkills) {
        parts.push(`  ... and ${skillCatalog.length - maxSkills} more (use mode="list_skills" to see all)`);
      }
    }

    // The deferred chat packs stay VISIBLE here even though their full schemas
    // are not in the chat header. No hidden capability: names are listed, and
    // mode="list_tools" returns the complete registered catalog.
    const deferredPresent = [...CHAT_DEFERRED_TOOL_NAMES].filter((n) => allTools.has(n)).sort();
    if (deferredPresent.length > 0) {
      parts.push('\nOn-demand tools (visible; not in this chat header until activated — pass names in "name"):');
      parts.push(`  ${deferredPresent.join(', ')}`);
    }

    // Progressive disclosure: aggregate skill/MCP namespaces; list lone tools.
    // Registry-derived (see the cache contract above) and deterministically
    // sorted, so two calls against an identical registry produce identical bytes.
    const groups = new Map<string, string[]>();
    const singles: string[] = [];
    for (const name of allTools.keys()) {
      if (TOOL_DEF_CORE_KEEP.has(name)) continue;
      if (CHAT_DEFERRED_TOOL_NAMES.has(name)) continue;
      if (name.includes('__')) {
        const ns = name.split('__')[0] + '__*';
        const list = groups.get(ns) ?? [];
        list.push(name);
        groups.set(ns, list);
      } else if (name.startsWith('feishu_')) {
        const list = groups.get('feishu_*') ?? [];
        list.push(name);
        groups.set('feishu_*', list);
      } else if (name.startsWith('chrome-devtools') || name.startsWith('chrome_')) {
        const list = groups.get('chrome-devtools*') ?? [];
        list.push(name);
        groups.set('chrome-devtools*', list);
      } else {
        singles.push(name);
      }
    }
    if (groups.size > 0 || singles.length > 0) {
      parts.push('\nOptional extras (registered, not all LIVE — core shell/file/task tools do not need this):');
      for (const [ns, names] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const sorted = [...names].sort();
        parts.push(`  ${ns} (${sorted.length}) e.g. ${sorted.slice(0, 2).join(', ')}`);
      }
      if (singles.length > 0) {
        const sorted = [...singles].sort();
        parts.push(`  other: ${sorted.slice(0, 15).join(', ')}${sorted.length > 15 ? ` … +${sorted.length - 15}` : ''}`);
      }
    }

    parts.push('\nUsage: pass skill/tool names in "name" to activate them. Works in all modes.');
    parts.push('Skills inject instructions into your context; tools become callable.');
    parts.push('Use mode="list_tools" for the complete registered tool catalog (name + one-line description), sorted by name.');
    parts.push('Use mode="list_skills" to get full skill details.');
    parts.push('Use mode="search_registry" with query to search remote skill registries (SkillHub, skills.sh) for uninstalled skills.');
    parts.push('Use mode="install" with name to install a skill from a remote registry.');

    return {
      name: 'discover_tools',
      description: parts.join('\n'),
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'array',
            items: { type: 'string' },
            description: 'Skill or tool name(s) to activate or install. E.g. ["team-building"] or ["shell_execute", "file_read"].',
          },
          mode: {
            type: 'string',
            enum: ['activate', 'list_tools', 'list_skills', 'search_registry', 'install'],
            description: 'Mode: "activate" (default) activates tools/skills, "list_tools" lists all registered tools, "list_skills" browses installed skills, "search_registry" searches remote registries, "install" installs from registry',
          },
          query: {
            type: 'string',
            description: 'Search query for mode="search_registry"',
          },
          source: { type: 'string', description: 'Source registry for install: "skillhub" or "skillssh"' },
          slug: { type: 'string', description: 'Slug identifier for SkillHub install' },
          githubRepo: { type: 'string', description: 'GitHub repo (owner/repo) for skills.sh install' },
          githubSkillPath: { type: 'string', description: 'Skill path within GitHub repo' },
        },
      },
    };
  }
}
