# Computer Use（桌面操作）

Status: **implemented** (2026-12-24) · 入口：内置 skill `computer-use`

Computer Use 把桌面观测与输入作为 MCP 供应商接入 Markus。仓库内置的供应商是
DeepSeek Harness 的 `cua-mcp` profile（3 个工具：`cua_get_api_reference` /
`cua_run_code` / `cua_reset`）：通过系统无障碍树（可 `invoke(elementId)`）与
窗口截图操作桌面，**只支持 macOS 14+ 与 Windows 11**。Linux 目前没有内置供应商。

## 启用（只给指定 agent）

1. **Markus Desktop 自带运行时，不需要用户安装 DSH CLI 或 Node**：打包产物在
   `resources/app.asar.unpacked/dist/dsh-cua/` 带一份固定版本的 Computer Use
   运行时（来自 DSH CUA）——`@deepseek-ai/dsh-cua-mcp@0.3.0-rc.4` 的依赖闭包、DSH 0.3.0-rc.4 的
   CLI boot 层（`vendor/dsh-cli`）。运行它的 Node 直接复用 Electron 44.11.5 内嵌的
   Node 24.22.3（`ELECTRON_RUN_AS_NODE=1`），不单独打包 Node 二进制。
   `cua-mcp` profile 仍会在 `~/.dsh/profiles/cua-mcp` 首次启动时自动创建。
   源码开发没有跑 desktop build 时仍可用全局 `dsh`（`dsh --version`）：launcher
   优先用 bundled runtime，没有时回退 `MARKUS_CUA_DSH`（或 `DSH_CUA_BIN`）→ PATH →
   `/opt/homebrew/bin/dsh`、`/usr/local/bin/dsh`、`~/.local/bin/dsh`、`~/.npm-global/bin/dsh`。
   可用 `MARKUS_CUA_RUNTIME` 显式指向别的 runtime 目录。
2. **macOS 一次性授权**：在「系统设置 → 隐私与安全性」里给 `Markus Computer Use`
   helper 打开 **无障碍** 与 **屏幕录制**。helper 在第一次启动 cua-mcp 时出现。
   这一步必须由人完成，锁屏时会返回 `SESSION_LOCKED`。
   > 为什么不是直接授权 `Markus.app`：真正调用 Accessibility / 截图等接口的是
   > DSH CUA 的独立 Swift helper 进程，macOS TCC 权限归属于它所在的、单独签名的
   > app bundle；给 Electron 主进程授权不会作用到 helper。用带 `Markus` 前缀、
   > 独立 bundle id（`com.markus.computer-use`）的 `Markus Computer Use.app` 是
   > Apple 的 helper 命名惯例。也不要把它改成与主应用同名的 `Markus`，否则系统
   > 权限列表里会出现两个无法分辨的同名应用，而授权仍不会自动迁移。
3. 给目标 agent 分配内置 skill **`computer-use`**（智能体设置 → 技能）。manifest 带
   `assignmentOnly: true`：没有在 `config.skills` 里显式列出该技能的 agent 在
   `discover_tools` 里看不到它，也无法激活它。运行中通过
   `POST /api/agents/:id/skills` 分配会在下一回合生效，不需要重启 agent 进程；
   解除分配时目录条目与 `cua__*` handler 一并移除（已 spawn 的子进程按
   `idleTimeoutMs` 空闲断开）。
4. 让 agent 调 `discover_tools({ name: ["computer-use"] })` 加载说明与 3 个工具，
   然后先调一次 `cua__cua_get_api_reference`，再写 `cua__cua_run_code` 程序。
   工具名前缀是 MCP 服务器名 `cua`：`cua__cua_get_api_reference`、
   `cua__cua_run_code`、`cua__cua_reset`。

## 设置页

**设置 → 工具与能力 → Computer Use**（`#settings/computer-use`，admin only）显示：

- **可使用 Computer Use 的 Agent** 下拉多选（checkbox，可按名称搜索，支持全选所有 Agent）：通过已有的
  `POST /api/agents/:id/skills` / `DELETE /api/agents/:id/skills/:name` 分配或移除
  `computer-use` skill；下个回合生效。没有选择任何 agent 时按钮显示占位文案；
- 平台是否受支持（macOS 14+ / Windows 11）、DSH 运行时是否可用及版本（**Bundled** 或
  CLI installed）、`cua-mcp` profile
  是否已创建（首次启动自动创建）、`computer-use` skill 是否注册、当前分配了该 skill 的
  agent 名称；
- macOS 的 **辅助功能 / 屏幕录制** 两个权限的当前观测状态（经
  `POST /api/settings/computer-use/check` 调 `cua_run_code` 里的
  `cua.getCapabilities()`，不会主动申请权限；该检查启动一个短命的、不带
  `machineLock` 的 `cua-mcp` 进程，30 s 超时）；这两行始终显示授权结果；
  其余检测项只在缺失/异常时显示；
- 两个权限按钮调用 `POST /api/settings/computer-use/request-permission`
  `{ pane, locale }` → bundled `cua-mcp` 新增的 `cua_request_permission` MCP 工具 →
  DSH 的 `cuaAccess.requestPermission`。这会打开系统设置并显示 DSH 原生的浮窗拖拽指引；
  请求持有的 MCP 连接保留 10 分钟（指引与连接同生命周期，连接断开指引就消失），再次请求
  会先关闭上一个指引。**请求不会自动授予权限**，用户仍需把 helper 拖入列表并打开开关。
  设置页请求成功后会自动轮询检测；一旦观察到所请求的权限已授予，检测会先关闭请求连接、
  等旧 helper 退出，再用新 helper 重读权限（macOS 的 Screen Recording 授权只对
  新进程生效），所以**不需要用户重启 Markus**。
  纯打开面板的 `POST /api/settings/computer-use/open-settings` 仍保留（`x-apple...` URL）；
- 权限检查结果还带 **helperAppPath**（当前真正持有 TCC 权限的 `Markus Computer Use.app`，
  通常在 `~/Library/Application Support/Markus Desktop/Computer Use/<runtime-key>/`），
  页面显示完整路径 + 「在访达中显示」按钮
  （`POST /api/settings/computer-use/reveal-helper`）。授权对象是 helper，**不是
  Markus.app**；`~/Library/Application Support/Markus Desktop/Computer Use/` 里可能留下
  旧版本的 helper 生成物（同名不同副本），请在系统权限列表点 `+` 选择页面显示的那个路径；
`GET /api/settings/computer-use` 是便宜的状态读取，不启动任何进程。Windows 11 不显示
权限按钮（不需要额外系统权限）；macOS 13 及更早 / Linux 显示 unsupported 说明。

## Agent 活动浮窗

每个正在使用浏览器或 CUA 的 agent 有一个独立的原生浮窗（同一 agent 多个会话时在窗内分组显示）：

- 数据源 `GET /api/automation/activity` 返回 `{ browserPages, cuaSessions }`。
  `browserPages` 来自 `BrowserSessionManager`，带 `agentId / sessionId / pageId / url / current`；
  URL 从 `list_pages` / `new_page` 等页面列表结果缓存。
- `cuaSessions` 来自 bundled `cua-mcp` 中新增的只读 `cua_activity` 工具：cua-mcp 监听
  `cua/operation-submit` 的 `target.appName`，按工具参数 `_browserSessionId`（即 Markus
  会话）记录最近操作的 appName / 时间；不依赖 DSH 的 `sessionApps`（cua-mcp profile
  下该列表为空）。同一 agent 多个 session 因此不会互相覆盖。
- `packages/desktop/src/agent-activity-overlay.ts` 在主进程为每个活动 agent 创建一个
  transparent frameless BrowserWindow，加载 `#/agent-activity?agentId=...`。主窗口
  renderer 每 2 秒读活动接口并通过 preload `activityOverlay.sync(agentIds)` 告诉主进程；
  窗口可拖动、调整大小、折叠成 42px、展开；主窗口隐藏/最小化时一起隐藏。
- 不用普通的 fixed DOM 浮层：Electron WebContentsView 画在 HTML 之上，CSS z-index
  盖不住它；活动窗是独立原生窗口，所以任意 Markus 页面上都可见。
- 只显示 URL / 应用名 / 当前页，不保存截图或页面正文；活动行 5 分钟后从快照过期。

## 安全边界

| 闸 | 落点 | 现状 |
|---|---|---|
| 闸 A：谁能用 | `computer-use` manifest `assignmentOnly: true` | **运行时强制**：未分配的 agent 的 catalog / `list_skills` / 激活路径都过滤掉该 skill |
| 闸 B：动作前知情 | `SKILL.md` 的硬性规则 | **提示词级**：先 `request_user_input` 列明 app / 窗口 / 动作 / 预期结果，得到同意后才允许 `cua__*` 动作；破坏性动作再次确认 |
| 并发 | `machineLock: "cua-desktop"` | **运行时强制**：每次 MCP `tools/call` 持有 `$MARKUS_HOME/locks/cua-desktop.lock`；第二个调用立即得到 `Desktop is busy: lock … held by agent <id>` |
| 供应商同意 | manifest env `DSH_CUA_CONSENT: "allow"` | DSH 的 app 级 elicitation 被跳过（Markus 客户端还没接 elicitation）。这是有意取舍，见下 |

**最重要的不变量**：CUA 能点 Markus 自己的 Web UI，所以 agent 自己点的「Approve」不算
审批。`SKILL.md` 明令禁止用 Computer Use 点自己的审批卡片/任务卡/授权对话框；关键审批
仍应放在 agent 拿不到的地方（Owner 手机、另一终端、或带本地 Confirm 浮层的供应商）。

其他限制（来自 `SKILL.md` 的规则，不是内核强制）：不得输入密码 / token / 2FA；只操作
获批的 app；不得绕过 `APP_ACCESS_DENIED` / `SESSION_LOCKED`；不支持 Linux。

`machineLock` 是**按调用**互斥，不是跨调用的会话租约：A 的一次调用结束后 B 可以立刻调用
下一次（不会同时交错点击，但两个 agent 可以轮流使用桌面）。锁的持有进程已退出时，
下一次获取会按 pid 判定为 stale 并回收。

## MCP 客户端能力（通用，不是 CUA 特例）

1. **图片结果进上下文**：`tools/call` 的 `image` block 解码写到
   `tmpdir()/markus-mcp-images/`，返回 `{ content, images }`，由现有
   `normalizeToolResult` → `pendingImageAttachments` → 下一条注入 user 消息里的
   `image_url` 承接。所有 `text` block 按顺序拼接（不再只取 `content[0]`）。
   单图超过 4 MiB / mime 不支持时只留文字占位；base64 不进入 tool 文本。
   `content` 没有任何可用 text / image 时保留旧的 `JSON.stringify(result)` 兜底。
2. **按服务器配置超时**（`MCPServerConfig`）：
   `callTimeoutMs`（只影响 `tools/call`，缺省仍是 120 s；`cua` 设为 600 s，与
   DSH `cua_run_code` 自己的上限一致）、`idleTimeoutMs`（缺省仍为 5 min；`0` 关闭
   空闲断开；`cua` 设为 30 min）。空闲计时从调用**结束**时重新开始，长程序不会被
   自己已经超时的空闲计时器打断。
3. **惰性启动**：skill manifest 的 `lazy: true` 让 agent 创建/恢复时**不再**
   spawn MCP 进程。`mcpServers.<name>.toolDescriptors` 提供静态工具描述符快照时
   只登记 handler（`cua` 在 `skill.json` 内置了 DSH 0.3.0-rc.4 的 3 个工具快照），
   **第一次实际工具调用**才通过 `callToolByKey` 的 auto-connect 启动；
   没有快照的 lazy server 则在第一次 `discover_tools` 激活 skill 时连接。
4. **不误伤非浏览器 MCP**：`BrowserSessionManager.wrapToolHandlers` 的 generic
   wrapper 在没有 Chrome tab 时会拒绝所有调用；现在只对包含浏览器操作工具
   （`new_page` / `open_page` / `list_pages` / `select_page` / `close_page` /
   `navigate_page`）的 handler 集启用，per-agent 的 `cua__*` 不再被它拦住。
5. **机器级互斥**：`mcpServers.<name>.machineLock` 指定锁名（见上）。

`skill.json` 新增字段：`skill.lazy`、`skill.assignmentOnly`，以及每个
`skill.mcpServers.<name>` 上的 `callTimeoutMs` / `idleTimeoutMs` /
`machineLock` / `toolDescriptors`。字段类型在
`packages/shared/src/types/package.ts` 的 `MCPServerConfig` / `SkillSection`。

## 文件

| 文件 | 作用 |
|---|---|
| `templates/skills/computer-use/skill.json` | skill manifest；`cua` server 配置、3 个工具的静态描述符快照 |
| `templates/skills/computer-use/SKILL.md` | 模型使用守则（先读 API 参考、先问人、优先 invoke、一次程序做完、禁碰自审批） |
| `templates/skills/computer-use/cua-mcp-server.mjs` | stdio launcher：解析 `dsh`、设置 `DSH_CUA_CONSENT=allow` / `DSH_CUA_WORKSPACE=~/.markus/cua-workspace`，转接 stdio |
| `templates/skills/computer-use/dsh-run-cli.mjs` | 显式调用 DSH 的 `runCli()`，不依赖 `import.meta.main`（部分 Node 22 没有该字段） |
| `templates/skills/computer-use/vendor/dsh-cli/` | 从 `@deepseek-ai/dsh@0.3.0-rc.4` vendor 的 CLI boot 层（MIT，含 LICENSE） |
| `scripts/prepare-dsh-cua-runtime.mjs` | desktop build 时装配 `dist/dsh-cua`：npm 依赖闭包 + vendor（缓存到 `node_modules/.cache`，`npm ci` 使用下面的 lockfile）；把 macOS helper 改名为 `Markus Computer Use.app`、bundle id 改为 `com.markus.computer-use`、换成 Markus 图标、把 Application Support 路径改到 `Markus Desktop/Computer Use`，并 ad-hoc 重签（发布打包时 electron-builder 会再用 Developer ID 签嵌套代码）；给 `cua-mcp` server 补上设置页专用的 `cua_request_permission` MCP 工具（`cuaAccess.requestPermission` 原本只在 DSH 客户端可用） |
| `scripts/dsh-cua-runtime.package-lock.json` | 运行时 npm 闭包的 lockfile（构建走 `npm ci`，固定 122 个包） |
| `packages/core/src/tools/mcp-result.ts` | MCP content blocks → Markus `{ content, images }` |
| `packages/core/src/tools/machine-lock.ts` | 机器级文件锁（pid 存活检测 / token 校验释放） |
| `packages/core/src/tools/mcp-client.ts` | 超时、lazy 注册、锁、结果转换的接线 |
| `packages/core/src/agent.ts` | `assignmentOnly` 的 catalog / list_skills / 激活过滤；lazy 激活 |
| `packages/core/src/agent-manager.ts` | 创建/恢复时的 lazy 分支；按 server 包装浏览器会话 |

## 排障

- 打包版提示找不到运行时：确认安装包里有 `resources/app.asar.unpacked/dist/dsh-cua/`
  （`electron-builder.yml` 的 `asarUnpack` 必须包含它）；重跑 desktop build 会调用
  `scripts/prepare-dsh-cua-runtime.mjs` 补齐。源码开发可设 `MARKUS_CUA_DSH`，或在
  `~/.markus/skills/computer-use/` 放本地副本后改其 `skill.json` 的 `env`。
- **不要随意改 Electron 版本**：DSH 的 profile loader 用 `node-addon-require-builtin`
  校验精确运行时指纹；当前 `electron@44.11.5` 内嵌 Node 24.22.3，正好在 DSH 的
  engines 与 addon 支持列表里。换成 Electron 35 会报
  `node-addon-require-builtin unsupported`（Node 22.16），更晚的 44.x / 45.x 也可能
  不在白名单里。
- macOS 权限缺失：错误消息原文（`APP_ACCESS_DENIED` / capabilities 里缺 permissions）
  原样回到模型；请用户到系统设置授权后重试。锁屏/睡眠请先解锁。
- **已授权却显示未授权**：系统设置里可能有多个同名 `Markus Computer Use`（或同时装有
  DSH 时的 `DSH Computer Use`）条目，对应当前 runtime 的应该是页面 `helperAppPath`
  显示的那个；`~/Library/Application Support/Markus Desktop/Computer Use/` 下
  会残留多个旧 helper 副本（每次 helper 内容变化会换一个 runtime-key 目录）。带着页面显示的
  `helperAppPath` 点「在访达中显示」，在辅助功能/屏幕录制里点 `+` 选择显示的那个
  `.app` 并打开开关，再点「检测权限」。如果 macOS 要求退出重开 helper，照做即可。
- 工具清单与 DSH 新版本不一致：`skill.json` 的 `toolDescriptors` 是 **0.3.0-rc.4** 的
  快照。DSH 升级后重发工具列表（`dsh --profile cua-mcp` 的 `tools/list`）并更新快照。
  实际连接成功后收到的新 `tools/list` 目前不会动态替换已注册的 snapshot handler。
- `Desktop is busy`：另一个 agent 正在执行 `cua__cua_run_code`，等它结束后再试；
  不要并发重试或在别的 agent 上另起一套。`$MARKUS_HOME/locks/cua-desktop.lock`
  里能看到 holder 与 pid。

## 已知边界 / 后续

- **没有 MCP elicitation**：`DSH_CUA_CONSENT=allow` 下 DSH 的 app 级授权不生效。
  当前只适合「只给可信的专用 agent」；严格的人机确认要等 MCP 客户端补 elicitation，
  或换带本地 Confirm 的供应商（DeskDive，本轮未接）。
- **Linux 不支持**：换供应商不是换内核，改 skill manifest 的 `command`/`args` 即可；
  但 DeskDive 没有在本仓库测试。
- 静态 `toolDescriptors` 是快照（见排障）；没有快照的 lazy skill 在 `discover_tools`
  激活时连接而不是首次工具调用。
- **Desktop 运行时增重**：`dist/dsh-cua` 约 120 MB（npm 依赖闭包 + CLI boot 层，已无
  Node 二进制）；构建时需联网拉 npm 依赖（有缓存）。设置 `MARKUS_SKIP_CUA_RUNTIME=1`
  可跳过（此时仍需全局 `dsh`）。升级 Electron 到 44.11.5 是去掉自带 Node 的前提。
- **仅 Desktop 自带**：从 Linux 上发布的 npm `@markus-global/cli` 包暂不含此运行时
  （publish-npm 在 Linux runner 构建，无法带 macOS helper）；CLI/npm 形态仍按
  `MARKUS_CUA_DSH` / PATH 找 `dsh`。
