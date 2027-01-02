# Release Log

> ## License history（许可变更历史 · 唯一权威记录）
>
> Markus 在 **2026-08-16**（commit `965e8d94`）由 **AGPL-3.0-or-later** **重许可（relicense）** 为 **Apache-2.0 开源 + 商业扩展双授权**。这不是笔误，也不是需要「修正」的矛盾——它是许可证的**时间分界**。
>
> - **2026-08-16 之后**：源码仓库、发布制品、文档一律 `Apache-2.0`（+ `LICENSE-COMMERCIAL.md` 商业条款）。
> - **2026-08-16 之前发布的东西**：仍按**其发布时**的许可证继续有效（许可证不可追溯撤销）。就 npm 包 [`@markus-global/cli`](https://www.npmjs.com/package/@markus-global/cli) 而言，**0.2.0 – 0.9.6 的全部 134 个发布版本（含 rc）** 的注册表元数据标记为 `AGPL-3.0-or-later`；**`0.9.7-rc.0`（2026-08-18 发布）起**标记为 `Apache-2.0`。
> - **贡献授权区间（事实记录）**：同日之前的 `CONTRIBUTING.md` 要求贡献按当时生效的 AGPL-3.0 提交。核查 `0bcfad44`（2026-03-15）→ `965e8d94`（2026-08-16）之间的 **983 个提交，全部由版权人本人提交，不含任何第三方贡献**。此处仅记录事实，不构成对任何贡献授权条款的变更、追认或追加主张。
> - 版本时间分界点见下方 [v0.9.7-rc.0](#v097-rc0) 条目。

## v0.13.0

**正式版** — 自 v0.12.8 以来最大的一次：**`markus tool` CLI 网关成为唯一工具通道**、**等待人类没有期限**、**`rest` 到期即心跳巡检**、**审批门禁真的会弹**（此前从未触发），外加一整轮 **Windows 兼容**（持久 shell / 终端 / 字体 / 快捷键）与**团队页性能**修复。逐条细节见下方 v0.13.0-rc.0 → rc.9 条目与各 PR。

### 相较上一个正式版（v0.12.8）的主要变化

**工具通道**
- **`markus tool` CLI 网关成为唯一工具传输**（#600）：令牌鉴权的网关是唯一工具模式；工具目录按 agent profile 过滤，分组业务目录由数据驱动注入 system prompt；Desktop 内置 `markus` CLI + PATH shim；系统提示 / skill / 模板统一到 CLI 工具面。
- **`grep_search` 不再依赖宿主二进制**（#657）：没有 `rg` 时走进程内扫描 `grepInFiles`（跳过 `node_modules` / 二进制 / >2 MB 文件），Windows 上不再 `spawn grep ENOENT`。
- **审批门禁真的会触发**（#657，全平台）：`create_project` / `update_project`（非描述改动）/ `delete_project` / `package_install`(high) / `hub_install` 此前因启动顺序捕获到 `undefined` 而全部静默放行。`delete_project` 对不存在的项目改报 `Project not found`（不再报 success、也不再弹卡）；`agent_list_colleagues` 改 JSON（恒有 `teams` / `ungrouped` 数组）；`task_create` 校验文案、`memory_update mode="delete"` 的报错同步改正。

**等待、休息与存活**
- **等待人类没有期限**（#624）：per-worker 记录取代全局布尔标记——停在 `request_user_input` / 工具审批上的回合不会再被不活跃兜底杀掉；取消默认工具迭代上限（`DEFAULT_MAX_TOOL_ITERATIONS` → 无限）。
- **`rest` 到期唤醒 = 心跳巡检**（#646）：到期那条 `[REST EXPIRED]` 消息带上该 agent 自己的 `HEARTBEAT.md` 清单；**命中不再消费等待**——一条 wait 只在到期、被新的 `rest` 取代、`cancel_wait` 或 agent 被移除时结束（此前一条 `human_chat` 命中就把 8 h 期限吃掉）。
- 定时任务批量审批遵守 `nextRunAt`（#627）；提问类审批的落点改到 Agent 聊天页（#630）。

**上下文与前缀缓存**
- 块迁移与续跑不再打断前缀缓存（#613）；三层提示词与用量里的缓存读取量；compaction 解阻与窗口推导上限（#581）；DSH 上下文算法（#569）。

**Windows 兼容（rc.2 → rc.9）**
- 持久 shell 会话协议改说 cmd.exe（#631）；shell 输出解码改 UTF-8 优先（#634）；`markus doctor` 认 `apiKeyEnv`、遵 `NO_COLOR`；cmd 哨兵与命令同行（#636）；`--args-file -` 区分 TTY 与管道（#637）；内嵌终端 `chcp 65001`（#642）；自托管 Inter / Noto Sans SC + 字号地板 + 关 ClearType 子像素（#632）；快捷键提示按平台渲染、终端内保留 `Ctrl+W/B/T`（#645、#651）。

**性能（web-ui）**
- 团队页切页卡顿的根因是 markdown 每次渲染都重解析：`handleMentionClick` 的身份被 `refreshAgents()` 击穿 memo（#654）；新增 `markdownPipeline.ts` 有界解析缓存、收窄 highlight 自动识别、无标注且 >4000 字符的代码块不再自动猜语言（#654）；`agentNames` 按内容 memo + Team chunk 空闲预热（#643）；`keyboardPane` 独立 context（#644）。

**桌面端与移动端**
- 内置浏览器会话与右栏解耦（#628）；`build:electron` 自带 CLI bundle（rc.1 的桌面构建修复）；启动页主题跟随系统（#576）；移动端：条目详情整页、模型浮层夹在可视区、骨架用主题 token、底栏含 safe-area（#647–#649）。

**前端体验**
- 聊天自动贴底 vs 手动上滑（#623 / #625）；概览「需要你的关注」与「用量与排名」重做（#622）；待办 / 未读消息排序与分组；Work 页 `taskboard:delta` 增量契约与详情 SWR（#610）；会话删除（#611 / #612）；创建项目 / 需求 / 任务的弹窗统一为 FormDialog 壳、弹窗层级统一 portal + z-10050（#602）；工作页空态重做；blocked 按缘由显示具体文案。

**Hub 与其他**
- Hub 账号连接生命周期（#618）；记忆输出跟随界面语言（#598）；Keenable 搜索 provider（#583，opt-in）。

### 升级说明
- ⚠ 行为变化：`create_project` / `update_project` / `delete_project` / `package_install`(high) / `hub_install` 现在真的会弹审批卡等人工确认（它们的描述一直这么写）。
- ⚠ 行为变化：工具统一走 `markus tool` CLI 网关（Desktop 已内置 CLI）；设置里工具迭代上限 `0` 表示不限制；等待人类回答的回合不再有超时兜底。
- 稳定版用户走 `latest.yml` 自动更新；`install.sh` 与 npm `latest` 解析到 0.13.0。

## v0.13.0-rc.9

**预发布（rc）** — 承接 rc.8 的 Windows CLI gateway 冒烟报告：工具不再依赖宿主二进制，审批门禁真的会弹。

### 修复
- **`grep_search` 在 Windows 上不可用**（#657）：`rg` 之后还兜底 `execFile('grep')`，Windows 两个都没有 → `spawn grep ENOENT`。新增进程内扫描 `grepInFiles`（复用 `walkMatchingFiles` + `globToRegExp`；跳过 `node_modules/.git/dist/build`、>2 MB 文件、含 NUL 的二进制；输出 rg 形状的 `path:line:text` + 上下文行；`include` / `case_insensitive` / `max_results` / `context_lines` 都支持）。有 `rg` 时仍优先用 `rg`。
- **「需要用户批准」的审批门禁从未触发**（#657，全平台）：`agent-manager` 装配工具时就捕获了 `this.approvalHandler`（那一刻还是 `undefined`——agent 在 `orgService.loadFromDB` 里先恢复，`setApprovalHandler` 之后才装），于是 `create_project` / `update_project`（非描述改动）/ `delete_project` / `package_install`(high) / `hub_install` 全部静默放行；`agent.setApprovalCallback` 同样没装上。改为调用时解析（`approvalRequester`），无 handler（测试 / headless）仍按旧行为放行。
- **`delete_project` 对不存在的项目报 `success`**（#657）：`ProjectService.deleteProject` 现在对未知 id 抛 `Project not found: <id>`（与 `updateProject` 同契约）；`DELETE /api/projects/:id` 返回 404；工具在**问人之前**先查存在性——不存在的项目不会弹审批卡，直接 `{status:"error", error:"Project not found: …"}`。

### 改进
- `task_create` 校验文案里的 `team_list` → `agent_list_colleagues (or list_teams)`（#657）。
- `memory_update mode="delete"` 缺 `ids` 的报错补上「整段删除用 `mode="forget"`」（#657）。
- `agent_list_colleagues` 从纯文本改为 JSON（`{status, count, teams[], ungrouped?}`），与其它 gateway 工具一致（#657）。

### 升级说明
- ⚠ 行为变化：`create_project` / `update_project` / `delete_project` / `package_install`(high) / `hub_install` 现在会**真的**弹审批卡等人工确认（它们自己的描述一直这么写）。
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.8

**预发布（rc）** — 承接 rc.7 的 Windows 复验：团队页切换卡顿的根因（markdown 每次渲染重解析）与首解析开销。

### 修复
- **团队页切换慢 = markdown 被重解析**（#654）：`handleMentionClick` 是 `useCallback(…, [agents])`，而 `agents` 每次 `refreshAgents()`（30 s 可见性轮询 + WS 3 s 节流）都换新数组 → 身份变化击穿 `MarkdownMessage` / `AgentMessageBody` 的 memo 比较器 → `react-markdown` 重新解析整屏可见消息（Windows rc.7 profile：4 块 ≈ 2.4 s，inclusive 2415 ms）。改为 `useStableCallback`（身份恒定、闭包读最新值）；`Work.tsx` 同病同修。
- **markdown 解析缓存**（#654）：`react-markdown` v10 没有内部缓存 —— 每次渲染都 `createProcessor` + `runSync`，还重复注册 highlight 语言。新增 `markdownPipeline.ts`：同一套管线，`post()` 只做一次，按 (text, pipeline) 缓存在有界 LRU（200 条 / 2M 字符）里；渲染仍在每次调用时做（components 带实例 handler）。顺带收紧 highlight 自动识别：候选语言收窄到 13 种（20 行无标注块 53 → 19 ms）；无标注且 >4000 字符的块不再自动识别（800 行 171 → 6 ms；有语言标注的块不受影响）。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.7

**预发布（rc）** — 承接 rc.6 的 Windows 复验：快捷键弹窗印错的键位，以及内嵌终端里的键盘陷阱。

### 修复
- **快捷键弹窗显示了不存在的键位**（#651）：`formatShortcutKeys` 里有一条「单字母 H/L/J/K 一律当裸键」的兜底规则，盖过了 `bare` 标志 → 右侧栏开关被印成裸键 `L` / `J`（真实键位是 `Ctrl+L` / `Ctrl+J`，macOS 是 `⌘L` / `⌘J`）；Tasks 页的 `⌘J` / `⌘L`（项目 / 条目详情）同样受影响。现在 `bare` 是唯一信号。
- **内嵌终端的键盘陷阱**（#651，rc.6 回归）：Windows/Linux 下 `.xterm` 内一律把 `Ctrl+字母` 让给终端，导致 `Ctrl+J` 打开终端后没有任何键能再关掉它、`Ctrl+L` 也到不了浏览器面板。现在终端内 shell 只保留 `j` / `l` 两个右侧栏开关（并停止事件传播，xterm 不会同时把 `^J` / `^L` 送进 PTY）；`Ctrl+W`（删词）/ `Ctrl+B`（退一格）/ `Ctrl+T`（转置）仍归终端。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.6

**预发布（rc）** — 承接 rc.5 的 Windows / 移动端复验：快捷键与内嵌终端、团队页与键盘面板性能，以及 agent 休眠唤醒的心跳语义。

### 修复
- **快捷键分平台 + 内嵌终端不再被抢键**（#645）：启动页 / 产出页提示按平台渲染（macOS `⌘`、其他平台 `Ctrl+`），并改正写错的键位（全局搜索是 `⌘P` 不是 `⌘K`，右栏是 `⌘L` 浏览器 / `⌘J` 终端）；Windows/Linux 下终端内的 `Ctrl+W/B/T/J` 不再被全局快捷键截获。
- **agent 休眠唤醒 = 心跳巡检**（#646）：`rest` 到期时那条 `[REST EXPIRED]` 消息带上该 agent 自己的 `HEARTBEAT.md` 清单（此前被叫醒后只是 `check_mailbox` → 再 `rest`，清单从未被看过）；且**命中不再消费等待** —— 一条 wait 只在到期、被新的 `rest` 取代、`cancel_wait` 或 agent 被移除时结束（此前被 `human_chat` 命中即删除，聊完天该 agent 就没有 deadline 了）。
- **POSIX shell 帧**（#641）：命令放进以 `/dev/null` 为 stdin 的 brace group，读 stdin 的子进程（`markus tool call x --args-file -`、`cat`）不再吞掉哨兵行、导致 `shell_execute` 等到超时并重置会话。
- **Windows 内嵌终端 UTF-8**（#642）：ConPTY 启动后自动 `chcp 65001`，中文 Windows（CP936）下 CLI 不再乱码。
- **移动端**（#647 / #648 / #649）：条目详情改为整页、模型浮层两侧夹住、发送后图片立刻可见；键盘弹起时模型浮层留在可视区内；骨架占位改用自己的主题色 token、探索页改用卡片骨架；底栏总高含 safe-area（`--bottom-nav-height` 单点定义）。

### 性能（web-ui）
- 团队页冷切 ~2.8s → 空闲时段预热 Team chunk，`agentNames` 按名字内容 memo，markdown 不再整页重解析（#643）。
- `keyboardPane` 独立 context：点击不再重渲染全体 `useLayout()` 消费者（#644）。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.5

**预发布（rc）** — 一条文案修正（无行为变化）：`shell_execute` 的 `session_id` 描述此前说「cwd 也跨调用持久」，与实测不符（env / shell 变量持久；cwd 每条命令回到 workspace 或你传的 cwd）。模型读到的工具说明现在与行为一致（#639）。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.4

**预发布（rc）** — 承接 rc.3 的 Windows 复验（10 项 + 补充探测）：修掉最后三个非绿项中的两个代码问题，并恢复 `--args-file -` 在 TTY 下的手工输入。

### Windows 修复（#636）
- **cmd 哨兵同行**：之前哨兵 `echo <sentinel>_%errorlevel%_` 排在命令的下一行，`markus tool call x --args-file -` 读 stdin 时会把它从管道里读走 → 命令虽已 10s 报错退出，会话仍判超时。现在哨兵与命令**同一行**（`command & call echo <sentinel>_%^errorlevel%_`），cmd 先整行读入再执行；`call` + caret 让 `%errorlevel%` 在命令执行后再展开。
- **agent 会话 PATH 规范化**：`shell_execute` 的 Windows 会话把 `~/.markus/bin` 置顶（只保留一个 PATH 键）——之前 `markus` 会先命中 `Programs\Markus\Markus.exe`（GUI，无输出）。Desktop 的 PATH 前置也移出 shim 写入的 `try`。
- 说明：「`shell_execute` 输出里 ESC 消失」不是缺陷——`sanitizeForLLM()` 本来就剥 ANSI/控制字符（现在整段颜色被干净去掉而不是留 `[36m` 文本）。

### CLI
- `--args-file -`（#637）：非 TTY 管道 10 秒无数据给提示；**TTY 保持原来的交互行为**（手打 JSON + Ctrl-D，不计时）。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.3

**预发布（rc）** — Windows 上一轮实测（LLM 日志 + agent 测试报告 + 10 项复验）后的修复：**shell 输出解码改 UTF-8 优先**、cmd prompt 不再剥 ESC、`markus doctor` 认 `apiKeyEnv` 并遵 `NO_COLOR`、Windows 终端回车、EPIPE、`--args-file -` 超时提示。

### Windows 修复
- **输出乱码根因**（#634）：Windows 控制台一条流里混两种编码——cmd 内建写 OEM（CP936）、`markus` CLI 写 UTF-8；原先一律按 OEM 解码，网关返回的中文/符号全变 `鈥`/`鍏煎`（文件字节其实是正确的）。现在按 chunk 先试严格 UTF-8，不合法才回退 OEM，跨 chunk 的半截字符保留。
- **cmd prompt 标记**：原用 ESC（`$E`）且把输出里所有 ESC 删掉，导致颜色序列变成 `[36m` 文本；改为单字符 BEL，ANSI 不再被误删。
- **`markus doctor`**：认 `apiKeyEnv`（之前只读 `apiKey`，在工作中的安装上误报「No LLM API keys configured」）、缺环境变量时点名；非 TTY 或 `NO_COLOR` 不再输出 ANSI；路径用 `join()` 统一（原来 `C:\Users\Jason/.markus`）。
- **终端**：`terminal__exec_terminal` 在 Windows 用 `\r` 提交（之前 `\n` 只回显不执行）；`write_terminal` 在 Windows 把 LF 规范成 CR。
- **EPIPE**：管道下游提前关闭时 CLI 退出 0，不再抛未捕获栈。
- **`--args-file -` 无 stdin**：10 秒超时 / TTY / 空 stdin 给出明确提示，不再挂死；win32 提示词说明 `shell_execute` 是 cmd.exe（无 heredoc），JSON 走 `file_write` + `--args-file <path>`。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.2

**预发布（rc）** — 自 v0.13.0-rc.1 以来的三条：**Windows 上 `shell_execute` 恢复可用**（持久 shell 会话协议按 cmd.exe 来讲）、**Windows 桌面端字体观感修复**、**提问类审批的「去回答」落点改到 Agent 聊天页**。

### Windows 兼容
- **持久 shell 会话协议改说 cmd.exe**（#631）：`cd … 2>/dev/null`、`echo $?` 哨兵、`set +m` 初始化都是 POSIX 语法，Windows 上每次 `shell_execute` 都变成「Failed to cd to …」/ exit −1；现在按平台选择协议，CRLF 与负 `%errorlevel%` 都能匹配。
- **Windows 字体观感**（#632）：字体栈按平台写全（Inter Variable 自托管 → Segoe UI，中文 PingFang SC → Noto Sans SC Variable → 微软雅黑兜底）；字号地板；关闭 ClearType 子像素。

### 前端
- **提问类审批的落点改为 Agent 聊天页**（#630）：概览队列里 `request_user_input`（含 task session 发出的提问）不再跳任务页——那里没有输入弹窗；通知镜像折叠后仍是一条审批行。

### 升级说明
- 预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。

## v0.13.0-rc.1

**预发布（rc）** — v0.13.0-rc.0 的补发：修掉让 rc.0 桌面安装包三平台全挂的打包前置缺失，并带上 rc.0 之后合入的两条（内置浏览器会话与右栏解耦、定时任务批量审批遵守 `nextRunAt`）。rc.0 的变更内容见下方 v0.13.0-rc.0 条目。

### 发版修复
- **桌面构建失败（rc.0 的 mac / linux / windows 三个 job 全挂）**：`packages/desktop/build.mjs` 要求 `packages/cli/dist/markus.mjs`（内置 `markus` CLI）先存在，而 `publish.yml` 的 `build-desktop` / `build-desktop-windows` 与 `build-desktop-test.yml` 没跑 `build:bundle`，三个 job 全部在「Build Electron app」抛 `CLI bundle missing`；结果 rc.0 只有 npm 包发出去，GitHub Release 与 Hub 上传被跳过。修法：前置收进 `build:electron` 脚本身（`pnpm --filter @markus-global/cli build:bundle && node build.mjs`），调用方不再各自记顺序；`scripts/build-desktop.sh` 去掉重复一步；新增 `packages/desktop/src/packaging-wiring.test.ts` 守卫。

### 同批（rc.0 之后 main 上的两条）
- **内置浏览器会话与右栏解耦**（#628）：agent 自己的浏览器页面不再依赖右栏打开——可自由缩放独立查看，`present_page` 非阻塞、是否展示由 agent 决定；执行资源（agent）/ 视图（用户）/ 会话上下文三层归属分离。
- **定时任务批量审批遵守 `nextRunAt`**（#627）：批量批准待审批的定时任务不再立刻开跑，与单条审批一致等下一次触发（除非显式要求立即运行）。

### 升级说明
- 这是预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release。
- rc.0 的 npm 包已发布不可撤回；本版取代它。

## v0.13.0-rc.0

**预发布（rc）** — 自 v0.12.8 以来的一批变更：**`markus tool` CLI 网关成为唯一工具通道**、**等待人类没有期限 / 取消默认工具迭代上限**、**上下文缓存不因块迁移与续跑断裂**，以及一轮集中的**前端体验与性能收口**（聊天滚动、概览待办、Work 页、删除会话、Hub 账号连接）。

### 工具通道（`markus tool` CLI 网关）
- **CLI 网关成为唯一工具传输**（#600）：`markus tool` 令牌鉴权网关为唯一工具模式；网关目录按 agent profile 白名单过滤，分组业务工具目录（MCP 命名空间优先）由数据驱动注入 system prompt；Desktop 内置 `markus` CLI + PATH shim，内嵌终端把内置 bin 目录重新置于 PATH 最前；系统提示 / skill / 模板统一到 CLI 工具面，CLI 错误自带可行动提示。
- **同批修掉的三处缺陷**（#600 内）：启动时先恢复 agent 再注入 skill 回调导致 `markus tool skill search` 恒报「Remote skill search is not available」（三个 setter 改为与同类一样回填）；shell 文件锁同域 FIFO 的 `/dev/null` 队头死锁；`goal_create` 的 schema 缺 `project_id` 导致 100% 失败；`fact_supersede` 对已删除（tombstone）目标直接撞唯一索引。

### 等待与执行
- **等待人类没有期限**（#624）：用 per-worker `humanWaits` 记录（begin/end/is/cancel）取代全局布尔的「等待人类审批」标记——不活跃兜底与 SSE 断连强制停止在**检查时**读取并直接跳过，停在 `request_user_input` / 工具审批上的回合无论等多久都不会被杀。出口是：人回答 / Stop（中止并取消挂起审批）/ 重启。重启后若无存活等待者收到了审批回答，重新入队为 `human_chat`，不再静默丢掉。
- **取消默认工具迭代上限**（#624）：`DEFAULT_MAX_TOOL_ITERATIONS` / `HEARTBEAT_MAX_TOOL_ITERATIONS` → 无限，子代理预算 30 → 2000；「是不是卡住」交给不活跃兜底与 Stop 判断。设置接口用 `0` 表示不限制（不再返回 `null`，避免 UI 回落旧默认 200 再被写回）。
- **提交提醒阶段的工具事件**（#603）：工具事件统一由单一出口发出（主循环与提交提醒阶段共用）；重试调度器收敛为一个。

### 上下文与前缀缓存
- **块迁移与续跑不再打断缓存**（#613）：持久化块身份与消息条数，落块后不再误开改写闸门；同请求内折叠刚追加的 state checkpoint；reasoning 省略按实测上下文压力门控；`ensureTurnCompleted` 续跑复用上一份 system 信封与归属。带 2026-12-28 群聊缓存事故回归。

### 前端体验
- **聊天自动贴底 vs 手动上滑**（#623/#625）：补齐残余路径——滚动条 pointerdown 不算内容区、相对手势起点的累计位移、按住期间保持手势态；接管续期区分 `scroll`/`resize` 来源，只有用户向下才是「回来了」；意图链对用户接管让位。
- **概览「需要你的关注」与「用量与排名」**（#622）：新项置顶、查看全部弹窗、卡片与弹窗共用行渲染；「待办 N / 历史」弹窗合一（入口决定默认 tab，历史懒加载）；用量表头写明口径、默认按近 7 天任务排序、移动端改卡片行。
- **待办与未读消息排序**（#625 线）：同类内最近 1 小时倒序、更早升序；未读消息分「Agent 消息」「任务通知」两组，任务通知可一键已读；侧栏概览角标显示具体数字。
- **Work 页性能与任务详情**（#600 线/#610）：`taskboard:delta` 增量契约（WS 带变更行，免全量重拉）、Workflows 聚合读口、详情 SWR 缓存；切页仅在数据过期（30s）时刷新，改状态走 delta / 事件行替换；响应压缩不再用 brotli 默认质量。任务详情与历史时间线重设计。
- **会话管理**（#611/#612）：1:1 会话 Delete Chat 入口（历史面板 hover/右键删除 + 确认弹窗）；修掉 204 无 body 响应导致的删除失败 toast 与 load-more 游标不回退；群聊不再显示会话用量脚注；用量浮窗夹在聊天区内，不再遮挡右栏浏览器。
- **表单与空态**（#602/#614）：创建项目/需求/任务三种弹窗共用 FormDialog 壳（统一版式、必填星号、关闭 X）；工作页空态扁平化重做；blocked 按缘由显示具体文案（7 种语言）；弹窗层级统一 portal + z-10050，需求创建表单补完成判据。
- **桌面与零散**（#595/#601）：头像浮窗「检查更新」在 `unsupported` 时进入状态机并禁用入口（附原因）；主会话历史加载后正确点亮显示；用量浮窗长 routes 比例修正。

### 群聊、Hub 与其他
- **群聊无 @ 消息的路由**（#613 线）：通过 REST API、`agent_create_group_chat` 工具、网页弹窗建群都要求 owner；无 @ 消息只给 owner，无 owner 时按 `agents.created_at` 回落给最早成员，不再全 peer 扇出。
- **Hub 账号连接生命周期**（#618）：未连接时账号浮窗那一行直接发起连接流程（文案统一为「连接 Markus Hub」，7 语言）；仅在真正 401 时清除本地令牌（离线 / Hub 5xx 不再把状态翻成未连接）；缓存 JWT 到期前 2 天滑动续期；本地登出只清浏览器缓存，不断开账号的 Hub 链接。
- **记忆输出跟随界面语言**（#598）：knowledge.md 横幅、`[FACTS:]` / `[CLAIMS:]` 标记与页脚、拒绝文案等由同一个语言决策点决定，非中文界面不再出现中文。
- **Builder**：内置团队模板不再出现在 My Assets 列表。

### 升级说明
- 这是预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release，`install.sh` 仍解析最新正式版。
- 本版起工具统一走 `markus tool` CLI 网关（Desktop 已内置 CLI）；设置里的工具迭代上限 `0` 表示不限制。
- 等待人类回答的回合不再有超时兜底，重启后无主的审批回答会重新入队为一条 `human_chat` 消息。

## v0.12.8-rc.0

**预发布（rc）** — 自 v0.12.7 以来的一批变更：**上下文与前缀缓存**（命中率读数、压缩锚点去重、预算闸门）、**LLM 能力面**（reasoning effort 端到端 + 19 家单 key provider）、**执行中图片内联**，以及一轮集中的**前端与聊天体验修复**。

### 上下文与前缀缓存
- **前缀缓存命中率优化 P0–P2**（#556）：`[SLOTS]` / `[CONTEXT SUMMARY]` 从 system 段移到历史之后单独成段，时间戳 / 计数器 / HANDBOOK 路径等随轮变化的串不再进 system；历史改写（checkpoint 折叠 / 请求侧与存储侧 elide）统一走窗口闸门 `historyRewriteEpoch`，只在块边界批量执行；LLM 日志新增 `cacheReadTokens` / `cacheWriteTokens`；新增 per-session 命中率读数（`GET /api/sessions/:id/cache-metrics`）与气泡底部徽章，**无测量显示「未知」，不画 0%**。
- **压缩锚点去重 + 预算**（#571）：`sanitizeMessageSequence()` 改用单一 `isSyntheticText()` 判定，`dedupeTransientPrompts()` 折叠 `[CONTEXT SUMMARY]` / `[SLOTS]` 的完全重复副本（保留第一份，前缀字节不动）。实测复盘：一个 127 步的回合里同一份 8,650 字压缩锚点被复制了 66 份（约 7.3M prompt tokens）；修复后 20.3M → 约 12.9M 输入（−36%），终态 prompt 359k → 约 131k。同时加缓存改写闸门（释放 <2% 的改写不做）、压缩摘要器补发 `llm_request` 审计、`SELECT_MESSAGE_LLM_ROWS` 去掉复用 `?2` 占位符导致的运行时告警，以及 tool 输出预览 / 步数预算（60/100 步软提醒）。
- **DSH 上下文 P0 算法**（#569）：可信上下文计量（信封指纹、分项估算、读数落盘）、按 token 压力的压缩策略（阈值 / 保留预算 / 工具对平衡的切点）、交接摘要 + 收缩校验（带启发式回退）、溢出自动恢复（一次平衡压缩 → 重新准备 → 重试，流式增量之后绝不重试）；另含聊天用量 / 分支与度量性能修复。

### LLM 能力面
- **reasoning effort 端到端**（#566）：一条阶梯（`none → minimal → low → medium → high → xhigh → max`）在 router 解析一次、按 provider 翻译；catalog 并入 19 家单 key provider（moonshotai / cerebras / huggingface / kimi-coding / nvidia / qwen-token-plan / vercel-ai-gateway / xiaomi / zai-coding-cn 等；OAuth/AWS/Azure/vertex 刻意不收——它们不是单 key）。
- **TPS 与用量读数纠正**（#574）：通用 OpenAI 兼容 provider 现在请求 `stream_options.include_usage`；缺失 usage 不再被规范化成真实的 `0`；`durationMs` 与 `outputTokens` 的分母口径对齐；只带 `reasoning: true`（无 effort 阶梯）的自定义模型不再被剥掉 reasoning。
- **视觉能力按本地方言判定**（#562）：模型发现阶段读取本地服务方言（如 `/v1/models` 的附加字段），不再只看 provider 默认。

### 执行与多模态
- **执行中图片内联**（#559）：工具结果可携带图片附件 + `view_image` 双通道，当前模型支持视觉时图片直接作为 image_url content part 进上下文，不再只能绕 `describe_image` 让另一个模型转成文字；同时修掉 `getModelSupportsVision()` / `buildUserContent()` 漏传 model 的判定漏洞。
- **`shell_execute` 超时上限 5 → 30 分钟**（#558），描述同步。

### 前端与聊天体验
- **Agent 概览重设计**（#577）：等待面板收敛为紧凑状态条（只留有意义的等待；删「等人类消息」废话行与 raw 层）；身份 / 模型折叠为一行人类可读摘要（今日 token），完整字段收进点击浮窗；工作记录降噪。
- **聊天流式体验**（#567 / #578）：shimmer、reasoning 预览、冻结 Markdown、会话状态修复；**流式输出期间上滑不再被拽回底部**。
- **Team chat**（#568 / #561）：L1 预览取最活跃会话（不再恒为 main）；进入 Team 默认 L1、无右栏、恢复上次 agent；L1 自定义群聊行补未读徽标。默认落地页仍是概览（未改）。
- **前端体验清单全量修复**（#573，P0×3 / P1×5 / P2×5）：任务 / 需求详情深链（hash 路由，刷新 / 分享 / 后退不丢）、Output 滚到底自动加载、Cmd+P 回车打开首条结果，等等。
- **需求卡片按真实状态渲染**（#560）：聊天气泡里的需求卡片在评审态给通过 / 退回按钮，未知态不再回退成「待审批」。
- **DAG 需求容器化**（#563）：依赖深度分层 + 创建者行。

### 桌面与可靠性
- **下载时询问保存位置**（#557），不再静默覆盖。
- **启动页主题跟随系统 / 用户选择**（#576），不再恒为暗色。
- **循环检测器不再误杀**（#575）：成功的文件编辑不再被当成重复循环。
- **`delegate_message` 发到团队群聊**（#565），不再走私有 a2a。
- **任务评论回复范围收窄**（#564）：指派人、被提及者与进行中上下文才收到。

### 升级说明
- 这是预发布：npm 走 `next` 标签（`npm i -g @markus-global/cli@next`），GitHub Release 标记为 Pre-release，`install.sh` 仍解析最新正式版。
- 本版起上下文段的拼装顺序变了（`[SLOTS]` / `[CONTEXT SUMMARY]` 移到历史之后）——第一次请求会建立新的前缀缓存，属预期。

## v0.12.7

**正式版** — 界面语言从 3 种扩到 7 种（新增 ja / ko / fr / de），探索页按当前语言向 Hub 搜索与取内容。

### 相较上一个正式版的主要变化
- **web-ui 支持 7 种界面语言**（#554）：新增 ja / ko / fr / de 四套 locale（14 个 namespace，与 en 的 key 结构及 `{{placeholder}}` 完全对齐）；`SUPPORTED_LANGUAGES` 现在是 en / zh-CN / ja / ko / es / fr / de；locale 守卫测试（keys / page keys / state vocabulary / status coverage / mailbox filters / locale parity）同步覆盖 7 种语言。
- **探索页按当前语言搜索**（#554 + markus-hub #89）：`hubApi.search` / `hubApi.getItem` 带上 `lang=<当前 UI 语言>`；Hub 侧 `/api/items` 与 `/api/search` 的 `q` 同时匹配基础列与已解析语言的译文（`localisedSearchCondition`），列表上看到的标题现在能被搜到。
- **零散**（#553）：删除 vitest coverage exclude 中两条指向不存在文件的死条目。

### 升级说明
- 稳定版用户走 `latest.yml` 自动更新即可。首次打开默认跟随浏览器语言（`navigator.languages`）；在设置页选过语言后以 `localStorage: markus-language` 为准。

## v0.12.6

**正式版** — 0.12.6 这条线（rc.0 → rc.1）收口。这是自 v0.12.5 以来最大的一批变更：**agent 平台重构**、**R9 等待线**、**删除异步化**、**前端 UX 横切整改**，外加两处 LLM provider 的「假事实」纠正和一次品牌副标题改版。逐条机制与证伪记录见下方 rc 条目与各 PR。

### 相较上一个正式版的主要变化
- **agent 平台重构**（#544，170 提交压成一个提交落地）：结论层收敛到唯一 `facts` 表、等待记账单写者、审批投递单路径、数据兼容 + 可度量 + HITL。判据是每处改动要么**删一个机制**，要么把某个事实移到**单一 owner**。
- **R9 等待线**（#531）：`Subscription.expiresAt` 改为必填 `number`——「永不过期」的等待在类型上不可构造；等待可跨重启存活、归属单一 agent、UI 可见。
- **删除异步化**（#542）：team/agent/skill 删除不再阻塞 Node 事件循环（原来 `rmSync` 独占，实测成员 home 目录可达 196 万条目，全 App 排队），改为 202 + `deletion_jobs` + 单写者后台 runner。
- **前端 UX 横切整改**（#533，W1–W53）：右栏收敛为一台状态机、流式事件契约收口为 `makeStreamHandlers` 工厂、Team Chat L1 交互、移动端一致性、附件拒绝可见化。
- **右栏收口**（#546）+ #537 / #539 / #545 三处零散修复。
- **LLM provider 的「假事实」纠正**（rc.1，#548 / #549）：没装 Ollama 的机器不再显示 Ollama 已连接（启动不再把默认地址当用户意图）；provider 可达性由每次探测结果记录为 `provider.probe`，`GET` 保持纯读，UI 在最近一次探测失败时显示琥珀色提示——过期列表看得见过期。
- **品牌副标题改版**（#551）：启动页与登录页的副标题统一为「**AI 数字员工平台**」（en `AI Digital Employees` / es `Empleados digitales con IA`），取代抽象的「数字劳动力平台」；CLI 横幅、`--help` 描述、包描述与架构文档同步对齐，产品不再用两个名字介绍自己。守卫：任一侧文案漂移即变红。

### 升级说明
- 稳定版用户走 `latest.yml` 自动更新即可；macOS 请确认 Markus 位于 `/Applications`（不在此处的 bundle 自 0.12.5 起不再提供自动更新）。
- 这一版换掉了等待与审批的记账机制，**首次启动会做一次数据兼容迁移**，大库可能需要几分钟（启动页会显示阶段文案）。

## v0.12.6-rc.1

**预发布（rc）** — 两处「假事实」纠正，都在 LLM provider 的配置与可达性上：**没装 Ollama 的机器不再显示 Ollama 已连接**，**本地 daemon 停了不再假装模型列表还新鲜**。

### 修复
- **启动不再凭空注册 Ollama provider**（#548）。Ollama 没有 API key，所以「已配置」只能由**显式意图**推断：`markus.json` 里的 `baseUrl`/`model`，或 `OLLAMA_*` 环境变量。此前启动接线回退到 `PROVIDERS[].baseUrl`（`http://localhost:11434`）——那是**默认地址，不是用户意图**——于是每次启动都注册。后果是三重的：`GET /api/settings/llm` 报 `ollama configured=true / model=llama3`；设置页在从未装过 Ollama 的机器上显示已连接；`hasConfiguredProviders` 恒为 true，**首次运行的环境自动探测从不执行**。现在只在显式配置时接线（`OllamaProvider` 自身仍默认 `localhost:11434`）。回归：全新安装不注册 ollama（修复前红）。
- **provider 可达性变成事实，不再是猜测**（#549）。`configured: true` 原本只表示「有一行配置」——本地 daemon 停了配置还在，接口继续吐上一次的模型列表，与健康 provider 无从区分（Ollama 停止时页面仍显示 `configured/enabled` + 三个可选模型，只有 `/api/settings/detect-ollama` 知道 daemon 没了）。现在每次模型列表探测的结果（`ok` / `at` / `error`）记录在 router 中，作为 `provider.probe` 暴露；**`GET` 仍是纯读、绝不探测**（网络工作留在后台预热与显式刷新路径），UI 在最近一次探测失败时显示琥珀色提示——过期的模型列表**看得见过期**，而不是被静默信任。

## v0.12.6-rc.0

**预发布（rc）** — 自 v0.12.5 以来最大的一批变更：**agent 平台重构**（结论层/等待/审批投递/数据兼容/HITL）+ **R9 等待线** + **删除异步化** + **前端 UX 横切整改**。本条目只做收口索引，逐条机制与证伪记录见各 PR 与 commit body。

### agent 平台重构（#544，单提交落地）
`backup/agent-model-v1-20261213-2347` 保留了完整 170 个提交的历史，落地时压成一个提交（360 文件，+24901/−11734）。
- **结论层**：`facts` 是唯一的结论表（scope / visibility / state / injection / ttl_ms），取代此前散落的多张「结论」表。
- **等待记账**：等待的截止时间、归属、可见性各只有一个写者（与下面的 R9 同源）。
- **审批投递**：不再有两套投递路径。
- **数据兼容与可度量**：旧库直接可读；新增的度量口径随迁移一起落地。
- **判据**：每一处改动要么**删除一个机制**，要么把某个事实移到**单一 owner**——不为兼容留第二写者。

### R9 等待线（#531）
- **无截止时间的等待变得不可表示**：`Subscription.expiresAt` 改为 `number`，`subscribe()` 是唯一写者并在入口校验；`dispatch()` 里那份重复的到期判断删除。
- 等待可跨重启存活、归属单一 agent、在 UI 中可见。事故来源：曾出现 `expiresAt: null` 的订阅 + 11 秒内 5 连休的风暴。

### 删除异步化（#542，取代 #534/#535/#538/#540）
- `DELETE /api/teams/:id` 此前 `await` 整个递归删除，`rmSync` 独占 Node 事件循环（实测成员 home 目录可达 **196 万条目**），全 App 的页面/轮询/对话一起排队。
- 现在请求路径只**记账**：一个事务清 DB 引用 + 写入 `deletion_jobs` 行，返回 **202**；单写者后台 runner 用 `fs.promises.rm` 逐目标让出，可续跑 pending/running 任务。

### 前端 UX 横切整改（#533，W1–W53）
右栏收敛为一台状态机（纯 reducer + 单写者，跨面板通知显式建模为 rails）；流式事件契约收口为 `makeStreamHandlers` 工厂（`send()` 与 reattach 共用）；Team Chat L1 交互、移动端一致性、Vim 键盘模型；附件拒绝可见化（不再静默丢弃）。

### 右栏收口与零散修复
- **#546**：浏览器历史空查询返回**全量**（原 `slice(0, 8)`），下拉可滚动；本地文件/产出物也有地址栏（路径可复制可编辑，文件级按钮集中在右侧）；右栏上下文自动附带。
- **#537** 右栏关闭收敛、头像降采样、错误提示插值；**#539** 提问横幅不再需要重进页面、输入框自增高不再缩回；**#545** agent overview 工作记录区补最小高度。

## v0.12.5

**正式版** — 0.12.5 这条线（rc.0 → rc.9）收口，并按用户实际升级路径补上一条**登录链路纠正**。此前所有 0.12.5 预发布都只在候选通道（`--tag next` / `rc.yml`）里流转，稳定通道没有动过；本版是这些内容第一次进 `latest`。

### 相较上一个正式版的主要变化
- **桌面自动更新重做**（rc.0–rc.8）：检查/下载/重启六态同一状态机、账号浮窗与系统菜单共用一份状态、`--publish never` 构建缺 `app-update.yml` 导致「检查正常、下载必崩」的问题修掉；**装不了更新的构建不再提供更新**（rc.9，不在 `/Applications` 的 macOS bundle 与 MAS 构建同等对待，整套「拖到应用程序文件夹」机制被净删除）。
- **启动体验**（rc.7）：启动不再阻塞等待 IM 适配器握手（实测每次省 ~11s）；启动页去掉端口号与耗时这类内部信息；语言解析收敛为单一事实源（en / zh-CN / es 三语全通）。
- **连接 Markus Hub 的登录链路**（#525，本版新增）：设置 → 账户 → 「连接 Markus Hub」此前打开 `https://www.markus.global/auth/login?redirect=markus://auth`，而 Hub 上**不存在** `/auth/login`（登录页是 SPA 路由 `/login`，`/auth/*` 由 Vercel 重写到不带 SPA build 的函数）→ 全新安装的 Windows 用户必然停在一页 503 纯文本。现在改走唯一通道：`ensureHubAuth()` 建 connect session → 系统浏览器打开 `/auth/connect?session=…&redirect=markus://auth` → 轮询 `connect-status` 取回 token。`hubLoginUrl` / `HUB_WEB_ORIGIN` 一并删除，避免第二套 URL 建造点再生。
- 细节与逐条回归见下方 `v0.12.5-rc.0 → rc.9` 各条目（rc 条目全部保留）。

### 升级说明
- 稳定版用户走 `latest.yml` 自动更新即可；macOS 请确认 Markus 位于 `/Applications`（不在此处的 bundle 本版起不再提供自动更新）。
- Windows 全新安装：装完直接进 **设置 → 账户 → 连接 Markus Hub** 验证登录链路。

## v0.12.5-rc.9

**预发布（rc）** — 一条产品逻辑纠正：**不再对装不了更新的构建提供更新**。上一版（rc.8+）会下载完整个包、再弹窗教用户把 App 拖进「应用程序」文件夹——那是把系统细节塞给了用户。正确做法是**根本不提供**：自动检测 → 后台下载 → 点一次「重启升级」，才是用户该看到的流程。

### 修复
- **macOS 上 bundle 不在 `/Applications` 时，整个更新器不启动**（`resolveUpdaterSupport()` 新增 `not-installed` 原因，与 MAS 构建同等待遇）。开发构建 / 从只读 DMG 直接运行 → 不下载、不弹窗、不撒谎。API 缺失（老版 Electron）仍按"支持"处理，不误杀。
- **删除整套"移到应用程序"机制**（这一版是净删代码）：`UpdateState.requiresMoveToApplications` 字段、`location-blocked` 事件、系统弹窗、两处文案 × 三语、`installUpdateNow()` 的拒绝分支。
- 顶部横幅同步去掉该分支；`updateNotice` 测试删掉已失效用例，`update-policy` 新增 `not-installed` 用例（**unknown ≠ no**）。

## v0.12.5-rc.8

**预发布（rc）** — 把"更新"这件事的两个入口做成**跟随真实状态**的控件，而不是各说各话的按钮。三条线：账号浮窗与系统菜单的更新入口统一为六态、点击即刻反馈、并修掉一个"检查永远成功、真下载必崩"的隐患。

### 更新入口
- **账号浮窗去掉「在浏览器中打开」**，换成更新入口——桌面窗口本身就是产品，那个链接只有在没别的可放时才值得占位。
- **系统菜单的「检查更新」此前是"第二视图但从不读事实"**：下载已经跑到 60%、或更新早已下载完成，菜单里仍写着"检查更新…"。现在两处共用同一状态机的同一份状态：`检查更新 → 正在检查… → 正在下载 N% → 重启升级版本`，并在每次状态变化时重建菜单（`subscribeUpdateState`）。
- **点击必须有即时反馈**：`checking` 显式渲染为「正在检查…」并禁用入口。此前点击确实触发了检查，但两处都不渲染 `checking`，1–2 秒的网络往返看起来就是按钮坏了。
- **「已是最新版本」只在用户主动检查时出现**（8 秒后自动复位）。每 4 小时的后台检查保持沉默——对没主动询问的人播报"已是最新"是噪声。
- **检查失败要有提示**：`error` 此前落到兜底文案，和"没点过"长得一样；现在显示「检查失败，点击重试」且保持可点。
- 浮窗与顶部横幅改为共用 `useDesktopUpdateState()` 一次订阅（两次订阅 = 同一事实两份拷贝）。

### 修复
- **`--publish never` 打包的构建缺 `app-update.yml`**，而它的缺失只致命在**下载**路径，不在检查路径：`AppUpdater.getOrCreateDownloadHelper()` 读 `(await configOnDisk.value).updaterCacheDirName`。表现为"检查一切正常，第一次真有新版就抛错"——正是那种会被误当成"按钮没反应"的故障。现在启动时自写 `~/.markus/app-update.yml` 并把 `updateConfigPath` 指过去。
- **web-ui 的 `DesktopUpdatePhase` 联合类型漏了 `up-to-date`**（只在桌面端加了），使浮窗里那条分支成为永不成立死比较（tsc 报 TS2367）。两侧现已互相注明是跨进程镜像。

### 国际化
`update.check` / `checking` / `downloadingShort` / `restartApp` / `upToDate` / `checkFailed` 六键 × 三语（en / zh-CN / es），菜单侧 `checkingForUpdates` / `upToDate` / `checkFailed` 同样三语；菜单键对账守卫（三语键集必须相同、无空标签）自动覆盖——缺键不会抛错，只会渲染成空白菜单项。

## v0.12.5-rc.7

**预发布（rc）** — 桌面启动体验与国际化收口。三条线：**启动不再等 IM 适配器握手**（实测每次省 ~11s）、**启动页重做**（动效 + 真实阶段文案，去掉端口号与耗时这类对用户无意义的内部信息）、**语言解析收敛为单一事实源**（默认跟 OS，设置页可自行选择，en / zh-CN / es 三语全通）。本条目同时是 rc.0–rc.6 那条自动更新线的收尾（见下一条）。

### 启动
- **每次启动白等 ~11 秒** — 根因：`start.ts` 的 Step 5 把 `connectConfiguredPlatforms()`（飞书 / Telegram 的远端握手）放在启动返回路径上，而桌面启动页正好卡在 `startBackend()` 与 `loadURL()` 之间。实测（`startup-2026-11-28.log`，三次启动）到 API 监听 1.7s / 20.7s / 2.7s，而握手恒为 10.6–11.1s。修复：适配器连接改为**后台进行**，但 `applyPersistedPlatformBindings()` 与 `setBindingLookup()` 仍在握手开始**之前同步执行**——这是入站消息真正依赖的部分，竞态窗口因此变小而非变大；适配器结果（日志行 + `progress.complete(5, …)` 汇总）在握手完成时汇报，内容一字未减。
- 因该改动推翻了「启动返回时适配器已连接」的旧契约，`commands-start-platforms.test.ts` 改为断言新契约（汇总仍会出现），并新增 `(a2)` 用例：**启动必须在握手未完成时返回**。证伪：`git stash` 掉修复后 (a2) 变红（60s 超时）。

### 启动页
- 去掉「已用秒数」与墙钟——那是诊断信息，已移入启动日志的 `[timing]` 行；界面只保留用户能用的信息。
- `services ready on :8056` 这类后端英文诊断曾直接渲染到界面（端口号、UI URL 对用户无意义且暴露内部细节），现在**跨进程只传 stage id**，文案由桌面端统一出。
- 视觉：双层极光背景漂移、logo 呼吸 + 光环脉冲、不定式进度条（不伪造百分比）、轮播快捷键提示。**splash.html 现在不含任何文案**（只有结构、动效与 `#status` 落点），文案由主进程从 `SPLASH_COPY` 注入——「半翻译的启动页」因此在结构上不可再发生。

### 国际化
- 同一块界面此前有**三个语言写者**：web-ui 读自己的 i18n 偏好、主进程读 `app.getLocale()`、splash.html 读 `navigator.language`。在中文系统上把界面切成 English，就会出现「英文应用 + 中文启动页」。
- 规则收敛为一条（`shared/locale.ts#resolveUiLocale`）：**用户在设置里的选择 > 操作系统语言 > 英文**。桌面四个面（应用本体 / 启动页 / 菜单 / 系统通知）全部读同一解析器，`app.getLocale()` 的语言分支一处不剩。
- 语言集合对齐为 en / zh-CN / es：**补全西语菜单 36 个标签**（通知文案早已由 `shared/notification-labels` 覆盖 es）；新增键对账守卫 `menu-i18n.test.ts`（三语键集必须相同、无空标签）——缺键不会抛错，只会渲染成空白菜单项，守卫是唯一能让缺口可见的东西。
- 选择持久化到 `~/.markus/desktop-ui.json`（主进程必须在任何渲染进程存在之前就知道答案），渲染进程切语言时通过 `app:set-ui-locale` 写回。

### 诊断（为定位升级慢而加，不改行为）
- 启动阶段分段计时：`[timing] config loaded` / `services created` / `api listening`；存储层单独计 `execution_stream_logs` 回填。
- 首次用于一次真实升级启动（20.9s）：**17.1s 在 `createServices` 内**，且已被夹逼到 `sqlite-storage.ts` 部署唯一索引的那段事务（`uq_channel_bindings_address_active` / `uq_organizations_org_slug` / `uq_agents_org_alias`）——回填计 0ms，迁移语句合计 <100ms。属**一次性成本**（索引建好后正常启动 2.5s）。

## v0.12.5-rc.0 → rc.6（桌面自动更新）

**预发布线（rc）** — 把桌面更新从「点一下跳官网」做成真正的后台下载 + 重启安装，并把分发从 GitHub 切到自有域名。补记：这段时间的中间版本此前未进本日志。

- **macOS 从来没能自动更新过**（线上 v0.12.4 实证）：`latest-mac.yml` 指向 `.dmg`，而 `MacUpdater` 只要 zip（`findFile(files, "zip", ["pkg","dmg"])`，否则 `ERR_UPDATER_ZIP_FILE_NOT_FOUND`）；且 feed 只有 arm64 一条——两个 CI job 各写同名 `latest-mac.yml`，后上传覆盖前者，Intel 机器因此无解。修复：mac 目标加 `zip`、单 job 构建双架构、`MacUpdater` 的按架构过滤即可正确选包。
- **更新状态单写者**：新增纯状态机 `update-policy.ts` + IO 壳 `updater.ts`；`ipc-handlers` / `menu` / `preload` 全部改为调用它（此前菜单自带第三个写者，绕过所有守卫）。下载进度、失败退避（4h→8h→16h→24h 封顶）、mas/未打包/非 AppImage 环境跳过，均有单测。
- **界面**：`UpdateNotice` 三态——下载中（带百分比）→ 已就绪「重启更新」→ 不在 `/Applications` 时提示先拖入；官网链接横幅只在没有原生更新器时（浏览器 / MAS）出现。
- **「重启更新」只把窗口隐藏、进程不退**（rc.1 实测）：根因是窗口 `close` 默认隐藏到托盘，而 `before-quit` 把强制退出看门狗注册在清理步骤**之后**，任一步抛错就会留下「无窗口 + 托盘仍在 + `quitting` 已置位」的僵尸态。修复：点按钮前先标记 `setAppQuitting(true)`；看门狗提前武装、每步清理独立 try/catch；新增「quitAndInstall 5 秒后仍存活」日志。
- **候选版策略**：候选版**不静默安装**（下载在后台，装不装由用户点）；候选版可**毕业**到正式版（先探 `latest-mac.yml`，正式版更新则放弃候选通道）——否则装在机器上的 rc 永远看不到同基线的正式版。
- **分发切到自有域名**：`app-update.yml` 仍由 GitHub 配置生成（`--publish never` + `generic` 会让 electron-builder 连 feed 都不产出，rc.4 因此红过），客户端启动时 `setFeedURL()` 指向 `https://markus.global/releases/`；官网通配转发到 R2。**通道靠文件名分离**：正式版写 `latest*.yml`，候选版写 `rc*.yml`，候选版绝不触碰 `latest*.yml` 与 `meta.json`；域名不可达时回退 GitHub Release feed 重试一次。
- **发布闸门**：`scripts/verify-update-feed.mjs`（三平台：mac 双架构 zip 可选、win exe + blockmap、linux AppImage、sha512 与尺寸对账）+ `scripts/verify-mac-artifacts.sh`（dmg/zip、`lipo`、`codesign`、公证、`stapler`）；`upload-to-hub` 改成**读 R2 源站**判定上传是否成功（此前读 CDN，rc.5/rc.6 都被边缘缓存误判成红）。

## v0.12.1

**正式版（patch）** — 由 `v0.12.1-rc.0` 转正。相对上一正式版 `v0.12.0`，本版三个主题：**工作流从「文本推断」变成「结构化契约」**、**审批与通知「只记录结果，不记录载荷」**、**前缀缓存稳定性与语义色 token 的静默 no-op 修复**。含 6 个功能 PR（#407–#411、#413），120 files changed, +15145 −1129。

> **升级注意**（细节见文末「升级与破坏性变更」）：任务表新增 `workflow_run_id` / `workflow_step_id` 两列并带可续跑迁移；工作流 YAML 的 `name` 必须与文件名一致；并发运行默认上限 3（`MARKUS_WORKFLOW_MAX_CONCURRENT`）。

### Bug Fixes

- **运行报「失败」，而它的 9 个任务全部「已完成」** — 根因是一次**单向棘轮**：`deriveRunStatus()` 只在 `run.status === 'running'` 时才被咨询，一旦运行被锁到 `failed`，之后重试并完成的任务再也纠正不了它。修复：运行状态被明确定义为其任务的**投影**，每次任务状态变更都重算（仅 `paused` / `cancelled` 两个人工决策态豁免）；所有写入收敛到唯一入口 `applyRunStatus()`（持久化 + 通知 + 广播 + 日志），使 live 路径与自愈路径不可能漂移。
- **历史运行打开后所有步骤显示「未开始」且不可点** — 两层根因叠加：① `CreateTaskRequest.notes` 声明为 `string`，而 `Task.notes` 是 `string[]`，runner 写入的 `[Workflow] … step: <id>` 在创建时被**静默丢弃**（实测 0 条带标记）；② 旧 UI 靠标题后缀匹配步骤，而该匹配器随 notes 读取器一并删除，迁移只能读 notes → 历史行永远无法连接。修复：抽屉把「未匹配」脚注变成**可点击的任务列表**并写明实情；此类步骤状态由「未开始」改为「未匹配（历史运行）」；删掉 runner 里从未生效的 `notes:` 参数（附原因）；另出一次性脚本 `scripts/relink-workflow-task-identity.mjs`，按 `[<displayName>] <step.name>` 对当期模板回填结构列，**仅当步骤名唯一**才写（0 或 >1 命中跳过并报告），默认 dry-run、`--apply` 才写、幂等 —— 实跑 5 runs / 48 tasks：38 relinked、10 已有身份、0 歧义。
- **点「查看任务」切到依赖图，但图是空的（或聚焦到无关需求）** — 四条根因，任一都足以致败：作用域从未设置（只调了 `forceOpenReq` / `setDagExpandReqId` / `setBoardType('dag')`）；`filterTasks(tasks, includeArchived)` 收下参数却从不读取（死参数）；需求列表分页（当时 384 行）且看板只装活动工作，归档运行的需求及其 16 个任务根本没进内存；`TaskDAG` 用 `filteredReqs` 解析 `expandedNodeId`，显式「打开此需求」输给浏览性过滤。修复：`openRequirementInDag()` 成为该意图的**唯一入口**（设项目作用域 + 清过滤 + 显示关闭项 + 展开）；聚焦自带数据（需求与其任务显式拉取并注入图）；`TaskDAG` 用完整节点集解析焦点；`filterTasks` 迁出为纯函数 `lib/boardFilters.ts`，`includeClosed` 成为真开关。
- **任务「取消（含依赖任务）」对话框背景透明，页面直接透出来** — 不是 z-index、也不是 backdrop：卡片用了 `bg-surface-default`，而主题**从未定义**这个 token，未知 utility 解析为空故不画背景（不报错、不炸构建，只有人肉发现）。同病的 `fg-quaternary` 约 100 处亦从未定义，"最暗标签层"实际继承父色。修复：先在一处改成 `bg-surface-secondary`（与其它对话框同款），再做根治 —— 9 个长期静默 no-op 的 token（`content-tertiary` 17 / `content-secondary` 14 / `content-primary` 9 / `surface-inset` 7 / `surface-2` 7 / `surface-3` 6 / `surface-base` 4 / `surface-tertiary` 4 / `border-hover` 2，共 70 处）在 `@theme` 各自**定义一次**，作为规范 token 的 `var()` 别名，单一取值来源随主题走；旧调用点不改即正确。守卫从"钉住几个 token"升级为**扫描整个语义色命名空间**（surface / fg / border / content / selected / switch），未定义即失败。
- **同一 agent 90 秒内发出 12 条完全相同通知；负责人点了「同意」却记成「已批准」并自行编造答案；飞书卡片把一次正确点击判成「未回答」** — 三起线上事故，根因在 `notify_user`：它把通知正文以 `role:'assistant'` 写回 agent 会话，插在 `assistant(toolCalls)` 与其 `tool` 结果之间，属非法协议序列，`sanitizeMessageSequence()` 只能整块丢弃 toolCalls + 回执 —— **交付证据在模型看到之前就被删掉了**，于是模型每轮重新推导"我还没发过"（同一事实两个写者）。修复：**删除会话内写入**，改由 tool result 承载 `notification.id/title/priority/to/deliveredAt`；新增 `requires_freeform` 与唯一判定 `assessResponseCompleteness`（「三个数字」这类必须填答的问题，点击无法冒充答案）；`answersFromTap` / `isAnswerableByTap` 在唯一写入点把"点击"归一化成"回答"；卡片新增真实状态 `pending`（不再映射成 `expired`）；`cardActorFields()` 决定只发人名或人名 + 平台 id（`respondedBy` 是**来源标记不是平台句柄**，`user_…` 会被渲染成 `<at id=user_…>` 导致整卡被拒）；dispatcher 新增 `onDelivered` 记录平台 message id，并用既有 `approval:resolved` 广播让跨界面的卡片随 UI 决策一起关闭。
- **`discover_tools` 单次调用上报耗时 112,424 ms，实际执行 3 ms** — 它只改本进程内存中的工具可见性集合，却被登记为写工具（`{ domain: 'session-tools' }`），必须排在任意 `'*'` 持有者（`shell_execute` / `apply_patch` / `background_exec`）之后；并发模式下同一 agent 的其它 worker 被活活饿死。修复：移入 `TOOL_LOCK_FREE` 白名单，并删除 `WRITE_TOOL_DOMAINS` 中唯一使用 `session-tools` 的条目（其余副作用已有串行化：MCP 连接走 `mcp-client.withStartupLock`，`Set.add` / `Map.set` 在单线程内原子）。**遗留**：锁等待时间仍被计入执行时间上报，`waitMs` / `runMs` 拆分未做 —— 下一个排查者仍会被这个数字误导。
- **人 ⇄ A2A 轮次切换处前缀缓存命中率 0%；一轮内 32 个 state checkpoint 追加成新块；org 命中率算成 9.6%；压缩信号从不触发；第二条 system 消息被吞** — 五个症状，同一类病（缓存键与结构被载荷/时序污染）：① 交互模式段位于 **system 段内部**，任何模式切换都让整个缓存前缀失效 → 移到 volatile tail（修复后同场景 35 分钟 26 个会话的命中率从 0% 到 94.6%）；② per-turn checkpoint 逐条**追加**而非合并（26 个会话 247 个块 / 3.4M 字符）→ 新增 `collapseStateCheckpoints()` 按 `## Section` 无损合并、插回最后一个 checkpoint 位置；③ `llm_request` 审计不带 `sessionId`，`cacheHitRateWindow` 恒为 null，且 org 层用**比率均值**（96% 的忙 agent 加九个空闲 = 9.6%）→ 新增 `aggregateCacheHitRate`（token 加权，无样本返回 `null` 而非伪造 0）与 `computeReplayRatio`；④ 压缩信号无输入 → `compactionGuidance` / `compactionActionLine` 收敛为单一决策点，`hold` 不再逐次打印，另加 150k 绝对下限；⑤ `convertMessagesOpenAI` 对**每条** system 消息都展开完整 cache-segment 列表（段被注入两次、第二条内容被吞）→ 导出 `collectSystemText()` 供 `chat()` / `chatStream()` 共用，加 `segmentsEmitted` 单次展开标志；`DEFAULT_COMPACT_KEEP_LAST = 40` 收敛为单一常量（此前四个写者、两个数字，20 从未生效）。
- **工作流卡片「发送到智能体对话」静默选中团队经理并导航离开** — 发送路径分叉：任务/需求早已有选择器，工作流是例外，直接取 manager。修复：改开同一个 `SendToChatModal`（chip 为 `@[name](workflow:<name>)`），**预选**所属团队 manager 但收件人交用户决定；收件人列表改用共享 `<Avatar>`（上传图 → agent 首字母 / 人类剪影），并在首渲染把选中行滚入视野（100+ 收件人时预选项原本落在折叠线以下，看起来像没选）。
- **「取消运行」只说"所有运行中和待处理的任务"；需求状态是个原生 `<select>`** — 破坏范围用模糊措辞、状态机被表达成自由选择控件（OS 菜单不说明后果，非法项仅置灰，读起来像"随便选"）。修复：确认文案改为「将取消 N 个未完成任务（该运行共 M 个）」，N 由已加载任务排除终态算出，未加载则**明说并只给总数、不编数字**；状态改为「当前状态 + 圆点」按钮菜单，**仅列** `REQ_ALLOWED_TRANSITIONS` 中当前位置合法的转移（单一来源），`completed` 标注"终态"；取消刻意不入菜单（保留独立红按钮 + 自身确认）；暂停仍**无**确认（可逆、同按钮 toggle，加确认只会训练盲点通过）。删除失去用途的 `ALL_REQ_STATUSES` 防第二份漂移。
- **步骤弹窗打开就聚焦首个输入框，所有字段永远是 input，role 是自由文本** — `manager` 拼错会在运行期打断角色解析。修复：打开不再 autofocus，点击前只读（blur 保存、Esc 放弃该字段），role 改 `<select>`。
- **复制工作流模板生成同名重复卡片** — 写出 `<newname>.yaml` 但 YAML 内 `name:` 仍指向原名，`resolveWorkflowFile` 可能指向任一文件。修复：新增 `prepareDuplicateYaml()`（重写 `name`，`displayName` 加「（副本）」）；服务端 `addWorkflow` / `updateWorkflow` 拒绝 `name` 与文件名不一致的 YAML（先查存在性，缺失仍报 not found）。
- **步骤交接把「步骤 id」写进了要求 `task_get` 的位置** — prompt 前言写 `step-1-research`，而该工具要 `tsk_…`，照做即 `Task not found`，agent 只能反查自己记录的 `blockedBy`（同一事实用错标识符空间）。修复：`buildWorkflowContext` 改输出上游 **task id**（任务按拓扑序创建，必已存在）并给出精确调用；保留「下游会消费你的交付物」提示；上游步骤未落地时显式说明。

### Features / Refactor

- **工作流 P0：结构化的步骤身份、真正的超时、运行快照、准入控制** — 步骤身份此前靠**三重新猜测**（notes 里的 `step: <id>` → `[Workflow] Step name` 标题后缀 → 位置顺序），改个标题就全断；`steps[].timeout` 只解析进 `stepConfigs` 从未被读，卡死步骤让运行永远 `running`；运行只存 `workflowName`，改 YAML 会改变历史运行的含义；并发运行无上限（只有"同一 workflow 不能重复"）。落地：`tasks.workflow_run_id` / `workflow_step_id`（runner 在创建任务前先分配 run id 并写入），`matchTasksToSteps` 改为按 `workflowStepId` 的纯 join；`migrateWorkflowTaskIdentity`（migration `003-workflow-task-identity`，ALTER + `COALESCE`，可恢复且幂等）一次性回填旧标记；`WorkflowRunner.enforceTimeouts()` 由调度 tick 扫描，按任务自身 `startedAt` 重算 deadline（跨重启有效），失败文案 `Step timed out after …`；`workflow_runs` 增 `template_version` / `template_hash` / `template_snapshot`，抽屉按**快照**渲染步骤（历史运行无快照时回落当前模板）；`createRun` 成为团队级准入的单一入口，超限抛 `WorkflowConcurrencyError`（`MARKUS_WORKFLOW_MAX_CONCURRENT`，默认 3）。
- **工作流 W2：步骤数据契约「声明 → 静态校验 → 运行期强制」** — 数据其实能流（`blockedBy` 排序 + `task_get` 取交付物），缺的是**契约**：没人声明产出、没人校验、消费方不知道该读哪个产物（`StepDef.inputs` 一直存在却从未在运行期被读）。落地：`StepDef.outputs[]`（`{name,type?,required?,description?}`）+ 既有 `inputs`（`from`/`as`）；`validateWorkflowTemplate` 在保存时拒绝：输出名非空且步骤内唯一、`type` 必须是真实 `DeliverableType`、`inputs.from` 必须是**传递依赖**、`inputs.as` 必须命中上游声明过的输出；运行期 `missingOutputs()` 按 `type` 比对交付物，缺失即失败该任务并写 `Workflow output contract not met: missing …` 且通知 manager；消费方 prompt 列出本地名 / 类型 / 上游 task id / 要调用的工具。向后兼容：无 `outputs` 的模板行为不变，无快照的运行不会被追判失败。
- **工作流卡片重做成可交互 disclosure，且「同一事实只留一种表示」** — 旧卡片头部是 24px 的 `<div onClick>`（无键盘路径），聊天深链嵌在可点击头内靠 `stopPropagation()` 存活，"最近运行"是第二个手写折叠 div；详情未返回前白屏并吞掉错误；展开面板向用户打印原始 `depends_on` id；编辑/删除 API 存在却无人调用。第二遍又暴露三种"同一事实两种表示"：依赖既有 step 列表又有按模板顺序排列的 chip「DAG」、头部进度与正下方运行行重复、运行行堆满动作按钮。落地：唯一的 `Disclosure` 原语（真 `<button>` + `aria-expanded/controls` + focus-visible + 44/36px 命中区 + 折叠时 `inert`），动作按钮作为 summary 的**兄弟节点** —— 让嵌套交互元素在结构上不可能，而非靠补丁；新增 `lib/workflow-view.ts`（状态→中文标签、依赖 id 转名、最长路径分层、step↔task 映射、进度、展开持久化）；步骤一行一条，点开 `WorkflowStepModal`；依赖合并为一张分层图（一行 = 一个依赖深度，同行并行并标注「并行 N 步」，`↑N` 标多上游，自上而下即执行顺序）；运行行只留一个 `…` 打开 `WorkflowRunDrawer`，动作都归那里；详情 fetch 移入按展开集 keying 的 effect（骨架屏 + 可见重试），多卡可同开、跨刷新保留，仅运行中 4s 轮询且跳过隐藏页；步骤状态收敛进单一 `STEP_STATUS_META`。
- **模板（定义）与运行（实例）分离** — 同一张卡片此前混用两种对象：描述渲染两遍、模板步骤显示「已完成」徽章和「查看对应的任务」、步骤流画运行状态点、运行行只有角落 28px 的 `…` 可点。落地：弹窗改为编辑器（name/role/prompt，走既有 `PUT .../workflows/:name`，Cmd/Ctrl+Enter 保存），步骤流去掉状态点，运行行整体成为按钮。
- **需求级批量批准** — 新路由 `POST /api/requirements/:id/tasks/approve-bulk` + `TaskService.approveRequirementTasks()`，刻意做成对既有单写者 `approveTask` 的**循环**而非第二条批准路径，故仍走 pending 守卫 / HITL 结算 / gate-aware apply；不合格任务跳过并给出原因，逐任务报错使部分失败不会看着干净；`dryRun` 零副作用返回"将发生什么"，确认框用真实数字，并明说「将同时启动 N 个任务」（批准即启动）。刻意不做"批准不启动"与需求级继承批准。
- **账号气泡新增「问题反馈」与「成长大使」** — 反馈 modal（标题必填、详情、最多 5 图 pick/drag/paste、联系方式默认账号邮箱，截图经 `hubApi.uploadImage` → Hub `/api/upload` → R2），新增纯规则 `lib/feedbackAttachments.ts`；成长大使 modal（邀请码复制、已邀请 / 已订阅 / 已获积分，复用 `GET /api/user/referral`）。顺带修掉一批手感问题：气泡里的积分数字是唯一点了没反应的数据 → 打开 Hub settings `?tab=billing`；移动抽屉积分行虽是按钮却无 affordance → 补同款 chevron + tooltip；团队聊天头部动作顺序改为 新对话 → 查找 → 历史 → 侧栏；大使弹窗曾指向 `settings?tab=billing` 而邀请卡在 overview（tab 覆盖把用户送到错页）→ 改指 settings 根；积分图标 24×24 的 zap 缩到 11px/stroke 2 时两个锯齿塌成一条斜线、且闪电表达速度而非余额 → 定为票据字形（缺口轮廓 + 虚线齿孔，小尺寸仍可读），气泡 12px 与抽屉 16px 同一字形。

### Tests

- 新增：`web-ui/test/workflowCard.test.tsx`、`workflowView.test.ts`、`sendToChat.test.tsx`（6 个守卫）、`tailwindTokens.test.ts`（钉住依赖 token 并断言 `surface-default` 保持不存在，后升级为扫描整个语义色命名空间）、`src/lib/feedbackAttachments.test.ts`、`org-manager/test/requirement-bulk-approve.test.ts`（5 例）。
- 上下文 / LLM：新增 `compaction-timing`、`context-checkpoint-collapse`、`context-history-immutability`、`context-interaction-mode-tail`、`llm-system-messages`、`cache-aggregation`；改 `context-budget`、`context-engine`、`context-engine-deep`、`context-scenario-matrix`、`prompt-profiles`、`cache-optimization`、`provider-helpers`、`scenario-tool-face`、`agent-targeted-coverage`。
- 审批 / 通知：新增 `core/test/notify-user-context-truth.test.ts`、`notify-vs-ask-tool-semantics.test.ts`、`org-manager/test/hitl-response-completeness.test.ts`、`comms/test/gateway-requires-freeform.test.ts`；改 `cli/test/approval-card.test.ts`、`org-manager/test/approval-single-execution-point.test.ts`。
- 并发：`core/test/agent-write-lock.test.ts` —— 持锁 300 ms 期间断言 `discover_tools` <100 ms（修复前会阻塞至锁释放）。
- 工作流提示：新增「旧 `task_id="s1"` 不得回归」的守卫，防止步骤 id 重新混入 `task_get` 调用位。

### Stats

- 自 `v0.12.0`：120 files changed, +15145 −1129；其中 `packages/web-ui` 43 files +4448 −364，`packages/core` + `packages/org-manager` 45 files +9322 −715（区间统计，含对应提交之外的改动）。
- PR：#407（ui-optimize 合集）、#408（回填历史运行身份 + 冻结历史 token 债务）、#409（审批/通知记录结果）、#410（`discover_tools` 去锁）、#411（缓存稳定性 + 压缩信号 + system 消息）、#413（反馈 + 成长大使 + header/nav 打磨）；#412 / #414 为版本发布 PR。

### 升级与破坏性变更

- **数据迁移**：`003-workflow-task-identity` 新增 `tasks.workflow_run_id` / `workflow_step_id` 并回填（ALTER + `COALESCE`，可续跑、幂等，不删数据）；`workflow_runs` 增三个 template 快照列。
- **行为收紧**：工作流 YAML 的 `name` 必须与文件名一致，否则 `addWorkflow` / `updateWorkflow` 拒绝。
- **接口删除**：`CreateTaskRequest.notes?: string` 被删除 —— 它因类型不匹配（`Task.notes` 是 `string[]`）从未生效，且已无调用方。
- **需保留的升级路径**：`scripts/relink-workflow-task-identity.mjs` 只在仍可能服务 P0 之前（2026-10-27 前）创建的数据库时才必须保留；不再需要时方可删除。
- **新配置**：`MARKUS_WORKFLOW_MAX_CONCURRENT`（默认 3）。
- **已知残留**：4 个历史运行仍无法逐步映射（需一次性修复，不做运行期推断）；约 70 处旧 token 名仍在使用（已定义别名，机械重命名留后续）；`waitMs` / `runMs` 未拆分，锁等待仍计入工具执行耗时。

> ⚠️ **已知缺口**：`v0.11.2` / `v0.11.3` / `v0.12.0` 三个正式版（及其 RC）尚未在本文件补录。本版上述内容全部取自 `v0.12.0..v0.12.1` 的真实提交与 diff；更早版本的完整记录见 GitHub Releases：https://github.com/markus-global/markus/releases 。补录待办已记录。

---

## v0.11.1

**正式版（patch）** — 相对上一正式版 `v0.11.0`，本版为**修复合集**，主题是 **Team Chat 流式保活收尾**、**Agent「沉默」契约重构** 与 **工具预算淘汰策略修正**。含 5 个 PR（#341 / #343 / #344 / #346 / #347），无新增对外功能、无破坏性变更。

### Bug Fixes

- **同一 Agent 多 tab：一个 tab 结束后切到仍在输出的 tab，动态边框与「输出中」闪一下即消失** — 现象：两个 session tab 同时输出时各自正常、切换也正常；但其中一个 tab 结束后切到另一个仍在输出的 tab，会先正常一瞬，随后边框与活动态消失（像已结束），而后端其实仍在生成。根因是**同一事实两个来源，且清错了键**：① 回合终态调用 `clearStreamSession(sendKey, sessionId ?? undefined)`，而该 key 是 **Agent 级**（同一 agent 的多个 tab 共用），传 `undefined` 即**整键释放**，会把兄弟 tab 的存活标记一并抹掉 —— 当回合未解析出 `sessionId`（新建 tab，或消息被服务端 MERGED 进在飞 run、无 `session_start`）时正好走这条分支；② 幽灵对账 effect **只信 `chatStore`**，而它恰恰是可以失真的一方 —— 被抹成空闲后，对账把活气泡判为幽灵并落地边框、停掉 running 工具段，而缓冲管理器的相位仍是 `streaming`（`beginStream` 早于 `session_start` 登记），**它才是权威却没有否决权**。修复（权威归一）：新增纯函数 `shouldSweepGhostStreaming()`，纳入管理器相位**一票否决**（`streaming` 时不清理；真幽灵不会被滞留 —— 终态 `endStream` 会把相位落成 `ready`，届时照常清理）；未解析出 sessionId 的回合改传 `NEW_CHAT` 占位标记，绝不整键释放兄弟 tab；并新增 `agentBusy(k) = hasLiveStream(k) || phase === 'streaming'`，同时让 `endStream` 也重新对账 busy，避免侧栏永久「工作中」（旧 bug 复发）。
- **切走 session tab 再切回，正在输出的气泡活动态丢失** — 根因：管理器与 React 侧对「这条流属于当前会话吗」存在**两套互相矛盾的判据**——管理器只认 `set.has(sessionId)`，而 React 侧还认 `NEW_CHAT` 占位 id（流可能早于服务端分配真实 session id 就开始）；于是切回时管理器把在飞气泡当作「别的会话留下的陈旧行」丢弃，并在本轮 DB 加载时被整条替换。修复：新增 `placeholderTurnBelongsTo()` 与 React 侧对齐；`otherSessionStreaming` 由负向改为**正向判定**（须存在「非本会话、非占位」的标记，才算他人拥有这条流）。
- **同 Agent 多 tab 并发：后台 B 的加载冲掉正在看的 A** — 后台会话加载满足 `loadingSession === sessionId` 时被当作「当前视图」，其内容写进共享 display buffer，导致正在看的会话整个消失。修复：新增 `pinnedToOtherSession` 守卫 —— 已明确 pin 到别的会话时，永远不许写 display。
- **同 Agent 多 tab：一个 tab 结束会把 Agent 整体标成「空闲」** — `phase` 是 **Agent 级**而流是**单会话**的：A 结束置 `ready`，即使 B 仍在流，也会使 B 的存活判据全部失效，气泡在下次恢复/合并时被当陈旧行丢掉。修复：`getPhase` 改为**派生** —— 只要该 Agent 还有任一 live 流就返回 `streaming`；`clearStreamSession` / `abortStream` 的 busy 标记改按剩余存活流派生。
- **Conservator 把「正在执行长工具」误判为卡死（反复唤醒）** — 现象：健康且正在跑长工具的 agent 被反复「恢复」，短时间内多次触发 recovery heartbeat（白烧 LLM run + 打断真实工作）。根因：**同一个存活判据被写了两遍** —— ① `AgentDirtyInput` 没有 `lastProgressAt` 字段（调用方早已传入，只是没接进该判定）；② 动作阶梯的兜底分支独立重算同一判据且不看进展。**只修 ① 无效**（`dirty=false` 时不会短路返回，会落到 ② 照样唤醒）—— 由回归测试当场抓出。修复：`AgentDirtyInput` 补 `lastProgressAt`、`evaluateDirtyState` 新增「进展新鲜 ⇒ 非脏」、动作阶梯纳入 `progressFresh ⇒ observe`，并新增 `progressGraceMs`（默认 10 分钟，依据单个不产生中间进展的工具调用上限 `SHELL_TIMEOUT_MAX_MS = 5 分钟` 取 2× 上界）。
- **Agent 间「元回路」：双方反复发送「我决定不回复」** — 现象：两个 Agent 各发数条零信息量消息，内容均为「该消息为重复回显，无待办，不重复回复」，而**文本自身已声明不再回复却照样发出**，形成可自持放大、烧钱的回路（每轮都是一次完整 LLM run）。根因：平台把「沉默」实现成一个**文本口令**（`[NO_RESPONSE]` / `[NO_REPLY_NEEDED]`），再由多层正则兜底模型不吐口令时写下的内容；本次模型写了一段「解释自己为什么不回复」的散文，含口令字样但无方括号、也非致谢语气，多层兜底全漏 → 被当正常消息投递 → 对端视为新输入 → 回路。**要害**：要求模型「输出一个 token 来表示不说话」本身就逼它产生文本；而它一旦不吐 token，写下的任何东西都会被投递 —— **沉默没法用说话来表达**。
- **主动沉默被下游误判为「异常空回复」而重试** — 采用 `end_turn` 契约后，`agent.sendMessage` 返回空回复，api-server 侧正确抑制（什么都不发），但 attention 侧 `detectAbnormalCompletion` 对 `reply === ''` 直接判为 `empty reply from LLM-invoking item` 并把消息 requeue 重试（白烧一次 LLM run，且 mailbox item 未被标 completed）。根因同前：**「主动沉默」与「出错」共用同一个判据**，无法区分。修复：新增哨兵 `END_TURN_REPLY_SENTINEL`（与 `COMPLETION_MARKER` 同源），`agent.ts` 用**单调计数器** `endTurnCount` 在 delegate 包装层前后快照，本回合调过 `end_turn` 则返回哨兵；`attention.detectAbnormalCompletion` 把哨兵视作合法终态（与 `[preempted]` / `[cancelled]` 同级）。哨兵只流向 attention，api-server 拿到的仍是原始空串，**对端永远看不到哨兵**。
- **`install.sh` 承诺一个已不存在的安装器** — 不支持的 OS 分支仍提示 "Markus supports macOS, Linux, and Windows (PowerShell installer)"，与该脚本下方「只有 Linux 有独立二进制」的说明自相矛盾。该悬空引用是 v0.8.5「分发策略重构」（`install.ps1` 被刻意移除）时漏掉的用户提示文案。修复：改为「macOS/Linux 走本安装器；Windows 装 Desktop App (.exe)；CLI 全平台统一用 npm 包 `@markus-global/cli`」。**教训**：删除产物时须全仓库 grep 残留引用，包括脚本内的用户提示字符串。

### Refactor / Features

- **`end_turn` 工具化「沉默」契约（替代文本口令）** — 把「主动结束对话 / 无需回复」从**文本口令**改为**类型化工具调用**。理由：文本口令可被模型改写、无法与「出错」区分、也无法统计归因；而 `!reply.trim()` 同时覆盖「主动静默」和「模型挂了」—— 既统计不出抑制机制是否生效，也判断不了沉默是「判断」还是「故障」；工具调用则把这件事变成**可审计的事件**。落地：新增终止型工具 `end_turn`（无必填参数，可选 `reason` 仅记本地审计、**永不发给对端**）；`shouldContinueToolLoop` 是 5 个工具循环入口的**唯一判定源**，一处改动即让 chat / chat_stream / task_execution / respond_in_session / continuation **五种模式同时获得终止能力**；回复装配处强制返回空串，下游既有「空回复即静默」分支一行未改。同时把 `[NO_RESPONSE]` / `[NO_REPLY_NEEDED]` / 正则兜底**三套并存机制收敛为一套** —— 上下文提示、api-server 提示注入、task-service 全部改为 `end_turn`；并修掉一处正确性 bug：`comment_response` 的「强制重试」守卫原先只认 `[NO_REPLY_NEEDED]`，改认 `end_turn` 后若不加 `!this.endTurnRequested`，agent 调了 `end_turn` 反而会被系统判定「没评论」而反复重试。
- **工具 schema 预算淘汰：由「按体积」改为「按层级」** — 根因：淘汰按 schema **体积**挑受害者，于是「某个工具能不能活下来」取决于它的 JSON 有多啰嗦，而非 agent 是否需要它；且「必须保留」是一份**手工维护名单**，失效方式就是「某天有人忘了加」—— 已发生过两次（含 `end_turn` 自身）。修复：新增 `toolEvictionTier()`，**层级为主键、体积仅作同层 tiebreak**（0 = HITL / 终止信号，永不裁；1 = 核心工作工具；2 = 普通内置；3 = 情境型 + skill / MCP，最先裁），并把 `kb_*`（记忆系统读路径）提入核心保留。
- **不可达工具告警（should-never-happen 显式化）** — 淘汰后计算 `unreachable`（既无注册处理器、又不可 `discover_tools` 激活）并 `log.warn`。此前这种情况静默埋在 info 级「已裁剪」日志里（单个 pack 单日可达 95 条）。同时修掉两个**活着**的死锁：`end_turn`（修复前会被预算驱逐，导致「提示词要求调用但工具不存在」→ 模型退化成写散文 → 回路复活）与 `open_right_panel` / `collapse_right_panel`（不可见且 `discover_tools` 找不回，右侧面板功能半瘫）。
- **Team Chat L1 私聊列表按智能体顺序排序** — 私聊区块此前无任何排序，直接呈现 API 原始顺序。现按会话两位参与者在 L1 中的位置排序（先取靠前者、再取靠后者）。**为何不按发起者排**：`A↔B` 与 `B→A` 是同一个会话（`channelKey` 已按 id 排序归一化），若按发起者排，同一会话会随「这次是 A 发还是 B 发」在列表中漂移；只有按两个端点中在 L1 里靠前的那个定位，「秘书与其他 agent 的私聊」才会稳定排在最前。键盘 j/k 导航顺序同步修正，避免视觉顺序与键盘顺序不一致。

### Tests

- 新增 `ghostSweep.test.ts`（管理器相位否决 / 相位落 `ready` 后仍须清理真幽灵的反向守卫）、`ConversationBufferManager.concurrency.test.ts`（占位释放不波及兄弟 tab，与整键释放对比留证）、`ConversationBufferManager.tabswitch.test.ts`；`tool-selector` 新增层级映射与「同等体积下情境工具必须先于核心工具被裁、保护工具预算 = 1 也须存活」用例，以及**机器校验的守卫**：扫描 `pushUnique` 调用点，断言每个注入工具必须「受保护 **或** 可 `discover_tools` 激活」，把手工名单的「MUST stay in sync」从口头约定变成测试强制；`agent-loop` / `attention` / `context-scenario-matrix` / `agent-conservator` 均补回归（含端到端复现线上故障，以及「进展陈旧 / 字段缺失 ⇒ 仍须判污」的反向守卫，防修过头）。
- 验证：`core` 3052 passed / 10 skipped（215 文件）、`org-manager` 1189 passed（55 文件）、`web-ui` 672 passed（41 文件）；`tsc -b` 全量 + `tsc --noEmit`（web-ui）+ eslint 均 0 error。

### Stats

- 自 `v0.11.0`：5 个 PR（#341 / #343 / #344 / #346 / #347），25 files changed, 1079 insertions(+), 77 deletions(-)

---

## v0.11.0

**正式版** — 由 `v0.11.0-rc.1` 转正。相对上一正式版 `v0.10.1`，本版主题为 **Agent 自愈 / 自我管理机制重构** 与 **Team Chat 交互可靠性**：包含一次架构级重构（存活仲裁、记忆与认知机制）、多项 P0 稳定性修复，以及 Team Chat 流式交互与气泡体验的系列修复。完整背景见下方 `v0.11.0-rc.0` / `v0.11.0-rc.1` 条目。

### Bug Fixes（自 `v0.11.0-rc.1`）

- **流式结束后气泡动态边框与「工作中」徽标不消失** — 现象：流式结束后最新气泡的扫描光环仍在、气泡顶部 agent 名旁仍显示「工作中」，但左侧 L1 列表该 agent 已显示「空闲」。根因是**同一事实存在两个来源**：气泡边框与顶部徽标读的是**消息派生字段** `isStreaming`，而 L1 侧栏读的是**权威流状态**（`chatStore` 的 streaming 集合）。当某条消息残留 `isStreaming: true`（幽灵）时，派生视图说「工作中」、权威视图说「空闲」，同一时刻给出互相矛盾的答案。修复（不猜、以权威为准）：`Team.tsx` 新增对账 effect —— 确认本会话确无流在跑、但消息仍带流式尾巴时就地清理幽灵；`ChatHelpers.clearGhostStreaming` 同时用 `stopRunningTools` 落地残留的 `running` 工具段（流已结束，不可能还有工具在跑），避免执行卡自身的 spinner 成为第二个「还在工作」的面板。
- **发送消息后需手动滚页才能看到 Agent 回复** — 现象：用户发出消息后只能看到自己的气泡，Agent 的回复在折叠线以下流式输出。根因：「发送后滚到底部」从来不是被保证的行为，而是一串可失败条件的副产品 —— 触发滚动的是消息列表的 layout effect，它有 4 个互相独立的提前 return（残留的 prepend 跳过标记、未结算的视图恢复意图、用户手势窗口、展开锚点抑制）；任意一个在发送瞬间成立，贴底就被静默吞掉。更关键的是 prepend 标记会被「下一条消息变化」（正好是本次发送）消费，转而滚到最旧那一行。修复：新增 `snapChatToBottomForNewTurn()`，在发送前显式清障（交还视口 + 取消恢复意图 + 清 prepend 标记）并保证一次贴底，并在 rAF / 60ms / 160ms / 320ms 多次复 assert 以扛住异步布局（空会话容器 `hidden`→可见、行高懒测量、agent 占位气泡晚一拍落地）；用户手势仍然优先，一接管视口即停止复 assert。

### Stats

- 自 `v0.11.0-rc.1`：17 files changed, 501 insertions(+), 116 deletions(-)，含 PR #337（2 个修复提交）
- 自 `v0.10.1`（累计）：32 个提交

---

## v0.11.0-rc.1

**候选发布（RC）**——`v0.11.0-rc.0` 之后的第二轮候选版，主题是 **Team Chat 气泡体验与右侧栏交互的收尾修复**。本版为纯前端（web-ui）改动，不含后端与数据层变更。

### Bug Fixes

- **旧回复气泡重新出现在最新消息之后** — 单个会话中，历史气泡会「漂移」到最新消息末尾，且刷新后依旧存在。根因：缓存里残留 `isStreaming: true` 的幽灵气泡（同一条消息被写入显示缓冲与会话缓存两处，流结束只收尾了被路由到的那一个）。`mergeDbWithCache` 无条件把缓存中的 streaming 气泡当「直播尾巴」追加到末尾，其时间戳为乐观发送时间故必然错位；更关键的是 `isCacheFresher` 按条目数比较新旧，多出的幽灵使缓存永远显得比 DB 新，导致权威 DB 无法覆盖，形成自我延续。修复：确立不变量「**仅当本会话确实有流在跑时，缓存里的 streaming 气泡才权威；一旦空闲，DB 是唯一权威**」——新增 `isStreamLiveForSession()` 做正向归属判断，非 live 时丢弃 stale streaming 行、并把 streaming 行排除在新鲜度比较之外；`restoreFromCache()` 同样剔除幽灵，避免切会话时立即复活。
- **聊天气泡高度包不住内容（内容右侧出现滚动条）** — 执行卡片给内容块自身套了 `max-h-*` + `overflow-y-auto`，滚动条长在内容上而非让气泡撑开；其中「思考正文」的判据还带了 `isActive`，导致工具**跑完的那一刻**才突然出现滚动条（即「有时候」的来源）。修复：气泡内（`embedded`）一律不设高度上限，由气泡包住内容；过长文本仍走显式的「展开/收起」。模态框与非 embedded 分支保持原样。
- **右侧栏标签条滚动条误触** — macOS 滚动条为浮层，被画在滚动视口内部底边，标签按钮下沿距视口底仅 2.3px，hover 显形时缩略块压住标签下半部分，点标签下缘会被命中为拖拽滚动。修复：标签条改为隐藏原生滚动条，并为标签滚动增加独立轨道（`TabScrollRail`），滚动条移出标签命中区域。

### Features

- **流式气泡动态边框** — 流式输出中的最新气泡新增一圈锥形扫描光环，直观体现「正在输出」；复用仓库既有动画基建（`@property --border-angle` + `border-rotate`，此前仅服务执行卡片），采用遮罩环而非 `border-image`（后者不遵守 `border-radius`，会切掉圆角），`inset: -5px` 画在内容外侧以零重排；流结束立即摘除 class，特效自动收束；附带 `prefers-reduced-motion` 降级为静态环。

### Tests

- `ConversationBufferManager` 新增 3 条回归（stale 尾巴不再追加 / 他会话流式时本会话幽灵被丢弃 / `restoreFromCache` 不复活幽灵），并改写 2 条断言旧行为的用例；新增 `tabScrollRail` 测试。web-ui 全量 642 项通过。

### Stats

- 自 `v0.11.0-rc.0`：3 个提交（PR #335），8 files changed, 509 insertions(+), 139 deletions(-)

---

## v0.11.0-rc.0

**候选发布（RC）**——自 `v0.10.1` 起的首个候选版。本版主题是 **Agent 自愈 / 自我管理机制的重构** 与 **Team Chat 流式交互可靠性**，包含一次架构级重构（存活仲裁、记忆与认知机制）和多项 P0 稳定性修复。

### Bug Fixes

- **心跳风暴根治（A/B/C）** — 单个 Agent 曾出现单日 600+ 次心跳的循环。根因：兜底器在「心跳暂时新鲜」时提前释放重试状态、`lastHeartbeat` 从未落库、心跳能力被错误放开。修复：心跳只在**状态或队列真正变化**时才触发巡检（纯时间戳 skip）、`lastHeartbeat` 随每次心跳落库、心跳路径统一收口。
- **shell 工具超时失效根治** — 设 120s 超时但到点后命令仍在跑。实为三层叠加缺陷：超时定时器只 resolve Promise 而**从不终止进程**；进程组判定在 spawn 后用 `ps` 竞态探测而失败，退化成「只杀 wrapper」；`bash -i` 的 job control 让工作进程逃出会话进程组。修复：超时后按**负 PID 做权威进程组 kill**、会话启动关闭 monitor mode（`set +m`），超时真正终止整棵进程树。
- **后台执行子孙进程泄漏** — 自我守护型命令（`sh -c 'cmd & exit 0'`）的子孙在 wrapper 退出后被漏杀。修复：`isolatedGroup` 改由 spawn 契约（`detached` ⇒ `setsid` ⇒ `pgid === pid`）决定，不再用 `ps` 反推。
- **并发实体锁粒度修正** — 设了 5 并发却仍在排队：邮箱实体亲和锁把同一需求下的所有任务连坐串行。修复：实体锁去掉 `requirement` 维度，同需求多任务可并行。
- **任务被 cancelled 后停滞** — 外部取消后任务既不恢复也不收尾，永久卡在 in_progress。修复：补 `cancelled` 分支，视同可恢复中断延后重放。
- **Agent 终态语义修正** — 此前「卡死自愈」「超时孤儿」「一次取消」「重试耗尽」都被错标为 completed（绿点），既假装成功又抑制补偿重投。修复：**只有明确正常完成才 completed**，异常一律 dropped（异常可见 + 允许重投）。
- **会话上下文压缩失效（P0）** — 长会话被内存 LRU 逐出后调用 compact 返回假成功（`flushedCount:0`），下一轮仍超限并被硬裁剪腰斩任务。修复：`compactSession` 补磁盘回退，并区分「未找到 / 无需压缩 / 已压缩」。
- **Team Chat 流式断连误判为回合结束** — 浏览器断流后气泡被当成「答完了」而收起，需手动刷新才看到仍在输出。修复：仅收到终止事件才算回合结束，断线自动重连并在**同一气泡**续写、拉取权威快照。
- **Team Chat 重复气泡** — 同一条回复渲染出两个气泡（前端本地 id 与服务端持久化 id 不一致）。修复：流结束后把气泡 id 对齐服务端 `messageId`。
- **流式「输出中」无反馈** — LLM 首 token 未返回的空窗期气泡看起来像卡死。修复：只要仍在流式且是最后一块就持续显示活动反馈，输出完成自动收束。
- **Agent 头像 / 头衔编辑、回调会话路由修复、消息气泡折叠与 i18n 回退** 等 UI 修复。

### Features

- **Agent 自我管理机制（P0/P1）** — 修复「工具声明了却激活不了」的深层缺陷（`schedule_wakeup` / `set_heartbeat_interval` 等 schema 注入型工具激活即失败）；新增 `memory_stats` / `memory_organize`，让 Agent 能主动整理记忆；并发分身之间共享工作记忆，不再互相失明。
- **Agent 记忆与认知机制彻底重构** — 单一写入者（禁止直接改写记忆文件，拒绝并引导改用记忆工具）、超预算**无损归档**（不再截断、不再拒绝写入）、预算单位统一为字符、损坏自愈先备份、摘要改为追加式多代锚点、观察与压缩碎片分池、`## Your Knowledge` 顶部新增**记忆健康横幅**、`knowledge_*` 重命名为 `kb_*` 去歧、notebook 工具归一、旧数据**迁移读取层**（读旧格式、只写新格式）。

### Refactor

- **存活机制重新设计** — 以 **Conservator 统一存活仲裁**取代三套互相打架的兜底器；**删除** `agent-dirty` / `agent-stall` / `agent-dirty-reconciler` 三个旧模块及全部对应测试。
- **状态机收敛** — 全部状态写入收敛到单一派生函数 `transitionStatus`（error 粘性、并行不覆盖、聚合守卫、force/reset 语义集中）。
- **移除认知准备管道（CPP）** — 删除 `cognitive.ts` 的多阶段 LLM 管线，改为确定性情境装配；深层召回交给 Agent 主动检索（更快、更省）。

### Docs

- 9 篇机制文档对齐（`MEMORY-SYSTEM` / `COGNITIVE-ARCHITECTURE` / `STATE-MACHINES` / `MAILBOX-SYSTEM` / `CONCURRENT-PROCESSING` / `PROMPT-ENGINEERING` / `AGENT-RUNTIME` / `ARCHITECTURE` / `GUIDE`）；新增 3 篇设计文档（记忆与认知重构、自我管理、存活机制），历史叙述中的旧名保留并标注「removed」便于追溯。

### Tests

- 新增回归：状态机收敛、心跳存活、记忆健康 / 迁移 / 观察顺序 / 整理工具、写入门禁、schema 工具激活、shell 超时终止进程树、后台执行子孙回收、Team Chat 重连等。**删除**被新架构取代的旧测试（`cognitive*.test.ts`、`agent-dirty*` / `agent-stall` 测试）。

### Stats

- 自 `v0.10.1`：19 个提交（PR #331 / #332 / #333），113 files changed, 6232 insertions(+), 2985 deletions(-)；净删除旧兜底模块 3 个、认知管道 1 个。

---

## v0.10.1

**正式版发布**——从 `v0.10.1-rc.0` 候选版提升为稳定版。rc.0 的全部内容见下方条目；候选期后追加一项修复：

### Bug Fixes

- **聊天模型判定改为显式能力标签**——此前「是否聊天模型」靠 `capabilities` 为空反推，导致声明了 `imageGeneration` 等媒体能力的模型被聊天选择器静默排除，二者不可兼得：`qwen-image-2.1` 因此无法在对话中选择；反过来若强行绑定，则每轮对话都请求 `/v1/chat/completions` 并 404 中断会话。新增 `packages/core/src/llm/model-capabilities.ts` 作为规则唯一权威实现：**聊天能力 = `capabilities` 含 `chat` || （无媒体标签 && mode 非媒体）**——媒体模型可同时声明 `chat`，既参与对话又可作图像端点；`router` 两处旧反推、`settings`（`llm_add_model` 的 enum 与文档）、`api-server` 能力建议、`ChatModelMenu` / `ModelRoutingSection` 全部改用新谓词（web-ui bundle 不能 import core，新增镜像 `modelCapabilities.ts`）。**向后兼容**：未声明 `capabilities` 的历史数据行为不变。

### Stats

- 候选期后 1 个提交（`v0.10.1-rc.0` → `v0.10.1`），9 files changed, 192 insertions(+), 20 deletions(-)
- 累计自 `v0.10.0`：42 files changed, 1256 insertions(+), 173 deletions(-)

---

## v0.10.1-rc.0

**候选发布（RC）**——从 `v0.10.0` 起的首个候选版，聚焦 LLM 多模态与本地自托管推理方向的修复与增强：

### Bug Fixes

- **Qwen-Image-2.1 本地接入复盘四大问题修复**（P0-1）模型能力声明缺失 → 本地/自托管模型无法路由到多模态能力：`llm_add_model` 新增 `capabilities` 参数（显式声明优先于模型 id 命名启发式并持久化到 customModels）；`llm_set_capability_routing` 新增 `force` 开关绕过命名启发式；`llm_list_providers` 输出 capabilities 元数据；image_generation 命名模式扩展本地模型家族（qwen-image/hunyuan/stable-diffusion/nano-banana 等）
- **媒体超时硬编码 → 慢速本地推理被误杀**（P0-2）：`LLMProviderConfig` 新增 `imageGenerationTimeoutMs/ttsTimeoutMs/sttTimeoutMs/videoGenerationTimeoutMs/decisionTimeoutMs`，OpenAI/MiniMax/DashScope/Fireworks/Markus Provider 全部接入（默认值与历史硬编码一致，可覆盖）；`llm_add_provider/llm_edit_provider` 支持 `*_timeout_ms` 参数并持久化
- **多模态 fallback 携带文本模型 id → 图像接口 404**（P1-3）：`router.resolveModalityProvider` 非文本能力不再复用全局文本路由默认模型 id；qualified provider/model id 拆分为显式 provider 走能力校验；`generate_image` 失败提示点明"文本模型不是图像模型"
- **usable_models 与路由校验能力判定口径统一**（P1-4）：单一查找入口 `findModelDeclaredCapabilities` 供校验与展示共用
- **Team chat 搜索**：find-in-conversation 同时查询服务端 FTS5 索引并列出全历史结果，移除重复的 ChatSearchPanel 入口；macOS 上 Team chat find 仅触发 Cmd+F，Ctrl+F 回落浏览器原生光标移动（Win/Linux 保持 Ctrl+F）

### Features

- **多模态默认超时统一放宽至 10 分钟** — OpenAI/MiniMax/DashScope/Fireworks/Markus 五 Provider 的图像生成、TTS、STT、视频生成四类媒体请求默认超时从 120s/180s 统一提高到 600s，覆盖本地/自托管推理服务器（diffusers、vLLM 等）首次请求需冷加载权重的场景；decide（决策模型）非多模态，保持 60s 默认不变

### Tests

- 新增 5 个测试文件 174+ 用例：capabilities 声明优先 / force 强制路由 / 媒体超时默认值 & 覆盖 / qualified-id 拆分 / 路由模型能力判定，全部通过

### Stats

- 3 个提交（自 `v0.10.0`），20 files changed, 676 insertions(+), 81 deletions(-)

---

## v0.10.0

**正式版发布**——从 `v0.10.0-rc.0` 候选版提升稳定版，rc.0 全量功能与修复见下方条目，并包含候选期之后的增量：

### Community

- **西班牙语本地化（es）** — 社区贡献 @ZoeySigel（#312 完整翻译 14 个 locale 文件），随后补齐 rc.0 新增的 162 个 key（#325），关键不变量全部通过：key 完整性零缺失、`{{var}}` / i18next 复数占位符零丢失
- **data-analyst 角色模板**（#310）— 新增缺失的数据分析师 Agent 模板，含职责表、5 步工作流、指标契约与验收标准；引用的 12 个工具逐一核对真实存在
- **release-notes-workflow 示例**（#311）— 跑在真实 WorkflowEngine 上的发布说明生成示例：git log 解析 → writer/reviewer 双 agent → 独立审查步 → 拒绝覆盖已有文件；配套 `example:release-notes` 脚本
- **README 全面重写** — 更短更酷：自举（Markus 由 Markus 开发）为最大卖点，面向独立开发者与小团队；同步 0.10.0 能力（真正并发 / ContextOS / 模型统一发现）

### Housekeeping

- 清理积压：6 个被新架构取代或已被 main 实现的旧 PR 关闭归档（逐一留技术理由）；2 个无效/已解决 issue 关闭；#294（Tasks 页面显示）已请求报告者升级 0.10.x 验证

### Stats

- 11 个提交（自 `v0.10.0-rc.0`），其中 6 个来自社区贡献

---

## v0.10.0-rc.0

**候选发布（RC）**——从 `v0.9.9` 起的首个候选版，涵盖并发基础设施、ContextOS 上下文引擎、Team Chat 状态机重构、LLM 模型发现统一等大块工作：

### Features

- **Decision 能力** — Agent 新增 `decision` 能力与 `decide` 工具（TypeSafe Jev 等决策模型），decide 描述补入 EVIDENCE 铁律（证据必须放进 state）
- **LLM 模型发现统一** — provider 元数据收敛为单一注册表，模型发现统一走官方 `/models` 接口，删除核对不了的内置模型条目；MiniMax 原生多模态端点补 GroupId；模型来源标记使前端不再硬编码模型清单
- **Team Chat 重构落地** — 状态收敛为单一事实源（chatStore 瘦身，S2–S6）；会话历史分页加载 + `session_rename` 工具 + 标题编辑；会话标题首轮 MUST 更新；流编排迁移 useChatStream + 结构化 thinking 事件
- **并发处理基础设施** — SessionWorkspace 状态下放 + mailbox 广播唤醒 + Attention worker 池；工具写互斥、锁健壮性、新对话 merge 修复；多 session tab 并发串台根治（原子 re-pin）
- **ContextOS 引擎** — v2–v5：尾块变更门控投递、压缩管线四处缺陷修复、cache-scope layout + session-scoped tools、完备性检查点 + 工具前缀冻结 + 缓存遥测；动态 context 移出 system 至 volatile tail 提升 prompt-cache 命中
- **Web UI 优化** — 快捷键教学（概览引导清单新步骤 + i18n）；浏览历史下拉 Ctrl+N/Ctrl+P；内置浏览器多搜索引擎（Baidu/Yandex/Brave/Ecosia/Sogou/360，移除 Ecosia）；通知铃铛「未读/全部」过滤；消息时间精确到秒；交付物目录型预览与子目录导航；右侧栏预览「发送给对话」；需求/任务详情「发送到对话」
- **移动端** — 抽屉增加积分与 Hub 账号入口、设置增加登出；输入框控件错位修复；消息页空白卡死修复

### Bug Fixes

- LLM 适配器高严重度缺陷：Codex 丢工具调用 / Gemini functionResponse.name 用错 / Anthropic 并行 tool_result 被拒 / Gemini 思维链泄漏为正文 / Ollama 思维链丢弃（done_reason 忽略）/ 安全拦截崩溃 / Anthropic 流内 error 事件被吞
- 心跳：折叠覆盖 processing 状态消除 7~12s 背靠背重复心跳；折叠时了结 incoming responsePromise 修调用方永久挂起；去重与会话按天滚动
- 安全/审计：shell 重定向静态拦截 + 单一写门禁；事件转发白名单补 agent:incomplete / entity-conflict；mailbox P0 原子认领/租约 + review_request 单播投递与 (task_id,round) 幂等
- 未读口径统一：列表与数字同源（服务端未读接口）、自己消息/正在查看会话不计未读、Team 徽标不再误算 A2A 消息
- 后台进程终止整组击杀（修子孙进程孤儿泄漏）；崩溃守卫不再杀死宿主进程
- markdown 中文路径二次编码 404、货币符号误判数学公式、GFM autolink 吞中文/全角字符等渲染修复

### Refactor / Docs / CI

- 移动端/概览：agent tab 精简为聊天/概览/产出，概览子 tab「文件」置首；状态介质收敛四层、锁按资源键归一
- 分支整顿归类分析文档 + 审计集中修复报告（问题→提交→测试映射表）；删除误提交的覆盖率备份目录与 audit-reports 工作记录
- CI 修复批：pnpm 版本声明、ci.yml 重复 continue-on-error、前端/后端覆盖率门禁（实测地板 + 棘轮守护）、backend-coverage 缺构建步骤
- 测试加固：0.9.9 后测试覆盖补齐、并发默认值对齐、隔离外部环境变量污染、会话不变量真链路冒烟门禁

### Stats

- 175 commits（含合入），156 个非合并提交，334 files changed

---

## v0.9.9

**正式版发布**——从 `v0.9.9-rc.0` → `rc.1` → `rc.2` 三轮验证后提升稳定版。功能与修复详见下方 `v0.9.9-rc.0` 条目，并包含 rc.1 / rc.2 的增量修复：

- **CI 修复** — LLM provider 测试 500（`isProviderDisabled` 漏可选链）；office PDF 测试在无中文字体环境跳过；mac vite build OOM（`NODE_OPTIONS=--max-old-space-size=8192`，根治 macOS 打包失败）
- **知识库修复** — 删除最后一条知识库路径后自动清理对应交付物；删除最后路径后跳过同步，避免后端报错
- **引导体系** — 引导状态服务端持久化（`preferences.guideHidden`），新用户可见引导、老用户永久不被打扰，覆盖 Google / GitHub / Email / 本地账户 / 会话恢复全部登录方式

## v0.9.9-rc.0

### Features

- **知识库（Knowledge Base）** — 绑定本地目录自动扫描同步；搜索范围扩展 `source / knowledge_root / content`；产出物页数据来源筛选；Agent 新增 `knowledge_search / knowledge_read / knowledge_list` 工具（T1-T7 全链路落地）
- **Office 预览与生成** — 统一 Office 预览组件（pdf/docx/xlsx 内联 + 回退），修复 Electron 35 下 PDF 预览崩溃（pdfjs polyfill + Worker Blob wrapper）；Agent 新增 `office_generate` 工具（docx/xlsx/pptx/pdf）；知识库路径支持系统目录选择器（浏览…）
- **per-agent 默认模型** — 每个 agent 可单独配置默认模型 + agent 自检工具 + 设置页按 agent 分组管理
- **可观测性（OB-1/2/3）** — 概览页把「思考中」展开为可读运行阶段；agent 列表派生运行 phase + 阻塞依赖标题；疑似卡死定位（心跳停滞 / 依赖已死明确提示）；无任务「处理中」脏状态自动兜底
- **稳定性加固（SS-1/2/3）** — provider 超时 / 熔断加固（单 provider 故障隔离）；前端流式 / 轮询死循环防护 + 断连自动重连；服务进程崩溃归因与自愈（崩溃日志 / 内存水位 / 启动看门狗自拉起）
- **内置浏览器开关** — 动态路由 / 配置持久化 / 设置页 UI 重构
- **LLM 重试 / 退避参数可配置化**（FD-2）— config/env 覆盖，Python 默认
- **定时任务可靠性** — agent 离线时不投递 + 卡死 `in_progress` 自动回收
- **UI 优化** — 依赖图中未完成需求强制显示其所有任务；工具分组修复（不再漏进「其他」）；任务操作 / 模型测试报错国际化 + 友好提示；概览页移除缓存命中率与 CU 指标；GFM autolink 吞掉 URL 后跟随的中文 / 全角字符修复

### Onboarding 全面修复

- 引导状态从浏览器 localStorage 升级为**服务端持久化**（`preferences.guideHidden`），三种登录方式全覆盖：Google / GitHub / Email（Hub 登录）、本地 init / 首登、会话恢复
- **新用户**：全屏向导 + 概览引导清单接力显示——向导完成后清单接棒，引导不再丢失
- **老用户**：登录 / 恢复会话即标记已引导，换浏览器、清缓存都不会再被打扰
- 全屏向导与引导清单解耦：向导中途退出 / 清缓存后，清单仍照常显示

### Bug Fixes

- A2A recipient liveness 使用运行时状态而非花名册；`wake_recipient` / `reply_in_session` 支持
- stop 后重连流写进上一轮气泡导致聊天错序
- `spawn_subagents` 并发版默认工具集
- DeepSeek 文本化工具调用泄漏 + 流式工具标签泄漏防护 + PDF/office/deliverable 边界修复
- failed-blocker 级联失败防死锁 + create/update blocker 校验 + google/ollama 流逐 chunk 重置超时
- 终端点击路径前校验文件存在，拼接错误 / 已删除路径不再打开预览
- 知识库绑定后同步全部路径（而非仅新路径）；删除路径增加确认弹窗后重新同步
- mailbox 严格状态项保护 + 丢失执行自愈，杜绝任务卡死 `in_progress`
- profilePage 徽标 i18n key 路径修复；未分组 agent 在 per-agent 模型设置中优先归组

### Refactor / Docs

- 动态 context 移出 system 移至 volatile tail，提升 prompt-cache 命中率
- context-os 压缩阈值延迟至 75% / WARN 对齐 80%
- 临时隐藏编程工具集成（过度工程评估）
- 反馈对照表归档交付物，删除三份临时文档

### Stats

- 63 commits, 152 files changed

---

## v0.9.8

### Features & Improvements

- **分享格式白名单门禁** — 交付物分享只允许 markdown/html，提交前最后防线拦截非白名单格式（含服务端 / 客户端双源清单，测试 5 例覆盖缺省兜底/放行/拒绝非文本/拒绝大写）
- **UI 优化** — 头像浮窗显示可用积分（配额+赠送+购买-已用）；全局滚动条统一为 5px 细样式；任务页左上角侧栏开关按钮；输入框打字时 Shift+Enter 换行提示（Enter 发送）；删除无人引用的废弃组件 ChatInput

### Bug Fixes

- **context window / max output 回退值过小** — 简化修复：宏旗舰模型（如 Claude 1M / GPT-5.x 1.1M）不再被低估约 8 倍；`refreshProviderLiveModels` 从 OpenAI 兼容网关 `/v1/models` 探测真实 `context_window/context_length/max_model_len/max_context_length` 及 `max_output_tokens`，不再硬编码 0 → 避免本地/网关模型因窗口误判导致的上下文打包异常

### Stats

- 3 commits, 16 files changed

---

## v0.9.7-rc.1

### Bug Fixes

- **模型测试支持指定模型** — 设置页测试前可选择待测模型（此前固定用默认模型，无法验证目标模型）；测试接口回显实际被测模型
- **Ollama 本地模型可发现、可使用** — 设置页 Ollama provider 卡片内集成本地检测（`/api/tags` 实时列出本地模型），可直接选用本地模型；此前 Ollama 只显示内置/云模型，本地模型既不出现也无法指定
- **新 provider 进入模型选择器** — team chat 右下角与设置页的模型选择器现可列出新增 provider 与 Ollama 本地模型（此前仅 markus 可选）
- **本地模型 context window 探测** — 通过 `/api/show` 读取本地模型真实上下文长度，避免使用错误的默认值
- **context window / max output 缺失不再报错** — 未知模型回退到安全默认值（128k/32k）并告警，而非直接抛错中断（覆盖各种 provider、各种模型场景）

## v0.9.7-rc.0

### Features

- **技能生态兼容适配器** — 外部技能 import/export（核心攻坚点），打通技能生态互操作
- **交付物分享到 Hub** — 产出物页一键分享（按钮 + 状态徽标 + 列表标识）；分享时自动上传引用媒体并替换路径（markdown/html），保留媒体引用语法
- **交付物页聊天对齐 Team Chat** — 输入对齐 + 按 agent 隔离主会话 + reattach 续接 + Cmd+B/L 快捷键
- **Agent 会话历史 recall** — storage/core 新增 session query 工具
- **OpenRouter 支持** — 统一 OpenAI 兼容 provider 核心，OpenAIProvider 补全 OpenRouter

### Bug Fixes

- **UI 卡顿与模型跳变** — 新建对话模型跳变 + 概览→团队切换卡顿
- **Team chat 附件** — image/file attachments 持久化到 `~/.markus`，注入 path anchor，对齐 multimodal 工具
- **流式 thinking 重复与消息错序** — 修复 web-ui 流式输出问题
- **Deliverables 快捷键失效** — Cmd+B/L 被全局监听器抢占与 L0 焦点吞键
- **Hub 分享状态不同步** — 右侧栏分享按钮状态轮询回写本地 DB；对齐 Hub 真实契约（share_reason 拒绝原因字段）
- **Missing context_window** — 通过 normalized catalog matching 修复
- **设置页模型路由首访「先空后填」** — 选项加载顺序修复

### Refactor

- **Prompt L0 收敛** — 去重/消歧/补强：blocked_by 心智模型 + 生命周期状态机 + 对话 vs 任务指针 + Manager 引擎收窄；scheduled 创建语法指针化；Available Skills 改 Agent 视角
- **OpenAI 兼容 provider 统一** — 核心逻辑合并，OpenAIProvider 补全 OpenRouter
- **HANDBOOK 化** — SHARED.md → HANDBOOK.md，绝对路径注入 prompt

### License & Docs

- **AGPL-3.0 → Apache-2.0（relicense，生效 2026-08-16，commit `965e8d94`）** + 商业扩展双授权（LICENSE-COMMERCIAL.md）
  - 本条目是**第一个以 Apache-2.0 发布的版本**：`@markus-global/cli@0.9.7-rc.0`（2026-08-18 发布，注册表 `license: Apache-2.0`）。
  - 此前发布的版本（`@markus-global/cli` **0.2.0 – 0.9.6**，含 rc，共 134 个）**仍按其发布时的 AGPL-3.0-or-later 继续有效**，不因本次变更而改变；本仓库不再以该许可证分发任何新版本。
  - 完整的许可变更说明见本文件顶部的「License history（许可变更历史）」段。
- **README 门面重写** — 60 秒惊艳 + 组织治理 + 生态兼容声明 + 案例区（中英双语）
- **社区基建** — CONTRIBUTING 全面完善 + CoC + 开发指南 + 社区入口

## v0.9.6

### Bug Fixes

- **Prompt 分层与协作契约** — Conversation-first 聊天场景、player-coach Manager 文案、knowledge `##`→`###` 归一化、Team Status `stopped` 提示、Learning Habits 截断；补充 “How Your Prompt Is Composed”
- **任务会话工具作用域** — 执行/评审等 work-context 工具不得 sticky 进自由聊天；`task_submit_review` 不再看板猜唯一 in_progress，须 ALS/`activeTasks` 或显式 `task_id`
- **Human chat 期间 defer heartbeat** — 避免对话中被心跳抢上下文
- **DELETE JSON body 预读** — 带 body 的 DELETE 在 route 入口预读并缓存，避免先 `await handle*Routes` 时 body 事件丢失
- **macOS arm64 DMG** — electron-builder 改用 **APFS**（修复 macOS 26 runner 上 HFS+ 打包损坏）；Publish 增加 `hdiutil verify` + 挂载/架构冒烟

## v0.9.6-rc.4

### Bug Fixes

- **macOS DMG CI cleanup** — 冒烟挂载成功后 `trap` 里 `rm -rf` 只读卷会在 `set -e` 下把 job 打成失败；改为先 detach 卷目录再清理，且 cleanup 永不非零退出

## v0.9.6-rc.3

> DMG 本体与架构校验已通过；Publish 在 EXIT trap cleanup 误失败。请用 **v0.9.6-rc.4**。

### Bug Fixes

- **macOS DMG CI 冒烟** — 挂载校验改用 `-mountroot`（卷名含空格时 `awk $NF` 会截断路径）；每个 matrix job 只打一个 arch，避免 arm64 job 顺带打出 x64 DMG

## v0.9.6-rc.2

> arm64 DMG 已改为 APFS 且 `hdiutil verify` 通过，但 Publish 冒烟挂载脚本因路径解析失败；请用 **v0.9.6-rc.3**。

### Bug Fixes

- **macOS arm64 DMG 损坏** — electron-builder DMG 改用 **APFS**（避开 macOS 26 Tahoe runner 上 HFS+ 打包损坏）；Publish 流水线对产物跑 `hdiutil verify` + 挂载冒烟 + 架构校验，坏包直接 fail

## v0.9.6-rc.1

### Bug Fixes

- **DELETE JSON body 预读** — 带 body 的 DELETE 在 route 入口预读并缓存，避免先 `await handle*Routes` 时测试/客户端 body 事件丢失
- **CI 测试** — converse 不再断言空 Task Board stub；`api-server` mock 支持晚注册的 body listener，并等待响应真正结束

## v0.9.6-rc.0

> npm `next` 曾短暂发布；桌面/CI 未完整通过。请用 **v0.9.6-rc.1**。

### Bug Fixes

- **Prompt 分层与协作契约** — Conversation-first 聊天场景、player-coach Manager 文案、knowledge `##`→`###` 归一化、Team Status `stopped` 提示、Learning Habits 截断；补充 “How Your Prompt Is Composed”
- **任务会话工具作用域** — 执行/评审等 work-context 工具不得 sticky 进自由聊天；`task_submit_review` 不再看板猜唯一 in_progress，须 ALS/`activeTasks` 或显式 `task_id`
- **Human chat 期间 defer heartbeat** — 避免对话中被心跳抢上下文

## v0.9.5

> npm `latest` 曾误发此版本（桌面构建已取消）。请优先使用本 RC / 后续正式版；稳定桌面包以 GitHub Release 为准。

### Bug Fixes

- **Prompt 分层与协作契约** — Conversation-first 聊天场景、player-coach Manager 文案、knowledge `##`→`###` 归一化、Team Status `stopped` 提示、Learning Habits 截断；补充 “How Your Prompt Is Composed”
- **任务会话工具作用域** — 执行/评审等 work-context 工具不得 sticky 进自由聊天；`task_submit_review` 不再看板猜唯一 in_progress，须 ALS/`activeTasks` 或显式 `task_id`
- **Human chat 期间 defer heartbeat** — 避免对话中被心跳抢上下文

## v0.9.4

### Bug Fixes

- **Prompt truncate** — 修复提示词截断导致协作规则与能力说明丢失的问题

## v0.9.3

### Bug Fixes

- **Windows 安装/升级** — 唯一安装路径：跳过会半删目录的旧卸载器；离开 INSTDIR 后杀进程、清空目录、直接 7z 解压并校验 `Markus.exe`；始终重建快捷方式；跳过已有 Authenticode 的 helper 二次签名；启动时自动修复缺失 `.lnk`
- **升级下载链接** — 客户端更新提示 / 菜单 / CLI / MAS 文案改为 `https://markus.global/#download`（首页下载区）

## v0.9.3-rc.7

### Bug Fixes

- **重新发版** — rc.6 的 npm 包已发布成功，但 Publish 流水线因「不可覆盖已发布版本」失败，导致 Windows/mac/linux 桌面构建被跳过；同内容重打 tag 以产出安装包

## v0.9.3-rc.6

### Bug Fixes

- **Windows 安装路径彻底收敛** — 删除层层 RC 字符串补丁史；`patch-nsis-templates.mjs` 改为按宏名正则替换（可幂等）。唯一安装路径：离开 INSTDIR → 杀进程 → 清空目录 → 直接 7z 解压 → 校验 `Markus.exe` → 写快捷方式。禁止 Rename/CopyFiles/「无法关闭」弹窗

## v0.9.3-rc.5

### Bug Fixes

- **Windows 安装丢 Markus.exe（rc.4 回归）** — 根因是解压前 `Rename $INSTDIR` 时进程 CWD 跟随改名，文件解压进 `__markus_old` 后被 `RMDir` 删掉。改为先 `SetOutPath $PLUGINSDIR` 再删除旧目录并直接解压，解压后强制校验 `Markus.exe`

## v0.9.3-rc.4

### Bug Fixes

- **升级无需手动删目录** — 安装器解压前自动把旧 `$INSTDIR` 挪到 `__markus_old` 再装入新文件并清理；坏掉的旧安装不用用户手动删除

## v0.9.3-rc.3

### Bug Fixes

- **Windows 安装「无法关闭」彻底拆除** — `rc.1` 弹窗来自解压阶段 stock `CopyFiles`（不是 Markus 进程检测）。改为 **直接 7z 解压到 `$INSTDIR`**，删除 CopyFiles/重试/误导弹窗整条路径；并排除 win32-arm64 的 node-pty ConPTY 文件

## v0.9.3-rc.2

### Bug Fixes

- **Windows「无法关闭」误报** — 根因是解压时 `CopyFiles` 失败后 stock 用同一句 `$(appCannotBeClosed)` 弹窗（并非 Markus 仍在运行）。改为强制 7z 覆盖解压且不再弹窗；并清理 OpenConsole/winpty-agent 等会锁文件的 helper

## v0.9.3-rc.1

### Bug Fixes

- **Windows 签名** — 跳过已有 Authenticode 的第三方 exe（node-pty `OpenConsole.exe`），避免 ssign「file already has a signature」导致 Windows 构建失败

## v0.9.3-rc.0

### Bug Fixes

- **Windows 升级安装** — 跳过会半删安装目录的旧卸载器；`--keep-shortcuts` 时不再误删桌面/开始菜单快捷方式；卸载失败 continue 时清零 `$R0`；缺 `Markus.exe` 直接 Abort；启动时若快捷方式缺失则自动修复
- **升级下载链接** — 客户端更新提示 / 菜单 / CLI / MAS 文案改为 `https://markus.global/#download`（首页下载区），避免落到 Hub SPA browse

## v0.9.2

### Bug Fixes

- **CN 模型默认 heal** — 地理过滤后粘性 `routingDefaultModel`（如 Claude Opus）不再留在聊天 chip；自动回落到 Hub 目录内可用模型并写回配置
- **Hub 额度进度条** — Overview / Settings 使用 `creditsBudgetCu`（已用 + 剩余），烧过后的 M+B+P 面额不再把总额错显示成缩水值

## v0.9.0

Markus Cloud / Hub 额度与计费体验落地；认知增强与统一 A2A 消息；聊天会话 buffer 状态机重构；飞书主会话同步与 Agent DM 确认死循环防护；搜索优先级与 Team Chat 菜单体验优化。

### New Features

- **Markus Cloud / Hub Credits** — MarkusProvider、用量与额度展示、Cloud 计费与 Hub credits UX；billing 相关 CLI / 桌面链路
- **认知增强与统一 A2A** — 认知架构增强、Agent DM 频道协作流、统一 A2A 消息路径
- **Conversation buffer 状态机** — 抽取会话缓冲状态机，修复聊天竞态与流式重连边界
- **Hub recommended routing** — Hub 推荐路由与模型目录 / 路由能力增强
- **Team Chat 菜单优化** — 「移动到」可搜索折叠、组织秘书保护、文案改为「移出团队」
- **飞书原生发图** — `feishu_send_image` / `feishu_send_message`，支持本地图片上传发送

### Bug Fixes

- **飞书主会话同步** — 飞书用户消息落入组织秘书主会话；Team Chat 实时展示用户与助手双边消息
- **Agent DM 确认死循环** — 拦截复合「收到/保持待命」与误转发「回复说」粘贴回 DM，收紧 DM 链深度
- **搜索优先级** — Hub 已连接且有余额时优先 Markus 搜索，否则 BYOK
- **任务与通知稳定性** — 任务状态实时更新、deliberation / notify 上下文、triage 完整性
- **性能与前端** — Prompt cache 友好与 Tier 3 token 成本优化；web-ui 路由拆分、共享缓存、轮询去重

### v0.9.0-rc.2

- **图片预览** — 大图（webp/png 等）改走 stream，不再被 2MB base64 上限误判为无法预览
- **Team Chat 历史加载** — 修复空 buffer 跳过 DB 拉取；进入会话显示 loading，加载后展示消息
- **Mailbox 幽灵条目** — 修复 background_exec 完成回调广播到所有 Agent；过期 callback_result 自动清理；drop 幂等
- **注意力空闲卡死** — 修复 dequeueAsync lost-wakeup；idle 且有队列时 watchdog nudge；UI 不再显示「等待新邮件」
- **引用回复 / 重复继续** — 引用内容不写入用户气泡；发送去重与 Resume 按钮可见性修正

### v0.9.0-rc.3

- **CI / typecheck** — `@markus/core` 补充 `@markus/comms` project reference，修复干净环境下 `feishu.ts` 找不到模块
- **Lint** — embedded browser / browserUrl 的 eqeqeq、prefer-const 修复

### v0.9.0-rc.4

- **Hub → Markus 安装深链** — 支持 `markus://install?id=&type=`；冷启动保留 pending URL，打开 Explore 并高亮目标条目
- **Explore 安装引导** — DeepLinkBanner + Hub 单项拉取合并进列表，避免目标不在首页结果时无反馈
- **StrictMode / 路由** — 修复 `install` 状态被二次 init 清空；保留 query 并重试导航，保证 banner 可见

### v0.9.0-rc.5

- **Hub 安装版本戳** — 安装时把 Hub 资产 `version` 写入本地 manifest，避免默认 `1.0.0` 导致安装后误显示「升级」
- **Agent hub_install** — `downloadAndInstall` 同步写入 version / hub source，与 UI 安装行为对齐

### v0.9.0-rc.6

- **Windows `markus://` 协议** — NSIS 安装写入 HKCU URL protocol；启动时强制重新注册，修复系统浏览器登录后无法回跳桌面端
- **桌面 Hub 登录轮询** — 打开浏览器后立即轮询；窗口 focus / 可见时立刻再查，避免后台定时器节流导致切回应用仍不完成登录
- **能力分配无工厂默认** — Hub 未推荐的多模态槽位保持空；失效 assignment 自动清理，不再误显示假「已选推荐」

### v0.9.0-rc.7

- **Windows 安装体验** — NSIS 升级时 `taskkill` 强制结束 Markus；`allowElevation: false`；生成 `icon.ico` 保证桌面快捷方式品牌图标
- **首启稳定性** — 未拿到单实例锁不跑 `whenReady`；API `listen` await + health 重试；`before-quit` 2s 超时强制退出
- **Hub 登录 UX（需已部署 Hub）** — 成功页替换表单、禁止自动 `markus://`、验证防双点/重发；Login「已在浏览器打开」+ 取消等待
- **登录后 Cloud AI 就绪** — `hub-login` 内 await OpenRouter sync + 推荐路由；能力分配在 catalog 未就绪时不 persist 清空

### v0.9.0-rc.8

- **重新发版** — rc.7 的 Publish 因 Windows job 长时间 waiting 未完成制品；含 telemetry 测试中 runtime logger ENOENT 修复后重打 tag 触发发布

### v0.9.0-rc.9

- **Post-task Distillation** — 任务 **completed** 后走 `scenario: distillation`（不再误用 Dream）；注入 Learning Habits；允许 `package_install`（§8.3 impact/HITL）；失败任务不蒸馏
- **Memory / knowledge.md** — 搜索改为关键词 OR 匹配，并覆盖 curated 段落；语义命中时合并 curated 结果
- **通用关键词搜索** — `task_list`、SkillHub / skill loader / 模板搜索共用 `tokenizeSearchQuery`，避免整句 substring 漏检
- **notify_user UX** — 通知栏点击打开 Chat 时不提前 mark-read（保留「知道了」卡片）；剥离 segment 中的 `notify_context` 泄漏；虚拟列表 `getItemKey` + 按 `createdAt` 插入，修复气泡重叠

### v0.9.0-rc.10

- **Windows 安装快捷方式** — NSIS 强制创建桌面与开始菜单 `Markus.lnk`（`createDesktopShortcut: always`）
- **Windows 菜单栏** — 隐藏原生「文件/编辑/视图…」菜单栏，保留快捷键
- **Windows Markdown 本地图** — 正确识别 `C:\` / `C:/` / `file:///C:/` 路径并经 `/api/files/image` 渲染；生图 markdown 改用正斜杠

### v0.9.0-rc.11

- **Windows 安装误报「正在运行」** — 覆盖 electron-builder 进程检测（PowerShell/`tasklist` 误判），安装时只做精确 `taskkill`，不再弹窗中止
- **Windows 安装目录空洞** — 自定义 NSIS 脚本改名为 `markus-installer.nsh`，避免遮蔽官方 `installer.nsh`（否则 `installApplicationFiles` 不执行）
- **Windows 快捷方式** — `SetShellVarContext current` 强制写当前用户桌面与开始菜单；注册 App Paths；关闭 elevate helper

### v0.9.0-rc.12

- **Windows 升级弹窗「无法关闭」** — 根因是旧版静默卸载失败 5 次后父安装器复用同一文案；安装前强杀安装目录进程，并清除旧 `UninstallString` 跳过坏卸载器（Electron 覆盖安装）
- **Windows 桌面快捷方式** — 去掉错误的 `menuCategory: false`；`CreateShortCut` + PowerShell `GetFolderPath('Desktop')` 双通道强制创建

### v0.9.0-rc.13

- **Windows 安装弹窗（硬修）** — 打包前直接 patch electron-builder NSIS 模板：进程检测只 `taskkill` 不弹窗；旧卸载失败 5 次后静默继续覆盖安装
- **Windows 桌面快捷方式（硬修）** — 应用首次启动时用 PowerShell 强制创建桌面/开始菜单快捷方式（不依赖 NSIS）

### Stats

- 290 files changed, +36,540 / −12,148 lines

---

## v0.8.5

飞书流式消息与审批路由全面升级；Coding Tools 集成（Claude Code / Codex / Cursor）；交付物页面 UX 大改版；Prompt 工程全面重构；代码块语法高亮与 Mermaid/PlantUML 图表渲染；GPT-5.6 模型目录；多项调度与流式稳定性修复。

### New Features

- **飞书流式卡片与审批路由** — 飞书适配器支持流式文本卡片、消息合并处理、审批路由分发、完整预设配置；MCP 启动优化与凭据自动注入
- **Coding Tools 集成** — 新增 Claude Code / Codex / Cursor 外部 AI 工具连接，Settings UI 简化，权限模式与检测可靠性修复
- **交付物页面 UX 大改版** — 过滤器、分组折叠、移动端适配全面优化
- **代码块增强** — 语法高亮、Mermaid/PlantUML 图表渲染、代码块折叠/展开、编辑 textarea 自动伸缩
- **Markdown 前端优化** — i18n 模式切换、排版改进、HTML 选区支持
- **GPT-5.6 系列模型** — OpenAI Provider 目录新增 GPT-5.6 系列模型
- **Prompt 工程全面重构** — 子任务契约强制执行、提示策略优化
- **package_install 支持 team_id** — 安装包时可指定目标团队

### Bug Fixes

- **修复飞书 MCP 凭据传递** — 使用 reuseGlobal 传递真实凭据，存在飞书凭据时自动注入 feishu-lark server
- **修复流式状态丢失** — 解决流式输出跨会话活动污染与状态丢失问题
- **修复定时任务调度停滞** — 任务完成时重新计算 nextRunAt，修复 cron 调度停滞
- **修复幽灵重试循环** — 指数退避、tasksSubmittedForReview 清理、blocked 状态守卫
- **修复任务取消后调度未暂停** — 取消任务时正确暂停调度，修复 FSM 违规与 stagger 竞态
- **修复 MCP 连接竞态** — MCP 连接竞态条件、记忆上限、逐项取消按钮、权限错误提示

### Stats

- 62 files changed, +8,500 / −2,100 lines

---

## v0.8.4

Electron 桌面应用全平台发布（macOS ARM/Intel、Windows、Linux）；分发策略重构（macOS/Windows 以桌面端为主、npm 为辅，Linux 保留服务器二进制）；模型路由 UI 优化；Agent 完成标记修复；CI 流水线精简。

### New Features

- **Electron 桌面应用** — 全新 `packages/desktop`，支持 macOS (ARM + Intel) / Windows / Linux；启动闪屏 i18n、系统托盘、OAuth 弹窗、文件下载处理、单实例与端口冲突检测、自动更新
- **智能模型路由** — 动态提供商 schema 发现、多模态模型自动检测、区域提供商拆分、模型目录补充文件 (SiliconFlow/ZAI/MiniMax 等)
- **首次配置 Provider 自动设置默认模型** — 添加 LLM Provider 时，若尚无默认模型则自动设置
- **Community 计划** — Free 计划更名为 Community，提升 Agent 和团队数量上限
- **科技前沿智库团队模板** — 首页引导创建科技前沿分析智库（Elon Musk / Steve Jobs / Sam Altman / Jensen Huang）
- **一键桌面端构建脚本** — `scripts/build-desktop.sh` 完整编译所有包并打包 Electron 应用

### Bug Fixes

- **修复 Electron 静态文件路径** — esbuild 打包后 `__dirname` 指向 `dist/`，导致 model-catalog 数据、templates、version、chrome-dialog-clicker 脚本路径全部失效；统一改为多路径探测 + `asarUnpack`
- **修复 Chrome 扩展下载 404** — `build.mjs` 自动执行 `pack.mjs` 生成 zip；添加到 `asarUnpack`；扩展搜索路径覆盖 Electron 打包环境
- **修复 Windows "打开"按钮无效** — `execSync + explorer` 引号问题改为 `spawn` 参数数组
- **修复模型能力过滤** — `image_recognition` 错误映射到 `['chat']` 导致 DeepSeek 等文本模型出现在图像识别列表；改为要求 `vision` capability
- **修复 completion marker 误判** — `<think>` 块内出现 `<<HANDLE_COMPLETE>>` 导致 Agent 提前终止；新增 `hasCompletionMarker()` 剥离思考块后再检测
- **修复 Desktop EADDRINUSE** — 启动前探测已有服务，版本不同则优雅关闭旧进程
- **修复 Desktop OAuth 弹窗被拦截** — `setWindowOpenHandler` 扩展 `/auth/connect` 路径
- **修复 Desktop templates ENOTDIR** — ASAR 内路径无法 `lstat`，改用 `app.asar.unpacked`
- **修复 Windows getPids TypeError** — `netstat | findstr` 无结果时 `split` 空指针，改用 PowerShell
- **修复 CI draft release 冲突** — `softprops/action-gh-release@v2` 已知并发 bug，升级到 `@v3`
- **修复跨平台 shell 执行** — `process.env.PATH` 使用 `node:path.delimiter`；`cmd.exe /c` 替代 `sh -c`；深链协议 Windows 注册
- **修复 CI 测试失败** — `submitForReview` 参数增加、`api-server-deep` 异步竞态
- **修复 Desktop 闪屏与通知** — 启动闪屏 i18n、通知精简仅关键事件
- **修复暗色主题与 traffic light** — 冷中性暗色主题、macOS 窗口交通灯动态定位
- **修复飞书 dirname 未定义** — Lark adapter `__dirname` 引用修复

### Improvements

- **分发策略重构** — macOS / Windows 不再构建独立二进制，以 Desktop App + npm 为主；Linux 保留 `.deb` / `.tar.gz`；`install.sh` macOS 分支引导安装 Node.js 或 Desktop
- **CI 流水线精简** — 13 jobs → 5，17 artifacts → 7；移除 `install.ps1` 及所有引用
- **移除 systray2 依赖** — CLI 不再包含系统托盘（已由 Electron 原生 Tray 取代），消除 npm install 崩溃
- **模型路由 UI 优化** — 移除 Text 能力与默认模型的冗余设置；移除价格显示；Provider 添加后自动设置默认模型
- **移除 OpenClaw 导入功能** — Settings 中移除不再使用的 OpenClaw 配置导入
- **Work 页面空状态改进** — 有项目无任务时显示项目卡片网格；点击进入项目详情（ProjectSettingsPanel）
- **单测覆盖率 80%+** — 深度代码审计与测试补全

### Stats

- 326 files changed, +53,776 / −5,442 lines

---

## v0.8.3

防止通信适配器连接失败导致服务崩溃；侧边栏设置按钮简化；登录提示可见性修复。

### Bug Fixes

- **修复通信适配器崩溃** — comm adapter（飞书/Slack/WhatsApp）连接失败时捕获异常，防止整个服务进程退出
- **修复侧边栏设置按钮** — 简化设置入口，修复登录提示在特定条件下不可见

### Stats

- 15 files changed, +41 / −37 lines

---

## v0.8.2

飞书集成全链路（QR 码注册、消息路由、通知转发）；工作流系统（Phase 1）；Codex OAuth 支持；暗色主题重设计；聊天输入与侧边栏优化。

### New Features

- **飞书集成** — 一键扫码注册飞书应用、消息路由至 Secretary、通知转发、markus.json 作为凭据唯一来源、私信回退提示
- **工作流系统 Phase 1** — 工作流创建与运行、自动启动任务、Secretary 审批回退、搜索/mention/实体渲染集成
- **OpenAI Codex OAuth** — Codex OAuth 代理与 token 刷新、Settings UI 配置
- **Hub 分享可见性** — Hub 分享状态持久化到 localStorage，新增可见性级别与组织资产标签

### Bug Fixes

- **修复 OAuth 登录竞态** — 解决 OAuth 登录过程中的竞态条件，补充缺失的 i18n key
- **修复 License 同步与引导简化** — License 同步流程优化，Onboarding 简化
- **修复 Markdown 实体链接** — 正确渲染被反引号包裹的实体链接
- **修复工作流持久化与重试** — 工作流验证、持久化、重试机制加固

### Improvements

- **暗色主题重设计** — Codex 风格暖中性色调
- **聊天输入框与侧边栏优化** — 输入框交互改进，侧边栏折叠优化，未读计数
- **交付物页面聊天面板** — 支持上下文感知的 @mention 和选择工具栏
- **Work 页面团队分组** — Agent 筛选栏替换为团队分组视图

### Stats

- 101 files changed, +12,620 / −1,484 lines

---

## v0.8.1

Windows 安装包修复；企业版试用期调整；UI 小改进。

### Bug Fixes

- **修复 Windows 安装包** — 安装器自动关闭占用进程，chrome:// 按钮回退方案，引导清单移除搜索步骤
- **调整企业版试用期** — 试用期从 3 天延长至 7 天

### Stats

- 16 files changed, +56 / −45 lines

---

## v0.8.0

企业版授权系统（Hub OAuth、组织管理与计费）；License 限额看板；工具调用统计统一。

### New Features

- **企业版授权系统** — 基于 Hub OAuth 的企业授权，组织管理与计费 UI，License 激活后自动刷新，Hub 组织成员数展示
- **License 限额看板** — 统一从 Agent 指标提取工具调用计数，超限横幅提醒

### Bug Fixes

- **修复 Hub 重定向 Auth Header 丢失** — 保留 Hub 重定向时的认证头
- **修复本地登录路径** — 恢复 Hub 连接后的本地登录入口，版本横幅改为指向网站下载

### Stats

- 48 files changed, +2,802 / −306 lines

---

## v0.7.14

完成标记会话内续接修复；注意力重试逻辑改进；聊天滚动 UX 优化。

### Bug Fixes

- **修复完成标记重试** — 完成标记（completion marker）通过会话内续接重试，而非重新创建会话
- **修复注意力重试逻辑** — attention controller 重试逻辑改进，避免无效重试
- **修复聊天滚动 UX** — 聊天滚动行为优化

### Stats

- 14 files changed, +144 / −52 lines

---

## v0.7.13

修复 Windows 打开 Chrome 扩展页面的启动命令。

### Bug Fixes

- **修复 Windows Chrome 扩展页面** — 修正 Windows 上打开 `chrome://extensions` 的 `start` 命令参数

### Stats

- 12 files changed, +12 / −12 lines (version bump)

---

## v0.7.12

修复二进制构建中 node-datachannel 版本不稳定问题。

### Bug Fixes

- **固定 node-datachannel 版本** — 二进制构建中将 node-datachannel 固定为 0.12.0，避免不兼容的版本更新

### Stats

- 12 files changed, +12 / −12 lines (version bump)

---

## v0.7.11

修复 Chrome Extension 打包脚本跨平台路径问题。

### Bug Fixes

- **修复跨平台路径解析** — Chrome Extension `pack.mjs` 使用 `fileURLToPath` 替代直接路径操作，修复 Windows 路径兼容性

### Stats

- 12 files changed, +15 / −14 lines

---

## v0.7.10

CI 改为直接上传 release 二进制到 R2，不再走 API 中转。

### Improvements

- **R2 直传** — CI 发布流程改为直接上传二进制到 Cloudflare R2，移除 API 中转环节，提升上传可靠性

### Stats

- 12 files changed, +34 / −20 lines

---

## v0.7.9

安装脚本添加 markus.global 镜像回退，提升中国区安装体验。

### Improvements

- **安装脚本镜像回退** — `install.sh` 和 `install.ps1` 添加 markus.global 作为下载源回退，GitHub 不可达时自动切换

### Stats

- 14 files changed, +85 / −31 lines

---

## v0.7.8

LiteLLM 模型目录集成（动态模型选择）；聊天与工作台 UX 全面优化；Windows 安装包修复；SSE 断连韧性增强；执行时间线 i18n 支持。

### New Features

- **LiteLLM 模型目录集成** — 集成 LiteLLM 模型目录，动态获取所有支持的模型及其元数据（定价、上下文窗口、能力标签），Settings 页支持模型搜索和选择
- **聊天日期分隔标签** — 聊天消息按日期分组显示（今天/昨天/具体日期），支持中英双语
- **聊天状态集中管理** — 新增 `useChatStore` 替代 30+ 个零散的 useState/useRef，提升 Team 页代码可维护性
- **ModelPicker 组件** — 新增模型选择器组件，支持按提供商分组、搜索过滤和快速选择

### Bug Fixes

- **修复 SSE 断连丢失用户消息** — `human_chat` 类型消息在 SSE 断连时不再被丢弃，确保用户输入始终被处理
- **修复聊天恢复作用域混淆** — 通过 `isResume` 标志区分恢复和新消息，防止 mailbox 误判
- **修复 SSE 断线检测误报** — 移除前端脆弱的 SSE 超时检测器，改为在断连时持久化已有内容
- **修复取消流式传播** — 外部 cancelToken 正确链接到 activeStreamToken，确保取消操作即时生效
- **修复 deliverable_update 参数名不匹配** — `deliverable_id` 修正为 `id`
- **修复 Windows 安装包权限错误** — 解决 Windows 安装器权限问题、控制台窗口闪烁和托盘生命周期管理
- **修复 install.sh 权限问题** — 移除不属于 npm 安装的 .app 创建、LaunchAgent 和 init wizard

### Improvements

- **聊天与工作台 UX 全面优化** — 消息气泡、输入框、任务面板、工具执行卡片等多处交互细节改进
- **执行时间线 i18n** — ExecutionTimeline 所有组件（聊天气泡、工具详情、审批卡片）完整国际化
- **Agent Profile 布局优化** — Agent Details 移至 Overview 标签页顶部
- **审批通知自动已读** — 在聊天内联审批卡片中操作后自动标记通知为已读
- **Onboarding 流程改进** — LLM 检测覆盖所有提供商，首页引导清单优化

### Stats

- 62 files changed, +45,683 / −1,608 lines

---

## v0.7.3

macOS 安装包全面修复（签名、公证、TCC、升级流程）；系统托盘简化（仅"打开控制台"+"退出"）；新用户引导清单；CLI 精简（移除 15 个废弃命令）；聊天流式健壮性改进；预览模式增强。

### New Features

- **新用户引导清单** — 首页新增分步引导（系统配置 + 探索步骤），引导用户配置 LLM、搜索引擎、浏览器自动化，并通过秘书完成首个项目、需求、招聘和团队组建
- **消息注入 API** — 新增 `inject` 模式，允许在 Agent 活跃处理期间追加消息并合并到当前上下文，避免创建空响应气泡
- **RC/预览版发布流程** — 新增 `quick-release.sh rc` 和 `promote` 命令，支持 npm `@next` 标签和 GitHub 预发布，CI 自动区分稳定版和预览版

### Bug Fixes

- **修复 macOS 安装包启动失败** — 重写 postinstall 脚本：JIT entitlements 重签名、端口冲突检测、`/Applications/Markus.app` 自动放置
- **修复 macOS TCC 弹窗显示 "node"** — 打包时将 Node.js 二进制重命名为 `Markus`，保留 `node` 符号链接兼容 node_modules
- **修复 macOS Dock 图标持续跳动** — `Info.plist` 设置 `LSUIElement=true`，Markus 作为纯菜单栏应用运行
- **修复托盘退出不终止服务** — `killServer()` 先 `launchctl bootout` 卸载 LaunchAgent，再通过 `lsof` 查找并终止占用端口的进程
- **修复托盘菜单状态不同步** — 改用 `update-item` 逐项刷新菜单状态
- **修复 esbuild 打包 createRequire 冲突** — Banner 注入的 `createRequire` 重命名为 `_createRequire`，避免与 node-datachannel 冲突
- **修复 node-datachannel 原生模块加载失败** — 标记为 esbuild external，改为懒加载 `await import()`
- **修复取消流式后空白气泡** — 移除无内容的 Agent 消息气泡，而非显示空白
- **修复 WS 回退广播空内容** — SSE 断连后仅在有实际内容时才通过 WebSocket 推送
- **修复 `[merged]` 响应持久化** — 消息合并到活跃处理时跳过数据库持久化
- **修复 Desktop 目录访问 TCC 弹窗** — 删除桌面快捷方式前先检查文件是否存在

### Improvements

- **系统托盘简化** — 菜单精简为"打开控制台"和"退出 Markus"两项；启动时自动开启服务并打开浏览器；托盘支持中英双语
- **CLI 精简** — 移除 15 个废弃的 admin 命令（approval、audit、builder、channel、connect、deliverable、gateway、key、project、report、requirement、review、role、settings、skill、task、team、template、user），Agent 应使用内置工具而非 CLI
- **macOS 安装包签名与公证** — CI 支持 Developer ID Application/Installer 签名、notarytool 公证、stapler 装订
- **macOS 升级流程** — 新增 preinstall 脚本：优雅停止运行中的服务和托盘，卸载 LaunchAgent，确保干净升级
- **隐藏 default 项目名** — Work 和 Deliverables 页面不再显示名为 "default" 的项目
- **预览模式增强** — 隐藏 attention 区域、抑制 API 调用和头像 404、中文 locale 使用英文名
- **Team 页面增强** — `team:update` 事件同步刷新群聊列表；支持 `prefillMessage` 和 `autoSend` 导航参数
- **交付物页面简化** — 移除手动创建表单，空状态引导用户跳转工作台

### Stats

- 46 files changed, +466 / −3,638 lines (this commit)
- Total across all v0.7.3 RC iterations: ~100 files changed

---

## v0.7.2

Mailbox 系统重构（健壮多 Agent 协作）；首页重设计（行动导向信息架构）；多搜索引擎后端（Tavily/Google/SerpAPI/Exa）；MindTab 暂停/恢复/取消控制；项目工具增强；交付物 UX 改进。

### New Features

- **Mailbox 系统重构** — 全面重构 mailbox 以支持健壮的多 Agent 协作，同优先级 LIFO 排序
- **首页重设计** — 行动导向信息架构，排名弹窗增加 token 用量和可排序列
- **多搜索引擎后端** — 新增 Tavily、Google、SerpAPI、Exa 搜索后端，丰富 web_search 选项
- **MindTab 控制按钮** — Agent Mind Tab 新增暂停/恢复/取消按钮，优先处理较新消息
- **项目工具增强** — project tools 新增审批、统计、删除功能，移除冗余 knowledge 工具
- **浏览器标签页关闭提醒** — Agent 会话结束时一次性提醒关闭浏览器标签页

### Bug Fixes

- **修复纯文本流式输出空白** — 流式输出完成后从 committedSegments 正确构建 segments 回退
- **修复 beforeunload 对话框阻塞** — 主动抑制 beforeunload 弹窗，防止 Agent 导航被阻塞
- **修复 triage 期间状态显示** — 分诊/审议期间正确显示 deciding 状态而非 idle
- **修复交付物启动迁移时间戳** — 启动迁移不再刷新旧交付物时间戳；Agent 删除时正确迁移文件
- **修复侧边栏/交付物/Builder UX** — 侧边栏滚动条改进，交付物页面优化，Builder 布局修正，DM 通知修复

### Improvements

- **DAG UI 更新** — DAG 可视化界面优化

### Stats

- 52 files changed, +3,050 / −704 lines

---

## v0.7.1

修复流式气泡结束后空白、Team 页显示 Agent 而非 Team、亮色模式下版本横幅与 Builder 分享弹窗颜色问题；beforeunload 弹窗自动关闭防止 Agent 导航阻塞；暂停/恢复按钮移入管理下拉菜单。

### Bug Fixes

- **修复流式气泡结束后空白** — Agent 流式输出结束后消息气泡显示空白内容
- **修复 Team 页显示 Agent 而非 Team** — Team 页面错误展示 Agent 列表，Work 页审批后数据未刷新
- **修复亮色模式版本横幅不可读** — 版本升级提示横幅在亮色模式下文字颜色修复
- **修复 Builder 分享弹窗亮色模式** — Builder 分享弹窗硬编码深色配色，亮色模式下不可用
- **修复 beforeunload 弹窗阻塞 Agent** — 自动关闭 beforeunload 弹窗，防止 Agent 导航操作被阻塞

### Improvements

- **暂停/恢复移入管理下拉菜单** — L1 Header 中 pause/resume 按钮重构为 manage dropdown 内操作，界面更简洁

### Stats

- 10 files changed, +211 / −109 lines

---

## v0.7.0

Hub 远程访问与 P2P 传输层；Chrome Extension 浏览器自动化套件；MCP 连接池优化与注意力系统重构；浏览器测试面板；全局搜索；首页重设计；Mailbox Agent 工具；大量测试补全与 UI 优化。

### New Features

- **Hub 远程访问** — 新增 `packages/remote` 模块，通过 markus-hub 实现 P2P 远程访问，WebRTC 传输层支持直连与中继，CLI 启动集成远程连接管理
- **Chrome Extension 浏览器自动化** — 全新 `packages/chrome-extension`，支持页面管理、元素检查、表单输入、网络监控、导航控制；`markus-browser-bridge` 和 `markus-browser-mcp` 工具集成；Chrome 弹窗自动点击器（`chrome-dialog-clicker`）
- **浏览器测试面板** — 新增 `BrowserTestPanel` 组件，支持在 Web UI 内直接执行和查看浏览器自动化测试
- **全局搜索** — 新增 `SearchModal` 组件，支持跨 Agent、任务、需求的全局搜索
- **Mailbox Agent 工具** — 新增 `mailbox-tools`，Agent 可查询和管理自身邮箱队列
- **移动端抽屉导航** — 新增 `MobileDrawer` 和 `MobileMenuButton` 组件，优化移动端导航体验

### Bug Fixes

- **修复 Extension 队列请求过期** — Chrome Extension 请求队列新增过期机制，防止过期请求阻塞队列
- **修复浏览器会话管理** — 页面管理器重构（`page-manager`），新增调试器辅助（`debugger-helper`），修复工具输入/检查/导航/网络模块
- **修复通知铃铛显示** — NotificationBell 组件优化，未读计数逻辑改进

### Improvements

- **MCP 连接池优化** — 注意力系统（Attention）大幅重构，新增缓存优化策略，上下文引擎增强，工具选择器改进
- **首页重设计** — Home 页面布局重构，信息架构优化，i18n 完善
- **Settings 页面扩展** — 远程访问配置、Bocha 搜索 API Key 配置
- **Onboarding 流程优化** — 引导步骤智能跳过，API Key 来源预览
- **Team 页面增强** — 团队侧边栏交互优化，成员管理改进
- **页面活跃检测** — 新增 `usePageActive` hook，优化后台页面资源消耗
- **文档更新** — API、架构、认知架构、邮箱系统、提示工程、状态机文档全面更新

### Tests

- 新增 agent-loop / attention / cache-optimization / mailbox-lifecycle 测试套件，覆盖核心执行循环与邮箱生命周期

### Stats

- 129 files changed, +13,464 / −1,502 lines

---

## v0.6.8

无边框 UI 大改版；Team/Agent 页面重设计；Mailbox 深度审议决策；持久 Shell 会话；MCP 自动重连与进程回收；Bocha 搜索后端；多格式交付物输出；审批按钮重构；语义重试循环检测；大量 UX 与稳定性修复。

### New Features

- **无边框 UI 改版** — 全局无边框设计语言，DAG 布局改进，动态 handle 位置
- **Agent 概览/文件编辑器/侧边栏重设计** — Agent 页面视觉重构，面板分割器优化
- **Team 页面重设计** — L2 面板布局，扁平化标签页，行内编辑，完善 i18n
- **DM 聊天统一布局** — DM 聊天采用频道式布局，输入框样式优化
- **Mailbox 深度审议决策** — mailbox 决策升级为完整审议流程，修复 notify_user 可见性与场景提示
- **多格式交付物输出** — 支持 Markdown、HTML、JSON 等多种交付物格式
- **Bocha 搜索后端** — 新增 Bocha 搜索引擎，移除效果不佳的 Bing 搜索；搜索 API Key 可在设置中配置
- **LLM 自动降级开关** — 新增模型自动 fallback 切换控制
- **语义重试循环检测** — 新增 sameToolBurst 检测器，捕获 Agent 语义重试死循环

### Bug Fixes

- **修复持久 Shell 会话** — Shell 会话持久化，清理工具输出中的 LLM 污染内容，修复前端 OOM
- **修复 MCP 断连自动重连** — 工具调用发现 MCP 断连时自动重连；Agent 会话结束时回收 MCP 进程
- **修复审批按钮逻辑** — 重构审批按钮：修复自由文本输入始终走审批通过的 bug，任务/需求增加结构化审批模式
- **修复人工审核回调** — 防止 human review HITL 回调将已完成任务回退到 in_progress
- **修复 notify_context 泄漏** — 聊天消息中剥离 HTML 注释，正确显示通知徽章
- **修复 Report 页面指标** — 使用真实模型定价计算成本，移除不可靠的计费数据
- **修复 notify/escalation 事件转发** — 正确转发事件，启动时等待健康检查后再打开浏览器
- **修复聊天流式卡住** — 修复 thinking 状态卡死，Dashboard UX 改进，目录交付物预览
- **修复 inline-completed 语义** — 修正内联完成项语义，补充缺失的活动日志
- **修复亮色模式可读性** — Markdown 和表格在亮色模式下样式修复

### Improvements

- **侧边栏/通知/团队聊天列表优化** — 视觉与交互细节改进
- **面板布局优化** — 详情面板全宽填充，滚动按钮位置调整避免遮挡发送按钮
- **通知/审批内容展示** — 移除 Markdown 内容最大高度限制
- **公告/规范编辑器** — 编辑器填满整个视口高度
- **Desktop 布局呼吸感** — 面板间距统一，Team L2 浮动模式，Work 标签宽度一致

### Stats

- 92 files changed, +5,246 / −1,556 lines

---

## v0.6.7

统一安装工具体系；Package Tools 延迟绑定修复；Dashboard UX 改进（成功率修正、部署弹窗、排名、移动端导航）；工具分类优化。

### Refactoring

- **统一安装工具** — 移除旧版 builder_install / builder_list，替换为统一的 package tools，所有 Agent 均可使用安装能力

### Bug Fixes

- **修复 Package Tools 不可用** — 延迟绑定 package tools 注册时机，确保在服务装配前完成注册；修复非 Manager Agent 无法访问 package tools 的问题
- **修复 no-submit 重试竞态** — 修复任务提交重试与无提交场景的竞态条件
- **修复 Dashboard 成功率计算** — 修正成功率统计逻辑，新增部署弹窗、Agent 排名展示，完善 i18n 翻译，优化移动端导航
- **修复工具分类展示** — Agent Profile 工具分类分组优化，MCP Hub 工具归入 Packages & Hub 类别
- **修复 manager-tools 测试** — 更新测试适配 PackageToolsContext 延迟绑定改动

### Stats

- 30 files changed, +947 / −553 lines

---

## v0.6.6

Dashboard 重设计；Markdown 本地图片渲染；Midnight/Mono 主题替换；MCP 浏览器断连自动重连；定时任务与 Mailbox 执行触发保护；大量 UI 与稳定性修复。

### New Features

- **Dashboard 重设计** — 全新现代布局，任务概览移至活动流上方，信息层级优化
- **Markdown 本地图片渲染** — 支持在 Markdown 消息中渲染本地图片路径
- **Midnight/Mono 主题** — 用 Midnight 调色板替换旧 dark 主题，新增 Mono（黑白）主题

### Bug Fixes

- **修复 MCP 浏览器断连** — 外部关闭浏览器标签页时 MCP 自动重连
- **修复已归档任务出现在活动流** — Dashboard 活动流排除已归档任务
- **修复定时任务调度 bug** — 修复 cron 调度异常，改进定时任务审批 UX；修复通用 task PUT 路由拦截 `/schedule` 等子路径请求
- **修复 Mailbox 执行触发被误丢弃** — 保护 execution-trigger 类型的 mailbox 项不被 triage 丢弃/延迟
- **修复心跳空巡逻** — heartbeat idle skip 导致空巡逻记录和静默活动日志
- **修复 Agent 遗忘 task_submit_review** — 重试时注入针对性上下文提示
- **修复 SiliconFlow 模型目录缺失** — 将 SiliconFlow 模型加入 BUILTIN_MODEL_CATALOG
- **修复桌面快捷方式重复启动** — 服务已运行时直接打开浏览器而非再次启动
- **修复 Builder 页面列表范围** — 仅列出 builder-artifacts 目录下的产物
- **修复 Markdown 渲染** — 单换行符正确渲染（remark-breaks）；暗色模式下列表标记、删除线等元素样式修复
- **修复 i18n 标签** — Agent Profile Mind Tab 国际化及 memory_consolidation / requirement_action 活动标签修正

### Stats

- 39 files changed, +1,312 / −703 lines

---

## v0.6.5

新用户初始化注册流程；非交互式启动修复；群聊可见性隔离；评论回复强制机制改进；Agent 思考活动实时指示器；LLM Key 预览。

### New Features

- **初始化注册页面** — 新增 `InitialSetup` 组件和 `/api/auth/init`、`/api/auth/status` 端点，首次使用时展示管理员注册页面（用户名/邮箱/密码/头像上传），替代旧的默认密码登录方式
- **Secretary 新用户欢迎** — 新用户完成注册后，Secretary 自动发送引导消息帮助上手，通过 `isFirstConversation` 标记透传到 Mailbox
- **评论思考活动指示器** — Work 页任务/需求评论区 Agent 思考时实时展示工具调用步骤（`ActivityIndicator`），替代纯 bouncing dots

### Bug Fixes

- **修复启动 stdin 阻塞** — `quickInit` 改为 `nonInteractive: true`，避免在 concurrently / CI / systemd 等无 TTY 环境下挂起
- **修复群聊可见性** — 非管理员用户只能看到自己参与的群聊和团队聊天，新增 `listByMember` 查询
- **修复评论不回复检测** — `comment_response` 场景改用 `[NO_REPLY_NEEDED]` 显式标记替代文本长度启发式判断，避免 Agent 决定不回复时被强制重试
- **修复用户 identity 不同步** — 注册/登录后立即调用 `syncHumanIdentity` 同步内存用户身份，Agent 即时看到真实用户名
- **修复 proactive message 目标用户错误** — `notify_user` 通知消息发送到正确的 `targetUserId` 而非默认用户
- **修复首次 intro 消息重复发送** — 全局 Set 防护同一页面会话内重复发送自我介绍消息

### Improvements

- **LLM API Key 预览** — Settings 和 Onboarding 页面显示 API Key 掩码预览（`sk-ab...cd12`），区分 config / env / oauth 来源
- **角色感知 intro 消息** — Secretary 和普通 Agent 使用不同的首次对话消息，不再按语言硬编码多国文案
- **Onboarding 智能跳步** — InitialSetup 已完成 profile 信息时，Onboarding 自动跳过 Profile 步骤
- **首登引导流程** — 登录/注册接口返回 `needsOnboarding` 标志，首次登录自动进入 Onboarding

### Stats

- 21 files changed, +728 / −160 lines

---

## v0.6.4

新 Logo；聊天上下文大幅扩容；审批通知优化；Agent 记忆编辑 UX 改进；thinking 气泡及时清除。

### New Features

- **新 Logo** — 替换项目 Logo，体积从 5MB 缩减至 96KB
- **聊天历史扩容** — 群聊上下文从 20 条扩展到 80 条，Agent 工具获取上限从 30→80 条（max 200），消息截取从 500→2000 字符，Agent 获得更完整的对话上下文
- **Agent 无回复事件** — 新增 `chat:agent_no_response` WebSocket 事件，Agent 决定不回复时前端即时清除 thinking 气泡

### Bug Fixes

- **修复审批通知标题冗余前缀** — 移除 "Approval needed:" / "Task approval:" / "Requirement approval:" 等前缀，直接显示任务/需求标题
- **修复审批请求中 Agent 名显示为 ID** — requirement-service / task-service 中解析 Agent 显示名称替代原始 ID
- **修复切换任务/需求时 thinking 气泡残留** — 切换 task/requirement 时重置 thinkingAgents 状态
- **修复 Team 页 i18n key 前缀缺失** — `page.viewProfileArrow` → `team:page.viewProfileArrow`

### Improvements

- **Agent 记忆编辑 UX** — 日报/长期记忆改为常驻 textarea，脏数据时才显示保存按钮，最小高度 50vh
- **通知铃铛增强** — NotificationBell 组件改进，工具分组覆盖 memory_delete / recall_context / recall_activity

### Stats

- 15 files changed, +175 / −67 lines

---

## v0.6.3

中文 Agent 名兼容修复；记忆搜索语义 fallback；Agent 初始化自动创建系统文件；CLI 工具整合精简；团队聊天稳定性修复；二进制安装包签名与托盘控制器。

### New Features

- **系统托盘控制器** — 桌面快捷方式启动后在菜单栏/系统托盘显示 Markus 图标，提供 Open Web UI / Start / Stop / Quit 操作（macOS/Windows/Linux），tray 启动失败自动回退到直接启动服务器
- **Agent 初始化自动创建系统文件** — 新 Agent 启动时自动生成 MEMORY.md / HEARTBEAT.md 等系统文件，MEMORY.md 超长时自动压缩
- **便携归档包** — 除平台原生安装包外，同时生成 .tar.gz/.zip 便携归档

### Bug Fixes

- **修复中文名 Agent 目录定位失败** — findMemberDir 改用多轮 member-to-directory 映射匹配，支持非 ASCII Agent 名
- **修复中文名 Agent slug 生成 bug** — 统一使用 kebab() + 唯一索引 fallback，避免空 slug
- **修复 memory_search 返回 0 结果** — 语义搜索 fallback + dist 重建
- **修复团队聊天停止按钮/会话上下文丢失/空气泡** — 三个前端交互 bug 一并修复
- **修复被抢占任务不自动恢复** — 高优先级任务完成后，被抢占的低优先级任务自动恢复执行
- **修复已完成/失败任务不可见** — 任务列表默认隐藏已关闭状态，但保留已完成和失败状态可见
- **修复二进制安装包 Apple 公证失败** — codesign 扫描所有 Mach-O 文件（含 systray2 的 Go 二进制），修复权限过滤遗漏

### Refactoring

- **CLI 工具整合精简** — 删除 5 个冗余 CLI skill 模板（agent-cli/cli/project-cli/skill-cli/team-cli），合并到 markus-admin-cli；新增测试覆盖

### Stats

- 43 files changed, +1,888 / −671 lines

---

## v0.5.0

记忆系统重构（Tulving 三层认知分类）；评论多模态图片支持（上传/拖拽/粘贴/预览）；内置 Agent 模板大规模升级（重写 5 + 新建 5）；弹窗错误 UX 优化；Hub 地址修正；文档全面对齐。

### New Features

- **评论图片上传与渲染** — CommentInput 支持图片上传、拖拽、粘贴；MarkdownMessage 支持图片懒加载、加载骨架屏、错误占位、点击全屏预览（ImagePreviewModal）；新增通用 FileStorageProvider 抽象（本地存储默认，可切换 S3/GCS），POST /api/uploads 端点
- **内置 Agent 模板升级** — 重写 5 个低质量模板（hr/finance/support/marketing/operations），从仅 ROLE.md 升级为完整套件（ROLE.md + HEARTBEAT.md + POLICIES.md + agent.json）；新建 5 个实用角色模板（data-engineer、ai-engineer、architect、scrum-master、sre）

### Bug Fixes

- **修复需求状态历史 Agent 名字缺失** — updateRequirementStatus 新增 actorType 参数，修复 agent 更新状态时 changedByType 被错误记录为 'human'
- **修复含空格名字 @mention 渲染** — 重写 @mention 渲染逻辑为全名前缀匹配策略，正确处理多词 Agent 名字
- **修复弹窗错误 UX** — 错误信息移入弹窗内联展示（非页面级 flash），服务端返回结构化错误码（task_limit_reached 等），人类创建的 pending 任务显示"取消"而非"拒绝"
- **修复 Hub 地址指向本地开发服务器** — 默认 Hub URL 从 localhost:8059 改为 markus.global 生产地址

### Refactoring

- **记忆系统 Tulving 三层分类重构** — 基于 Tulving 认知分类重新设计记忆架构（Semantic/Episodic/Procedural），在现有 MemoryStore 上标注分类层级；新增 memory-store.test.ts（32 tests）；清理废弃的 EnhancedMemorySystem + 双重存储代码
- **文档全面对齐** — memory-system.md 全面重写（553→235 行，四层→三层）；architecture.md / mailbox-system.md / prompt-engineering.md / README 同步更新术语

### Stats

- 75 files changed, +4,457 / −1,456 lines

---

## v0.4.26

模型提供商设置极简化（点击+粘贴 API Key 即用）；添加智能体/新建团队弹窗支持秘书协助模式；聊天输入框自动伸缩修复；侧边栏下拉图标优化。

### New Features

- **模型提供商一键激活** — 主流提供商（Anthropic、OpenAI、Google Gemini 等）无需填写 Base URL、上下文窗口、定价或模型名称，点击提供商后粘贴 API Key 即可使用，内置模型目录自动提供所有元数据；保留"Add Provider"入口供自定义提供商
- **添加智能体/新建团队方式选择** — 点击"添加智能体"或"新建团队"时弹出选择弹窗，用户可选择让秘书帮忙（推荐）或手动操作；下拉菜单顺序调整为：添加智能体 → 新建团队 → 添加成员 → 新建群聊

### Bug Fixes

- **修复聊天输入框不自动伸缩** — 提取 textarea 高度调整为可复用回调 + useEffect，输入框随长内容自动增高，清空或发送后自动缩回

### Enhancements

- 侧边栏下拉菜单与方式选择弹窗图标优化

### Stats

- 7 files changed, +180 / −33 lines

---

## v0.4.25

多用户系统全面上线（RBAC、邀请流程、会话隔离）；群聊成员管理与侧边栏重设计；人类用户可作为任务审阅者与 @mention 目标；Agent 思考指示器；任务/需求状态变更历史；Ollama 本地自动发现；API 安全加固；大量 UX 与稳定性修复。

### New Features

- **多用户系统（Phase 6-8）** — RBAC 权限 UI、邀请注册流程、用户软删除、会话隔离、DM 隐私、审批按用户过滤（targetUserId）；Onboarding 与 Login 页面重构
- **群聊成员管理** — 群聊侧边栏重设计，支持添加/移除成员，创建者自动加入，用户名从 DB 恢复
- **人类用户 @mention** — 任务/需求评论中支持 @提及人类用户，触发通知铃铛提醒
- **人类用户作为任务审阅者** — 支持将人类用户指定为 task reviewer
- **Agent 思考指示器** — Chat、任务、需求评论场景显示 Agent 思考动画，直到实际回复到达
- **任务/需求状态变更历史** — 记录并展示 task 和 requirement 的每次状态转换历史
- **任务关联活动会话** — 检测并展示与任务相关的 Agent 活动 session
- **Ollama 本地自动发现** — Settings 页自动检测本地 Ollama 服务
- **Git 审批智能跳过** — Agent 在自己的工作区内操作时跳过 git 命令审批
- **CI 测试流水线** — CI pipeline 新增 `pnpm test` 步骤

### Bug Fixes

- **修复多用户认证与隔离** — 修复 auth、session 隔离、DM 隐私、null user_id 迁移等多用户系统 bug
- **修复通知铃铛 DM/群聊消息** — 支持点击导航，Agent 通知目标精准化，邀请按钮清理
- **修复停止流式时 6 秒延迟** — 用户在 team chat 中停止 Agent 流式输出时消除阻塞延迟
- **修复 Agent 瞬态错误显示为持久错误** — 短暂错误以可恢复警告展示而非永久 error 状态
- **修复通知声音重播** — 侧边栏折叠/展开不再重放通知音效
- **修复人类创建任务初始状态** — 人类创建的任务正确以 pending 状态开始
- **修复需求详情面板关闭** — approve/reject 操作后保持面板打开
- **修复通知自动已读** — 对任务/需求执行操作时自动标记相关通知为已读
- **修复 Deliverables URL 处理** — URL 类型交付物正确处理，侧边栏简化
- **修复执行日志内容** — 正确发送 thinking 和 text 内容到执行日志，允许工作区外只读搜索
- **修复下拉菜单溢出与重复图标** — 任务创建 UI 中下拉溢出和重复加号图标
- **修复 Mailbox 抢占** — 所有非 human-chat 场景可被更高优先级 mailbox 项抢占
- **修复 Windows PowerShell 安装** — Start-Process 运行 npm 失败

### API Security & Hardening

- **405 Method Not Allowed** — 不支持的 HTTP 方法返回 405 而非 404
- **Agent 名称 XSS 防护** — 创建 Agent 时清理名称防止 XSS 注入
- **POST null body → 400** — 空请求体返回 400 Bad Request
- **缺少 Content-Type → 415** — 缺少 Content-Type 头返回 415
- **GET /api/keys 认证** — 添加 requireAuth 中间件
- **DELETE 不存在 Agent → 404** — 返回正确的 404 而非 200
- **Agent 名称长度限制** — 100 字符上限校验

### Refactoring

- **统一用户 ID 生成** — `userId()` 工具函数替代硬编码 'default' user ID
- **用户软删除** — 用户和 Agent 删除改为软删除，支持即时刷新

### Stats

- 97 files changed, +7,668 / −1,640 lines

---

## v0.4.24

新增 DeepSeek 一级模型支持；reasoning_content 全链路透传；中文文件名路径编码修复；LLM 路由禁用提供商感知与自动切换；通知铃铛 notify_user 修复；不可重试错误短路；测试补全。

### New Features

- **DeepSeek 一级模型支持** — 新增 DeepSeek 作为一级模型提供商，Settings 页支持连接测试，MODEL_CATALOG 同步更新
- **reasoning_content 全链路透传** — DeepSeek reasoning_content 在子 Agent 工具循环和最终 assistant 回复路径中正确保留，避免推理内容丢失

### Bug Fixes

- **修复中文文件名路径编码异常** — `publishDeliverablesToShared` 中文文件名写入失败，修复路径编码处理，DRY 重构文件操作逻辑
- **修复 LLM 路由不尊重禁用提供商** — 禁用的模型提供商仍被路由选中，现在正确跳过并自动切换默认模型
- **修复通知铃铛不显示 notify_user 通知** — NotificationBell 组件过滤逻辑遗漏 notify_user 类型，同步修复 UI 细节
- **修复不可重试错误仍在重试** — TaskService 对不可重试的错误（如配置错误）不再无限重试
- **修复工具名称重复注册** — tool-selector 去重处理，避免同名工具多次注册
- **修复 sqlite-storage 测试外键约束** — 补全测试中缺失的 agent FK 初始化

### Stats

- 29 files changed, +510 / −115 lines

---

## v0.4.23

Web UI 完整国际化（中英双语）；群聊增强（A2A 回复链、@mention、recall_context）；web_search 代理与降级；LaTeX 数学渲染；Requirement 审批生命周期修复；Mailbox 与 Agent 生命周期 bug 修复。

### New Features

- **Web UI 国际化（i18n）** — 完整的中英双语支持，覆盖所有页面和组件（Home / Work / Team / AgentProfile / AgentBuilder / Settings / Store / Reports / Deliverables / Onboarding 等），新增 i18n 基础设施（i18next + react-i18next）和语言切换
- **群聊增强** — A2A 回复链支持，@mention 修复，新增 `recall_context` 工具供 Agent 检索群聊上下文；群聊中强制任务追踪；Builder 技能增加 HEARTBEAT.md
- **LaTeX 数学渲染** — MarkdownMessage 支持 LaTeX 数学公式渲染（行内 `$...$` 和块级 `$$...$$`）

### Bug Fixes

- **修复 web_search 代理与降级** — web_search 工具支持 HTTP 代理，增加超时控制，DuckDuckGo 搜索失败时自动降级重试
- **修复流式气泡结束后空白** — 流式输出结束后消息气泡显示空白内容，修复 SSE 事件处理
- **修复 Requirement 审批生命周期** — 审批通过后正确触发 Agent 执行，移除需求自动完成逻辑
- **修复 Mailbox drop 与 Agent 生命周期** — 修复 mailbox 项丢弃 bug，Agent stop/pause 生命周期正确处理，LLM 中断判断优化
- **修复侧边栏活动标签 "Chat from undefined"** — 活动标签中发送者名称缺失显示 undefined
- **修复 Team 页 Agent 状态标签 i18n** — 缺少 i18n 命名空间前缀导致状态标签显示翻译 key
- **修复 AgentProfile 和 Work 页 TypeScript 错误**

### Stats

- 86 files changed, +7,594 / −1,645 lines

---

## v0.4.22

自演化路径增强（ROLE.md / HEARTBEAT.md）；Hub 发布 CORS 修复与 API 代理；Agent 创建 roleName 可选；Store 卡片链接 Hub 详情页。

### New Features

- **ROLE.md / HEARTBEAT.md 直接自演化路径** — Agent 可通过编辑 ROLE.md 和 HEARTBEAT.md 进行自我演化；新增 `reloadHeartbeat()` 热加载，HEARTBEAT.md 修改即时生效；降低 ROLE.md 更新门槛，单条经验即可触发；自演化技能文档同步更新决策矩阵
- **Hub 详情页链接** — Store 页面（Agents / Teams / Skills）的 Hub 卡片标题和页脚链接到 Hub 详情页（`/{username}/{slug}`），新标签页打开

### Bug Fixes

- **修复 Hub 发布 CORS 与鉴权失败** — 新增通用 `/api/hub/*` 本地代理路由，所有 Hub API 调用走服务端转发，规避 Vercel 307 重定向导致的浏览器 CORS 拦截和 Authorization header 丢失（401 根因）
- **修复 Agent 创建自定义 ROLE.md 被模板覆盖** — `roleName` 改为可选，`'custom'` 表示无模板；新增 `skipTemplateCopy` 标志防止自定义角色文件被覆盖；健壮的成员目录查找（`findMemberDir`）支持多种回退策略；统一 `kebab()` slug 函数消除保存与安装流程间的 slug 不匹配
- **修复 AgentBuilder 分享时误显 "Uninstalling..."** — 按操作类型追踪 busy 状态，区分分享与卸载

### Stats

- 19 files changed, +353 / −115 lines

---

## v0.4.21

Markdown 文件路径可点击预览；MarkdownMessage 拷贝菜单；多模态附件降级；markitdown 技能；审批输入修复；UI 组件优化。

### New Features

- **Markdown 文件路径点击预览** — 行内代码中的文件路径自动识别，存在的文件高亮可点击：Markdown 文件弹窗预览（支持无限嵌套弹窗），其他类型在文件管理器中打开；不存在的文件显示删除线样式
- **MarkdownMessage 拷贝菜单** — 所有 Markdown 渲染区域显示拷贝按钮，支持复制 Markdown 源码、HTML (Light)、HTML (Dark) 三种格式
- **多模态附件降级** — 不支持视觉的模型自动通过 markitdown 将图片/文档转为文本附件，支持 PDF/DOCX/XLSX/PPTX/图片等格式
- **markitdown 技能** — 新增 Agent 技能模板，可安装 markitdown 用于文档格式转换
- **Avatar 组件** — 提取独立 Avatar 组件，支持 Agent 头像与状态指示器复用

### Bug Fixes

- **修复审批输入框串联** — 多个审批卡片的自由文本输入框共享同一 state，在一个输入框打字所有输入框同步显示；改为按审批 ID 独立维护状态
- **修复文件路径在表格中不换行** — 长文件路径在表格窄列中不断行，添加 break-all 允许任意位置换行
- **修复文件路径图标与文字分离** — 表格中图标被挤到单独一行，用 whitespace-nowrap span 确保图标与路径首字符不分离

### Enhancements

- Sidebar 布局与样式优化
- Onboarding 引导流程增强
- Chat 气泡样式更新
- Deliverables 页重构：复用 MarkdownMessage 和共享拷贝工具，移除冗余代码
- 文档更新（CONTRIBUTING、README、GUIDE、ARCHITECTURE、REMOTE-ACCESS）

### Stats

- 38 files changed, +1,472 / −457 lines

---

## v0.4.20

多 Agent 认知架构（CPP 四阶段管线）；自演化记忆生命周期重构；notify_user/escalation 转为聊天消息；recall_activity 工具；服务端 turn-boundary 流式提交；审批持久化与 requirement 审批统一；6 项运行时 bug 修复；浏览器自动化设置。

### New Features

- **认知准备管线（CPP）** — 四阶段流水线 Appraise → Retrieve → Reflect → Assemble，按刺激类型分级认知深度（D0–D3），替代机械式记忆检索，统一知识模型（单一 insight 标签 + MEMORY.md 注入）
- **recall_activity 工具** — Agent 可查询自身执行历史（活动列表、工具调用详情），支持关键字搜索和活动摘要索引
- **notify_user / escalation 转聊天消息** — 通知写入 Agent 聊天会话（非隐藏活动日志），通过 WS 广播 + 通知铃铛 + taskId 路由展示
- **服务端 turn-boundary 流式提交** — SSE 按 turn 缓冲 thinking，在工具边界和消息结束时发出 `thinking_commit` / `text_commit` 事件，客户端分离已提交段与实时 delta
- **浏览器自动化设置** — Settings 页新增 Browser Automation 区域（bringToFront / autoCloseTabs / remoteDebuggingPort），配置持久化到 MarkusConfig，消除 Chrome 逐次权限弹窗
- **team_update / agent_update 管理工具** — Manager 角色可动态修改团队和 Agent 配置
- **聊天 Resume 按钮** — 最后一条 Agent 消息显示 Resume，移除末尾 assistant 输出后从断点继续 LLM 生成

### Bug Fixes

- **修复审批拒绝始终通过** — task approval callback 将 result 对象当布尔值（始终 truthy），被拒任务错误转入 in_progress
- **修复审批重启后丢失** — 审批持久化到 SQLite，服务端重启时 fallback 直接执行状态转换
- **修复 6 项运行时 bug** — responsePromise.reject 反序列化丢失；heartbeat 误触异常完成重试循环；LLM router 429 惊群（新增 30s 短路冷却 + 并发追踪）；工具循环仅警告不中断（改为强制 break）；browser new_page 竞态；启动 heartbeat 突发（最小延迟 + 抖动）
- **修复聊天 Resume** — 保留已有 session context，避免重复用户消息，裁剪不完整 segments 而非丢弃整个 Agent 气泡
- **修复活动日志污染聊天** — 隐藏 heartbeat / review / mention 等活动日志条目，保留在 Agent Profile Mind tab
- **修复 TS 构建错误** — CLI 包 NotificationPriority 类型转换与导出

### Refactoring

- **自演化记忆重构** — 明确记忆生命周期：memories.json 为摄入缓冲、MEMORY.md 为策展知识；SOP patch 模式增量更新；MEMORY.md 硬限制（3000 字符/段、15000 总量）；dream cycle 护栏（cap removes 10、merges 5）
- **Requirement 审批统一** — Agent 提出的需求进入 HITL 审批队列（approve/reject 按钮），Work 页和通知铃铛双向同步
- **通知类型精简** — 移除 bounty_posted / agent_alert / mention 等未使用类型，移除整个 bounty 系统
- **统一 session 压缩** — 单一策略（trigger@60、keep 30），信息密度评分驱动智能压缩

### Enhancements

- Agent 配置 inline diff：word-level 高亮 + hunk 折叠；Smart Sync LLM 合并模板变更与自定义（支持 undo）
- 分诊优化：pre-triage 自动清理 >4h 旧信息项；mini 工具循环支持只读工具；上下文扩展到 20 条 × 2000 字符
- 活跃 lesson 检索：按关键字匹配任务描述自动注入相关经验
- 每 30 次工具迭代插入中段反思 nudge
- 每段消息附带 createdAt 时间戳，ThinkingRow 显示内容预览
- Legacy 消息迁移：启动时解析旧 XML 格式消息为 segments 结构
- FilePathLink 组件、MarkdownMessage XML 标签清理
- 日 token 预算强制（maxTokensPerDay）+ Agent 自动暂停
- DEFAULT_MAX_TOOL_ITERATIONS 从 Infinity 改为 200，heartbeat 上限 30
- 委派上下文（notes / acceptanceCriteria / deadline）透传任务创建
- 新增 cognitive-architecture.md 文档

### Stats

- 64 files changed, +5,247 / −1,240 lines

---

## v0.4.19

Mailbox 可靠性与 LLM 分诊系统；新增 `request_user_approval` 阻塞审批工具；结构化活动日志与持久认知；执行时间线 thinking 解析修复；移动端聊天 UI 优化。

### New Features

- **Mailbox 可靠性** — 完成标记系统（`<<HANDLE_COMPLETE>>`），异常检测自动重试（最多 2 次）；原始 XML 工具调用消毒（sanitizeLLMReply）；DB 新增 `retry_count` 列
- **LLM 分诊系统** — 多项邮箱队列 LLM 驱动分诊决策，同实体（相同 task/requirement）预合并；分诊推理作为持久认知（persistent cognition）注入后续所有 LLM 调用
- **`request_user_approval` 工具** — 替代 `request_user_chat`，支持自定义选项按钮、自由文本输入，阻塞等待用户响应；审批等待使用 24h 超时而非 5 分钟
- **结构化活动日志** — 活动内容为干净摘要，metadata 携带 activityType / outcome / mailboxItemId / taskId 等，前端按类型渲染图标和分类卡片，支持点击展开和导航
- **npm 更新检查器** — CLI 启动时检查新版本（24h 缓存），健康端点同步暴露
- **Windows PowerShell 安装脚本** — 新增 `install.ps1`
- **自动归档服务** — 可配置阈值的自动归档

### Bug Fixes

- **修复执行时间线 thinking 标签泄漏** — 状态化字符级解析器替代正则，跨工具调用边界正确追踪 `<think>` 状态，合并分散的文本片段
- **修复移动端聊天 UI** — 操作按钮（Copy/Retry/Reply）移动端默认显示；Retry/Re-ask 限制为最新 Agent 消息；重试传递 `isRetry` 标志，服务端裁剪失败交互避免污染 LLM 上下文
- **修复移动端滚动自动加载历史** — 替代手动"加载更早消息"按钮，滚动到顶部自动触发，浮动加载指示器不受滚动位置影响
- **修复活动时间线文本溢出** — 长通知内容截断显示，短内容完整展示；移除 `notify_user` outcome 200 字符截断限制

### Enhancements

- 人类优先优先级模型：`human_chat` 为唯一 p0 用户交互类型，`system_event` / `task_comment` / `requirement_comment` 降为 p1
- Mailbox 恢复增强：重启时重载排队项、过期 >3d 旧项、心跳折叠与评论合并去重
- 任务恢复优化：优先级排序启动恢复、重试抖动（±20%）避免惊群、抢占重排队延迟
- 活动类型重分类：Chat（human_chat、a2a_message）、Comment（task_comment、requirement_comment）、Mention（mention）
- EventBus 转发（`forwardAgentEvents`）：agent 事件总线桥接到 manager 层
- 评论逻辑集中到 TaskService，API Server 去重
- 新增 `getRequirement` / `getTaskComments` Agent 工具
- 睡眠看门狗（observational）与宽松处理超时，系统休眠后优雅恢复

### Stats

- 42 files changed, +3,043 / −731 lines

---

## v0.4.18

紧急修复 LLM 路由错误处理崩溃与流式气泡动画跨浏览器兼容问题。

### Bug Fixes

- **修复 LLM router enrichError 崩溃** — 部分 SDK Error 子类（OpenAI、Anthropic）将 `message` 定义为 getter-only 属性，直接赋值导致 "Cannot set property message of which has only a getter" 崩溃；改为包装新 Error 对象
- **修复流式气泡边框动画跨浏览器兼容** — 替换 `mask-composite` 方案（Windows/Chrome 下失效）为 double-background 技术（padding-box 纯色填充 + border-box conic-gradient），无需 mask 支持即可工作

### Stats

- 2 files changed, +17 / −25 lines

---

## v0.4.17

移除 PostgreSQL 支持，全面精简存储层；新增 Main Session 活动上下文与子 Agent 执行可见性；Mailbox 恢复与通知级联抑制；团队创建 UX 与流式动画优化；用户聊天可抢占后台处理。

### New Features

- **Main Session 活动上下文** — 新增 `is_main` 会话概念，非聊天类 mailbox 处理完成后自动注入活动摘要到主会话，Agent 跨任务执行保持叙事连续性
- **子 Agent 执行可见性** — Work 页任务执行日志展示嵌套子 Agent 时间线，ToolDetailModal 渲染子 Agent 详情，Chat 流式路径透传 subagentLogs
- **团队创建 UX 优化** — 创建团队后自动滚动高亮，空团队状态优化，Create Team 弹窗增加 Secretary 高级创建提示
- **流式气泡动画** — Chat 气泡在 Agent 流式输出时显示流动渐变边框动画
- **Heartbeat 支持创建任务/需求** — heartbeat 场景下允许调用 `task_create` 和 `requirement_propose`

### Bug Fixes

- **修复用户聊天无法抢占后台处理** — `handleMessage` 对自发场景（heartbeat、memory_consolidation、system_event、daily_report）支持抢占，human_chat 消息在下一个 yield point 中断后台工作
- **修复 notify_user 时序 bug** — `setUserNotifier` 追溯推送给所有已存在 Agent，缺少 notifier 时优雅降级而非硬错误
- **修复 discover_tools 参数混乱** — 合并 `name` 和 `tool_names` 为单一 `name` 参数，消除 LLM 参数混淆导致的技能激活失败
- **修复 Hub artifact manifest 写入错误** — `downloadAndInstall` 写入正确的类型文件名（agent.json/team.json/skill.json）而非通用 manifest.json
- **修复 main session 排序问题** — `getSessionsByAgent` 按 `is_main DESC` 排序，避免多会话 Agent 主会话被淹没
- **修复评论内容为 undefined** — task_comment/requirement_comment 增加内容校验
- **抑制审核通知级联** — 活跃审核期间抑制 reviewer→worker/creator 的冗余通知
- **Mailbox 启动恢复** — 重启时将卡在 processing 状态的 mailbox 项标记为 dropped
- **修复 agent_broadcast_status schema 枚举不匹配**
- **修复移动端 Profile 导航缺失 `enterMobileDetail` 调用**

### Refactoring

- **移除 PostgreSQL/Drizzle 支持** — 删除全部 Drizzle schema、repos、migrations 和 PgVectorStore，存储层仅保留 SQLite
- **存储类型整合** — 新增独立 `types.ts`，定义 `TaskRow` 等类型接口，移除 repo 的 `[key: string]: unknown` 索引签名
- **合并 A2A 工具组** — `structured-a2a` 和 `group-chat` 合并为 `a2a-extended`
- **静默状态转换** — blocked↔in_progress 转换不再触发冗余通知
- **集中 shell 超时限制** — 统一 shell 命令超时配置

### Enhancements

- FSM 感知的 TagPicker，高亮合法状态转换
- Mailbox 状态过滤器与 requirement_comment 类型支持
- WebSocket task:update handler 始终刷新看板
- 消息预览过滤未闭合 `<think>` 标签和工具调用 XML
- Secretary prompt 更新团队优先创建最佳实践
- Prompt 工程增加内置工具优先与禁止自动安装规则
- Manager 招聘指导扩展为 CREATE/INSTALL 两阶段工作流
- 安装脚本更新

### Stats

- 84 files changed, +1,632 / −4,911 lines

---

## v0.4.16

修复 Agent 动态创建全链路问题（白屏崩溃→数据丢失→事件断路）；修复 pause/resume 实际无效的 bug；移除 token 预算自动暂停机制；新增 heartbeat 完成任务复盘与 SOP 自动注入。

### Bug Fixes

- **修复秘书雇佣员工白屏崩溃** — LLM 调用 `team_hire_agent` 时可能不传 `name`，导致前端 `toLowerCase()` 崩溃；在工具层、`createAgent` 核心层和前端 API 层三重防御
- **修复新建 Agent 邮箱历史为空** — `start.ts` 监听的事件名 `agent:registered` 与实际 emit 的 `agent:created` 不匹配，导致动态创建的 Agent 未接入 mailbox 持久化
- **修复新建 Agent 重启后丢失** — 通过 `team_hire_agent` 创建的 Agent 未持久化到 DB，新增 `agent:created` 事件监听写入数据库
- **修复新建 Agent 无法发送主动消息** — `setUserMessageSender` 和 `setChatSessionsFetcher` 仅在启动时为已有 Agent 注册，重构为事件驱动，动态 Agent 也能即时接入
- **修复 pause/resume 实际无效** — `pause()` 只改状态标签但不停止 heartbeat、attention controller 和 memory timer，Agent 照常工作；现在真正停止/重启后台进程
- **修复 `builder_install` / `hub_install` 缺少参数校验** — 与 `team_hire_agent` 同类问题，补充运行时参数验证

### New Features

- **Heartbeat 完成任务复盘** — Agent heartbeat 时自动检查近期完成的任务，提取最佳实践并注入 SOP 上下文
- **11 个事件消费者接入 WS 广播** — `agent:removed/paused/resumed/started/stopped`、`task:completed/failed`、`system:pause-all/resume-all/emergency-stop/announcement` 全部通过 WebSocket 推送到前端
- **全局暂停状态 WS 同步** — 侧边栏 Pause/Resume 按钮监听 WS 事件实时同步，多客户端状态一致

### Refactoring

- **移除 token 预算自动暂停机制** — 删除 `maxTokensPerDay` 超限自动 pause 和午夜自动 resume 逻辑，保留 token 计数器供展示
- **清理冗余事件** — 移除 `agent:status-changed`（与 `stateChangeCallback` 重复）和 `agent:decision`（与 `attention:decision` 重复）
- **工作区安全策略重构** — 白名单策略替换为 deny-only 跨 Agent 隔离
- **API 路由加固** — 集中 agent-facing limits，统一前置条件校验

### Stats

- 43 files changed, +706 / −674 lines

---

## v0.4.15

Secretary 统一建设者角色，新增分级 Git 审批机制；Task FSM 重构为声明式状态机；移除 worktree 耦合，prompt 工程全面清理；修复 dream cycle 幻觉与 UI 问题。

### New Features

- **Secretary 统一建设者角色** — 合并原 builder agents 为 Secretary，集成 hiring / install / hub-tools 能力，新增 `builder-service` 和 hub 工具集 (#10)
- **分级 Git 命令审批** — 实现 tiered git command approval 机制，shell_execute 支持 HITL 审批回调，`ApprovalCallback` 返回 `{ approved, comment }`

### Refactoring

- **Task FSM 声明式状态机** — 用声明式 transition matrix 替代散落的状态判断，引入 phased side-effect pipeline，统一任务生命周期管理
- **合并 task_assignment 到 task_status_update** — 消除独立的 `task_assignment` 消息类型，通过 `triggerExecution` 标志复用 `task_status_update`，修复被抢占任务的自动恢复
- **移除 worktree 耦合** — 核心 prompt 工程与 worktree 概念解耦，`TaskWorkspace.worktreePath` 重命名为 `repoPath`
- **Prompt 工程全面审查** — 清理冗余 prompt、统一术语、优化上下文注入策略

### Bug Fixes

- 修复 dream cycle（memory_consolidation）幻觉 — 新增独立 `memory_consolidation` scenario，避免 sleep 周期误触 task 工具
- 改进审批通知面板 UI
- 修复 Work 页面切换后筛选条件丢失

### Enhancements

- 移动端 UI 优化
- Reports / AgentBuilder / AgentProfile 页面细节改进

### Stats

- 43 files changed, +1,865 / −1,013 lines

---

## v0.4.14

前端全面 UI 优化：统一状态颜色体系、新增 Cyberpunk/Midnight 主题、通知着色、卡片视觉重设计；修复执行日志误显 Completed 问题；清理 CLI 与仓库垃圾文件。

### Enhancements

- **统一 agent 状态配色** — 全局 working=蓝色、idle=绿色、error=红色、paused=琥珀，涉及 Home / Work / Team / AgentProfile / TeamProfile / TeamModals / ChatTeamSidebar / Reports 共 12 个文件
- **新增 Cyberpunk & Midnight 主题** — `useTheme.ts` 扩展主题模式，`index.css` 新增 oklch 配色变量，Onboarding / Settings 同步更新
- **首页团队卡片优化** — 团队描述移至名称下方，flex-wrap 适配移动端
- **Work 页负责人状态着色** — assignee 名字颜色随 agent 状态动态变化
- **通知事件着色** — NotificationBell 按事件类型（completed/failed/alert/chat 等）显示不同颜色图标
- **Store 页图标清理** — 移除侧边栏和所有卡片中的装饰性图标，仅保留名称和副标题
- **卡片视觉升级** — agent/team 卡片增加悬浮阴影、顶部渐变线、hover 高亮等现代效果

### Bug Fixes

- 修复 Chat 页 working 状态显示为橘色（amber）而非蓝色
- 修复 CompactExecutionCard 在无明确完成状态时误显"✅ Completed"

### Removed

- Settings 页暂时移除 OAuth Authentication 区域
- 清理仓库垃圾文件：`concurrent-task-system-design.md`、`coverage-output.txt`、`test-heartbeat-issue.md`、`test-openclaw-config.md`、`temp-replace.ts`

### Stats

- 21 files changed, ~400 lines net

---

## v0.4.13

### Highlights

全新邮箱系统（Mailbox）取代旧的 A2A Bus，统一 agent 间通信与用户通知；新增 CLI 管理命令（model / channel / auth / doctor），大幅提升开箱体验；启动流程加入动画进度展示。

### New Features

- **Mailbox 系统** — 退役 A2ABus，所有 agent 间消息路由统一走 mailbox，新增集中式类型注册和统一 Mind Tab 展示
- **用户通知体系** — 新增 `notify_user` + `request_user_chat` 双模式 agent-用户通信，持久化通知存储（SQLite），支持 actionable deep-link 通知
- **CLI 命令扩展** — 新增 `markus model`、`markus models`、`markus channel`、`markus auth`、`markus doctor` 命令，用于管理 LLM 提供商和通道
- **启动动画进度** — TTY 感知的动画渲染启动进度条，启动后自动打开浏览器
- **评论上下文协议** — agent 回复 task/requirement 评论前，强制先拉取完整状态和历史评论，避免无上下文的空泛回复
- **通知深度链接** — 点击通知可直接跳转到对应的 task、requirement 或 chat session

### Refactoring

- **移除 ephemeral session** — 统一所有 LLM 调用为持久化 session，消除 ~30 个 `isEphemeral` 分支判断，简化核心代码路径
- **统一导航配置** — 集中路由配置到 `routes.ts`，页面重命名（Dashboard → Home, Projects → Work, Chat → Team），修复 UI 问题

### Enhancements

- Slack / 飞书 / WhatsApp adapter 富消息支持增强
- 用户交互（human_chat / task_comment）提升为优先级 0（critical），始终抢占非用户任务
- LLM judge prompt 展示完整 mailbox 队列，供智能决策
- 新增共享模型定义 MODEL_CATALOG

### Bug Fixes

- 修复通知点击导航 — 支持 task、requirement、chat session 的 deep-link
- 修复启动时空行问题：`write()` 丢弃渲染内容 & logger 在动画进度期间未抑制控制台输出
- 修正 ASCII banner 拼写（MARKUS）

### Stats

- 77 files changed, +8,433 / −1,672 lines

---

## v0.4.12

- Minor fixes and updates

## v0.4.11

- Minor fixes and updates

## v0.4.10

- Minor fixes and updates

## v0.4.9

- Update package dependencies

## v0.4.8

- feat: use node sqlite

## v0.4.7

- Update release notes and install script
