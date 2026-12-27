# Markus 内置工具盘点与 CLI 化调研

- 日期：2026-12-24
- 性质：只读调研，没有修改产品代码
- 快照：`feat/computer-use-mcp` 工作树，HEAD `d49f32dda`（v0.12.8 + Computer Use MCP）
- 问题：Markus 有哪些内置工具？`discover_tools` 破坏前缀缓存，值不值得把工具改成 CLI / curl 可调用？

## 摘要

1. **Markus 的第一方工具面很大。** 当前源码可枚举 **162 个第一方工具名、20 个族**（含条件注册、Selector 注入和 dispatch-only 工具；不含第三方 MCP 和 skill 自带的工具）。但注册不等于进 prompt：本机 2026-12-24 的一份 human chat 会话快照里，`toolSchemas` 只有 **43 个工具、57,486 个 JSON 字符、约 14.5k heuristic tokens**，而同一请求的系统稳定段约 6.8k tokens。工具定义是首请求固定成本里更大的那一块。162 个工具的逐项作用与目标通道见附录 A。
2. **渐进式披露的缓存代价是真实的，机制也很清楚。** 工具 schema 序列化在 `system` 与 `messages` 之前；LLM provider 的前缀缓存按「tools → system → messages」匹配。`discover_tools` 激活一个新工具会把 schema 追加进 `tools` 数组，于是 system 和整段历史都落在新的前缀之后。有记录的实测：工具数 43→44，`cacheRead` 从 340,324 跌到 19,200，单次多出 321,124 个未缓存 token。[记录](./context-cache-anchor-dedupe-2026-12-21.md#L58-L61)
3. **但「每次发现都破缓存」不成立，破坏面也不是全局平均那么大。** 只有确实新增了 schema 才破；只加载 skill 指令（不进 `tools`）不会。2026-12-24 本机日志里 598 次 LLM 调用中，10 次响应包含 `discover_tools`，其中 9 次改变了工具数；这 9 次的下一请求 cache hit 从 90.1% 跌到 29.7%，估算合计多付 45.25 万未缓存 token，约等于当天全部输入的 0.9%。全部消除后，当天整体命中率大致从 94.25% 到 95.16%（+0.9pp）。
4. **「让工具更容易从 CLI / curl 调」能对准这个机制，但不能只靠环境变量。** 如果工具目录和参数说明从 `tools` 数组移到 CLI 的 `--help` / JSON 说明里，发现结果就只作为一条 append-only 的 `shell_execute` 结果进入历史，不会再重写请求头。固定 tool face 也不会因为一次发现而变长。**现在有几个硬阻塞**：系统提示明确禁止 agent 通过 `shell_execute` 调 `markus` CLI；现有 CLI 只覆盖少数领域命令，没有通用 tool invoke；API 只认 `markus_token` 用户 cookie，CLI 发的 `MARKUS_API_KEY` Bearer 在服务端看不到验证分支；`shell_execute` 还会继承整个 `process.env`。因此需要的是 **per-agent 的本地工具网关**，不是把用户会话 cookie 或管理员密钥放进环境变量。
5. **收益判断。** 提示词长度的收益比较确定：按附录 A 的逐项判定（142 个可 CLI 化、19 个保留 native、`discover_tools` 退役），这份 43 工具快照里会留下的 native 只有 8 个 / 2,676 tokens，比 14.5k 少 11.8k（82%）；如果更极端只保留 `shell_execute` + `notify_user` + `request_user_input`，则约 1.8k / 87%。还没扣 CLI 使用说明的几百到 1k token 成本。缓存命中率的收益则取决于发现频率与发现方式：单次激活的损失很大，但当前样本里这种激活只占 1.7% 的调用，整天平均只值约 0.9pp。因此「提示词变短」是主要收益，「命中率变高」是需要实测的次要收益。不要只把当前 43 个里已经 defer 的长尾搬走——top 10 工具占了 57.7% 的 schema token，真正要省必须搬走主工具族。
6. **建议（已按 §9 落地；CLI 现为唯一业务工具传输，native 模式已删除）。** 不急着做 162 个 CLI 子命令；先做**一个**对 agent 的通用工具网关：`markus tool list / describe / call`，走本机 Unix socket 或只回环的 HTTP，使用 per-agent、短期、能力受限的 token，并经过现有 `Agent.executeTool` 的权限、审批、写锁、审计、事件和结果封装。推荐把 CLI 定位为**业务工具的默认且唯一常规入口**，但不要字面上“只剩 CLI”：`shell_execute` 自己是载体，回合控制、HITL、图片与 UI 仍要保留少量 native 工具（详见 §4.9；改造清单在 §4.10，迁移顺序在 §4.11）。同时把 provider 原生的 `defer_loading`（Anthropic Messages / Responses 协议）作为并行路线评估。human CLI 也按 §8.4–8.5 收缩到启动 / 诊断 / 升级的最小集合，不再保留业务 CRUD 入口。

---

## 1. 口径与数据来源

**「第一方内置工具」的口径**：`packages/core/src/tools/*.ts` 里定义并由 `AgentManager` / `Agent` / `ToolSelector` 装进 registry 的工具名。包括：

- `createBuiltinTools()` 直接注册的文件、shell、搜索、联网工具；
- 领域工厂里的任务、记忆、项目、协作、设置等工具；
- `ToolSelector.pushUnique()` 注入的 schema（例如 `notify_user`、`request_user_input`、`discover_tools`）和只有 `agent.ts` dispatch 分支、没有 handler 的工具（`end_turn` 等）；
- 只在特定角色、服务接线或平台上出现的工具。

**不计入**：

- 用户安装的 skill 和第三方 MCP 工具（数量随安装变化）；
- `chrome-devtools` 形态的 26 个浏览器工具描述符（`chrome-devtools__*`，见 [`markus-browser-mcp.ts`](../../packages/core/src/tools/markus-browser-mcp.ts)）；只在 `chrome-devtools` skill 激活时装载；
- `request_user_approval`：仍是可 dispatch 的向后兼容别名，但已不再出现在 schema 里；
- `registerCodingTools()` 目前直接 `return`，codex/claude code/cursor 的 coding tools 处于停用状态（[`agent-manager.ts`](../../packages/core/src/agent-manager.ts#L900-L922)）。

**数据来源**：

| 来源 | 用来做什么 |
|---|---|
| `packages/core/src/tools/*.ts`、`tool-selector.ts`、`capability-packs.ts`、`agent.ts` | 工具清单、选择规则、激活路径 |
| 本机一个 2026-12-24 16:41 的 chat 会话快照（`toolSchemas`，scope 为 converse/chat） | 43 个工具面的字符数、heuristic token、top 工具 |
| `~/.markus/llm-logs/2026-12-24.jsonl`（598 次调用） | 当日发现频率与命中率变化 |
| [`context-cache-anchor-dedupe-2026-12-21.md`](./context-cache-anchor-dedupe-2026-12-21.md)、[`context-dsh-borrow-2026-12-19.md`](./context-dsh-borrow-2026-12-19.md) | 已有的实测记录 |
| Anthropic / DeepSeek / OpenAI 官方文档（见 §6） | 前缀缓存的协议层依据、工具搜索的参照 |
| 现有 `markus` CLI 源码与 `--help`（见 §8） | 人类命令清单、全局选项、运行位置 |

token 数是 `SmartTokenCounter` 的 heuristic 估算（[`token-counter.ts`](../../packages/core/src/token-counter.ts)），不是 provider 的最终计费 token；数字只用于比较。日志是一台机器一天的样本，不是全量用户统计。

---

## 2. 内置工具清单

### 2.1 按族列出（合计 162 个 name）

下述是**注册面**，不是每次 LLM 调用都看到的「当前工具面」。每个 agent 实际能看到什么，由 §3 的 pack / 选择规则 / 是否激活决定。

- **文件、Shell、搜索与联网（14）**：`shell_execute`、`file_read`、`file_write`、`file_edit`、`apply_patch`、`grep_search`、`glob_find`、`list_directory`、`web_fetch`、`web_search`、`web_extract`、`view_image`、`background_exec`、`process`。核心执行能力；除 reflex 的少量 `file_read` 外，是 converse/execute 的基础。
- **记忆与笔记本（12）**：`memory_save`、`memory_search`、`memory_update`、`memory_list`、`memory_delete`、`memory_update_longterm`、`memory_stats`、`memory_organize`、`memory_curate`、`notebook_upsert`、`notebook_clear`、`notebook_read`。`memory_*` 常注册；notebook 的 upsert/clear 既由 mailbox 工厂注册也由 Selector 注入。
- **任务、需求、目标（23）**：`task_create`、`task_list`、`task_update`、`task_get`、`task_request_approval`、`task_note`、`task_assign`、`task_comment`、`task_submit_review`、`subtask_create`、`subtask_complete`、`subtask_cancel`、`subtask_list`、`requirement_propose`、`requirement_list`、`requirement_get`、`requirement_update_status`、`requirement_update`、`requirement_resubmit`、`requirement_comment`、`goal_create`、`goal_update`、`goal_status`。taskService / requirementService 接线后注册；`task_create`、`task_update` 等是 action 常驻，`goal_*` 在 execute 扩展里。
- **项目、里程碑、交付物、知识库（18）**：`list_projects`、`get_project`、`create_project`、`update_project`、`delete_project`、`project_stats`、`milestone_list`、`milestone_create`、`milestone_update`、`milestone_delete`、`milestone_assign`、`deliverable_create`、`deliverable_search`、`deliverable_list`、`deliverable_update`、`kb_search`、`kb_list`、`kb_read`。projectService / deliverable 回调存在时注册；chat 里多数在 deferred 名单中（`deliverable_search`、`kb_*` 例外，是 core）。
- **协作、团队、A2A（18）**：`agent_list_colleagues`、`agent_send_group_message`、`agent_create_group_chat`、`agent_list_group_chats`、`recall_context`、`team_list`、`team_status`、`delegate_message`、`task_check_duplicates`、`task_cleanup_duplicates`、`task_board_health`、`team_update`、`agent_update`、`agent_stop`、`agent_start`、`list_teams`、`team_stop`、`team_start`。A2A 工厂常注册；team/agent 管理工具按 manager/secretary 角色出现。
- **包与 Hub（4）**：`package_list`、`package_install`、`hub_search`、`hub_install`。常注册，chat 里属于 deferred 名单。
- **模型与设置（12）**：`llm_list_providers`、`llm_switch_model`、`llm_switch_default_provider`、`llm_add_provider`、`llm_edit_provider`、`llm_add_model`、`llm_get_capability_routing`、`llm_set_capability_routing`、`agent_model_get`、`agent_model_set_default`、`agent_model_reset_default`、`agent_model_test`。常注册，chat 里 deferred。
- **多模态与 Office（8）**：`describe_image`、`upload_reference`、`generate_image`、`text_to_speech`、`speech_to_text`、`generate_video`、`decide`、`office_generate`。常注册；前七个里 `describe_image` 用于 Active model 不支持看图时；`office_generate` 还要有 deliverable 回调。
- **会话与历史（2）**：`session`、`recall_activity`。`session` 常注册；`recall_activity` 有 recall 回调时注册，且由 Selector 注入 schema。
- **子代理（2）**：`spawn_subagent`、`spawn_subagents`。常注册，且在核心集合里。
- **邮箱与注意力（7）**：`check_mailbox`、`defer_mailbox_item`、`drop_mailbox_item`、`prioritize_mailbox_item`、`message_route`、`catch_all`、`work_status`。常注册；`defer/drop/prioritize` 在特定 deliberation 面才出现。
- **Facts / Claims（5）**：`fact_assert`、`fact_supersede`、`fact_query`、`claim_get`、`fact_verify`。FactService 接线后出现。
- **邮箱地址（3）**：`bind_address`、`address_revoke`、`address_list`。地址能力接线后出现。
- **外部信号源（3）**：`external_source_register`、`external_source_list`、`external_source_toggle`。外部源能力接线后出现。
- **组织（3）**：`org_info`、`org_list`、`org_usage`。组织能力接线后出现。
- **Workflow（7）**：`workflow_list`、`workflow_run`、`workflow_status`、`workflow_cancel`、`workflow_create`、`workflow_update`、`workflow_delete`。manager 且有 team 时出现。
- **内嵌终端（7）**：`terminal__list_terminals`、`terminal__new_terminal`、`terminal__select_terminal`、`terminal__close_terminal`、`terminal__read_terminal`、`terminal__write_terminal`、`terminal__exec_terminal`。仅桌面端有 `EmbeddedTerminalHost` 时注册。
- **飞书原生（2）**：`feishu_send_message`、`feishu_send_image`。配置了飞书应用凭据时注册，仍需 discover 才 LIVE。
- **等待与触发（3）**：`rest`、`list_waits`、`cancel_wait`。由 Agent 构造器注册；`rest` 只在 `loop` scenario 可选（[`capability-packs.ts`](../../packages/core/src/capability-packs.ts#L106-L125)）。
- **Selector 注入 / dispatch-only（9）**：`discover_tools`、`notify_user`、`end_turn`、`request_user_input`、`schedule_wakeup`、`cancel_wakeup`、`set_heartbeat_interval`、`open_right_panel`、`collapse_right_panel`。它们不都有 `registerTool` handler；`end_turn`、`notify_user` 等直接在 `agent.ts` 里 dispatch。`open_right_panel` / `collapse_right_panel` 只在 Team Chat；`end_turn` 在 human-facing 面被剔除。

**补充的浏览器面**：`markus-browser-mcp.ts` 的 26 个 descriptor（`new_page`、`navigate_page`、`take_snapshot`、`evaluate_script` 等）在 `chrome-devtools` skill 激活后以 `chrome-devtools__*` 注册。它们同样会触发 §3 的 schema 变更，而且体积更大；本文的 162 不包含它们。

源码锚点：[`builtin.ts`](../../packages/core/src/tools/builtin.ts)（11 个基础执行工具）、[`tool-selector.ts`](../../packages/core/src/tool-selector.ts#L174-L230)（BASE 与 CHAT_DEFERRED）、[`capability-packs.ts`](../../packages/core/src/capability-packs.ts#L14-L170)（REFLEX / CORE_KEEP / PROTECTED / ACTION）。

### 2.2 当前一个真实 chat 工具面的成本

本机 2026-12-24 一份 `converse/chat` 会话快照的 `toolSchemas`：

| 指标 | 值 |
|---|---:|
| 工具数 | 43 |
| schema JSON 字符数 | 57,486 |
| heuristic tokens（整组） | **14,509**（同口径的旧记录是 14,436） |
| top 5 工具合计 | 6,033 tokens（41.6%） |
| top 10 工具合计 | 8,371 tokens（57.7%） |
| `discover_tools` 一个工具 | 1,536 tokens（description 4,457 字符） |
| 稳定 system 段（旧记录，trim 后） | 约 6,835 tokens |

tool schema 按 token 从大到小：

| 工具 | tokens |
|---|---:|
| `session` | 1,560 |
| `discover_tools` | 1,536 |
| `request_user_input` | 1,033 |
| `task_create` | 995 |
| `task_update` | 909 |
| `spawn_subagents` | 527 |
| `spawn_subagent` | 505 |
| `notify_user` | 485 |
| `task_comment` | 421 |
| `task_list` | 400 |

两个容易被忽略的事实：

1. **最大的几个 schema 不是「冷门长尾」。** `session`、`request_user_input`、`task_create`、`task_update` 这些常驻/核心工具才是 top；只把 discover 清单里的长尾工具搬走，能省的只是很小一块。旧记录里 76→43 的「工具面节食」已经把 22,162 降到 14,436；要继续降，主工具族也必须换通道。
2. **`discover_tools` 本身也是一个很大的 schema。** 它的 description 共 4,457 字符，其中约 2,343 字符是 30 个 skill 的名字和摘要，925 字符是 on-demand 工具名，693 字符是 optional extras，496 字符是 usage。这是 43 个工具里第二贵的 schema，而且随已装 skill 的目录变化；它既是注册表的函数，也是 skill 目录的函数（[`buildDiscoverTool`](../../packages/core/src/tool-selector.ts#L764-L845)）。

同一份快照只说明一种配置；当日日志里不同 agent 的 tool face 从 7 到 79 个不等（按 pack 和角色变化）。43 是 human chat 的典型值，不是全局常数。

---

## 3. 为什么 `discover_tools` 会伤缓存

### 3.1 工具面怎样被选中

Markus 把注册面（registry）和模型可见面分开：

- scenario → capability pack：`reflex` / `converse` / `execute` / `govern`（[`capability-packs.ts`](../../packages/core/src/capability-packs.ts#L398-L422)）；
- `ToolSelector.selectTools()` 取 pack 核心、BASE、`TOOL_DEF_CORE_KEEP`、action tools、角色工具、关键词组、sticky recent、`activatedToolNames` 的并集，再补上 `notify_user` / `request_user_input` / `discover_tools` 等；
- `TOOL_DEF_CORE_KEEP` 是「几乎总是在」的 core，例如 `shell_execute`、`file_*`、`task_*`、`memory_*`、`spawn_subagent(s)`、`session`、`kb_*`（[`capability-packs.ts`](../../packages/core/src/capability-packs.ts#L161-L189)）；
- `CHAT_DEFERRED_TOOL_NAMES` 里的 32 个（项目治理、模型设置、包/hub、部分媒体与 coding 等）不进 chat header，只能 `discover_tools`（[`tool-selector.ts`](../../packages/core/src/tool-selector.ts#L200-L228)）；
- 选择出来的 schema 按 registry 顺序输出，activation 顺序不改变字节顺序；同一 session 的完整 schema（含顺序）还会持久化到 session 记录，服务重启也复用；之后新增的 schema 只追加到数组尾部。（[`buildToolDefinitions`](../../packages/core/src/agent.ts#L10126-L10285)、[`stabilizeToolOrder`](../../packages/core/src/tool-order.ts)）

`discover_tools` 有五个 mode：`activate`（默认）、`list_tools`、`list_skills`、`search_registry`、`install`。`activate` 可以：

- 激活 registry 里已有的工具（加入 sticky activated，并保护不被淘汰）；
- 激活 skill：把该 skill 的 instructions 注入 volatile tail；
- 激活 skill 的 MCP：先把 MCP 工具注册进 registry，再激活（这会增加工具 schema）。

### 3.2 缓存按 `tools → system → messages` 匹配

请求的顶层字段不是消息流的一部分：provider 看到的序列是

```
[ tools schema 数组 ][ system prompt ][ 历史 messages ]
```

Anthropic 的 prompt caching 文档也把层级写成 `tools → system → messages`，并说明修改某层会让该层及之后全部失效；OpenAI 的 prompt caching 也把工具定义列为可缓存前缀的一部分。DeepSeek 的 context caching 同样只按前缀匹配。

因此 `discover_tools` 追加一个新工具时：

1. `refreshToolsAfterDiscover()` 重建并稳定顺序，把新 schema 加到 `tools` 末尾；
2. 稳定顺序只能保证**旧工具之间的相对顺序**不变，不能把新工具搬到 system 之后；
3. 新 `tools` 数组比旧的长，system 和历史全都在新的 token 位置上，旧的 prefix 不能再完整匹配；
4. 在 Chat Completions 协议下，没有「把 schema 追加在消息尾」的协议机制，所以这是**结构性的**，不是提示词微调能解决的。

[`tool-order.ts`](../../packages/core/src/tool-order.ts#L15-L36) 的注释直接写了这个边界：`stabilizeToolOrder` 只负责确定性，「do not rely on it for a hit」。已有实测：

| 事件 | 结果 |
|---|---|
| 2026-12-21，session `cs_874d4ffb064a4fc7`，`discover_tools(deliverable_create)` 43→44 | `envelopeChanged=true`，`sharedPrefixPct=0`，cacheRead 340,324 → **19,200**，多出 **321,124** 未缓存 token（[记录](./context-cache-anchor-dedupe-2026-12-21.md#L58-L61)） |
| 更早的 76→44 工具面缩水 | 同 system prompt，命中率 96.6% → 21.1%（[记录](./context-cache-prefix-2026-12-19.md#L5-L18)） |

### 3.3 不是每次发现都会破缓存

- **只加载 skill instructions**：没有新 tool schema，`tools` 数组不变；instructions 在 volatile tail / append-only snapshot 里，前缀仍可命中。当日日志里有一次 `discover_tools` 后工具数仍是 44，下一请求 hit 98.7%。
- **激活已经在 schema 里的工具**：如果这个工具本来就在当前面里，只是 sticky 状态变了，没有 schema 字节变化，也不破。
- **`discover_tools` 自己的描述变化**：它由 registry 和 skill 目录推导，是「registry 安装/删除」级别的变化，不是每轮变化。安装一个新 skill、连上一个 MCP，都可能让这个 description 变化，进而移动整个工具面的前缀——这是同一条机制的另一个触发点。
- **工具数变多也不一定命中率立刻归零**：当日 9 个「工具数增加」的相邻请求里，有 1 个下一请求仍 93.9% 命中，另有 2 个约 60–71%，其余 6 个低于 20%。但**合计**从上一请求的 90.1% 跌倒 29.7%，损失是实打实的。上表按「下一请求未缓存 − 上一请求未缓存」粗估。

### 3.4 2026-12-24 当日日志的一天样本

从 `~/.markus/llm-logs/2026-12-24.jsonl` 统计（该文件截止 16:51 左右，598 条调用，26 个 session）：

| 指标 | 值 |
|---|---:|
| 总 LLM 调用 | 598 |
| 输入 tokens 合计 | 49,756,159 |
| cacheRead 合计 | 46,897,477（**94.25%**） |
| 响应中含 `discover_tools` 的调用 | 10（6 个 session，占调用 1.7%） |
| 其中导致工具数变化 | 9 |
| 9 个「变化前」请求的 cacheRead 率 | 90.13% |
| 9 个「变化后」下一请求的 cacheRead 率 | **29.66%** |
| 变化后下一请求的未缓存 tokens | 525,241 |
| 变化前请求的未缓存 tokens | 72,724 |
| 粗估多付 | **452,517**（占当日输入 0.91%） |
| 若全部消除后的当日整体命中率 | 约 95.16%（+0.9pp） |

另外，同一会话里出现连续三次 schema 增长（44→45→46→47），每次都要重新预热；这说明代价不是均匀分布，而是集中在少数长任务里。样本只有一天，不能代表所有用户或其它模型；但和 12-21 的记录方向一致。

**小结**：渐进式披露确实会把「工具面变更」变成一次前缀重写。它当前不是整体命中率的最大杀手（当日约 0.9pp），但一次激活可能多付几十万 token；而且这些成本完全可以通过「发现的结果写在历史里、不写在 tools 里」避开。

---

## 4. 把这个工具面搬到 CLI / curl，是否可行

### 4.1 为什么方向在机制上成立

如果把工具定义从「请求的 `tools` 数组」搬到「CLI 的可读帮助 / JSON 描述」：

```
tools 数组（固定）= [shell_execute, notify_user, request_user_input, ...]
system 提示（固定）+ 一句「用 markus CLI 查工具」
历史末尾 = assistant: shell_execute("markus tool describe task_create")
           tool: { name, schema, examples }        ← 追加，不进 tools
下一轮 = 同样的 tools + system + 追加后的历史
```

「发现」的内容变成一条普通的 tool result。它只出现在历史的尾部，前缀（旧 tools + 旧 system + 旧历史）完全不动，成本只落在这条新内容上。工具目录变大、装了新 skill、多了一个参数，都不会让旧前缀失效，除非你真的改了 `shell_execute` 或 system 的字节。

这和 Anthropic 的「code execution with MCP」、以及各家讨论的「CLI as tool / bash-first」是同一思路：把 schema 当作可在运行时读取的文档，只把必要的一段读入上下文。Anthropic 给过一个 `search_tools` / 文件树方式的案例，工具定义从 150k 降到 2k tokens；行业里的 Tool Search Tool 也在做「延迟加载 + 按需加载」。DeepSeek 官方文档也明确说了 deferred loading 的好处是「加载工具时把 schema 追加到历史之后，而不是重写请求开头，所以之前的缓存前缀继续有效」——这句话基本就是我们想要的效果，只是他们没有在 Chat Completions 里提供协议支持。

### 4.2 现在的四个硬阻塞

1. **系统提示禁止 agent 用 CLI。** 当前 stable prompt 有一句：
   > **Built-in tools over CLI**: ALWAYS use built-in tools ... — NEVER run `markus` CLI commands via `shell_execute`. The CLI is strictly for human operators ... Agents must use their native tool interface for all operations.

   见 [`context-engine.ts`](../../packages/core/src/context-engine.ts#L995)。这是产品级的明确策略，不只是习惯；CLI 化方案必须先把这个策略改成「核心/human 工具用 native，长尾用 gateway」，并同步改相关的测试、skill 文档和中文/英文提示。否则模型会被告知不要做我们想让它做的事。
2. **现有 CLI 不是工具网关（完整盘点见 §8）。** 当前 `markus` CLI 的命令是 `start / init / model / models / doctor / auth / update / install / agent / task / requirement / project / skill / admin` 等；与 agent 工作相关的主要是 `task list|show|deps|context|note|comment|progress`、`requirement list|show`、`project list|show`、`agent list|get|message|chat`、`skill list|import|export|formats`。没有 `tool list / describe / call`，也覆盖不了 memory、deliverable、knowledge、mailbox、facts 等大多数工具族。给 agent 一个 `markus` 命令并不能让它调用所有工具。
3. **认证是用户会话，不是 agent 身份。** API 的 deny-by-default 认证在 [`api-server.ts`](../../packages/org-manager/src/api-server.ts#L3986-L4001)，`getAuthUser` 只从 `markus_token` cookie 读 JWT（[`api-server.ts`](../../packages/org-manager/src/api-server.ts#L2936-L2961)）；`AUTH_ENABLED=false` 时只对 loopback 放行成 owner（同处）。CLI 的 `ApiClient` 会把 `MARKUS_API_KEY` 发成 `Authorization: Bearer ...`（[`api-client.ts`](../../packages/cli/src/api-client.ts#L104-L109)），但服务端这条路径上没有 bearer 验证分支。也就是说：**今天把 `MARKUS_API_KEY` 放进 agent 的环境变量不会得到一个可用的、按 agent 限权的工作方式；就算补上，也得是一个新机制，而不是用户 cookie 的复用。**
4. **没有通用「调用任意工具」的接口。** 现有 API 是任务、项目、需求等资源接口，并不对应工具层的语义（当前任务上下文、allowed tools、审批回调、写锁、活动记录、结果 envelope、图片附件）。`/api/agents/:id/tools/:toolName/toggle` 目前是只返回 `{ok:true}` 的 skeleton（[`api-server.ts`](../../packages/org-manager/src/api-server.ts#L8528-L8545)）。直接 curl 现有接口要么覆盖不到，要么绕开这些约束。

### 4.3 直接 curl / 环境变量密钥，能做什么、不能做什么

**能做的**：本机 CLI 启动时把 `MARKUS_AGENT_ENDPOINT`、`MARKUS_AGENT_TOKEN`（或 socket 路径、token 文件路径）注入到该 agent 的 shell 环境里，`shell_execute` 的命令行不需要带密钥；模型只写 `markus tool call ...`，不用知道鉴权细节。这确实能减少在 prompt 里教模型写 Authorization header 的成本，也避免密钥出现在命令行参数（`ps`、shell 历史和 transcript）里。**环境变量本身不进入 prompt，这是对的。**

**但不能把它当作安全边界**：

- `shell_execute` 的子进程环境就是 `{ ...process.env }`（[`shell.ts`](../../packages/core/src/tools/shell.ts#L256-L266)），持久 shell 会话同样合并 `process.env`（[`shell-session.ts`](../../packages/core/src/tools/shell-session.ts#L699-L709)）。把 `MARKUS_*` 放在服务进程的全局 env 里，等于每个 agent、每个子进程、每个 plugin 都拿到同一把钥匙。
- 一个能执行 shell 的模型可以运行 `printenv`、读取 token 文件，把密钥写进输出；输出会进入对话、LLM 日志和 provider。环境变量只是不「自动」泄露，不是不可读。
- 如果用的是用户 JWT cookie 或 owner 的 `MARKUS_API_KEY`，一个被 prompt injection 的 agent 就能以人类 owner 身份调用所有 API。正确的主体必须是 **agent / session 自己的、有时间上限和权限上限的 capability token**，不是人的身份。
- 直连 HTTP 还必须自己复刻工具层的：当前 task/session 上下文、allowed-tool 过滤、human 审批、写锁、loop 检测、action evidence、副作用审计、大结果 offload、`view_image` 的图片附件……这会把一个「执行点」分裂成两个；以后很容易漂移。
- `curl` 的 JSON 参数要处理 shell quoting（macOS/Linux 的 sh 与 Windows 的 cmd/PowerShell 不同）。模型拼 JSON/转义比直接填结构化 tool args 更容易错；CLI 的 `--args-file -` 或 stdin 可以规避，但那是 CLI 的职责，不是 curl 的。

### 4.4 候选形态

| 形态 | 缓存收益 | 权限/审计 | 代价 |
|---|---|---|---|
| **A. 直接 curl 现有 REST** | 只有在端点覆盖且不改 tools 时才有 | 现状只有用户 cookie；没有工具层审批/写锁/审计语义 | 覆盖少、绕过执行点；不建议作为 agent 主通道 |
| **B. `markus tool` 本地网关**（Unix socket / 回环 HTTP，per-agent token） | 固定小工具面 + 发现结果 append-only；符合目标 | 复用 `Agent.executeTool` 及现有策略 | 需新增网关、机器身份、CLI 命令；子进程/协议设计 |
| **C. 固定 schema 的 generic meta-tool**（一个 native `tool_call`，参数为 name/args） | 同上，不需要子进程 | 同样复用 dispatcher；结构化调用 | 多一个常驻 schema（几百 token）；没有 CLI 的脚本生态；和 `shell_execute` 路线重复 |
| **D. provider 原生 deferred loading / tool search** | 最好：协议把加载追加到历史后，旧前缀继续命中 | 仍走 provider 原生 tool call | 需要 Messages 或 Responses 适配器；跨 provider 不一致；DeepSeek Chat Completions 不支持 |

**推荐 B，并保留 D 作为长期协议演进方向。** C 的优点是无需进程，作为 B 没完成前的中间试验可以；但 B 更有复用价值（人也可以用同一 CLI、脚本化、调试）。A 不作为 agent 主通道。对已经 `discover_tools` 能解决、且不频繁触发的场景，现有的 native + stable-order + session freeze 仍然是保底。

### 4.5 建议的网关形态（研究结论，不是现有功能）

```
agent
  └─ shell_execute("markus tool describe task_create")
  └─ shell_execute("markus tool call task_create --args - < /tmp/args.json")
        └─ CLI（只读 env：MARKUS_AGENT_ENDPOINT / MARKUS_AGENT_TOKEN）
             └─ 本机 Unix socket 或 127.0.0.1 HTTP，不是公开端口
                  └─ APIServer 内的 tool gateway
                       ├─ 验证 capability token → {agentId, sessionId, orgId}
                       ├─ 查 allowed tools / pack / scenario 权限
                       ├─ 用当前 session 上下文调用 Agent.executeTool 同一执行点
                       ├─ 审批 / 写锁 / 并发 / 活动日志 / 结果 offload 照旧
                       └─ 返回 toolOk/toolErr envelope；tool 失败时 CLI 非零退出
```

设计要点：

- **一个通用入口**，不是 162 个子命令。`tool describe` 返回稳定的 JSON schema / 简短说明；`tool call` 接收工具名和 JSON 参数（建议从 stdin 或文件读，避免 argv 泄露和 quoting）。
- **machine identity**：`agentId + sessionId + cap set` 的短期 token，服务端验证后决定权限；不信任调用者自报的 agent id。token 可撤销、按 session 轮换、过期；不要复用 UI cookie。用户级别的 `role` 不是 agent 级别的授权。
- **环境注入最小化**：只在该 agent 的 shell 会话/命令环境注入该 agent 的 token；不要写进 `process.env` 全局，不要放 argv。更稳的是让 CLI 读一个权限 0600 的 socket/token 文件，避免 `printenv` 直接出现密钥。再配合沙箱/出网限制：既然 agent 能执行shell，就必须假设它可能被诱导泄露。
- **执行点只有一处**：gateway 调同一个 `Agent.executeTool` 路径（包含 `taskAsyncContext`、allowedTools 校验、write lock、approval、activity 记录、`isToolErrorResult`）。不能直接改 DB，也不能用另一套业务实现。
- **保留 native 的边界**：
  - `shell_execute` 是载具，必须始终常驻（当前 317 tokens）；
  - `request_user_input` / `notify_user` 是 blocking / one-way 的 HITL，依赖 UI 会话、通知通道和「阻塞等待」语义；
  - `end_turn` 是 A2A 的静默收尾协议；`schedule_wakeup` / `rest` 会结束当前回合，必须由 runtime 的唤醒机制处理；
  - `view_image` / 多模态返回图片附件（不是字符串），`open_right_panel` / 终端标签等直接操作 UI —— 这些不能只靠 stdout 文本替代。
- **错误语义**：`shell_execute` 目前只看进程 exit code；tool 返回 `{status:'error'}` 但 exit 0 会被当成外层 success（[`result.ts`](../../packages/core/src/tools/result.ts#L22-L52)、[`shell.ts`](../../packages/core/src/tools/shell.ts#L200-L250)）。gateway 必须定义：工具失败 → CLI 非零退出，或由专门的 gateway tool 解析内层 envelope。不能靠模型「看懂了错误」。
- **Action evidence 与工具循环**：`requirement_action` 等 safeguard 要看到「本轮调用了 action tool」；如果 `task_create` 变成 `shell_execute("markus ...")`，`toolCall.name` 只剩 `shell_execute`。gateway 需要把 `inner_tool_name` 回报给活动/证据层，或者相关守卫同时认这两种形态。loop detector、并行工具执行、allowed-tools 都要处理同样的问题——这是比缓存更隐蔽的迁移成本。
- **输出**：JSON 为标准形态（`--json`）；人类模式可以友好。CLI 自己的 help 要分层（根命令只给分类；`tool describe` 才给单个 schema），不要把 162 个完整 schema 塞进一段静态 prompt。help 输出本身是 append-only 历史，第一次读后也会被 cache，但会增加那一次请求的 input token。
- **可发现性**：给模型的固定说明只保留「用 markus tool help / list / describe 查找」这几行（可算 200–500 tokens 量级，实际需测），不要列全量名单。`discover_tools` 若要保留，可作为别名/兼容入口，不应再触发 tools 数组变化。

### 4.6 收益能有多大（上限估算，未实测）

以那份 43-tool 快照为基准：

| 保留 native 的集合 | schema tokens | 相对 14.5k 省下 | 占比 |
|---|---:|---:|---:|
| 全部 43 个（现状） | 14,509 | — | — |
| 只保留 `shell_execute`（不现实，仅上限） | 317 | 14,192 | 98% |
| 保留 `shell_execute` + `notify_user` + `request_user_input` | 1,835 | 12,692 | 87% |
| 按附录 A 的目标：快照里 8 个 NATIVE（含 scheduler 与 Team Chat panel） | 2,676 | 11,833 | 82% |

现实里还需要在 system 里加 CLI 使用规则（粗略按 200–1,000 tokens 计），并保留至少 1–2 个 HITL 工具；所以**可期待的净节省大致是 10–12k tokens / 请求**，而不是 14k。这个数字相当于 43-tool 首请求 24.8k tokens 的一半左右；但 tool schema 的 14.5k 在命中缓存时仍然按 cache 价格计费，所以「每次省 12k」不能直接当「每次省 12k 全价 input」来算，收益还要看 provider 的 cache 计费。

缓存命中率方面：

- 单次激活（如 43→44 的那次）在旧实测里多付 321k；如果 CLI 化的发现代替 schema 增长，这笔可省。
- 当日日志估算的可避免成本约 45 万 tokens，整体 94.25%→95.16%。**这不是「提升很大」的证据**，是「当前频率下只有约 0.9pp」的证据。对于频繁在任务中途 discover 的 agent/session，提升会更大。
- 工具定义变短会减少冷启动 cache write 和上下文占用；但由于 provider 的 prefix cache 会复用稳定的工具段，它对单次实际账单的边际影响小于直觉。真正稳的收益是**减少上下文占用、减少每次的稳定前缀长度、消除一类大块 miss**。

### 4.7 反面与风险

| 风险 | 说明 |
|---|---|
| Shell/tool 语义被绕过 | 如果 gateway 不经过 `Agent.executeTool`，allowed-tool、write-lock、审批、当前 task context、活动日志都会失去约束 |
| 用户权限过大 | 用 cookie / owner token 等于把人类的全部权限交给每个 agent；必须 agent-scoped token，且默认只读或最少权限 |
| 秘密泄露 | env 可被 `printenv` 读取；子进程、持久 shell、日志都会携带；应短期、最小 scope、可撤销，并考虑沙箱/出网控制 |
| 模型错误 | shell quoting、JSON 拼装、命令名拼错、读 help 的额外轮次；`shell_execute` 没有结构化参数校验，CLI 需要 schema 校验和清楚的 exit code |
| 轮次与延迟 | 每次 CLI 调用仍是一次 model↔tool 往返；还要加 CLI 启动时间（本机一次 `node ... --help` 约 0.45s，具体取决于安装方式）。大量小调用可能比 native tool call 更慢 |
| 多模态 / UI / HITL 工具 | `view_image` 会附加图片；`open_right_panel` 是 UI 动作；`request_user_input` 阻塞等待；`rest`/`schedule_wakeup` 要驱动 runtime —— 这些不能强行变成 stdout 文本 |
| 审计与评分 | 现有 UI、activity、requirement_action 的「有没有行动」检查都按 tool name 计数；只看到 `shell_execute` 会误判 |
| 平台差异 | Windows 的 cwd、shell、quoting、PATH 与 macOS/Linux 不同；桌面 app 是否把 `markus` 放进 agent 的 PATH 也要验证 |
| 多用户 / 多租户 | 一个服务进程里有多个 org/agent；任何全局 env、共享 token 都会把它们串在一起 |
| 缓存收益被高估 | 如果发现频率很低，或用户为其它原因本来就在新 session 冷启动，CLI 化的缓存收益很小；不要承诺「命中率大幅提升」而不做 A/B |

### 4.8 另一个路线：provider 原生 `defer_loading`

DeepSeek 的官方文档（2026-12）说：

- **Anthropic API（`/anthropic/v1/messages`）** 和 **Responses API** 支持延迟加载；Anthropic API 用 `defer_loading: true` 声明，之后 `tool_addition` / `tool_reference` 加载；
- **Chat Completions 不支持**任何「先不放进 prompt、后面加载」；每个 `tools` 都是开局就可见；
- 目前支持的是 `deepseek-flash`，`deepseek-v4-pro` 会忽略 deferred（并把 `tool_reference` 当文本）——需要按模型能力路由。

Markus 的 `deepseek` provider 目前走 Chat Completions（见 [`context-dsh-borrow-2026-12-19.md`](./context-dsh-borrow-2026-12-19.md#L115-L129)），因此这不是改一个参数的事，需要一个 Messages 适配器（含 thinking blocks / tool_use / tool_result 的重放）。但如果已经有 Anthropic-style / Responses provider，`defer_loading` 能同时保留 typed tool call 和 prefix cache，可能是比 CLI 更干净的解。建议把它和 CLI 路线并列评估，不要预设只能二选一。

### 4.9 “只用 CLI”的边界

**结论：CLI 为主，不是字面上只剩一个工具。**

- **可以 CLI-only 的是业务能力。** task / memory / project / knowledge / mailbox / settings / package / collaboration，以及文件、检索、联网、子代理等，凡是当前以 JSON/text 返回、由工具处理器执行的能力，都可以走 `markus tool call`。附录 A 把它列为 142 个 CLI 目标；这覆盖了 14.5k schema token 的绝大多数，也正是这次优化要搬走的部分。
- **不能或不该 CLI-only 的控制面（附录 A 的 19 个 NATIVE）：**
  - `shell_execute`：CLI 的载体，本身必然是一个 native 工具。
  - `end_turn`：A2A 静默收尾的协议信号。把它变成 shell 命令再靠 stdout 判断“结束了”，会让模型继续写文字，绕回这句话要解决的 meta-loop。
  - `request_user_input`：需要阻塞等待 UI 上的人作答。`shell_execute` 有超时、进程清理和 8k 输出上限，不适合承载“等人”的语义。
  - `notify_user`：人工通知通道；保留 native 以保持「通知 vs 阻塞提问」的语义边界。
  - `view_image` / `generate_image`：要把图片作为 image block 附到消息，不是 stdout 字符串。`open_right_panel` / `collapse_right_panel` / `terminal__*` 等 UI 与 PTY 动作同理。
  - `schedule_wakeup` / `cancel_wakeup` / `set_heartbeat_interval` / `rest`：runtime 的唤醒、心跳与回合结束控制，不是普通同步业务调用。
- 按附录 A，这份快照中当时会留下的 native 是 8 个 / 2,676 tokens（`shell_execute`、`notify_user`、`request_user_input`、`schedule_wakeup`、`cancel_wakeup`、`set_heartbeat_interval`、`open_right_panel`、`collapse_right_panel`）；`view_image`、`generate_image`、`end_turn`、`rest` 和桌面端 `terminal__*` 是其它场景的可选 native。原来的 `discover_tools`（1,536 tokens）不再保留在 schema 里，其能力拆成 CLI 命令（§4.10）。这个结构已经把 `task_create`、`task_update`、`session` 等最贵的 schema 搬走（见 §4.6）。
- 不要为了字面上的“只有 CLI”去把 blocking HITL 改成「会阻塞的 shell 命令」：那会同时牺牲超时、取消、UI 呈现和 tool_result 的回合语义。

### 4.10 CLI 改造清单

前面 §4.5 给了轮廓；这一节把「要改成什么」「每个层要改什么」摊开。设计已按 §9 实施；随后按 owner 决定删除了 native 模式，CLI 是唯一传输。

#### 4.10.1 入口边界：还是 `markus`，新增 `markus tool` 子命令

- **入口就用现有 `markus` CLI，不另起第二个 binary 名称。** agent 入口是它的 **`markus tool …` 子命令 namespace**；这既避免第二个品牌，也让 gateway 与 human CLI 共用安装、版本和错误处理。
- **human CLI 不再扩张，而且要收口**：`agent` / `task` / `requirement` / `project` / `skill` 这些业务入口应删除，配置类命令也应合并（§8.4–§8.5）。最终 human 只保留 `start` / `doctor` / `update` 这类最小生命周期入口和一个可选的应急停止；agent 的 prompt 只讲 `markus tool …`，`markus tool --help` 也只描述这个 namespace。
- **如果确实要给 agent 一个受限 PATH**，也应该是一个只转发 `markus tool` 的 wrapper / shell policy，而不是新命令名；这不是第一版必须做的。权限由 gateway 的 per-agent token 与 allowed-tools 裁决，不能只靠「PATH 里没放管理命令」。
- **agent 不需要 `MARKUS_API_URL` / `MARKUS_API_KEY`。** 这两个是 human API 的客户端配置，服务端目前也不接受 Bearer（§4.2）。agent 的 `markus tool` 只认下面 §4.10.3 的 gateway 凭证。
- **工具名不改。** `markus tool call <name>` 的 `<name>` 直接就是现有 registry 里的名字（`task_create`、`memory_search`…）。不发明第二套 ID；这样工具表、prompt、测试与登记表才不需要维护两张名字表。不要重新为 `task_create` 造 `markus task add` 这种 human 业务壳——它会重新变成第二套入口。
- **现有的 `markus skill`（human skill-ecosystem）建议一起下线。** agent 侧统一走 `markus tool skill list / describe / use / search / install …`；不要把 human 的 `markus skill list/import/export/formats` 续成第三套入口。

#### 4.10.2 命令面

```
markus tool list [--family <family>] [--query <q>] [--names-only]
markus tool describe <name>
markus tool call <name> --args-file -          # stdin 是一个 JSON object
markus tool call <name> --args '<json>'        # 短参数，供人调试
markus tool skill list | describe <name> | use <name> | search <q> | install …
markus tool --help
```

要求和约定：

- **`list` 只给摘要，不给全量 schema。** 每项是 `{name, family, summary, mutates, requiresApproval}`；默认只返回当前 token 的 agent 在当前 scope 下真正可用的工具，按名字排序。162 个工具的一行摘要也不要一口气返回；支持 `--query` / `--family` 和分页（或 `--names-only`），先给分类入口，再 `describe`。
- **`describe <name>` 是新的 `discover_tools(list_tools)`**：返回完整 JSON Schema、返回字段、只读/写、是否需要审批、一两个 example。它必须由服务端当前的 registry 实时生成，所以动态的 multimodal/settings schema 也能拿到最新版本。
- **`call` 的入参就是当前 tool 的 `inputSchema`。** `--args-file -` 从 stdin 读一个 JSON object，避免模型拼 shell 引号；`--args` 只给人工调试。不要用位置参数发明另一套参数模型。
- **`skill` 取代 `discover_tools` 的 skill 部分。** `list` = 原 `list_skills`；`describe` = 看 skill 说明；`use` = 注入 instructions 并激活其 MCP 工具；`search`/`install` = 原 `search_registry`/`install`。`use` 后，后续 `tool list` 才会把该 skill 的 MCP 工具列出来；这仍然遵守原来的授权/激活规则。
- **agent 面默认机器输出。** `stdout` 只能有一个 JSON document；日志、进度、warning 都去 `stderr`；不要 ANSI color、交互式确认、分页器。人类调试加 `--pretty`（可配 `PAGER`）即可。不要在 banner 或“成功”提示里浪费 text token。
- **退出码至少区分：** `0` 成功；`2` 用法/参数非法；`3` 工具不存在或不在 allowed set；`4` 无权限/无活动 session；`5` 需要人工审批；`1` 工具执行失败（包括内部超时）。工具内部的 `toolErr` 也必须映射到非零退出码，原因见 §4.10.5。

`markus tool` 是同一个 `markus` binary 的子命令。建议在 `argv[1] === 'tool'` 时走一条只加载 tool 命令的精简入口，`--help` 本地快速返回；不要让每次 tool call 都走完整 CLI 的命令注册与懒加载路径。当前 Node 版 `node packages/cli/dist/index.js --help` 实测约 0.45 s；每次 tool call 加这个启动成本不理想。

#### 4.10.3 传输与身份：本地 gateway，不是新 REST

```
agent 的 shell_execute
  └─ markus tool call task_list --args-file -    （JSON on stdin）
       └─ 继承该 agent/session 的最短生命周期 env:
            MARKUS_AGENT_ENDPOINT=unix://…/agent-tools.sock  （Windows: named pipe）
            MARKUS_AGENT_TOKEN=<opaque capability token>
         └─ APIServer 进程内的 AgentToolGateway
              ├─ token → { agentId, orgId, sessionId, turnId, expiry }
              ├─ 实时重算 allowed tools（pack/scenario/worker 状态）
              ├─ 同一 Agent tool 执行器：上下文、写锁、审批、活动日志、offload
              └─ 返回 { status, success, data, meta }；失败 → 非零 exit code
```

- **传输**：同机优先 Unix domain socket（macOS/Linux）或 named pipe（Windows），权限 `0600`、只在用户目录下；不新开公网端口。仅为`curl`调试可以提供 127.0.0.1 的 HTTP 绑定，但必须同时要求 Bearer token，并拒绝非 loopback。默认 agent 入口不提供 HTTP。
- **身份**：`MARKUS_AGENT_TOKEN` 是 **agent/session 的短期 capability token**，不放进 `argv`。token 只证明「是谁」，**不是**一份可扩权的权限表：服务端每次根据活体 agent 的 pack、scenario、allowed tools 状态重新计算可用工具。token 要能按 session 撤销、按 turn 过期；轮换时不改变 agent 记忆。
- **env 注入**：`shell_execute` 目前把 `{ ...process.env }` 给子进程（[`shell.ts`](../../packages/core/src/tools/shell.ts#L256-L266)），持久 shell 也合并 `process.env`（[`shell-session.ts`](../../packages/core/src/tools/shell-session.ts#L699-L709)）。改造时要能在**单个 agent 的 shell 会话 / 单次调用**上叠加这两个变量，而不是改服务进程的全局 env；否则所有 agent 共享同一把钥匙。`MARKUS_AGENT_TOKEN` 被 `printenv` 看到也无法完全避免（模型能执行 shell），但至少换一个暴露面不能拿到 user cookie、admin token、provider key。更稳的做法是让 CLI 读一只 `0600` 的 token 文件 / fd，让 env 里只留 socket 路径。
- **不要把 `markus_token` JWT 或 `MARKUS_API_KEY` 塞给它。** 前者是 owner/member 的人类会话（跨 agent 全权），后者当前没有服务端验证分支。agent token 不应能调用 `start` / `auth` / `users` 等 admin 路由。
- **上下文绑定**：token 要绑定到发起 `shell_execute` 的那个 agent 与 session（以及可选的 turn / invocation id），gateway 只在这个活体上下文里执行。不能在背景任务或另一个 agent 的 shell 中拿同一个 token 调用；`background_exec` 的子进程如果要在 turn 结束后继续调 tool，需要单独的、更短、只读或特定能力的长生命周期 token 设计，不要默认复用主 token。
- **运行时环境**：在 Desktop / 自托管 / 远程实例中，`markus` 要在 PATH 且 `markus tool` 子命令可用；Windows 的 quoting、PATH、named pipe 都要测。环境不存在时 `shell_execute` 返回明确错误，模型不能把它当「已执行」。

#### 4.10.4 服务端：只保留一个工具执行点

gateway 不能直接改 DB，也不能另写一套工具实现。它要调用与 native tool 完全相同的执行路径。当前 `Agent.executeTool` / `executeToolInternal` 是 private（[`agent.ts`](../../packages/core/src/agent.ts#L10928-L10956)），需要正式的受控入口（例如 `AgentToolService.invoke(name,args,{sessionId,source:'cli',parentToolCallId})`），把这些步骤包起来：

1. registry handler 与 dispatch-only 分支（`notify_user`、`request_user_input`、`end_turn` 等）都从同一个派发表走；否则 gateway 调用会和 native 调用产生不同的行为。
2. **allowed-tool / pack / scenario / work-entity 检查**：`task_submit_review` 在 free chat 仍必须被拒绝；`rest` 仍在 loop 才可用；skill MCP 仍要先被激活。
3. **当前 session / task context**：`taskAsyncContext`、当前 task、当前 activity、当前 session；gateway 不是在一条新的 HTTP 请求里凭空造一个 context。
4. **写锁与并发**：按现有 write-lock 资源域串行；`task_submit_review` 这类 action 的 lock 和 ledger 也照旧。
5. **审批**：调用同一个 `approvalCallback`；不能在 gateway 里自动放行，也不能把「需要审批」变成成功。审批可能比 `shell_execute` 的 timeout 更久（默认 60s、最大 30 分钟，见 [`limits.ts`](../../packages/shared/src/limits.ts#L847-L856)）。因此要二选一：
   - 让 `shell_execute` 在等待审批时不被 timeout 杀掉（要显式修改 timeout 语义，风险较大）；或
   - gateway 立即返回 `status:"approval_required"` + `approval_id`，提供 `markus tool call --resume <approval_id>` 之类的后续调用协议，由模型在审批结果到达后再继续（更干净，但增加一个状态）。
   **首期这一批先不迁有审批的写工具**，把它们留在 native 面，避免在网关里临时捏一个 block 流程。
6. **活动 / 审计**：除了外层 `shell_execute` 的 activity，还要记录 inner tool 名、参数摘要、结果、耗时、审批 id，且把它挂到当前 turn。否则 UI 看到的全是 shell，`requirement_action` 的「本轮是否有行动」等守卫会失效（见 §4.7）。
7. **结果**：继续走 `toolOk`/`toolErr` envelope、`isToolErrorResult`、大结果 offload 与预览上限。gateway 返回的是内层结果；`shell_execute` 再包一层 stdout。
8. **禁止递归**：`shell_execute` 本身是 NATIVE（不进 `tool list`），gateway 不应允许调用它；若误允许，需有调用深度上限。`spawn_subagent` 这类会再调用模型的工具也应有深度/预算上限。

> 一句话：**native 工具和 CLI 工具不是两条实现，是同一实现的两个入口**。CLI 化只改变「schema 是否出现在模型工具面」，不改变「工具怎么执行」。

#### 4.10.5 结果、错误与可观测性

- **外层的 `shell_execute` 只信 exit code。** CLI exit 0 但 stdout 是 `{"status":"error"}` 时，`shell_execute` 会把它包成 `{status:'success', stdout:…}`，`isToolErrorResult` 看不到内层错误（[`result.ts`](../../packages/core/src/tools/result.ts#L22-L52)、[`shell.ts`](../../packages/core/src/tools/shell.ts#L200-L250)）。所以 `markus tool call` 必须在 tool error 时 **exit 非 0**（同时保留 JSON 的 `error`/`hint`）。或者在 `shell_execute` 加一个专门的 `markus tool` 结果解析分支；推荐前者，简单、可测。
- **结果里带 `inner_tool` 和 `duration_ms`**，供日志/活动/证据层识别。模型在 `shell_execute` 的参数里只能看到 command；所以 gateway 自身的记录和返回值是唯一可信的来源。
- **截断/offload：** 沿用现有 `TOOL_RESULT_OFFLOAD_CHARS` 等规则；CLI 不要把完整大输出以 ANSI/表格重排后塞进 stdout；给 agent 的 JSON 最好原样返回工具 envelope，`jq` 由模型/脚本自己处理。
- **可观测性指标**：`toolDefTokens`、`cacheRead/input`、`envelopeChanged`、`firstDiffIndex`、每次 call 的 `inner_tool`、错误码、审批等待时间、`shell_execute` 超时次数。把「native 和 CLI 两条路」在测试里做等价断言（同一输入下 result envelope、错误分类、allowed/approval 判定一致）。

#### 4.10.6 Prompt、selector 与 skill 的连带改动

- 删除 [`context-engine.ts`](../../packages/core/src/context-engine.ts#L995) 的「Built-in tools over CLI」整句；改为一个很短的 `## Agent tools` 约定，类似：`业务操作统一走 markus tool list/describe/call；先 list/describe 再 call；不要猜参数。` 全篇搜索 `discover_tools` 的 12 处 prompt 文本（在 `context-engine.ts`）与 `agent.ts` 的相关说明、scenario 提示、`task_submit_review` 等强制调用指引，引用到 CLI / 新能见性。
- `ToolSelector` 不再把 142 个业务工具送入 `LLM tools`；`TOOL_DEF_CORE_KEEP`、action tools、keyword groups、recent/sticky、`discover_tools` 的规则对 CLI 工具退化为**授权/目录**，不是 prompt 选择。不要从 registry 删除 handler；它们仍是 gateway 的执行体。
- `discover_tools` 从广告面退役（mode 能力拆到 `markus tool list` 与 `markus tool skill …`）。保留一个不广告的兼容别名可以防止旧 session 卡住，但新 session 不应出现。`discover_tools.description` 里那 2.3k 字 skill 目录自然消失。
- skill instructions：`markus tool skill use <name>` 返回 instruction 文本，作为普通 tool result 进入历史；同时 session 的 activated state 生效。MCP 工具列表和 `tool call <mcp_name>` 仍走 gateway；不要因为 MCP 动态就恢复「加载 schema」的旧机制——名单在 `tool list` 里，调用在 gateway 里。
- 测试面：`action-tool-reachability`、`task-lifecycle-tool-reachability`、`capability-packs`、`tool-selector` 里「action 必须出现在 schema」的断言改成 **gateway 可达 + schema 不再要求**；新增 `gateway-parity-test`、token 权限测试、审批流测试、跨 agent 拒绝测试。`toolLoopDetector` 的重复检测要看 `inner_tool`（否则重复 `shell_execute` 字符串会误报/漏报）。
- version/兼容：`TOOL_SURFACE_VERSION` 需要 bump 一次以丢弃旧 session 里持久化的 43-tool frozen schema；但这是所有会话一次性冷启动，作为迁移成本要提前说明。不要在同一 session 中途在 native 与 CLI 之间切换（切换本身就是一次 cache 大 miss）。

#### 4.10.7 安全清单（上线前必须回答）

- token 不是人类 JWT；没有 owner 权限；不能调用 admin、用户管理、server control；
- 每个 agent/session 独立 token；不得写进全局 `process.env`、argv 或 URL query；
- socket / named pipe 权限 0600；回环 HTTP 只在显式打开时存在；
- gateway 的授权每次从活体状态重算，不信任 token 里自报的 allowed tools/agentId；
- 工具调用仍经过 approval、write-lock、path policy、output offload、activity 日志；
- `list/describe` 也要按 allowed set 过滤，不泄漏其他租户/agent 的能力；
- 失败模式和日志不得包含 token / provider key；agent 输出中的 secret 要被现有 sanitizer 处理；
- 沙箱 / 出网控制：agent 能 shell 就能 `printenv`；env token 只能降低「无意泄露」，不能防 prompt injection。

#### 4.10.8 「env 中注入凭证」具体要改哪里（避免以为是零成本）

- `shell_execute` 的一次性子进程现在用 `env: { ...process.env }`；持久 shell 在创建时也复制 `process.env`。需要让 shell 层接受 `per-agent env overlay`（至少 `MARKUS_AGENT_ENDPOINT`、`MARKUS_AGENT_TOKEN`）；持久 session 创建/重建时要更新，防止 A 的 session 复用 B 的 env。
- token mint 必须在 turn 上下文里发生（agentId + current session + scope）；`setCurrentSessionId`、session switch、compaction 之后要重新绑定。跨会话的 token 应失效。
- Web UI / Desktop / CLI/agent Manager 三个入口都要走同一 mint 路径；不要只在「CLI start」的一条分支里实现。
- 旧 `markus` CLI 的 global `--api-key` 选项不适用于 agent 入口；在 agent binary 里不要渲染这个选项。
- 这段改完之前的现状是：**并没有 per-agent CLI 凭证；`MARKUS_API_KEY` 也没有被 API 校验**。所以「把环境变量内置」不是配置问题，是新的认证/授权面。

### 4.11 迁移顺序与验收

> 2026-12-24 后续决定：**不保留 native 模式，不做 transport 开关/灰度**。本节的分批与开关设计保留为当时的评估过程；实际落地为始终 CLI-only（§9）。

按「schema 收益 ÷ 调用频率」排序，先迁高收益低风险的读工具，再迁写工具，最后才切换 prompt。不要一开始把 43 个 schema 全删。

| 批次 | 范围 | 通过条件 |
|---|---|---|
| P0 网关 | gateway、token、CLI `list/describe/call`、同一 dispatcher；仍 **不**改模型可见面 | 同一输入 native 与 CLI 的 result/错误/审批判定一致；跨 agent 拒绝；socket 权限；可手工用 shell 调用 |
| P1 只读 | `recall_activity`、`memory_search/list/stats`、`kb_*`、`deliverable_search/list`、`project list/get/stats`、`milestone_list`、`task_list/get`、`requirement_list/get`、`team_list/status`、`workflow_list/status`、`check_mailbox`、`list_waits`；`file_read/grep_search/glob_find/list_directory`、`web_*` 先评估（调用频率高，可晚一点） | 命令参数通过 describe 拿到；对读工具与 native 输出逐项 parity；不引入额外 approval |
| P2 普通写 | `memory_save/update/organize/curate`、notebook、`task_create/update/comment/note/assign`、`deliverable_create/update`、`requirement_comment`、goal、`session` 的读操作等 | 写锁 / 审计 / action evidence 对得上；重复调用有 idempotency / 不重复副作用；不误放开 work-context gating |
| P3 敏感 / 需审批 | `project create/delete/update`、`package_install`、`hub_install`、llm settings、agent/team stop/start、workflow create/update/delete、`session` 的 compact/purge 等 | 先解决 §4.10.4 的 approval 协议；只迁有审批闭环的；高风险仍可永久保持 native |
| P4 切换 | 对选定 cohort 从 `ToolSelector` 删掉已迁工具 schema；删 `discover_tools` 的广告；改 prompt；`TOOL_SURFACE_VERSION` bump | `toolDefTokens` 降到目标；`discover_tools` 调用→0；`envelopeChanged` 不再由能力发现触发；任务成功率、步数、HITL 不退化 |

灰度方式：

- ~~用 agent 级 / session 级的配置开关（如 `toolTransport: 'native' | 'cli'`）~~ — 后续决定不做开关，直接 CLI-only。
- 先选 1 个低频内测 agent / 1 个非关键 task 流程做 A/B；比较同任务的 `toolDefTokens`、`cacheRead/input`、总 steps、工具错误率、耗时。单次实测 43→44 的 cache 损失是 321k（旧记录），今天是 598 次里 9 次变更、约 45 万额外 miss；**用这两个口径一起看**，不要只看总 hit。
- 验收里补一个「无 schema 变更」的断言：从 turn 开始到结束，除原生控制面固定集合外，任何 `buildToolDefinitions` 的输出字节不变；`toolSchemas` 不再持久化增长的 142 个工具。

> 注：本节的 142/19/1 来自附录 A 的目标分类；其中 `session`、settings、workflow 等工具的「某个 action 是否敏感」需要在 gateway 层按 operation 再做一次门禁（仅靠 tool name 过滤不够细）。


---

## 5. 建议

**先做决策、再做一个薄网关原型**（已按 §9 实施；下面保留为设计与验证顺序）：

1. **先改策略**：明确哪些工具保留 native，哪些走 gateway；同步改系统提示的「NEVER run markus CLI」、相应 skill 文本和测试。没有这一步，模型不会按新路走。
2. **做一个 per-agent 工具网关**：先选只读、低风险、schema 占比高的族做 slice（例如 `recall_activity`、`memory_search/list/stats`、`kb_*`、`deliverable_search/list`、`project list/get/stats`、`task_list/get`；`session` 只有 list/get/status 先算只读，compact/purge 分到后批），不要一开始碰写任务和审批；观察步骤数、错误率、cache 命中是否真的改善。之后再做少量写工具（`task_create`、`task_comment` 等），验证 action evidence 与审批。
3. **出口和协议**：`markus tool list / describe / call` + `--json` + stdin 参数；gateway 必须调用同一个 `Agent.executeTool`（走现有 task context、权限、写锁、审批、审计、offload）。token 不能落到全局 env / argv；用户 cookie 不能作为 agent 凭证。
4. **保留 native 的最小面**：`shell_execute` + HITL（`request_user_input` / `notify_user` / `end_turn`）以及不能文本化的能力（`view_image` / `generate_image`、UI、terminal）和 runtime 调度（`schedule_wakeup` / `cancel_wakeup` / `set_heartbeat_interval` / `rest`）。这组本身也要重写 prompt，避免和 CLI 工具描述互相矛盾。
5. **指标**：每次请求的 `toolDefTokens`、`cacheRead/input`、`envelopeChanged` / `firstDiffIndex`、`toolCount` 变更事件、每任务 tool call 次数、失败重试次数、端到端时延、HITL 次数。成功标准不是「hit 100%」，而是「固定前缀变小 + 单次发现不再触发整段 miss + 任务成功率/步数不退化」。
6. **最后再决定**是否值得编写 provider 的 deferred-loading adapter（D）。如果多数用户走 `deepseek-flash` 的 Anthropic/Responses 或 Anthropic 模型，D 可能比 CLI 更合适；如果跨 provider、还要人类/脚本共用 CLI，B 的通用网关更合适。

**不建议**：
- 直接让 agent curl 现有 REST API；
- 把 `MARKUS_API_KEY` 或用户 cookie 放进全局环境；
- 为 162 个工具手写 162 个别名命令；
- 在没改提示词策略前就做 CLI 适配（模型被要求不要用）；
- 只把 `discover_tools` 的 on-demand 长尾迁走就宣称「工具面已经小了」（top 10 才是 57.7% 的 token）。

---

## 6. 外部参照

- Anthropic，[Code execution with MCP: Building more efficient agents](https://www.anthropic.com/engineering/code-execution-with-mcp)：把 MCP 工具做成可读文件/代码 API，按需读取定义；文中案例 150k → 2k tokens。它同时提醒代码执行需要沙箱、资源限制和监控。
- Anthropic，[Introducing advanced tool use for Claude](https://www.anthropic.com/research/advanced-tool-use)：Tool Search Tool 的 `defer_loading`；示例 5 个 MCP server 约 55k → 8.7k tokens（85% 减少）；文档明确说 deferred tools 初始不进 prompt，加载后追加到上下文，不破坏 prompt caching。
- DeepSeek，[Tool Calls — Deferred Tool Loading](https://api-docs.deepseek.com/guides/tool_calls#deferred-tool-loading)：Anthropic API / Responses 支持，Chat Completions 不支持；`deepseek-flash` 支持、`deepseek-v4-pro` 忽略；加载后追加到历史，缓存前缀保持有效。
- DeepSeek，[Context Caching](https://api-docs.deepseek.com/guides/kv_cache)：缓存按前缀匹配，`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 是官方指标。
- Anthropic，[Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)：缓存层级 `tools → system → messages`；修改某层会使其后层级失效。
- OpenAI，[Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)：可缓存前缀包含工具定义，命中按完全相同的前缀。
- Mak et al.，[Is Bash All You Need? An Empirical Study of Tool Interfaces for Enterprise Digital Worker Agents](https://arxiv.org/abs/2609.11999)（2026-09）：在其两个 enterprise benchmark 里，bash-only 比 typed tools 分数更高、用 19–72% 更少 token；前提是任意执行可以被隔离。这是「CLI-first」的方向性证据，不是 Markus 的实测，也不能忽略它的安全前提。

---

## 7. 复现注记

- 工具数量：按 `packages/core/src/tools/` 的工具 name 定义 + `ToolSelector.pushUnique` 的名字去重统计；`terminal__*` 按实际前缀计；不把 26 个 chrome-devtools 浏览器 descriptor 或 skill 工具算入。`request_user_approval` 是仍在 dispatch 的旧别名，不是广告出来的工具。
- token：`getDefaultTokenCounter().countTokens(JSON.stringify(tool))`，按整组数组再次计数会因 framing 有几个 token 差异；报告用整组值 14,509，旧记录 14,436，差异来自快照/计数口径，不影响结论。
- 当日日志统计：对每个 `(sessionId, agentId)` 按 timestamp 排序，取 `discover_tools` 响应后的紧邻下一次调用；`uncached = inputTokens - cacheReadTokens`；「多付」= 后一未缓存 − 前一未缓存。这是估计，不是因果实验。
- 文档中的 session id 只出现在引用旧记录处；本机新取样没有带出原始 id。

---

## 8. `markus` CLI 改造前功能盘点（历史）

> 本节记录 **2026-12-24 实施前** 的 `markus` CLI 功能；改造后的现状见 §9。§4.10 的 `markus tool …` 是新增子命令；不要把两者混成一个东西。改造前的 `markus` 是运维 / 初始配置 / 少量管理 API 客户端，不是 agent 的通用工具入口。

### 8.1 顶层命令

`markus` 是单 binary、npm 包 `@markus-global/cli`（[`package.json`](../../packages/cli/package.json)），根命令带 `-v`/`--version`、`-h`/`--help`。`registerCommands()` 在 [`index.ts`](../../packages/cli/src/index.ts#L47-L69) 里（改造前）注册下列命令：

| 顶层命令 | 主要功能与常用子命令 | 实际运行位置 |
|---|---|---|
| `markus start [--setup]` | 启动 Markus server（API + 浏览器界面在默认端口 8056）；没有配置时自动跑 quick init；`--setup` 强制重跑初始化向导 | 本机常驻进程 |
| `markus init` | 初始化向导：设置 provider、API key、端口；支持 `--force`、`--non-interactive`、`--provider`、`--api-key`、`--port`、`--import-from <platform>`、`--auto-connect`。写 `markus.json` / `.env` | 本机配置文件 |
| `markus model` | 交互或非交互配置 LLM provider、API key、模型、默认 provider、凭据池 label；`--provider`、`--api-key`、`--model`、`--default`、`--pool-label` | 本机配置文件；可能调用 provider 验证 key |
| `markus models [provider] [--offline]` | 向 provider 查询模型目录并展示；`--offline` 只看已配置的模型 | 本机 + provider API |
| `markus doctor [--fix] [--verbose]` | 检查配置、环境、provider 连通性等并尝试修复 | 本机 + 网络 |
| `markus auth` | LLM API 凭据池：`list`、`add <provider>`（`--key`、`--label`、`--model`、`--no-validate`）、`remove <provider>`、`reset [provider]`、`validate [provider]` | 本机配置文件 |
| `markus update [--check] [--version <ver>]` | 更新已安装的 `markus` CLI（npm 包） | 本机 + npm / GitHub |
| `markus install <platform>` | 安装外部 agent 平台并连接到 Markus；`--org-id`、`--agent-name`、`--skip-install`、`--skip-init`、`--skip-connect` | 本机安装流程 |
| `markus agent` | HTTP API 客户端：`list`、`get <id>`、`message <id> -t <text>`、`chat <id>`（交互式） | Markus HTTP API（`createClient`） |
| `markus task` | HTTP API 客户端：`list`、`show <id>`、`deps <id>`、`context <id>`、`note <id>`、`comment <id>`、`progress <id>` | Markus HTTP API |
| `markus requirement`（别名 `req`） | HTTP API：`list`、`show <id>` | Markus HTTP API |
| `markus project` | HTTP API：`list`、`show <id>` | Markus HTTP API |
| `markus skill` | **本机** skill 生态：`list`、`import <path>`、`export <name>`、`formats`；读写 `~/.markus/skills`、模板目录和外部格式（skills.sh / SkillHub / OpenClaw / SOUL.md / AgentScope / MCP） | 本机文件系统，不走 agent tool gateway |
| `markus admin system` | `status`（/api/system/status + /health）、`emergency-stop`（全 agent 立即停止）、`version`（版本 / git 状态 / 更新检查）、`update`（git pull + rebuild；`--dry-run`） | status/emergency-stop 走 HTTP；version/update 为本地/git |
| `markus admin supervise` | 看门狗：子进程启动 server，崩溃 / OOM 自动重启；`--port`、`--config`、`--max-restarts`、`--backoff` | 本机进程 |

`markus help` 与各层的 `--help` 是 Commander 自带能力。未在上面列出的 `approval-card`、`outbound`、`im-inbound-origin` 等模块是内部调用辅助，不是用户可直接调用的顶层命令。

### 8.2 全局选项与运行时环境

[`packages/cli/src/index.ts`](../../packages/cli/src/index.ts#L24-L38) 定义（改造前的全局选项；`--server` / `--api-key` / `--json` 现为隐藏的 break-glass 用）：

| 选项 | 含义 | 注意 |
|---|---|---|
| `-s, --server <url>` | API base URL | 默认 `MARKUS_API_URL`，否则 `http://localhost:8056`；只对使用 `ApiClient` 的命令生效 |
| `-k, --api-key <key>` | API key | `ApiClient` 把它发成 `Authorization: Bearer …`（[`api-client.ts`](../../packages/cli/src/api-client.ts#L104-L109)）；**当前服务端的 `getAuthUser` 不读这个头**（§4.2），所以不能把它当可用凭证 |
| `--json` | JSON 输出 | 通过 `setGlobalJson()` 影响支持它的命令；适合脚本，但不是统一的 JSON Schema |
| `-c, --config <path>` | `markus.json` 路径 | 目前 `start` / `supervise` 会显式使用；`model` / `auth` / `doctor` 等多处代码仍调用 `loadConfig(undefined)` 走默认路径，别假设全局处处生效（这是现状的不一致） |
| `-p, --port <number>` | server 端口覆盖 | `start` 用；不是所有命令都读 |
| `-v, --version` | 版本号 + 更新检查 | 在 Commander 之前处理，可能访问网络 |

**env 加载**：CLI 启动时调用 `loadEnvFile()`（[`env.ts`](../../packages/shared/src/utils/env.ts#L63-L73)），从 `~/.markus/.env`（可信）加载，然后才是当前目录 `.env`（不可信文件里的 secret key 会被跳过）；已存在的 `process.env` 不覆盖。这意味着：

- `MARKUS_API_URL` / `MARKUS_API_KEY` / provider 的 API key 会从 `.env` 进入 CLI 进程环境；这与未来给 `markus tool` 的 `MARKUS_AGENT_TOKEN` 是两套东西。
- `.env` 是 human 配置存储；**不要**把 per-agent 的短期 token 写回这里，也不要把它当作 agent 授权。

### 8.3 按「执行层」重新归类（避免混淆）

| 类别 | 命令 | 谁是入口 | 对 agent 的意义 |
|---|---|---|---|
| 安装 / 生命周期 | `start`、`init`、`update`、`install`、`admin supervise`、`admin system update` | 人类运维 | 永远不进入 `markus tool`；agent 只有 `shell_execute`，但提示和 gateway 不会把这组列为工具 |
| 本机配置 / 凭据 | `model`、`models`、`doctor`、`auth`、`skill`（import/export/list/formats） | 人类运维 | 不走 gateway；其中 `markus skill` 是**本机 skill 文件**的命令，与 §4.10 的 `markus tool skill` 不是同一个范围 |
| 人类 REST 客户端 | `agent`、`task`、`requirement`、`project`、`admin system status/emergency-stop` | 登录的人类用户（cookie 会话）或 `AUTH_ENABLED=false` 的 loopback 便利模式 | 不能作为 agent 工具接口；它们调用的是资源 API，不是 `Agent.executeTool` |
| Agent 工具面（提议新增） | `markus tool list/describe/call`、`markus tool skill …` | 持有 per-agent token 的 agent shell | §4.10 的新 namespace，必须经 gateway 与同一执行器 |

所以「`markus` 的命令」不是「agent 的工具」。当前 `markus task list`、`markus agent message` 等是**人类操作**命令，不能因为它们的名字和 `task_list` 等工具相似就当成 agent 工具：它们缺少 agent 的 allowed-tools/pack/scenario 授权、当前 task/session 上下文、写锁和工具层审计；而且它们依赖的 HTTP 认证目前对 CLI 根本不成立。**新方案里 agent 只能通过 `markus tool call <name>`，而不是 `markus task …`。**

### 8.4 建议：human CLI 也收口，业务入口应删除

§8.1 里的大部分命令是“功能齐全的 CLI”时代的产物：它们和 Web UI、agent tool gateway 三套并存，长期会漂移。既然现在所有业务能力都要以 `markus tool` 为唯一 agent 入口，**human CLI 就不该再保留一套业务 CRUD 入口**；人类在 Web UI 里操作，或者直接让 agent 用工具去做。

| 现有入口 | 建议处置 | 原因 |
|---|---|---|
| `markus agent`、`markus task`、`markus requirement`、`markus project` | **删除** | 与 Web UI / agent tool 重复；没有 agent 的上下文、allowed-tools、写锁、审计；API 认证还对 CLI 不成立（§4.2） |
| `markus skill`（human skill 文件管理） | **删除或移出日常入口**；如保留也只能是开发工具 | 与 agent 的 `markus tool skill …` 容易混淆；import/export 是开发流程，不是运维命令 |
| `markus model`、`markus models`、`markus auth`、`markus init` | 合并为**一个最小的首次设置**，或完全放到 Web 设置页/环境变量 | 四个命令的选项矩阵重复；凭据和 provider 配置不需要在 CLI 里长成第二套 UI |
| `markus install <platform>` | 从核心 CLI 移除，放到安装文档/外部脚本 | 一次性集成辅助，不是日常命令 |
| `markus admin system status / emergency-stop / version / update` | 折叠到最小生命周期（`status`、`stop-all`）；`version` 用 `--version`；`update` 用 `markus update` | `admin` 嵌套层级和重叠入口太多；git rebuild 是开发者工具 |
| `markus admin supervise` | 保留为**隐藏的内部命令** | 自托管/systemd 的进程守护需要；不需要在普通帮助里宣传 |

### 8.5 建议的目标态：很小的一套 `markus`

| 角色 | 目标命令 | 说明 |
|---|---|---|
| 启动 / 首次设置 | `markus start [--port <n>] [--setup]` | **唯一常用的 human 入口**：启动 API + UI；首次无配置自动初始化；`--setup` 可重跑；复杂 provider 配置走 Web UI / 环境变量 |
| 自检 | `markus doctor` | 只读诊断；可保留 `--verbose`，不要再造 `--fix` 之类的分支 |
| 升级 | `markus update [--check]` | 只升级 CLI 安装包 |
| 标准选项 | `markus --version`、`markus --help` | `--version` 不再顺带自动联网检查（或明确写文档） |
| 应急（可选） | `markus stop --all` 或保留 `admin system emergency-stop` | 这是 UI 不可用时的逃生门；不要把它扩成别的管理接口 |
| 内部 | `markus admin supervise`（可进一步简化为 `markus supervise`，hidden） | 仅给进程管理器用；不必出现在普通人的 `--help` |
| Agent | `markus tool list / describe / call`、`markus tool skill …` | 只给 agent / gateway 用；human 不需要学 |

**不要保留**：`agent`、`task`、`requirement`、`project`、`skill`、`model`、`models`、`auth`、`init`、`install` 以及 `admin system` 的大部分子命令。它们不是“以后再加”，而是建议下线；人类需要业务操作时，进入 Web UI，或者在对话里让 agent 调 `markus tool`。

### 8.6 收口时的约束

- **先打 deprecation，再删**：让命令输出「请改用 Web UI / 让 agent 用 `markus tool …`」；跑一个版本后再移除，避免脚本静默失败。
- **不要为迁移再造第二套 human wrapper**：业务能力只留 gateway；human UI 直接调用同一份后端能力；命令行人工自动化可以改走 agent 的对话。
- **凭据/配置只留一处**：`~/.markus/.env` / Web 设置是 canonical；不要再把 `auth` / `model` / `init` 的各自选项逻辑复制三遍。`-c/--config` 的「只对 start/supervise 生效」不一致要随收口一起修掉（§8.2）。
- **安全入口保留**：`start`、`doctor`、`update`、可选 `stop --all` 是启动/诊断/应急的最小集合；`supervise` 隐藏。装完就再也管不了的 CLI 不是简化。
- **Agent 入口与 human 入口仍用同一个 `markus` binary**，但只有 `markus tool …` 属于 agent namespace；不要把 top-level `agent` / `task` 等命令恢复回来当作「方便」。


---

## 9. 实施记录（worktree `feat/agent-tool-cli`）

本节记录 2026-12-24 在同一 worktree 中落地的代码；上面的 §1–§8 是调研与设计记录，实施状态以本节为准。

### 9.1 已实现

- **Core gateway token registry** — 新增 [`agent-tool-gateway.ts`](../../packages/core/src/tools/agent-tool-gateway.ts)：进程内 opaque `mkt_*` token、`agentId + sessionId` 绑定、默认 30 分钟 TTL、撤销/清理、endpoint env 生成。token 只证明“是谁”，权限由 gateway 每次从活体 agent 状态重算。
- **Shell 注入** — [`shell.ts`](../../packages/core/src/tools/shell.ts) 与 [`shell-session.ts`](../../packages/core/src/tools/shell-session.ts) 为 `shell_execute` 子进程注入 `MARKUS_AGENT_ENDPOINT` / `MARKUS_AGENT_TOKEN`；一次性 spawn 走 env 对象，持久 shell 在每条命令前 `export`（Windows `set`）。token 不进 argv，不写 `.env`。
- **APIServer gateway** — [`api-server.ts`](../../packages/org-manager/src/api-server.ts) 新增 `/api/agent-tools/list`、`describe`、`call`、`skill` 路由：接受 `Authorization: Bearer <mkt_…>`，不认 web cookie；不按来源地址判断权限，server bind 地址决定网络可达性。调用进入同一 `Agent` 执行路径。server `start()` 把实际监听端口写入 gateway endpoint 环境。
- **Agent 执行入口** — [`agent.ts`](../../packages/core/src/agent.ts) 新增 `getGatewayToolCatalog`、`invokeGatewayTool`、`invokeGatewaySkill`，并保存 shell 调用时的 worker workspace（HTTP 回调不继承 ALS，必须显式 `sessionWorkspaceStore.run`），避免并发 worker 取错 `activeScenario` / `task` / `session`。gateway 仍走 `executeTool`：profile 白名单、写锁、审批回调、活动日志、结果 offload 均保留；`allowedTools` 的 per-turn 交集也记入 workspace。模型回合的 scenario/work-context/loop 选择门禁不用于 gateway：调用者显式传参（如 `task_id`），由工具 schema 校验。`markus tool skill use` 负责注入说明并注册 MCP 工具；gateway 不再另加 sticky 激活门禁（`discover_tools` 已退场，所有已注册业务工具可直接 list/describe/call）。
- **CLI `markus tool`** — 新增 [`commands/tool.ts`](../../packages/cli/src/commands/tool.ts)：`list`、`describe <name>`、`call <name> --args-file -` / `--args`、`skill list|describe|use|search|install`。agent 面只读 `MARKUS_AGENT_ENDPOINT` / `MARKUS_AGENT_TOKEN`（或 `MARKUS_AGENT_TOKEN_FILE`）；支持错误码映射（401/403→4、404→3、tool error→1）。
- **CLI-only tool face** — native 模式已删除（pre-1.0 不做 API 兼容）。`buildToolDefinitions` 始终只留下控制面 native tools，补回被 selector 延迟的 native 工具（`view_image`、`generate_image`、terminal 等，按原 scenario gate），移除 `discover_tools` 和非 native 业务 schema。`handleDiscoverTools` 的输出、系统 prompt 的 discover/内置工具说明已全部切到 `markus tool`。`TOOL_SURFACE_VERSION` 4→5：旧会话的 native `toolSchemas` 不再被采信（历史消息照常读取/展示），下一次请求重建 CLI-only face。
- **Human CLI 收口** — `index.ts` 顶层只注册 `start`、`init`、`doctor`、`update`、`tool`；`admin` 隐藏为内部监管入口（`system` 子命令仍可用作 break-glass，`supervise` 可用）。不再注册顶层 `agent`、`task`、`requirement`、`project`、`skill`、`model`、`models`、`auth`、`install`。相关模块文件保留，可被测试/工具直接 import，但不再是 CLI 顶层命令。
- **历史数据** — 没有做数据库迁移：历史会话记录、消息、tool_calls、旧 `toolSchemas` 原样保留可读可显示；新请求的 tool face 由代码重新计算，不再被旧 schema 冻结。旧 `discover_tools` 记录仍可展示，只是不再提供给模型。

### 9.2 运行方式

直接 `markus start`，不需要任何开关。典型 chat 面的业务工具已从 schema 消失，agent 通过已有的 `shell_execute` 调 `markus tool list/describe/call`；native 模式不再存在。重启后旧的 per-process token 自动失效；历史会话记录/消息仍可读可展示。

### 9.3 与设计的差距 / 已知限制

- **原生业务工具模式已删除**（pre-1.0，不做 API 兼容）；没有 per-agent/session 的 transport 字段，也没有回滚开关。
- **gateway 走 APIServer HTTP（默认 `http://localhost:8056`，复用 APIServer 端口），没有另开 Unix socket / named pipe**；是否跨机可达由 server 绑定决定，认证只靠 Bearer token。UDS 是更隔离的后续选项。
- **审批仍调用既有 blocking `approvalCallback`**；没有实现 `approval_required` + `approval_id` 的异步 resume 协议。CLI 调需审批的工具会在 shell 超时窗口内等待人工批准（30 分钟上限）；长审批仍需后续异步协议。
- **`discover_tools` 的代码仍在**（`invokeGatewaySkill` 复用 `handleDiscoverTools`），但它已不进模型 schema；`discover_tools.description` 中 skill 目录也随之消失。
- **token 生命周期是进程内 Map**：重启后全部失效，默认 30 分钟；没有持久化、也没有把 token 与单次 turn 的归属做额外滚动撤销。`getGatewayToolCatalog` / `invokeGatewayTool` 仍要求活体 agent 存在。
- **browser descriptor（chrome-devtools__*）和任意 MCP 工具没有被特别验证**：它们走同一 gateway 的 skill/registry 路径，但仍需 target codec 的 MCP 输出/图片语义在真实环境验证。
- **web token / human API 认证没有改造**：`MARKUS_API_KEY` 仍不是 server 验证通过的凭证；agent 只用 `MARKUS_AGENT_TOKEN`。
- **旧 session 的 `toolSchemas`**：可能仍保存旧 43-tool 结构（历史记录），但调用路径每次都会重新过滤成 native 控制面；不依赖旧 schema 是否正确。历史消息里的 `discover_tools` 等旧 tool call 仍能正常渲染。

### 9.4 验证

- `pnpm exec tsc -b packages/core packages/org-manager packages/cli` 通过。
- `pnpm exec vitest run --project node packages/core/test`：**358 个文件、4205 passed、14 skipped**（包含本 cut 的 `agent-tool-gateway`、`agent-cli-transport`、`shell-agent-gateway-env`）。
- 合并跑 `packages/core/test` + `packages/org-manager/test` + `packages/cli/test`：**539 个文件通过，6668 passed；1 个失败是 `commands-start-integration.test.ts` 的 `auto-runs quickInit when config is missing`**。该用例需要监听 8056，本机正在运行的 Markus.app 占用了该端口（`lsof` 已确认）；与 12-21 记录里的 pre-existing CLI integration timeout 同类，不是本 cut 的代码路径。新增 `commands-tool.test.ts` 5 个测试通过；`packages/org-manager/test/agent-tool-gateway.test.ts` 7 个测试通过；gateway/core 相关测试见上。
- 根 `pnpm typecheck` 仍会报 2 个 `packages/desktop` Electron 类型错误（`openAsHidden`、`wasOpenedAsHidden`，文件未在本 cut 改动）；packages/core / org-manager / cli 的类型检查通过。

---

## 附录 A：162 个工具逐项表

图例：**CLI** = 目标改由 `markus tool call <name>` 调用，并从 native schema 中移除；**NATIVE** = 保留在模型工具面；**RETIRE** = 目标删除，由 CLI 命令 + 网关取代。合计：**CLI 142、NATIVE 19、RETIRE 1**；NATIVE 里的 7 个 `terminal__*` 只在桌面端注册。

`CLI` 不等于「现在立刻删除」：迁移会按 §4.11 分批，在网关、权限和审计就位后再从 native 面移除。NATIVE 的理由在各表后给出。

### A.1 文件、Shell、搜索与联网（14）

| 工具 | 作用 | 目标 |
|---|---|---|
| `shell_execute` | 执行 shell 命令；可指定 cwd、timeout、持久会话。 | NATIVE |
| `file_read` | 读取文件；支持 offset / 行数 / 字节上限。 | CLI |
| `file_write` | 写入或覆盖文件；自动创建父目录。 | CLI |
| `file_edit` | 用精确字符串替换编辑文件。 | CLI |
| `apply_patch` | 一次提交跨文件的结构化 patch（改 / 建 / 删）。 | CLI |
| `grep_search` | 按正则搜索文件内容。 | CLI |
| `glob_find` | 按 glob 查文件名 / 路径。 | CLI |
| `list_directory` | 列目录条目、大小与类型。 | CLI |
| `web_fetch` | 抓取 URL 并抽取可读正文。 | CLI |
| `web_search` | 实时联网搜索。 | CLI |
| `web_extract` | 按选择器 / 模式从网页抽取结构化内容。 | CLI |
| `view_image` | 把本地图片附到下一次模型输入（image block）。 | NATIVE |
| `background_exec` | 后台执行 shell 命令，完成后回送结果。 | CLI |
| `process` | 管理后台进程：list / poll / log / kill / clear。 | CLI |

### A.2 记忆与笔记本（12）

| 工具 | 作用 | 目标 |
|---|---|---|
| `memory_save` | 保存一条 observation 到记忆缓冲。 | CLI |
| `memory_search` | 搜索 curated / observation / claims 记忆。 | CLI |
| `memory_update` | 更新 knowledge.md 的 curated 段（patch / append / replace）。 | CLI |
| `memory_list` | 列最近 observation（memory_search 空查询的别名）。 | CLI |
| `memory_delete` | 按 id 删除 observation。 | CLI |
| `memory_update_longterm` | 更新知识库段的别名 / 旧入口。 | CLI |
| `memory_stats` | 查看记忆预算、注入大小与条目统计。 | CLI |
| `memory_organize` | 把 observation 合并进 curated 段并移出缓冲。 | CLI |
| `memory_curate` | 在一次调用里批量整理 knowledge 与 notebook 条目。 | CLI |
| `notebook_upsert` | 写一个 notebook 键值条目（工作记忆）。 | CLI |
| `notebook_clear` | 按 key 清除或清空 notebook。 | CLI |
| `notebook_read` | 读取 notebook 条目。 | CLI |

### A.3 任务、需求、目标（23）

| 工具 | 作用 | 目标 |
|---|---|---|
| `task_create` | 创建任务（含描述、优先级、负责人、计划等）。 | CLI |
| `task_list` | 按状态 / 负责人 / 项目等筛选任务。 | CLI |
| `task_update` | 更新任务字段或状态。 | CLI |
| `task_get` | 获取任务详情（含 notes / deliverables / comments）。 | CLI |
| `task_request_approval` | 重新发起被打回任务的创建审批。 | CLI |
| `task_note` | 给任务时间线追加一条进展 note。 | CLI |
| `task_assign` | 把任务指派给某个 agent。 | CLI |
| `task_comment` | 在任务上发评论。 | CLI |
| `task_submit_review` | 提交任务成果，进入评审。 | CLI |
| `subtask_create` | 给任务建子任务。 | CLI |
| `subtask_complete` | 完成一个子任务。 | CLI |
| `subtask_cancel` | 取消一个子任务。 | CLI |
| `subtask_list` | 列出任务的子任务。 | CLI |
| `requirement_propose` | 提出新需求。 | CLI |
| `requirement_list` | 列出需求。 | CLI |
| `requirement_get` | 获取一个需求的详情。 | CLI |
| `requirement_update_status` | 推进 / 拒绝 / 取消需求状态。 | CLI |
| `requirement_update` | 更新需求内容字段。 | CLI |
| `requirement_resubmit` | 重新提交需求。 | CLI |
| `requirement_comment` | 在需求上发评论。 | CLI |
| `goal_create` | 创建 / 启用目标循环。 | CLI |
| `goal_update` | 修改目标循环配置（条件 / 迭代 / 开关）。 | CLI |
| `goal_status` | 查看目标与进度摘要。 | CLI |

### A.4 项目、里程碑、交付物、知识库（18）

| 工具 | 作用 | 目标 |
|---|---|---|
| `list_projects` | 列出项目。 | CLI |
| `get_project` | 查看项目详情（仓库、团队、治理策略）。 | CLI |
| `create_project` | 创建项目（需审批）。 | CLI |
| `update_project` | 更新项目设置 / 仓库 / 团队 / 策略。 | CLI |
| `delete_project` | 删除项目（破坏性操作；需审批）。 | CLI |
| `project_stats` | 项目任务与需求的状态统计。 | CLI |
| `milestone_list` | 列出项目里程碑及进度。 | CLI |
| `milestone_create` | 创建里程碑。 | CLI |
| `milestone_update` | 更新里程碑名称 / 描述 / 截止日。 | CLI |
| `milestone_delete` | 删除里程碑并解绑需求。 | CLI |
| `milestone_assign` | 把需求挂到里程碑或解绑。 | CLI |
| `deliverable_create` | 登记一个已经生成的文件 / 目录 / 交付物。 | CLI |
| `deliverable_search` | 跨团队搜索交付物。 | CLI |
| `deliverable_list` | 列交付物。 | CLI |
| `deliverable_update` | 更新交付物的元数据（状态 / 标题 / 摘要 / 标签）。 | CLI |
| `kb_search` | 搜索项目知识库文档。 | CLI |
| `kb_list` | 列知识库文档。 | CLI |
| `kb_read` | 按 reference 读取知识库文档全文。 | CLI |

### A.5 协作、团队、A2A（18）

| 工具 | 作用 | 目标 |
|---|---|---|
| `agent_list_colleagues` | 列出组织内的 agent（按团队分组）。 | CLI |
| `agent_send_group_message` | 向群聊 / 频道发消息，支持 @ 提及。 | CLI |
| `agent_create_group_chat` | 创建群聊。 | CLI |
| `agent_list_group_chats` | 列出群聊。 | CLI |
| `recall_context` | 补充读群聊 / 个人会话的历史上下文。 | CLI |
| `team_list` | 列出本团队成员。 | CLI |
| `team_status` | 查看团队成员状态、任务与 token。 | CLI |
| `delegate_message` | 在团队群聊里给某成员发委派消息。 | CLI |
| `task_check_duplicates` | 检查任务板重复任务。 | CLI |
| `task_cleanup_duplicates` | 取消重复 pending / assigned 任务（保留最旧）。 | CLI |
| `task_board_health` | 任务板健康概览（积压、过期、负载）。 | CLI |
| `team_update` | 修改团队名称 / 描述。 | CLI |
| `agent_update` | 修改团队成员显示名。 | CLI |
| `agent_stop` | 停止一个团队成员 agent。 | CLI |
| `agent_start` | 重新启动一个已停止的团队成员。 | CLI |
| `list_teams` | 列出组织中的团队。 | CLI |
| `team_stop` | 停掉一个团队的全部 agent。 | CLI |
| `team_start` | 启动一个团队全部已停的 agent。 | CLI |

### A.6 包与 Hub（4）

| 工具 | 作用 | 目标 |
|---|---|---|
| `package_list` | 列出可安装的 agent / team / skill 包。 | CLI |
| `package_install` | 把包安装到当前组织（高影响包需审批）。 | CLI |
| `hub_search` | 搜索 Markus Hub 上的包。 | CLI |
| `hub_install` | 从 Hub 下载并安装条目。 | CLI |

### A.7 模型与设置（12）

| 工具 | 作用 | 目标 |
|---|---|---|
| `llm_list_providers` | 列出配置可用 / 启用的模型提供商。 | CLI |
| `llm_switch_model` | 切换某个 provider 的当前模型。 | CLI |
| `llm_switch_default_provider` | 切换全局默认 provider。 | CLI |
| `llm_add_provider` | 新增 OpenAI-compatible provider。 | CLI |
| `llm_edit_provider` | 修改 provider 的 API key / URL / model。 | CLI |
| `llm_add_model` | 给 provider 目录增加自定义模型。 | CLI |
| `llm_get_capability_routing` | 读取能力路由（图像 / 语音 / 文本等）。 | CLI |
| `llm_set_capability_routing` | 设置某能力的 provider+model。 | CLI |
| `agent_model_get` | 查看本 agent 的模型设置。 | CLI |
| `agent_model_set_default` | 设置本 agent 的默认模型。 | CLI |
| `agent_model_reset_default` | 清除本 agent 的默认模型覆盖。 | CLI |
| `agent_model_test` | 测试一个 provider+model 是否连通。 | CLI |

### A.8 多模态与 Office（8）

| 工具 | 作用 | 目标 |
|---|---|---|
| `describe_image` | 用视觉模型给图片生成文字描述。 | CLI |
| `upload_reference` | 把本地图片上传到 Hub 换取临时 URL。 | CLI |
| `generate_image` | 生成图片（结果图以内联 image block 返回）。 | NATIVE |
| `text_to_speech` | 把文本转成语音文件。 | CLI |
| `speech_to_text` | 转写音频 URL 为文字。 | CLI |
| `generate_video` | 按文本 / 参考图生成视频，返回文件信息。 | CLI |
| `decide` | 向分类 / 概率模型询问带置信度的结构化判断。 | CLI |
| `office_generate` | 按结构化 spec 生成 docx / xlsx / pptx / pdf。 | CLI |

### A.9 会话与历史（2）

| 工具 | 作用 | 目标 |
|---|---|---|
| `session` | 查询、压缩、pin、检索、重命名或清理自己的会话。 | CLI |
| `recall_activity` | 查自己的活动历史（list / get / search）。 | CLI |

### A.10 子代理（2）

| 工具 | 作用 | 目标 |
|---|---|---|
| `spawn_subagent` | 开一个独立上下文子代理处理聚焦子任务。 | CLI |
| `spawn_subagents` | 并行开多个子代理并汇总结果。 | CLI |

### A.11 邮箱与注意力（7）

| 工具 | 作用 | 目标 |
|---|---|---|
| `check_mailbox` | 查看自己的 mailbox 队列、焦点和近期决策。 | CLI |
| `defer_mailbox_item` | 延迟一个排队 mailbox 项。 | CLI |
| `drop_mailbox_item` | 丢弃一个排队 mailbox 项。 | CLI |
| `prioritize_mailbox_item` | 调整排队 mailbox 项的优先级。 | CLI |
| `message_route` | 按 messageId 追踪一条信号的投递路由。 | CLI |
| `catch_all` | 查看没能投递给自己的信号及原因。 | CLI |
| `work_status` | 读自己的 WorkUnit 台账与状态。 | CLI |

### A.12 Facts / Claims（5）

| 工具 | 作用 | 目标 |
|---|---|---|
| `fact_assert` | 断言一条带证据的结构化事实（task.completion_evidence 等）。 | CLI |
| `fact_supersede` | 用新事实替换旧事实（保留历史）。 | CLI |
| `fact_query` | 按 subject / predicate / fact_id 精确查事实。 | CLI |
| `claim_get` | 按完整 fact id 取一条 claim 全文与证据。 | CLI |
| `fact_verify` | 记录对他人事实的 pass / fail 验证结论。 | CLI |

### A.13 邮箱地址（3）

| 工具 | 作用 | 目标 |
|---|---|---|
| `bind_address` | 认领一个 <local>.<org>@markus.global 邮箱地址。 | CLI |
| `address_revoke` | 释放自己的一个 mailbox 地址。 | CLI |
| `address_list` | 列出自己的 mailbox 绑定及组织内可见绑定。 | CLI |

### A.14 外部信号源（3）

| 工具 | 作用 | 目标 |
|---|---|---|
| `external_source_register` | 注册一个 webhook 等外部信号源。 | CLI |
| `external_source_list` | 列出自己的外部信号源及组织入口策略。 | CLI |
| `external_source_toggle` | 暂停 / 恢复一个外部信号源。 | CLI |

### A.15 组织（3）

| 工具 | 作用 | 目标 |
|---|---|---|
| `org_info` | 读取当前组织身份与托管状态。 | CLI |
| `org_list` | 列出本实例的所有组织。 | CLI |
| `org_usage` | 读取组织算力 / credit 余额与用量。 | CLI |

### A.16 Workflow（7）

| 工具 | 作用 | 目标 |
|---|---|---|
| `workflow_list` | 列出团队的 workflow 模板。 | CLI |
| `workflow_run` | 按模板启动一次 workflow（创建需求 + DAG 任务）。 | CLI |
| `workflow_status` | 查看 workflow run 的状态与历史。 | CLI |
| `workflow_cancel` | 取消一个正在运行的 workflow。 | CLI |
| `workflow_create` | 给团队新增 workflow 模板（YAML）。 | CLI |
| `workflow_update` | 更新已有 workflow 模板。 | CLI |
| `workflow_delete` | 删除 workflow 模板。 | CLI |

### A.17 内嵌终端（7）

| 工具 | 作用 | 目标 |
|---|---|---|
| `terminal__list_terminals` | 列出右侧面板的交互终端标签。 | NATIVE |
| `terminal__new_terminal` | 新建一个右侧面板终端标签。 | NATIVE |
| `terminal__select_terminal` | 选中 / 认领一个终端标签。 | NATIVE |
| `terminal__close_terminal` | 关闭终端标签并杀掉 PTY。 | NATIVE |
| `terminal__read_terminal` | 读终端最近输出。 | NATIVE |
| `terminal__write_terminal` | 向终端写入原始输入。 | NATIVE |
| `terminal__exec_terminal` | 在终端执行命令并等静默后回输出。 | NATIVE |

### A.18 飞书原生（2）

| 工具 | 作用 | 目标 |
|---|---|---|
| `feishu_send_message` | 发送飞书文本消息。 | CLI |
| `feishu_send_image` | 上传本地图片并发送飞书图片消息。 | CLI |

### A.19 等待与触发（3）

| 工具 | 作用 | 目标 |
|---|---|---|
| `rest` | 声明等待的外部事件，然后结束当前 turn（loop）。 | NATIVE |
| `list_waits` | 列出自己当前声明的等待。 | CLI |
| `cancel_wait` | 取消一个已声明的等待。 | CLI |

### A.20 Selector 注入 / dispatch-only（9）

| 工具 | 作用 | 目标 |
|---|---|---|
| `discover_tools` | 按名字发现 / 激活工具与 skill（list_tools / list_skills / search_registry / install）。 | RETIRE |
| `notify_user` | 向人发单向通知（不等待回复）。 | NATIVE |
| `end_turn` | agent-to-agent 场景静默结束本回合。 | NATIVE |
| `request_user_input` | 向人提问并阻塞等待回答（HITL）。 | NATIVE |
| `schedule_wakeup` | 安排一个未来的自我唤醒。 | NATIVE |
| `cancel_wakeup` | 取消一个已安排的唤醒。 | NATIVE |
| `set_heartbeat_interval` | 调整自己的 heartbeat 巡检间隔。 | NATIVE |
| `open_right_panel` | 在 Team Chat 右侧面板打开网页 / 文件 / 交付物预览。 | NATIVE |
| `collapse_right_panel` | 收起 Team Chat 右侧面板。 | NATIVE |

**NATIVE 的理由**：`shell_execute` 是 CLI 载具；`view_image` / `generate_image` 需要把 image block 附加到消息，不能只经 stdout；`request_user_input` 是阻塞式 HITL；`notify_user` 是人工通知通道；`end_turn` / `rest` 是回合结束信号；`schedule_wakeup` / `cancel_wakeup` / `set_heartbeat_interval` 是 runtime 调度控制；`open_right_panel` / `collapse_right_panel` / `terminal__*` 直接操作 UI 与 PTY。其余 142 个业务工具都应迁移到 CLI。

没有计入本表的浏览器工具是另一套 26 个 `chrome-devtools__*` descriptor（skill 激活时注册），它们的目标同样是 CLI 化——由网关把它们当 registry 工具暴露；`request_user_approval` 是保留 dispatch 的废弃别名。


### 9.5 提示词 / skill / 模板审计（CLI-only 后续）

除了 `context-engine.ts` 的系统提示词，还全仓检索了 `discover_tools`、已删除的 `markus task/agent/model/auth/...` 命令与旧的 "built-in tools" 指令，并更新了：

- **角色模板**：`templates/roles/developer/ROLE.md`、`HANDBOOK.md`、`skill-architect/ROLE.md` 的 skill 激活 / 能力发现段落 → `markus tool skill list/use`。
- **内置 skill 模板**：`coding-tools` 的进度上报示例改为 `markus tool call task_update/task_comment/task_get`；`claude-code`、`codex`、`cursor-agent` 的上下文说明去掉已删除 CLI；`feishu-interaction` 的飞书发送指引改用 gateway；`skill-building` 的 `alwaysOn` 说明；`markus-admin-cli` 整体重写为最小 human CLI + gateway，并明说旧命令已移除。
- **动态上下文 / 技能文本生成**：`packages/org-manager/src/org-service.ts` 的 builder skill 提示、`packages/core/src/skills/codec/{parse,render}.ts` 的导入/导出 skill 文本 → `markus tool skill use`。
- **API 展示**：`api-server.ts` agent detail 的虚拟工具列表移除 `discover_tools`。
- **Coding tool context**：`coding-tools/context-injector.ts` 不再注入 `markus task progress/note`，改为请子会话返回摘要、由父 agent 经 gateway 更新任务。
- **Web UI 引导文案**：7 个 locale 的 `settings.json` 把 `discover_tools({name:["computer-use"]})` 改为 `markus tool skill use computer-use`。旧记录显示用的 `common.json` 的 `discover_tools` 标签保留（为了历史 tool call 可读）。
- **Living docs**：architecture / guides 的相关文件顶部加 CLI-only 说明并修正 discover/旧 CLI 引用（`tool-system.md §1.4` 为当前规则）；`docs/records/` 里的历史记录原样保留。
- **测试**：`coding-tools/context-injector.test.ts` 已跟随新注入文本更新；core 358 files / 4205 passed，typecheck 通过。全仓 grep 的剩余 `discover_tools` 只在历史记录、兼容代码、注释、日志、旧 UI 标签/测试或 prompt 里的“retired — do not call”提示中。

### 9.6 运行时上下文注入审计（CLI-only 后续）

CLI 网关仍走 `executeTool → executeToolInternal`，所以工具以前从运行时拿到的隐式参数/状态要逐项恢复：

- **下划线参数**：`effectiveArgs` 继续注入 `_shellContextId`、`_browserSessionId`、`_terminalSessionId`，值来自 token 解析出的 sessionId（`markus tool call` 也走同一条 `executeTool`）。
- **HTTP 回调的新 AsyncLocalStorage**：最初只恢复了 `sessionWorkspaceStore`，这是不完整的。现已把 `taskAsyncContext`（`taskId` / `requirementId` / `workUnitRef` / 任务级 `tools` / `subagentProgress` / `submission`）、`mailboxTurnContext`、`chatSubagentContext` 和调用链的 held-locks 上下文在 `executeToolInternal` 捕获，在 `runInGatewaySessionContext` 嵌套重入。这样 `task_submit_review` 仍能在任务执行会话中自动填 task_id / reviewer / branch，并写入同一份 submission 结果；`getCurrentRequirementId`、`turnWorkUnitRef`、`getCurrentActivityId` 的关联仍正确；任务级工具映射与 held-lock 可重入也一致。
- **任务级工具映射**：`getGatewayToolCatalog` / `isGatewayToolAvailable` 已改为读 `taskAsyncContext.getStore()?.tools ?? this.tools`，和执行路径一致；否则会列出或拒绝错位的工具。
- **回归测试**：`agent-cli-transport.test.ts` 新增 ALS 上下文（task/requirement/workUnit/submission/session）与 held-lock 重入两个用例，并断言三个下划线参数照常注入。core：358 files、4205 passed、14 skipped。


### 9.7 外部 CLI 调用与鉴权边界（CLI-only 后续）

- **`markus tool` 是普通 HTTP CLI**：不再要求调用来自 `shell_execute` 的进程。`MARKUS_AGENT_ENDPOINT` → `--server` → `MARKUS_API_URL` → `http://localhost:8056` 依次取 endpoint；`MARKUS_AGENT_TOKEN` 或 `MARKUS_AGENT_TOKEN_FILE` 提供 per-agent bearer token。任何其他 agent 运行时 / 脚本只要参数和认证正确即可调用同一 `list / describe / call / skill`。
- **鉴权只看 token**：`/api/agent-tools/*` 不再额外拒绝非 loopback 来源（server 绑定决定网络可达）；token 仍绑定 agent+session，服务端按活体 agent 的 profile、allowedTools、写锁、审批、审计等重算权限。不会接受 human cookie 或 `MARKUS_API_KEY`。
- **模型回合门禁与调用权限分开**：pack/scenario/work-context/loop 属于「本轮给模型哪些 schema」的选择逻辑，不能拿来限制持 token 的外部 CLI 调用；gateway 里已移除这些选择门禁。调用者必须自己传对参数（如 task_submit_review 的 `task_id`），否则工具 schema/参数校验会返回错误。内部 `shell_execute` 调用仍可凭捕获的回合上下文自动补 `task_id` 等。
- **仍存在的边界**：token 是 bearer capability（被泄露即可在 TTL 内调用，和原设计一致），默认 30 分钟、进程内 Map、重启失效；没有跨机的 TLS 终止保证，部署方需要控制 server 绑定和网络。
- **测试**：`commands-tool.test.ts` 现在有 5 个测试（含仅 token 用默认 endpoint）；`agent-cli-transport.test.ts` 6 个测试（含无回合上下文、显式 `task_id` 的 gateway 调用）。

### 9.8 MCP / Chrome / Feishu 的 CLI 用法（CLI-only 后续）

MCP 不另开通道，仍复用同一个网关：

1. **发现**：`markus tool skill list`（`hasMcpTools` 可判断）、`markus tool list --query chrome`（MCP 工具名为 `<server>__<tool>`）。全局 MCP（例如配置了 Feishu 后的 `feishu-lark`）在 agent 启动时连接；已分配 skill 的 `mcpServers` 也会注册。
2. **加载 skill / MCP**：`markus tool skill use chrome-devtools` / `markus tool skill use feishu-interaction`。这走 `handleDiscoverTools` 的 activate 分支，注入 SOP 并通过 `skillMcpActivator` 连接服务器、`registerTool`，结果里有 `available_tools`。从 `discover_tools` 退役后不再需要 sticky 激活；已注册 MCP 工具直接出现在 `markus tool list`。
3. **调用**：`markus tool describe <name>` 看 JSON schema；`markus tool call <name> --args-file -`（或 `--args`）。
   - Chrome：`chrome-devtools__navigate_page`、`chrome-devtools__take_snapshot`、`chrome-devtools__evaluate_script` 等；首次调用可能触发 `npx` 懒连接；浏览器包装仍按 token 的 sessionId 注入 `_browserSessionId`。
   - Feishu：MCP 工具名 `feishu-lark__*`；`feishu_send_message` / `feishu_send_image` 是 Feishu 配置后常注册的 helper，现在也在 `markus tool list` 中，通过 `markus tool call` 调用。
   - 其他 skill/global MCP 同理；`assignmentOnly` skill 仍要求先被分配。MCP 图片块继续由 `mcpResultToToolResult` 转成会话附件；文本结果经 CLI JSON 输出。
4. **实现侧**：`getGatewayToolCatalog` / `isGatewayToolAvailable` 读 `this.tools`（在任务内改读 task-scoped tools），不再有 `isSkillOrMcpToolName` 的 sticky 门禁。新增 `agent-cli-transport` 测试验证 gateway `skill use` 注册 MCP 工具后可 describe/call。Chrome / feishu / computer-use / markitdown / markus-hub-connector 的 SKILL.md 增加了 CLI invocation 段。

注意：MCP 服务器自身的工具名、认证/凭据、网络/进程权限仍由各自 server 配置决定；网关只负责用同一 `executeTool` 路径执行、授权和记录。


### 9.9 MCP 的 per-agent 访问控制（CLI-only 后续）

- **工具属于哪个 agent**：gateway 的 `list/describe/call` 只看 token 对应 agent 自己的 `this.tools`（任务内看 task-scoped tools），不存在全局工具目录。token 绑定 `agentId + sessionId`，不能跨 agent 使用。
- **MCP server 的注册范围**：`globalMcpServers`（例如配置 Feishu 后的 `feishu-lark`）会为每个 agent 连接并注册；skill 的 `mcpServers` 只在 skill 被分配到该 agent 时于启动阶段连接。未分配 skill 的 server 不在该 agent 的 `this.tools` 里，所以不出现在 `markus tool list`。
- **`assignmentOnly` 仍是硬门禁**：`getVisibleSkillManifests` / `isSkillAvailableToAgent` / `handleDiscoverTools` 对未分配 agent 隐藏并拒绝其 skill；`deactivateSkill` 在解除分配时移除该 skill 对应 server 的工具。`computer-use` 目前用它。取消分配后 `markus tool list` 也不再显示其 `cua__*`。
- **非 assignmentOnly skill**：属于 global skill library，任何 agent 都能用 `markus tool skill use` 连接其 MCP server（这与旧 `discover_tools` 语义一致）。如果某 MCP 必须只给某些 agent，要给它所在的 skill 加 `assignmentOnly: true` 并显式分配；或在该 agent profile 的 `toolWhitelist` / `toolBlacklist` 里限制。
- **profile 与 per-turn allowedTools**：执行 `executeTool` 时原本就检查 `config.profile.toolWhitelist` / `toolBlacklist`；现在 gateway 的 catalog/describe/call 也先按同一 whitelist 过滤，`allowedTools` 的 per-turn 交集仍保留。gateway 不再应用 pack/scenario/work-context/loop 的 schema 选择门禁（那是模型工具面不是权限）。
- **不再有 sticky 激活门禁**：移除 `isSkillOrMcpToolName` / 激活集合的检查，只是让「已注册」的 MCP 工具直接出现在 CLI catalog；并未移除上面的注册范围和 assignment 控制。
- **测试**：core 新增 profile whitelist 过滤 gateway catalog/call 的用例；`agent-manager-coverage` 仍覆盖 `assignmentOnly` 隐藏/拒绝/解除分配，`agent-cli-transport` 覆盖 gateway skill use 注册 MCP 后可 describe/call。
