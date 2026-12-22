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

## 五、已知边界

- 等待条与下方 MindTab 的「AGENT STANDBY」状态行仍有语义重叠（前者 = 等待记录，后者 = 注意力循环状态）。两者同源不同层，本轮未合并；若 Owner 认为仍冗余，下一步把 MindTab 状态行收进等待条或反之。
- 状态筛选改 `<select>` 后，芯片的色点语义（红 = 退信等）只在 option 文本里丢失——下拉展开不可见色点。计数保留。