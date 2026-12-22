# Agent 概览 Tab 重设计：等待框收敛 + 工作记录降噪

> 提案稿 · 2026-12-22 · 界面与客户端工程师
> Owner 反馈：「等待框根本没意义，信息凌乱；底部工作记录设计也很糟糕。」

## 一、诊断（旧版为什么乱）

**等待框（`AgentWaitPanel`）**——同一信息出现 4 次：

1. 大标题 = `waitLabel`（独白原文 + 最迟时间）；
2. dl 第一行「在等什么」= 又是独白原文；
3. dl「唤醒条件」= 与标题括号里同义；
4. 「原始订阅记录」details 展开后还是同一条记录。

外加 5 行 dl（条件 / 截止 / 起点 / 升级路径）各占一行，整卡橙色大盒子。
读者要在一屏里读 4 遍同一句话——这就是「头大」的来源。

**工作记录**——

- 标题 `WORK RECORD` 与 11 个筛选芯片同一行 flex：窄容器（agent 详情列实测 ~560px）下标题折成两行，芯片折成三行；
- 实体筛选（4 片）与状态筛选（8 片）两行芯片堆叠，视觉权重相同，读者分不清哪个是主轴。

## 二、设计决策

### 等待框 → 紧凑状态条（一行回答三个问题）

| 层 | 内容 | 规则 |
|---|---|---|
| 第一行 | `[等待中]` chip + 结构化条件 + `最迟 X 回来` + `到期自动唤醒` + 右对齐 `自 X 起等待` | 条件与截止**同源取自后端**（`waitPresentation`，不造第二事实源）；unbounded 时 chip 标红、截止位显示「无截止时间」、唤醒方式改「不会自动唤醒——只有新信箱消息才会」 |
| 第二行 | agent 备注独白 | 唯一的人类语言解释，**保留**但 `line-clamp-2` + 展开/收起 |
| 第三行 | 原始订阅记录 | 默认折叠的 disclosure，订阅 id 不进 DOM（契约不变） |

bounded 不再用橙色大底（稳态不是警报），只留 chip 的琥珀色；unbounded 保留红边红底语义。

### 工作记录 → 标题独占一行 + 状态筛选收进下拉

- 标题 `whitespace-nowrap` 独占一行，不再与芯片抢空间；
- 8 个状态芯片 → 一个 `<select>`（带计数），默认值与 `statusFilter` 同源；
- 实体芯片（All / Task / Requirement / Conversation / Unassigned）**保留一行**——它是工作记录的主轴（按实体分组），状态是次轴，收进下拉。

### 契约保留（测试锚点不动）

`data-agent-wait-panel` / `data-wait-field="what|condition|deadline|escalation"` / `data-wait-raw` / `data-wait-record` / 订阅 id 不进 DOM / unbounded 标红——全部由 `AgentWaitBadge.test.tsx` 4 个用例守住，零改动通过。

## 三、i18n

7 语言（en / zh-CN / ja / ko / es / fr / de）× 9 新键：

- `common:agentWait`：`chipWaiting` `chipUnbounded` `deadlineMeta` `deadlineAuto` `unboundedOnly` `sinceMeta` `expandNote` `collapseNote`
- `agent:profilePage.mind.statusFilterLabel`

`keys.test.ts`（缺键守卫）与 `noHardcodedCopy.test.ts` 全绿。

## 四、验证读数（8057 真机，1440×900）

- `tsc --noEmit -p packages/web-ui` ✓
- `vitest --project web-ui` 2451 passed / 3 skipped（一次 MarkdownMessage flake，复跑两遍全绿）✓
- `architecture-guard` 28/28 白名单 + 契约 35/35 ✓；`security-guard` ✓
- 真机截图：等待 agent（Secretary）= 单行状态条 + 独白一行 + 折叠订阅；工作记录 = 标题单行 + Status 下拉 + 实体芯片单行。

## 五、第二轮（Owner 17:05）：只显示有具体意义的 waiting

**Owner 反馈**：「这个 waiting 很让人费解吧？到底在等啥？等人类对话消息？这不是废话吗。会不会等心跳唤醒呢。是不是应该只显示有具体意义的 waiting？」

**判据（单点导出 `isConcreteWait` / `waitConditionSentence`，三个消费面共用）**：

| 等待形态 | 显示？ | 理由 |
|---|---|---|
| `human_chat` + 有截止 | **隐藏** | 每个休息中 agent 的默认订阅条件，打印是废话；待命面（header 状态 + MindTab STANDBY 行）已覆盖 |
| 具名唤醒源（`task_status_update` / `heartbeat` / `review_request` / `mention` / `a2a_message` / `system_event` / `callback_result` / `human_chat`+unbounded） | 显示 | 回答「具体等什么」；8 种已知源翻成人类话（`srcXxx` 键 × 7 语言），未知源回退原始插值 |
| 仅截止（condition=null） | 显示 | 回答「最迟何时回来」 |
| 无限期（unbounded） | 显示 + 标红 | 契约：never dress it as rest，无论源是什么 |

消费面：`AgentWaitPanel`（概览）、`AgentWaitBadge`（header 信息按钮）、`Home.tsx` 副标题 `agentRuntimeSubtitle`——三处同判据，不各自发明。

**测试**：`agentWait.test.ts` +10（isConcreteWait 四形态 / sourceType 透传 / 句解析回退）；`AgentWaitBadge.test.tsx` +3（human_chat 有截止隐藏 / human_chat 无限期仍渲染 / 未知源回退插值）。全量 2460 passed。

**真机读数（8057）**：Secretary（human_chat+bounded）= 等待条整体消失，只剩 STANDBY 行；知识库建设专家（task_status_update）= `[Waiting] a task status change · Back by 12/18 16:24 · Auto-wake on expiry`。

## 六、第三轮（Owner 12-22 17:15）：raw 删除 + 身份/模型分类 + 点击浮窗

**Owner 反馈**：「等待里面，没必要显示 raw 吧？另外这些内容的显示效果也很差劲。应该分类吧。身份相关的，模型相关的。然后点击可以显示一个小浮窗，展示更完整的信息。类似聊天输入框底部的会话统计数据那样。」

**改动**：
1. **raw 层删除**：`AgentWaitPanel` 不再渲染原始订阅记录（`records` prop 一并移除）；排障层留在 API（`agent.waits`），界面只回答「在等什么 / 何时回来」。`common.agentWait.rawTitle/rawRecord` 两键 × 7 语言删除（已无消费方）。
2. **身份行分类**：旧版六个 KV 平铺一行（折行后读不出分类）→ 新组件 `AgentIdentityGroups`：两张分类卡（**身份** / **模型与用量**），折叠态 = 类别标签 + 一行人类可读摘要（角色 · 类型 · 创建日期；模型 · 今日 token）。
3. **点击浮窗**：与 `SessionUsageFooter` 同一交互模式——定位卡片、Escape / 外部点击关闭、再点收起；完整字段（全 ID / 组织 / 完整时间戳）进浮窗。浮窗锚上方，上方放不下改锚下方（真机读数：cardTop=109 → placedBelow=true、inViewport=true）。
4. **不造第二事实源**：token 文本由调用方解析后传入；组件只读 `agent`。

**测试**：`AgentIdentityGroups.test.tsx` 新建 4 例（两卡渲染 / 身份浮窗开合含全 ID / 模型浮窗含模型与 token / Escape 关闭）；`AgentWaitBadge.test.tsx` raw 用例改为「raw 层不再渲染且 id 不进 DOM」。全量 2465 passed，`tsc --noEmit -p packages/web-ui` 绿。

**真机读数（8057，专利撰写专家）**：分类卡渲染 `Identity · 专利撰写专家 (Patent Writer) · ◆ Worker · Created 2026/5/25` + `Model & Usage · Follows global default · Tokens Today 685.8K`；身份浮窗含 Name / Role Template / Agent Role / 全 ID / Organization / Created。

## 七、第四轮（Owner 12-22 17:25）：浮窗白底 / 折叠态去模型名 / 去 star / 去边框

**Owner 反馈**：「弹窗背景色很丑。model & usage 里面应该显示具体的模型，括号说明这是全局模型。弹窗和里面并没有比非弹窗状态有更多信息？非弹窗状态不要显示模型名。管理者不要有 star 图标。两个部分不需要有边框。」

**改动**：
1. **浮窗白底**：`bg-surface-overlay`（浅色模式一团脏灰）→ `bg-surface-elevated`（白）+ 细边 + 阴影，与聊天浮层同一视觉语言。
2. **折叠态去模型名**：模型卡折叠态只显示来源档（「全局默认」/「Agent 自定义」/「会话覆盖」）；具体模型名进浮窗。浮窗 = `deepseek-v4-flash（全局默认）`——**数据链**：agent 详情只给 `effectiveModel.source='global'` 不给名字，具体名 = `modelCatalog.providerCatalog()[llmConfig.primary].defaultModel`，按需读取（与「查看磁盘占用」同一模式）。
3. **去 star**：`roles.managerDisplay` × 7 语言删 `★ ` 前缀（`◆ Worker` 保留——Owner 只点名管理者）。
4. **去边框**：分类卡 `border-border-subtle` 删除，靠底色分层。

**测试**：`AgentIdentityGroups.test.tsx` +2（catalog 解析全局模型 + 括号来源 / 折叠态不含模型名）。全量 2467 passed，tsc 绿。

**真机读数（8057）**：折叠态 `Model & Usage · Global default · Tokens Today 685.8K`；浮窗 `Current Model deepseek-v4-flash（Global default）`。

## 八、第五轮（Owner 12-22 17:30）：浮窗值靠右 + 内容字体区分

**Owner 反馈**：「弹窗里面的值，应该靠右对齐，不同内容，字体应该有区别吧。」

**改动**：`dd` 全部 `text-right`（label 左、值右的对读布局）；内容类型区分排版——**机器标识**（Agent ID / 模型名）= `font-mono text-[10px]`，**人类内容**（人名 / 角色 / 组织 / 日期）= 常规正文。模型浮窗的来源括号跟随值右对齐（`justify-end`）。

**测试**：+1 例（所有 dd `text-right`；ID 行含 font-mono、Name 行不含）。真机 computed 读数：6 行值全 `textAlign=right`，仅 ID 行 `fontFamily` 等宽。

## 九、第六轮（Owner 12-22 17:32）：标题改 Model Usage + 折叠态 = 模型名（全局括号说明）+ token

**Owner 反馈**：「model & usage 改为 model usage。默认不显示模型名，只显示 token 数量，弹窗才显示完整信息。不要显示 global default，而应该显示具体的模型的名字，如果是 global default，在括号中说明即可。」

**改动**：
1. `modelUsageTitle` × 7 语言 → 「Model Usage / 模型用量」。
2. 折叠态 = **具体模型名**（等宽小字）+ 全局来源时括号说明（（全局默认））+ token 数；来源档本身不再单独占一行。catalog 解析从「点开才拉」改为**挂载即按需拉**（折叠态需要名字）。
3. 浮窗仍给完整信息：模型名 + 来源档 + token。

**测试**：折叠态用例改写（catalog mock → 断言折叠态含模型名 + 括号来源 + token）。真机读数：`Model Usage · deepseek-v4-flash（Global default） · Tokens Today 685.8K`。

## 十、第七轮（Owner 12-22 17:44）：global 路由下模型名解析断链修复

**Owner 反馈**（CTO 页截图）：「怎么仍然有问题？」——折叠态与浮窗都显示「Follows global default」，没有具体模型名。

**根因（真机 fiber 实证）**：global 路由下 agent 的 `llmConfig.primary` 是**空串**（`ChatModelMenu` 的「跟随全局」重置路径写 `{modelMode:'default', primary:'', defaultModel:null}`），provider catalog 按 `primary` 解析直接落空 → 回落「Follows global default」。专利撰写专家能显示是因为它有 per-agent 绑定（primary=deepseek）。

**修复**：解析链加第二级——`primary` 为空时读全局路由 `/api/settings/llm`（走既有 `llmSettingsCache`，TTL + in-flight 去重，不新造事实源）：`routingDefaultModel.model` → 缺 model 回落 `defaultProvider` → catalog。

**测试**：+1 例（primary 空 + settings 路由 mock → 折叠态出模型名）。真机读数：CTO 页折叠态 `deepseek-v4-flash（Global default）· Tokens Today 3.9M`。

## 十一、第八/九轮（Owner 12-22 17:45-17:47）：折叠态只留 token

**Owner 反馈**：「只在弹窗里面显示模型名，普通状态别显示」→「普通状态，只显示 token 用量！」

**改动**：折叠态 = 标题 + `Tokens Today <n>`，仅此两行；模型名、来源档（全局默认/自定义/会话覆盖）全部收进浮窗。浮窗不变：模型名 + 括号来源 + token。测试同步改写（折叠态断言无模型名无来源档；浮窗断言全量）。

## 十二、第十轮（Owner 12-22 17:49）：浮窗加提供商 + 字体统一

**Owner 反馈**：「弹窗里面，只有模型名吗，应该还有模型提供商。另外，注意所有的字体效果」

**改动**：
- 浮窗 Current Model = **提供商展示名 + 模型名（等宽）+（来源档）**。提供商名解析：per-agent 绑定 → catalog label；global 路由 → settings payload 的 `providers[provider].displayName`（`rd.model` 分支不拉 catalog 也能显示——第一版真机曾显示裸 id `deepseek`，根因是该分支提前 return 没建 label map）。
- 字体纪律统一：浮窗全部 12px 正文级；label 弱色、值正文色；**只有机器标识（Agent ID / 模型名）用等宽**，提供商 / 人名 / 来源档一律常规字体。真机 computed 读数：`DeepSeek` mono=false、`deepseek-v4-flash` mono=true、fontSize=12px。

## 十三、第十一轮（Owner 12-22 17:50）：provider/model 斜杠 + 折叠态字体

**Owner 反馈**：「折叠态的 token 用量，字体有问题吧？不要叫 current model，改为 provider/model，后面的值也用斜杠连接。提供商就用 raw id」

**改动**：
- 折叠态 token 行字体 `text-[10px] text-fg-tertiary` → `text-xs text-fg-secondary`（与身份卡摘要行同级，真机读数 12px）。
- 浮窗 label `Current Model` → `Provider / Model`（新键 `providerModel`，7 语言全进）；值 = `rawId/modelName` 斜杠连接（等宽，机器标识），删掉 displayName 解析（label map 整套移除）。

## 十四、第十二轮（Owner 12-22 17:55）：浮窗四行 + 值比键明显

**Owner 反馈**：「弹窗分成四行，provider，model，source，tokens today。source 的值就是 global 或者 agent specific。identity 弹窗和 model usage 弹窗，值的字体应该比键的字体更明显」

**改动**：
- 浮窗四行：Provider（raw id，等宽）/ Model（模型名，等宽）/ Source（全局默认 / 智能体专属）/ Tokens Today。删掉 providerModel 合行与括号来源。
- Source 判定：`modelMode='custom'` 或会话覆盖 → 智能体专属；否则全局默认。
- 值字体比键明显：`DD_CLASS` / `DD_MONO_CLASS` 加 `font-medium`（真机读数 dd=500 / dt=400），两个弹窗共用。
- 新 i18n 键 `provider` / `source`（7 语言）。

## 十三、第十三轮（Owner 12-22 17:57）：identity 折叠态去创建时间

**Owner 反馈**：「identity 折叠态，不要显示创建时间」。折叠态摘要 = 角色模板 · 角色类型；创建时间（完整时间戳）仍进浮窗。

## 十四、第十四轮（Owner 12-22 18:00）：Source 行编辑按钮

**Owner 反馈**：「在 model usage 弹窗 source 的值后面，增加一个编辑按钮，点击后，复用模型设置页面里面，设置 agent 模型的能力，可以设置为跟随全局，或者具体下拉搜索」

**改动**：Source 值后加编辑按钮（铅笔图标）→ 进入编辑态：复用 Settings 的 `ModelSelect`（下拉搜索，选项 = 已配置且启用的 provider 的模型目录）+ Reset 按钮（写 `modelMode:'default', primary:'', defaultModel:null`）。选具体模型写 `modelMode:'custom', primary, defaultModel`。保存后 `notifyAgentModelChanged` + 调用方 `reload()` 重拉详情。新 i18n 键 `editSource` / `followGlobal` / `resetBinding`（7 语言）。

## 十五、第十五轮（Owner 12-22 18:05）：模型选择下拉右侧溢出

**Owner 反馈**：「模型选择弹窗有可能右侧溢出屏幕，修复一下」。

**根因**：`ModelSelect` 下拉 `absolute` 无对齐 → 默认左对齐触发器，窄触发器 + 宽下拉（min-w 240）在靠右位置溢出视口。

**改动**：下拉改 `right-0`（右对齐触发器）+ `w-[min(320px,calc(100vw-24px))]`（宽度封顶在视口内）。第一版真机仍溢出：浮窗内触发器被内容撑到 150+px，下拉 320px 右对齐后右缘 1086 > 视口 979。第二版：浮窗内触发器包 `w-[150px]` 限宽 + 下拉去掉 `min-w-[240px]`。真机读数：dropdown right=902 = 触发器 right，无溢出，截图实证。Settings 页同款下拉一并受益。

## 十六、第十六轮（Owner 12-22 18:15 / 18:40）：记忆健康卡重设计 + 文案瘦身

**Owner 反馈**：①「ui 效果很丑很糟糕」；②「文字提示太多了吗，看起来乱七八糟的」。

**重设计（18:15，commit:d6ece81fe）**：标签/数字/百分比三行平铺 → 一行紧凑统计（标签 + 千分位数字 + 细条 + 百分比）；告警与整理动作收进一条状态行（色点 ≥90% 红 / ≥70% 琥珀 / 否则灰；整理按钮只在吃紧时出现）；明细仍收在 Details。

**文案瘦身（18:40，commit:0bd31532c）**：7 语言同步——`injectionLine` →「Prompt budget / 注入预算」；`injectionOmittedHint` →「{{count}} sections not inlined (still searchable) / {{count}} 段未内联（仍可检索）」；`detailsToggle` →「Details / 明细」；`organizePrefillHint` 整键删除（按钮自说明，零残余）。

## 十七、第十七轮（Owner 12-22 18:55）：工作记录去噪 + 累计用量入浮窗

**Owner 反馈**：①「工作记录这里很乱，优化一下」；②「settings tab 中的这些数字，移到之前的 model usage 弹窗中」。

**注意力行去噪**：删 `since {{time}}` 尾巴（7 语言 `mind.since` 键零残余）；Cancel 从红底胶囊改安静文本钮（`text-fg-tertiary hover:text-red-500`）——行内只剩「状态徽章 + 焦点标题 + 一个可点动作」。

**累计用量入浮窗**：Settings 的 Cumulative StatBox 三数字（Total Tokens / Requests / Tool Calls）移入 model usage 浮窗，Tokens Today 下加分隔线成「累计」组；Settings 只留磁盘占用与清理动作。`lifetimeCaption` / `sections.usage.*` 键 7 语言零残余删除。真机截图实证：浮窗 7 行、Settings 无累计块。

## 十八、第十八轮（Owner 12-22 19:00）：Provider 行破折号

**Owner 反馈**：「本地模型没有 provider 吗，不合理。」

**根因**：provider 与 model 解析塞在同一个 effect，以「model 已解析」提前 return——per-agent 绑定的 agent（`effectiveModel.model` 一开始就有值）永远走不进解析链，Provider 行只剩破折号。

**修复**：provider 解析拆成独立 effect（primary 非空 → 直接用；否则全局路由 defaultProvider）。回归测试：custom 绑定 + 详情带模型名 → Provider 行含 primary。真机读数：`qwen4-local`。全量 2471 绿。

## 十九、已知边界

- 等待条与下方 MindTab 的「AGENT STANDBY」状态行仍有语义重叠（前者 = 等待记录，后者 = 注意力循环状态）。两者同源不同层，本轮未合并；若 Owner 认为仍冗余，下一步把 MindTab 状态行收进等待条或反之。
- 状态筛选改 `<select>` 后，芯片的色点语义（红 = 退信等）只在 option 文本里丢失——下拉展开不可见色点。计数保留。