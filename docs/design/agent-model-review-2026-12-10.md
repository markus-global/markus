# Markus Agent 平台重构：评审稿与决策建议

> **2026-12-10** · 面向人类专家评审 · 用途：判断下一步重大方向
> **证据基准**：`~/.markus/data.db`（近 7 天窗口，只读）+ 仓库 `commit:675a0c22`（main）
> 文中每个 `file:line` 都是实读过的代码位置；没有锚点的陈述，强度只到"摘要级"（见附录 B.3）。

---

# §0 一页纸（5 分钟判断用）

## 0.1 这台机器现在花多少钱

| 指标（7 天） | 读数 |
|---|---|
| LLM 调用次数 | 8 654 |
| 平均每次 `promptTokens` | **175 051** |
| 平均每次 `outputTokens` | 803 |
| **prompt : output** | **218 : 1** |
| Σ promptTokens | **15.15 亿**（其中 91% 是缓存读） |
| 平均缓存命中率 | 0.843 |

**一句话**：钱花在"每回合重读一遍对话"，不在"写答案"。

## 0.2 三个数字互相打架，所以没人能判断改造有没有用

| 问 | 答 |
|---|---|
| 7 天跑了多少回合？ | `agent_decisions.pick` **752** · `mailbox_items` **947** · `agent_activities` **1029** —— 三个表三个答案 |
| 花了多少 token？ | `agent_activities.total_tokens` **1029 行全 0**（只有 `agent_activity_logs.metadata` 有逐次明细，无人汇总） |
| 历史累计 pick？ | **212 735** 行，而 `mailbox_items` 全量只有 **4 032** —— 53 倍对不上 |

## 0.3 根因一句话

> **添加容易，验收缺席。**
> 写了不接（`TrustService`）、写了不调（`elideStaleToolResults`）、传了不读（`deliverableContext`）、
> 变了却进了缓存前缀（`Activated Skills`）、文档写着一个不存在的触发者（heartbeat 调度器）。
> 五处形态不同，病同一个：**没有一处验收"它到底有没有被谁消费"。**

## 0.4 我建议的方向（三句话）

1. **先装仪表**（0.5 天）：把 token 汇总、回合数、活动分类修好——否则后面每一刀都无法证明有效。
2. **再砍成本**（1.5 天）：接上已写好的 `elideStaleToolResults`，把 5 段"每回合会变"的内容搬出缓存前缀。
3. **再谈机制**（5 天）：把"一个动作必须有一个具名负责人"落成五条决定（§4），然后才动信号通路与 A2A。

**不建议先做 A2A 重构**：它服务的那条链（agent 私下问同伴）可被“卡 + 结论”完全替代（不可替代性为零）；而 prompt 体积是**每一个**回合都要付的成本。

> 方法说明：本稿**不用“今天占多少回合”来决定机制去留**。分布是被审机制自己产生的，拿它排序是循环论证（本稿两次踩坑：facts 与 A2A，均已改正）。判据只有三问：服务哪条链 / 去掉这条链断不断 / 今天是否在履行。

## 0.5 需要评审拍板的三个方向性问题

| # | 问题 | 我的建议 |
|---|---|---|
| Q1 | 这台机器要不要**允许 agent 自主批准**（按信任层级）？ | 要。今天 `TrustService` 四档设计完整、运行时一行没接；`ApprovalTier` 里的 `manager` 档从未被产出也从未被消费 |
| Q2 | agent 之间要不要保留**对话媒介**？ | 不要。agent 间只有"卡"（有 owner 的工作）与"结论"（带证据的已知）。问一个 peer，是"有个结论从没被写下来"的症状 |
| Q3 | 成本的矛头该指向**回合数**还是**单回合体积**？ | 后者。实测 prompt:output = 218:1，单回合 17.5 万 token 是主项；回合数只值 10% 量级 |

---

# §1 现状：它实际怎么跑

## 1.1 一次回合的成本结构

```plantuml
@startuml
title 图1 一次回合：从信号到存储
skinparam shadowing false

actor "人 / 外部系统" as SRC
participant "入口\napi-server · IM 适配器" as IN
participant "mailbox\n每 agent 一个优先级队列" as MB
participant "AttentionController\n优先级 + 租约 + 抢占" as AT
participant "ContextEngine\n拼 system 前缀 + 常驻块 + 收件箱 + 历史" as CE
participant "LLM 工具循环" as LLM
database "stores\nchannel_messages · tasks · facts\nsessions · knowledge.md · NOTEBOOK.md" as DB

SRC -> IN : 说话 / 点按钮 / webhook
IN -> MB : enqueue(source_type, 载荷)\n入队即写 work_unit_ref（唯一写者）
MB -> AT : mailbox:new-item（200ms 合并窗口）
AT -> AT : 出队 → 锁实体 → 记一条 pick
AT -> CE : processFocusedItem(item)
CE -> LLM : 第一次调用
loop 每一次工具调用
  LLM -> CE : 需要重发
  CE -> LLM : 整个历史 + 全部工具定义重发一遍
  note right : 成本在这里二次增长\n实测 avg prompt 175,051 token / 次
end
LLM -> DB : 工具写库
LLM --> AT : 文本回复 / end_turn
AT -> MB : completed · requeue · bounced
@enduml
```

**锚点**：`agent-delivery.ts:196`（唯一入队点）· `attention.ts:598/716/933`（出队/pick）·
`context-engine.ts:461`（提示词单点）· `mailbox.ts:1092`（enqueue）· `mailbox.ts:1877`（轮内 delta）。

> 一个"回合"不是一次调用，是一个工具循环；**每次调用都把整段会话重发**。所以成本 = Σ(会话长度 × 调用次数)，**是二次的**。这解释了为什么 803 token 的回答要配 17.5 万 token 的重读。

## 1.2 提示词拼装：45 段、2 个缓存断点

```plantuml
@startuml
title 图27 一次请求的物理结构
skinparam shadowing false

rectangle "segments[0] = stable（13 段 L0 平台规则）\n人改才变" as S1
rectangle "★ cache_control 断点 ①（CE:1632）" as B1
rectangle "segments[1] = semiStable（11 段）\nROLE · Policies · Identity · OrgContext · TeamDir · Workspace\nOwner · TrustLevel · Environment · L3场景 · ActivatedSkills" as S2
rectangle "★ cache_control 断点 ②（CE:1633）" as B2
rectangle "system 残留：slots + summary\n落在断点②之后 ⇒ 不享 cache_control（CE:2851）" as S3
rectangle "session 历史（append-only，无条数上限）\n消息级断点 ①' turnStart-1（CE:2659）\n②' 最后一条，仅当 last>turnStart（CE:2679）" as H
rectangle "状态 checkpoint（只写本轮变化的段）" as CP
rectangle "[SYSTEM][Live context] 尾消息（role=user）\n21 个 volatile 段 · 不进缓存" as V
rectangle "tools：独立字段下发（prepareMessages 的 toolDefinitions 形参从未被读取）" as T

S1 --> B1
B1 --> S2
S2 --> B2
B2 --> S3
S3 --> H
H --> CP
CP --> V
T ..> V : 与 messages 平行
@enduml
```

**关键读数**：45 段里，**21 段在 volatile 尾**（不进缓存），但其中**只有约 8 段真的每回合变**。

```plantuml
@startuml
title 图28 变化频率 × 是否进缓存前缀：哪几段放错了格子
skinparam shadowing false

package "进缓存前缀（改一次作废整段）" {
  [正确：L0 平台规则、ROLE、Policies、Identity、Workspace、TeamDir]
  [错误：Activated Skills（每回合可变，CE:1372）]
  [错误：Your Trust Level（死字段，CE:992）]
  [错误：L3 场景清单（chat/a2a 交替即改，CE:1050）]
  [错误：About the Owner / Org Context（人可改，CE:971/883）]
  [错误：Environment（探针每回合重建，CE:1006）]
}
package "不进缓存（每调重发）" {
  [正确：Notebook、Attention State、Task Board、Team Status、FACTS、Knowledge]
  [错误：21 段里只有约 8 段真该每回合变]
  [错误：时间行无 ## 标题，被粘进上一段 body（CE:1508/3024）⇒ 5 分钟抖动连带整段重发]
}
@enduml
```

**结论**：一次 `discover_tools`、一次场景切换、一次信任分变动、一次改 USER.md、一次磁盘容量抖动 —— **任何一次都作废整段 semiStable 前缀**。这不是"消息多"，是**缓存边界与变化频率不匹配**。（45 段逐段清单见附录 C.1。）

## 1.3 信号入口：人、外部、agent

| 入口 | 投递范围 | 自动回写 | 证据 |
|---|---|---|---|
| Web 主聊天（1 对 1） | 1 个 agent | 是 | `api-server.ts:5198` |
| 群聊，有 `@` | **全体成员**（`@` 只改前缀） | **每个成员各一条** | `api-server.ts:5172-5218` |
| 群聊，无 `@` | **全体成员** | **每个成员各一条** | 同上 |
| 人 ↔ agent 私聊 `dm:` | 1 个 | 是 | `api-server.ts:1543` |
| agent → 群（无 `@`） | 全体 peer | 否 | `:1631` |
| agent → agent `dm:a2a:` | 1 个 | 是 | `:1543`，键见 `a2a.ts:80` |
| 外部 IM | 绑定的 1 个 agent | 按原生 thread | `start.ts:2800`（不进队列、不落频道表） |

**要点**：`@` 只改变气泡前缀（`[MENTIONED]`），**不缩小投递范围**；群聊里一条人类消息 = N 个回合 + N 条自动回复。

## 1.4 工作与治理：两层状态机

**任务（卡）**：`pending → in_progress → review → completed`，`blocked / failed / cancelled / rejected / archived` 为旁支。
**关键**：`in_progress → review` 自动；`review → completed` **必须另一个 agent**（reviewer ≠ worker）——这是"不许自评"，是对的。
**需求**：`pending → in_progress → completed`，**完成由 creator 自己判定**——这是结构性自评。
锚点：`state-machines.md` §2/§8 · `task-service.ts:updateTaskStatus`（唯一入口）· `requirement-service.ts:937`。

## 1.5 记忆与结论：6 个介质、5 个提示词块

| 介质 | 真写者 | 进提示词 | 要害 |
|---|---|---|---|
| `knowledge.md` curated | `addLongTermMemory` | `## Your Knowledge` | **两条入口**：工具链 + admin REST（绕校验） |
| 观察池 `observations.json` | `addEntry` | ✗（只检索） | 工具仍报"写入 knowledge.md" |
| `knowledge.md ## _observations` | **无**（写者已被移除） | ✗ | 一段谎言 |
| observation 归档介质（第二个 json，**T 线已删，随 #544 上线**） | **无**（零写入点；写/读/文案在 T 线全退；`origin/main` 仍留字段 + 只读） | ✗ | 审计时是「已归档」谎言、实际硬删除；现工具如实报 nothing is archived |
| `NOTEBOOK.md` | `writeNotebookEntry` | `## Notebook` | 被淘汰后**不可检索** |
| `facts` 表 | `fact_assert` 等 3 个工具 | `[FACTS:]`（仅 task 回合） | 191 行里 82 行是梦的产物 |

**锚点**：`store.ts:2710`（剥离 `_observations`）· `tools/memory.ts:86`（对外文案）· `agent-manager.ts:3952`（facts 注入条件）· `store.ts`（观察无第二介质，`search()` 唯一检索口）。

## 1.6 审批与信任层级：设计四档，运行时零消费

| 概念 | 定义 | 谁读 | 判定 |
|---|---|---|---|
| `AgentAutonomy = observe/act` | `shared/types/agent.ts:10` | `agent.ts:10941`（仅巡查准入） | **活的，但与审批无关**；且 4 个创建点均不传值 ⇒ 恒 `'act'` |
| `trustLevel = probation/standard/trusted/senior` | `trust-service.ts:86-107`（降档逻辑已写好） | **零运行时读者**，只有测试 | **死配置**：内存 Map、无表、无写入 |
| `ApprovalTier = auto/manager/human` | `governance.ts:24` | 只产出 `auto`/`human` | **`manager` 档从未被产出、也从未被消费** |
| `project.governancePolicy.defaultTier` | `project.ts:15` | 只拼 prompt 文本 | 运行时零读取，与 `TaskService` 私有 policy 双源 |

**最刺眼的一行**：`cli/commands/start.ts:1209` `const _trustService = new TrustService();` —— **下划线开头，写的时候就没人打算用**。

**agent 批不了的真正原因不是权限检查**：REST 只认人类 JWT cookie（`api-server.ts:2887`），`approveTask`/`approveRequirement` 在 `core|gui|a2a|comms` **0 命中**。需求侧更微妙——服务层**根本不查 actor**（`requirement-service.ts:713`），只差工具枚举一个常量（`task-tools.ts:262`）。

**两张文档互相矛盾**：`state-machines.md:28`「agent 建卡需人类批准」vs `architecture.md:182-189`「standard = 例行任务自动批准」。后者对应的唯一实现从未接线 ⇒ **这是实现缺口，不是设计取舍**。

## 1.7 可观测性：三个表三个答案

见 §0.2。补充证据：`agent_activities.type` 里 `internal` 占 **47.2%**，其最大 label 是 `Human Chat|404`（404 条），而 `chat` 只有 253 —— **同一件事被记成两种类型**。

---

# §2 诊断：六个根因

每条都带读数与锚点；能"换个记号再犯一次"的，不算根因，故只留六条。

## R1 · 一个动作没有具名负责人 → 退化成广播或自评

| 症状 | 证据 |
|---|---|
| 一条人类群消息 = 全员各一回合 + 各自动回一条 | `api-server.ts:5172-5218`（`collectReply: true`） |
| `@` 只改前缀、不缩小范围 | `agent-delivery.ts:212/269` |
| 需求完成由 creator 自己判定 | `requirement-service.ts:937`；卡层却要求 reviewer ≠ worker（`state-machines.md:96`） |

同一判据：**没有负责人的动作，必然要么让所有人看一眼，要么让当事人自己说完成。**

## R2 · 缓存分段与变化频率错配（图 28）

5 段"每回合会变"的内容坐在 `cache_control` 前缀里（Activated Skills / L3 场景 / Trust Level / USER.md+CONTEXT.md / Environment）。
一次 `discover_tools`、一次场景切换、一次分数变动、一次改文档、一次磁盘抖动 —— **任一发生即作废整段 semiStable**。

## R3 · 闭环验收缺席（五个同构实例）

| 实例 | 形态 |
|---|---|
| `TrustService`（`trust-service.ts:10-116`） | 写了不接：唯一实例化是 `_trustService`，调用点只在测试 |
| `elideStaleToolResults`（`tool-result-elision.ts:52`） | 写了不调：`context-engine.ts:53` 只有 import，全仓零调用点 |
| `deliverableContext`（`context-engine.ts:491`） | 传了不读：调用方传参，CE 从不读取 |
| `Activated Skills`（`context-engine.ts:1372`） | 变了却进缓存前缀 |
| heartbeat 调度器（文档 `a2a-communication.md:261`） | 文档写着一个不存在的触发者 |

## R4 · 文档与实现分叉

6 处仍在描述已不存在的机制（`a2a-communication.md:261`、`mailbox-system.md:1583`、`concurrent-processing.md:467`、`c8-residual-mechanisms:378`、两篇"Last updated: 2026-07"其实改于 11/12 月）。危害：**文档比没有更坏**——下一个 agent 会照着它实现。

## R5 · 字段与载体的死重

`tool-profiles.ts` 生产链路 0 调用（`profile` 配置是静默空操作）· `agents.concurrent` 列不存在却被 `restoreAgent:2684` 读 · `agents.channels` / `active_task_ids` 只读不写 · `compute_config` 只写不读 · `team.humanMemberIds` 只在内存（重启丢失）· `packages/gui` 1,289 行零 import · `packages/a2a` 623/923 行零引用 · `packages/external` 无 package.json。

## R6 · 会话无界 → 成本二次增长

历史 append-only，唯一控制是 2000 条触发滚动截断保 1000（`store.ts:1918`）；40–1000 条区间**无任何约束**。叠加"每次调用重发整段历史" ⇒ 成本是会话长度的二次函数。

## R7 · 结论没有入口，也没有出口（facts 被饿死，而非多余）

有人拿 facts 表的内容比例（43% 是梦产物、真共享结论只有 4 行）判定“facts 机制不合理”。**这个推断是错的**：内容比例是机制被饿死的产物，不是它不合理的证据（与“用用量份额给机制排序”是同一个循环论证）。

| 端 | 堵在哪 | 锚点 |
|---|---|---|
| 写入 | 只有模型手写 3 个工具，**无准入规则**；只在 task 回合有资格写 | `tools/fact-tools.ts:103-249` · `predicates.ts:80-213` |
| 读取 | **精确匹配**（“no fuzzy/semantic”）+ **无目录** + 只在有 taskId 的回合注入 | `fact-service.ts:159` · `agent-manager.ts:3952` |

⇒ 245 个 agent、191 行事实、真共享结论 **4 行** —— 这不是“不需要”，是**进不去也找不到**。
⇒ 结论：facts 应该升级成**唯一的结论表**，而不是降级成审计列（见 D1 与 §5.5–§5.6）。

---

# §3 七个机制体检表（决策视角）

| 机制 | 为什么要有 | 唯一入口（代码真相） | 今天的问题 | 建议 |
|---|---|---|---|---|
| **决策循环** attention | 决定先做哪个、允许人打断 | 串行 `runLoop`(`attention.ts:604`) / 并发 `concurrentWorkerLoop`(`:794`) | 两条路径**能力不同**：分拣与抢占只在串行，实体锁只在并发 ⇒ 行为取决于 `workerCount` | 改：能力表固定，不随配置变 |
| **dream** 记忆整理 | 把散落观察压成可复用结论 | **只有 `rest`（agent 自愿睡觉）** `agent.ts:9156` | 外部驱动的 agent **永不入睡 ⇒ 永不整理**；失败被吞且仍 `recordDream`；整理=硬删除 | 改：移进回合收尾钩子 |
| **heartbeat** 巡检 | 没人找它时也看店 | **org-manager 30s conservator** → `agent-manager.ts:3621` | `AgentClock` 无心跳源；手动 API 打的是不存在的对象；7 类巡检 5 类无替代 | 改：周期型交给进程外调度者投消息 |
| **facts** | **它本来就是 Conclusion**：带证据 + 日期、任何人可核验的结论 | 3 个工具（模型手写）· **只在 task 回合注入** | **两端被堵死**：写入端无准入（43% 是梦产物），读取端精确匹配 + 无目录 + 564/947 回合看不到 ⇒ 191 行里真·共享结论只有 **4 行** | **升级**（不是降级）：保留表，加准入、加 scope、加派生索引、每回合注入目录；只删“模型手写审计行”那条路径 |
| **knowledge** | 是结论表的**派生视图**，不是存储 | 无独立写者（视图） | `## _observations` 写者已死；md 被当存储用；admin REST 是第二条写入口 | **删**：降为 `agent.procedure.*` + `agent.conclusion.*` 的导出 |
| **memory** 观察池 | 结论表的 `state='draft'` | `memory_save` → draft | 关键词检索（embedding 默认关）；归档文件零写入却报"已归档" | **删**：成为 draft 态，不再单存一个 json |
| **notebook** | 结论表的 `agent.focus.*` 族 | `writeNotebookEntry` → 同一写者 | `system` 档唯一写者是一次性迁移；淘汰后不可检索 | **删**：成为 focus 族 + 派生视图 NOTEBOOK.md |

> 判据（三问，读数只回答第三问）：**它服务哪条链 / 去掉这条链断不断 / 它今天是否在履行**。
> 用量份额不能决定机制去留——分布是被审机制自己产生的。

---

# §4 决定：五条（判据相同）

> **一个动作必须有一个具名的负责人。没有负责人的动作，不允许存在于系统里。**

## D1 · facts 就是 Conclusion：升级它，不降级它

一条共享结论要三个属性：(a) 所有者，(b) 可核验证据，(c) **不需要知道 key 就能被发现**。

| 候选 | (a) | (b) | (c) |
|---|---|---|---|
| per-agent `knowledge.md` | ✓ | 散文 | ✗ 发现要读全文；"团队一份"就变成谁都能写 |
| `facts` 表（现状） | ✓ | ✓ | ✗ 精确匹配，不知道 key 读不到 |
| **行 + 派生索引** | ✓（断言者=唯一写者） | ✓（`source_refs` 必填） | ✓ 索引由行生成，每回合 ≤20 行 |

**先把诊断说准**：我用“内容比例”（43% 是梦产物、真结论只有 4 行）去判 facts 不合法的——这个推断错了。**内容比例是机制被饿死的产物，不是它不合理的证据**（与“用今天的用量份额给机制排序”是同一个循环论证）。

**饿死的两端**：
- **写入端**：只有模型手写的 3 个工具，**无准入规则**（所以梦的整理建议能塞进 82 行），且只在 task 回合有资格写。
- **读取端**：精确匹配（`fact-service.ts:159` “no fuzzy/semantic”）+ 无目录 + 只在有 taskId 的回合注入（`agent-manager.ts:3952`）⇒ 不知道 key 就读不到，7 天成 564 个回合一个 fact 也看不到。

⇒ **191 行里只有 4 行是真共享结论，这不是“不需要”，是“进不去也找不到”。**

**决定**：把 `facts` 升级成**唯一的结论表**，knowledge / notebook / observations 全部降为它的派生视图（完整模型见 §5.6）。四处改：
1. **准入**：谓词闭集 + `source_refs` 必填 + 按谓词族定义谁可写。梦的整理建议**搬回 dream 流水**，不占结论表。
2. **作用域**：加 `scope_kind/scope_id`（`agent|team|org`），把“团队结论”落成一行数据，而不是另建介质。
3. **出口**：**派生索引**（读路径生成、零写者）每回合注入 ≤20 行；`fact_query` 保留为精确查询。于是“不需要知道 key 也能发现”成立。

仍不变的部分：审计类结论（`task.completion_evidence` / `rejection_reason`）由评审闸自己落行，不由模型记得 assert——但**它们仍是同一张表里的 `card.*` 族**，不是另一套机制。

**唯一真正要弃的**：`facts` 加 `scope_kind/scope_id`（`agent|team|org`）两列；**索引是派生物**（读路径生成、零写者）；`knowledge.md` 退回"本 agent 的领域知识"。

## D2 · 需求的"完成"：必须有受理人，且受理人 ≠ 执行者

"完成"不是状态，是**验收者对判据的裁决**。卡层已承认（reviewer ≠ worker），需求层没有。
**决定**：① `completion_criteria` 创建时必填；② 需求有 `acceptor`（人/agent ≠ `createdBy`），缺失默认组织 manager；③ creator 只能 `propose_completion`。

## D3 · 外部人：它是访客，不是成员

IM 进来的人一直按访客运行（`start.ts:2800` 直聊单点、不进队列、不落表），只是**没人给这件事命名**。
**决定**：Channel 明确 `member`（可被 @、可扇出）与 `guest`（只单点、不可 @ 团队成员）；外部人永远 guest，变 member 只能走显式邀请。

## D4 · owner 义务：每条消息 ≤1 个，不按团队数乘

兜底负责人（无 `@` 时的 owner）的预算天然是**每条消息**。按团队计，agent 在 5 个团队就有 5 份兜底 ⇒ 退化成广播。
**决定**：`resolveChannelOwner(channelKey)` 返回**单个** agentId；多团队由 manager 转派。

## D5 · 信任层级：`manager` 档 = 由这张卡的 reviewer 批

`ApprovalTier` 的 `manager` 档一直没人产出、没人消费。但由"不许自评"推：它就是"由 reviewer（agent）批"。
**决定**：`initialStatus` 判据扩为 `auto | manager`；`manager ⇒ 直接 in_progress`，`approveTask` 唯一写者变成该卡 `reviewerId`。**下放审批不需要新增任何入口。**

**共同点：五条都不需要新表、新工具、新存储、新调度器。**

---

# §5 目标模型（同样的场景重画一遍）

## 5.1 七个概念

```plantuml
@startuml
title 图26 目标模型：七个概念
skinparam shadowing false

package "运行" {
  [① Agent\n身份 + 工具 + 时钟] as A
  [⑥ Interrupt\n三种来源] as I
}
package "工作" {
  [② Card\n一个 owner + 一个状态 + 一轮评审] as C
  [⑦ Mandate\n信任层级 → 能批到哪一档] as M
}
package "共享" {
  [③ Channel\n人类对话（成员 / 访客）] as CH
  [④ Conclusion\n带证据与日期的结论] as K
  [⑤ EventLog\n发生过什么] as E
}

I --> A
I --> C
C --> M : 由谁批，取决于 Mandate
M --> A : 层级反过来约束"能否自主发起"
A --> CH
A --> K
A --> E
@enduml
```

| 概念 | 服务哪条链 | 去掉会断吗 | 今天的执行者 |
|---|---|---|---|
| Agent | 一切 | 会 | 有 |
| Card | 工作本身 + 不许自评 | 会 | 有 |
| Channel | 人的意图进得来 | 会 | 有，但入口做错了（§1.3） |
| Conclusion | 别人不用重做同一件事 | 会（退化成互相问） | 名存实亡 |
| EventLog | 事后可查、可复盘 | 会 | 有，但三个表三个答案 |
| Interrupt | 该动的时候动 | 会 | 有 16 种，应收敛到 3 种 |
| **Mandate** | **人不在时谁有权推进** | 会（所有闸都只能等人） | **完全没有**：TrustService 零消费、`manager` 档是装饰 |

## 5.2 一条信号该不该唤醒人：唯一分叉

```plantuml
@startuml
title 图11 一条信号到达：它欠谁一个动作
skinparam shadowing false

start
:一条信号到达;
:先问一句：谁对这件事负责？;
if (人类点了你的名？) then (是)
  :义务 A：被点名的人;
  :跑一个回合，是否回复由你自己决定;
  stop
elseif (人类没点名，但你是这个频道的负责人？) then (是)
  :义务 B：频道负责人;
  :团队群默认 manager，自建群用 role=owner 的 agent;
  :跑一个回合;
  stop
elseif (一张卡指派给你，或被 reviewer 打回给你？) then (是)
  :义务 C：卡的 assignee 或返工方;
  :跑一个回合;
  stop
elseif (你自己登记的等待命中了？) then (是)
  :义务 D：你等的条件被满足或到期;
  :跑一个回合;
  stop
elseif (别的 agent 想让你知道一件事？) then (是)
  :没有 agent 对 agent 的通道;
  :它只有两条合法出路：写成 Conclusion，或开一张卡;
  stop
else (其余：别人在频道说话、报表、webhook、天气)
  :事实 Ambient：记水位线，不唤醒;
  stop
endif
@enduml
```

**这一张图就是全部规则**：义务只有四种来源（人类点名 / 频道 owner / 卡 / 自己登记的等待），其余一律是"看得见、不欠回合"。

## 5.3 人类意图的入口应该是什么样

```plantuml
@startuml
title 图12 人说话之后应该发生什么
skinparam shadowing false

actor "人" as H
participant "Channel\n(消息 + 话题)" as CH
participant "义务判定\n(图 11 唯一分叉)" as OB
collections "被点名者" as M
collections "频道 owner" as O
participant "其他成员" as R
database "水位线\n每人每条频道 last_seen" as WM

== 有 @ ==
H -> CH : 发一条（可开话题）
CH -> OB : 解析 @
OB -> M : 每个被点名者 = 1 个义务
OB --> R : 其他成员只记未读，不唤醒
M --> CH : 跑完回合，自己决定要不要回\n回了就是一条 postReply，不自动

== 无 @ ==
H -> CH : 发一条
CH -> OB : 谁负责这个频道？
alt 团队群
  OB -> O : 团队 manager（已有字段）
else 自建群
  OB -> O : role=owner 的 agent（页面可改）
else 无 owner
  OB --> R : 只记未读；UI 显示"本群无负责人"
end

== agent 之间 ==
M --> CH : 不通过频道"聊天"\n要协作 → 开卡；要留知识 → 写 Conclusion

== agent 下次跑起来 ==
WM --> R : "自你上次看：3 条新消息、2 张卡变了"
note right : 零新存储：水位线落在既有表上
@enduml
```

**与现状的差**：不再"全员唤醒 + 全员自动回写"；`@` 第一次真正缩小投递范围；agent 之间没有对话媒介；"错过了什么"用水位线在回合开始时算。

## 5.4 卡与评审闸：证据由闸写，不由模型记得写

```plantuml
@startuml
title 图13 工作怎么流转、证据谁写
skinparam shadowing false

state "pending\n等人批" as P
state "in_progress\n一个义务 = 一个回合" as I
state "blocked\n等依赖或等人" as B
state "review\n等另一个 agent" as R
state "completed" as C
state "rejected / cancelled" as X

[*] --> P
P --> I : 人批准（或 Mandate 允许时由 reviewer 批）
P --> B : 有未解依赖
P --> X : 人拒绝
I --> R : 执行结束（不许自评）
I --> B : 被依赖卡住
I --> X : 人取消
B --> I : 依赖满足 / 人恢复
R --> C : reviewer 通过
R --> I : reviewer 打回（新轮次）
R --> X : 人取消

note right of R
  证据由闸自己落行，不是由模型记得写：
  worker 提交评审时带 commit:sha，
  reviewer 裁决带 verified_by ≠ asserted_by。
  证据行只给人／审计页看，不进任何提示词。
end note
@enduml
```

**与现状的差**：三个"只通知不过回合"的产物（`task_status_update`）不再进队列当噪音；证据从"模型必须记得 `fact_assert`"变成"闸自己写"。
**这条链本身是对的**：人批准、不许自评、打回开新轮——今天唯一的毛病是 `acceptor` 在需求层缺失（D2）。

## 5.5 记忆只有一张表（模型见 §5.6）

```plantuml
@startuml
title 图14 一张结论表 + 三个派生视图
skinparam shadowing false

database "claims（沿用 facts 表）\nsubject · predicate · value\nscope · visibility · state · ttl\nevidence_refs · verified_by · superseded_by" as DB

rectangle "agent.focus.*\n96h · private · 无证据要求" as F
rectangle "agent.procedure.*\n无 TTL · private · 证据建议" as P
rectangle "agent.conclusion.* / team.* / org.*\n无 TTL · 证据必填；团队级需第二核验" as C
rectangle "task.* / requirement.*\n证据必填 · 第二核验 · 不进提示词" as A

rectangle "视图① knowledge.md\n= procedure + conclusion 投影" as V1
rectangle "视图② NOTEBOOK.md\n= 未过期 focus 投影" as V2
rectangle "视图③ [CLAIMS:] 目录\n= 按 subject + recency 前 N 行" as V3

DB --> F
DB --> P
DB --> C
DB --> A
P --> V1
C --> V1
F --> V2
C --> V3
F --> V3
A ..> V3 : 审计页，不进提示词
note bottom of DB : 文件是导出物，不可直接编辑（编辑 = 第二写者）
@enduml
```

**判据**：一个介质只回答一个问题，且只有一个写者。现状是 **6 个介质 / 5 个常驻提示词块**（"最近发生了什么"渲染 3 遍、notebook 出现 2 遍）；统一后是 **1 张表 + 3 个派生视图 + 2 个常驻块 + 1 个目录**。

## 5.6 统一方案：一张结论表 + 一组策略 + 三个派生视图

Owner 追问（14:40）：knowledge 还要吗？facts 设了可见范围是不是就能替代 knowledge，甚至 notebook？并且要用**简单统一的方案**支撑**丰富复杂**的场景。

**三条都成立。** 差异不在存储，而在**谓词族上的一条策略**：把策略沉到数据里，三个介质就合成一个。（本稿曾把「核验」当成存储边界，那个划法已作废，不在正文保留。）

### 5.6.1 一张表（沿用 `facts`）

| 列 | 作用 |
|---|---|
| `subject_kind / subject_id` | 结论说的是谁（task / requirement / agent / team / org / deliverable） |
| `predicate` | 闭集，按**族**分层：`agent.focus.*` `agent.procedure.*` `agent.conclusion.*` `team.*` `org.*` `task.*` `requirement.*` |
| `value` | JSON；允许 string ⇒ prose 段就是一条长字符串 |
| `scope_kind / scope_id` | 谁拥有它（agent / team / org） |
| `visibility` | `private` / `team` / `org` —— **这就是“可见范围”** |
| `state` | `draft` / `active` / `superseded` / `expired` |
| `evidence_refs` | 按族是否必填 |
| `verified_by` | 按族是否要求 ≠ `asserted_by` |
| `ttl_ms` | 按族默认（notebook 96h、结论 null） |
| `asserted_by` / `created_at` / `superseded_by` | 溯源与取代链 |

### 5.6.2 一组策略（数据，不是 if-else）

| 族 | 原属 | 谁可写 | 证据 | 第二核验 | TTL | visibility | 注入 |
|---|---|---|---|---|---|---|---|
| `agent.focus.*` | notebook | 本 agent | 否 | 否 | 96h | private | 每回合 ≤16 条 |
| `agent.procedure.*` | knowledge 程序段 | 本 agent | 建议 | 否 | 无 | private | 相关性 + 有界 |
| `agent.conclusion.*` | knowledge 结论段 | 本 agent | 必填 | 否 | 无 | private | 目录 |
| `team.*` / `org.*` | 团队教训 / 关键词映射 | 成员 | 必填 | **是** | 无 | team/org | 目录 ≤20 行 |
| `task.*` | 卡证据 | 评审闸自动 | 必填 | **是** | 无 | team | 不进提示词（审计页） |
| `requirement.*` | 验收结论 | 卡主 + acceptor | 必填 | **是** | 无 | team | 目录 |

### 5.6.3 三个派生视图（零写者）

`knowledge.md` = `agent.procedure.*` + `agent.conclusion.*` 的投影 · `NOTEBOOK.md` = 未过期 `agent.focus.*` 的投影 · `[CLAIMS:]` 目录 = 按 subject + recency 排的前 N 行。
**文件从“存储”降为“导出物”**：可 diff、可审阅，但**不可直接编辑**（编辑 = 第二写者）。

### 5.6.4 五个动词（写者仍然唯一）

`memory_save`（→ draft）· `memory_update`（→ active / delete）· `notebook_upsert`（→ `agent.focus.*`）· `fact_assert` / `fact_verify`（→ 团队级族，人或评审闸）· `fact_query`（精确深挖）。
动词留下，是因为**人的手感**要保住；但它们全部走同一个存储写者。

### 5.6.5 这就是“简单统一”支撑“丰富复杂”

| | 现在 | 统一后 |
|---|---|---|
| 存储 | 6 个介质 + 4 个 json 文件 | **1 张表** |
| 写者 | 每条介质 1–2 个 + 2 条 admin REST | **1 个写者**（策略表准入） |
| 注入 | 5 个常驻块 + 3 处重复渲染 | **2 个视图 + 1 个目录** |
| 复杂度在哪 | **机制**（多套读写路径、互相不知道对方在写） | **数据**（一张策略表，新增场景 = 加一行） |

**新增一个场景的成本**：加一行策略（谁可写 / 要不要证据 / 要不要第二人 / 多久过期 / 给谁看），不加一套机制。这正是“丰富场景”的正确计价。

### 5.6.6 代价（必须写进评审稿）

1. **迁移**：109 个 `knowledge.md` + 111 个 `NOTEBOOK.md` 要解析成行；无法解析的段保留原样并标记，不猜。
2. **人失去直接编辑 md 的能力**（md 变只读导出）；人改要走 API —— 这是为“单一写者”付的价。
3. **谓词族准入必须由人把关**：agent 只能在既有族里写，不能自造族，否则万能表会变成垃圾场。
4. **目录注入是硬要求**：不注入就等于没有（今天 564/947 回合零可见就是先例）。

## 5.7 facts 到底怎么被用：三种模式，不是二选一

Owner 追问（14:55）：facts 是 agent 主动查，还是自动注入适当场景？

**都不是二选一。** 今天的两个失败模式已经把两个极端都试过了：

| 极端 | 今天的表现 | 为什么失败 |
|---|---|---|
| **纯 pull**（主动查） | `fact_query` 只支持精确/前缀匹配（`fact-service.ts:159`） | **不知道自己不知道**：不知道 key 就查不到，于是 191 行事实对绝大多数回合等于不存在 |
| **纯 push**（自动注入） | `[FACTS:]` 只在有 taskId 的回合注入（`agent-manager.ts:3952`） | 要么看不到（564/947 回合零可见），要么一旦全量就看漏、还撞预算 |

正确的形状是信息检索里的老分工：**索引 push，正文 pull**，再加第三种——**动作前提强制 push**。

### 5.7.1 三种模式（由策略表的 `injection` 列驱动）

| 模式 | 什么时候发生 | 注入什么 | 适用族 |
|---|---|---|---|
| **`index`（索引 push）** | **每回合**，无论什么场景 | 目录行 ≤20 条：`predicate · value 前 80 字 · 证据数 · 年龄 · ⚠stale` | `agent.conclusion.*` `team.*` `org.*` `agent.procedure.*`（标题行） |
| **`pull`（正文拉取）** | 模型看到目录行后自己决定 | 全文（`claim_get(id)`），含证据链与取代历史 | 同上；尤其 prose 段（可达 3000 字，不进默认注入） |
| **`prereq`（动作前提强制）** | 执行某类动作的那一刻 | 该动作**依赖**的那几条（不是全部） | 提交/打回前 → `task.acceptance` / `task.completion_evidence` / `task.rejection_reason`（T9b：task 族默认已是 prereq）；改共享基础设施前 → `team.canonical_ids` |
| **`audit_only`** | 不进任何提示词 | 只给审计页与人看 | 未登记的遗留谓词（dream 产物，如 `memory.consolidation_suggestion`）—— 不再用在 task 族 |

### 5.7.2 “适当场景”是三个结构字段，不是猜

| 字段 | 取值 | 用途 |
|---|---|---|
| `subject` | 本回合在做的卡 / 需求（已存在：`currentTaskId`、`work_unit_ref`） | 命中就排到目录最前 |
| `scope` | 我属于哪个 agent / team / org | 决定哪些行**允许**进入我的目录（`visibility` 过滤） |
| `action` | 我要调哪个工具（`task_submit_review` / 改共享基础设施 / 建卡） | 触发 `prereq` 强制注入 |

三者全是结构字段，**不从自然语言推断**——这也解释了为什么“猜场景”永远猜不准。

### 5.7.3 目录必须自己会收敛（否则就是第二个垃圾场）

| 状态 | 进目录吗 | 理由 |
|---|---|---|
| `active` | 进 | — |
| `draft` | **不进**（只有断言者自己可见） | 没被判断过的观察不该污染别人 |
| `superseded` | **不进**（可拉历史） | 旧结论不能当现结论用 |
| `expired`（ttl 到） | **不进** | notebook 类状态过期就该消失 |
| 溢出 | `+N more · claim_get(...)` | **不许静默截断** |

### 5.7.4 三条可测指标（评审能直接核）

| 指标 | 定义 | 健康线 |
|---|---|---|
| **拉取率** | 目录里的行被后续 `claim_get` / 引用 / verify 的比例 | ≥20%；**低于 20% 是选序错，不是 facts 无用** |
| **零可见率** | 目录为空的回合 / 总回合 | 今天 **564/947 = 59.6%**；目标 <10%，且空目录必须意味着“真的没有相关结论” |
| **陈旧暴露率** | 带 `⚠stale` 的行被 verify 或 supersede 的比例 | 上升说明更新回路在通；长期为 0 说明警告被忽略 |

> 一句话：**pull 解决“查到细节”，index 解决“知道自己不知道”，prereq 解决“頼不了模型记得查”。** 三者缺一，就回到今天的 564/947。

---

# §6 计划（唯一一张表）

顺序按判据排，不按用量份额：**先让事实可测，再让每一刀可验证，最后才动信号通路。**

| 顺序 | 阶段 | 工期 | 为什么在这个位置 | 验收（结构事实，不看百分比） |
|---|---|---|---|---|
| 1 | **修账本** | 0.5d | 没有它分不清"机制错"与"机制少"——heartbeat 就是活例子 | 三个表对同一个回合数；`total_tokens` 不再全 0；活动类型不再把 Human Chat 记成 internal |
| 2 | **接一根线** | 0.5d | `elideStaleToolResults` 零调用点 ⇒ 175k token/次是开关没接，不是设计 | 同一会话连跑 N 轮，prompt token 斜率下降，工具调用 id 全保留 |
| 3 | **修谎 / 修坏** | 1d | 6 处"报告与实际不一致" | 每处换成结构事实验收（端口 null / 行不存在 / 结构断言） |
| 4 | **审批与信任层级** | 2d | 设计写满四档、运行时零消费（§1.6、D5） | `trust_level='trusted'` 的 agent 建卡后 `status==='in_progress'`，且 pending 审批列表里没有它 |
| 5 | **人类意图入口** | 1d | 在主链上，且现在是错的（§1.3、图 12） | 无 `@` 的群消息只产生 1 个回合（owner）；自动回写 = 0；人类 DM 不变 |
| 6 | **结论层：一张结论表（§5.6）+ 三个派生视图 + 三种注入模式（§5.7）** | 3d | 依赖第 2、3 步的提示词改造；也是 Q2（agent 不要对话媒介）的前提——能“读”才不必“问” | 常驻块 = 2（Knowledge 视图 / Notebook 视图）+ 1 个 `[CLAIMS:]` 目录；**零可见率** 564/947 → <10%；**拉取率** ≥20%（低于则是选序错）；`prereq` 在提交评审 / 改共享基础设施时确实注入；每条平台教训只有一个副本 |
| 7 | **删 A2A 与话题化** | 2d | 最后做：**不可替代性为零**（它服务的那条链可被“卡 + 结论”完全替代），且结构最简单。**不是因为它用得少**——用量份额不能决定机制去留 | `dm:a2a` grep = 0；点对点提问走"话题 + `rest(wakeOn)`"闭环 |

**第 2、3 步的共同点**：不需要任何架构决策，全部是"报告与实际不一致"的修复——比重构便宜，也比重构更快减少误导。

**回滚**：第 1–3、5 步是单 commit revert；第 4 步新增 `trust_level` 列（nullable，旧代码忽略）；第 7 步含一次单向数据迁移（`a2a_message → mention`），回滚脚本与迁移脚本成对提交。

## 6.2 迁移映射：每个现有机制的去向

| 现有机制 | 去向 | 依据 |
|---|---|---|
| 人类主聊天 `human_chat` | **留** | 主链：人的意图进得来 |
| 群聊无 `@` 全员唤醒 + 全员自动回写 | **删**，改为「点名 / 频道 owner」 | 去掉后人类意图照样进得来，且不再一人触发 N 个回合 |
| `@` 只改前缀、不缩小范围 | **改**：真正缩小投递范围 | 否则点名与"知道了"无区别 |
| `dm:a2a:*` + `ensureDmChannel` | **删** | 协作改用卡与结论，链不断 |
| `agent_send_message` / `agent_ask_agent`（阻塞 5–15 分钟） | **删**；改成「话题点名 + 已存在的 `rest(wakeOn)`」 | 阻塞式 RPC 占住 worker；等待机制已有 |
| `agent_delegate_task`（纯内存） | **删**；改用 `task_create` | 委派本来就是一张有 owner 的卡 |
| `agent_broadcast_status` | **删** | 现状已被截成写日志，零损失 |
| `packages/a2a`（623/923 行零引用） | **删** | 死代码 |
| 群 `creator_id`（只做审计，无群主概念） | **加** `group_chat_members.role` | "谁该回"需要数据上的答案（D4） |
| 16 种 mailbox 类型 | **收成 3 种中断来源** + 卡/结论的读 | 一条信号要么是义务要么是事实 |
| `external_signal` 的 intent 上调 | **改**：外部信号=事实；未绑定地址=一条 claim 义务 | 保留"不能静默丢"的原意 |
| `task_status_update`（只通知不过回合） | **删**（只进卡面 / `[CLAIMS:]`） | 三个噪音产物 |
| 任务 / 需求 FSM | **不动**（仅补需求 `acceptor`，D2） | 链是对的，缺的只在需求层 |
| `facts` 表 | **升级为唯一结论表**：加 `scope / visibility / state / ttl / injection` 五列 + 按谓词族准入 + 派生索引 | 饿死而非多余；真结论只有 4 行（§5.6） |
| `knowledge.md` | **降为派生视图**（procedure + conclusion 投影，只读） | 今天它是“存储 + 视图”二合一，且 admin REST 与工具链是两个写者 |
| `NOTEBOOK.md` | **降为 `agent.focus.*` 族 + 派生视图** | 第一人称状态，ttl 96h，天然不需要第二核验者 |
| `## _observations` / `observations.json` | **降为 `state='draft'`** | 未判断的观察不该单存一个文件 |
| observation 归档介质（第二个 json） | **已删**（零写入点的“已归档”谎言 ⇒ 写/读/文案全退） | 归档计数被当成归档动作上报 |
| admin REST 直写 knowledge | **删**（第二写入口） | 单一写者：人改也走 API → 行 |
| `[FACTS:]` 仅 task 回合注入 | **改**：index 每回合 / pull 按需 / prereq 动作触发 | 564/947 零可见的成因（§5.7） |
| `fact_assert` / `fact_supersede` 手写审计行的用法 | **改**：审计类由评审闸自动落行（同一张表） | 模型不该靠记忆去写自己的审计 |
| `fact_query` 精确匹配 | **留**（作为索引的深挖口） | 索引解决发现，精确查询解决细节 |
| 5 个常驻记忆块 + 3 个 legacy 介质 | **统一为 1 张结论表 + 3 个派生视图**；legacy 与迁移代码**删** | 同一件事渲染 3 遍；1.9 MB 死字节 |
| Notebook `system` 层 | **删**（常量 + 分支 + 文档段） | `managed:'system'` 零写者 |
| 关键词打分的 insight 匹配器 | **已删**（保留语义检索一条） | 同一批数据的第二条检索路径 |
| heartbeat（当前只有进程外 conservator 会触发） | **改**：周期型交给进程外调度者投消息 | 0.4% 是故障证据，不是价值证据 |
| 会话无限延长 + compaction | **改**：一个义务 = 一个短会话 | 成本是 Σ(会话长度 × 调用次数)，二次的 |
| `elideStaleToolResults`（零调用点） | **接线** | 175k token/次的直接机制 |
| `tool-profiles.ts`（生产链路零调用） | **删** | `profile` 配置的静默空操作 |
| `packages/gui`（零 import）/ `packages/external`（空壳） | **删** | 死重 |
| `TrustService`（写了不接） | **接上**（D5） | 设计已完整，只差三处写者 + 一个闸口 |

---

# §7 需要评审给结论的问题

## 7.1 已经由我按第一性原理决定、**只需你否决**的五条

见 §4（D1–D5）。判据一句话：**一个动作必须有一个具名的负责人**。五条都不新增表/工具/存储/调度器。

## 7.2 我无法替你决定、必须你给的四个取舍

| # | 问题 | 为什么必须你定 | 我的倾向 |
|---|---|---|---|
| U1 | **需求的"完成"由谁裁决？** | 它不是状态判断，是价值判断。D2 给出机制（acceptor ≠ creator），但"谁适合当 acceptor"是组织口径 | 组织 manager 默认，可按需求指定 |
| U2 | **外部人的边界？** | 访客能不能被邀请成成员、能不能进团队频道，属产品口径 | 永远 guest，除非显式邀请 |
| U3 | **多团队的兜底怎么排？** | D4 限"每条消息 ≤1 个 owner 义务"，但一个 agent 管 5 个团队时由谁转派 | manager 转派，不做并发投递 |
| U4 | **A2A 是否彻底废弃？** | 技术上只剩 `agent_ask_agent` 的同步问答；产品上"agent 能不能私下问同伴"是定位问题 | 废弃；用"话题 + `rest(wakeOn)`"替代 |

## 7.3 专家复核这份材料的最短路径

| 想核什么 | 怎么做 |
|---|---|
| 成本数字 | `sqlite3 -readonly ~/.markus/data.db` 对 `agent_activity_logs.metadata` 求 `promptTokens / outputTokens` 平均 |
| 三个回合数打架 | 同一窗口分别数 `agent_decisions.pick`、`mailbox_items`、`agent_activities` |
| 群聊扇出 | 读 `api-server.ts:5172-5218` 的 `targetAgentIds` 与 `collectReply` |
| 信任层级没接 | `grep -rn "adjustApprovalTier\|trustLevel" packages/*/src` —— 只有定义与测试 |
| elide 死代码 | `grep -rn "elideStaleToolResults" packages/*/src` —— 只有 import，无调用 |
| 提示词分段 | `context-engine.ts:461 buildSystemPrompt`，按 §附录 C.1 的序号逐段对照 |

---

# 附录 A · 关键锚点索引（按主题）

| 主题 | 锚点 |
|---|---|
| 入队唯一写者 | `agent-delivery.ts:196`、`mailbox.ts:1092` |
| 回合与 pick | `attention.ts:598/716/933`、`:1464/1581`（抢占规则表） |
| 提示词单点 | `context-engine.ts:461`、`:1631-1633`（两断点）、`:2848`（尾消息） |
| 会话与压缩 | `store.ts:1918`（2000→1000）、`tool-result-elision.ts:52`（死代码）、`context-engine.ts:53`（只有 import） |
| 群聊扇出与自动回写 | `api-server.ts:5172-5218`、`:1591-1640` |
| DM 键与共用表 | `a2a.ts:80`、`api-server.ts:1727`（`ensureDmChannel`）、`sqlite-storage.ts:614-632` |
| 卡 FSM | `state-machines.md` §2、`task-service.ts:updateTaskStatus`、`:3640`（pending 硬闸） |
| 需求 FSM 与自评 | `requirement-service.ts:937`、`:713`（无 actor 检查）、`task-tools.ts:262`（工具枚举） |
| 评审闸 | `task-service.ts:5245`、`:1110-1117`、`:1103-1106`（惰性跳过） |
| 信任层级 | `trust-service.ts:10-116`、`cli/commands/start.ts:1209`、`governance.ts:24` |
| 记忆六介质 | `store.ts:2710/1122`、`tools/memory.ts:86`、`agent.ts:8684` |
| facts | `agent-manager.ts:3952-3976`、`facts-block.ts:25-26`、`predicates.ts:98-102` |
| dream | `agent.ts:9156-9171`（唯一触发）、`:11500-11505`（失败被吞）、`dream-trigger.ts:52` |
| heartbeat | `agent-conservator.ts:893`、`agent-manager.ts:3621`、`api-server.ts:7993`（幻影对象） |
| 工具面 | `capability-packs.ts:16-347`、`tool-selector.ts:198`、`tool-profiles.ts:35`（零调用） |
| 守卫 | `scripts/architecture-guard.mjs`（11 条）、`security-guard.mjs`（4 条） |

---

# 附录 B · 文档地图与模块地图

## B.1 模块（13 个包，按依赖分层）

| 层 | 包 | src 行数 | 备注 |
|---|---|---|---|
| L0 | `shared` | 12 794 | 唯一出网点 `net/egress.ts`；`limits.ts` 是上限表 |
| L1 | `storage` | 10 785 | SQLite 与迁移 |
| L1 | `comms` | 9 372 | IM 平台适配与路由 |
| L1 | `a2a` | 923 | **其中 623 行零引用**（bus / collaboration / structured） |
| L1 | `gui` | 1 289 | **全仓零 import**，GUI 工具从未注册进 agent |
| L1 | `remote` | 3 816 | 隧道与冻结契约 |
| L2 | `core` | 77 848 | 运行时（`agent.ts` 单文件 11 506） |
| L3 | `org-manager` | 45 696 | 服务层与 HTTP API（`api-server.ts` 单文件 17 141） |
| 应用 | `cli` / `desktop` / `web-ui` / `chrome-extension` | 8 265 / 6 115 / 116 324 / 1 332 | `web-ui` 是最大单体（`Work.tsx` 8 725） |
| — | `packages/external` | 0 | **无 package.json**，只剩 node_modules |

## B.2 文档（28 篇 architecture + 7 篇 design），6 处已陈旧

| 文件:行 | 文档说的 | 代码现状 |
|---|---|---|
| `a2a-communication.md:261` | `setHeartbeatInterval()` "restarts the scheduler immediately" | 没有可重启的调度器 |
| `mailbox-system.md:1583` | 到期唤醒 "fires due wakeups into the mailbox" | 走 `wakeForTriggerExpiry` 直接开一轮，不产 mailbox 行 |
| `concurrent-processing.md:467` | 把 `state.md` 与 knowledge/notebook 并列为"活的记忆文件" | `state.md` 已退场 |
| `c8-residual-mechanisms:378` | 讨论 `heartbeatTimerMode()` | 该函数已删除 |
| `architecture.md:3`、`tool-system.md:3` | "Last updated: 2026-07" | 实改于 12-07 / 11-28 |
| — | 6 组文档互相重复（mailbox↔a2a、prompt↔context↔harness、runtime↔learning↔cognitive 等） | — |

## B.3 这份材料的证据边界（必须声明）

| 实际读了 | 数量 |
|---|---|
| 架构文档**全文读过** | **3 篇**（a2a-communication / cognitive-architecture / task-attention-economy） |
| 部分读过 | 1 篇（state-machines 只读状态词表 + 任务/需求 FSM） |
| 只有**摘要级**认知 | 24 篇 architecture + 7 篇 design |
| 代码 | 逐点实读 + 三路并行勘察（7 个机制、审批与信任、agent/team/skill、文档与模块、提示词拼装） |

⇒ **凡标注 `file:line` 的，都是实读过的代码**；凡无锚点的概述，强度只到摘要级。本材料是**勘察报告**，不是全仓 SSOT。

---

# 附录 C · 提示词拼装明细

## C.1 45 段按层

**stable（13 段，全部 `cacheBreakpoint`，发版才变）**：`## Tool Usage Rules`(CE:667) · `## Search & Exploration Strategy`(:682) · `## Learning Habits`(:702) · `## Autonomy & Escalation`(:716) · `## Model & Capability Routing`(:725) · `## Tool Error Recovery`(:731) · `## Security Boundaries`(:740) · `## Referencing Markus Resources`(:747) · `## User Language`(:755) · `## Markus Collaboration Rules`(:765) · `## Task Workflow`(:827) · `## How Your Prompt Is Composed`(:834) · `## Platform Handbook`(:840)。
> `if (!isDream)` 总闸在 `CE:665` —— **dream 回合拿不到任何 L0 规则**。预算：无硬上限（converse 软指标 16 000，`L:1141`，只 warn）。

**semiStable（11 段）**

| 段 | 来源 | 变化频率 | 预算 |
|---|---|---|---|
| ROLE.md 正文 | `role.systemPrompt` (CE:864) | 只有人改 | 6000 tok (L:1094)，**只告警不截断** |
| `## Policies` | `role.defaultPolicies` | 只有人改 | 无 |
| `## Your Identity` | `identityContext` (CE:875) | 组织变更 | 队友 10 / 他队 5 / 人 8 |
| `## Organization Context` | CONTEXT.md (CE:3282) | **人可改** | 2000 (L:453) |
| `## Team Data Directory` | `teamDataDir` (CE:925) | 配置改 | 无 |
| `## Your Workspace & Files` | `pathPolicy` (CE:935) | 配置改 | 无 |
| `## About the Owner` | USER.md (CE:971) | **Secretary 可改** | 1500 (L:394) |
| `## Your Trust Level` | `trustLevel` (CE:992) | 分数变 | 无（且无人传值） |
| `## Your Environment` | 探针 (CE:1006) | **每回合重建** | 无 |
| L3 场景清单 | 代码 + `scenario` (CE:1050) | **场景切换即变** | 无 |
| `## Activated Skills` | `discover_tools` (CE:1372) | **每回合可变** | 无（明确绕开 800） |

**volatile（21 段，不进缓存）**：场景段(CE:1045) · Team Announcements/Norms(:909/:917) · `## Your Knowledge`(:1118) · `## Current Project`(:1175) · System Announcements(:1197) · Human Feedback(:1206) · `## Task Board`(:1282) · `## My Assignment`(:1334) · Workflows(:1341) · `## Notebook`(:1376) · `## Cognitive Context`(:1391) · `## Relevant Memories`(:1396) · Channel History(:1414) · `## Your Attention State`(:1427) · `## Current Conversation`(:1431) · 时间行(:1508) · locale 行(:1514) · Concurrency Context(:1541) · Team Status(:1598) · `[FACTS:]`(:1640)。
> 其中**只有约 8 段真的每回合变**；其余本可变化门控（已有 `CONTEXT_VOLATILE_REARM_CALLS=8`，但时间行没标题、被粘进上一段 body，破坏了门控）。

## C.2 三类结构旧账

**A. 同一事实的第二个发布者（7 条）**
① 状态：尾消息(CE:2848) 与 checkpoint(CE:2778) 双发，完整性靠第三个函数维持；② "我欠什么"：`### My Tasks`(CE:1294) 与 `## My Assignment`(CE:1334) 双渲染，只靠 flag 防重；③ 同事名单两处各吃一份上限；④ 语言规矩三处；⑤ **"要不要建卡/定时任务"四份说法**（CE:775 / :827 / :1878 / :1834）；⑥ 记忆体积两处表述；⑦ 死发布者 `deliverableContext`。

**B. 每回合变却进缓存前缀（6 条）**：Activated Skills · L3 场景清单 · Trust Level · About the Owner · Org Context · Environment。

**C. 几乎不变却每调重发（2 条）**：`## Current Interaction Mode`（~2.6k/调用，ALWAYS_FRESH 每调必发）· 时间行 + locale 行（无 `##` 标题 ⇒ 5 分钟抖动连带整段重发）。

---

# §8 交付状态（2026-12-11 12:55，研发负责人逐条实读）

> **口径**：本节按 **T 线 head `commit:58b5769a`**（= PR #544 当前 head，CI run 48714403104 四 job 全绿）实读代码判定，每条给 `file:line`。
> **main 尚未合入**：`origin/main` = `commit:675a0c22` 上本文提到的改动 grep 均为 **0**（`scope_kind`、`[CLAIMS:]` 皆 0）⇒ 下面所有「已完成」在 #544 合入前**对外不生效**。
> 判据只有一条：**结构事实**。不看「代码里有标识符」，看「该结构是否已在唯一写者路径上履职」。

## 8.1 五条决定（§4）

| 决定 | 状态 | 证据（`commit:58b5769a` 实读） |
|---|---|---|
| **D1** facts 升级为唯一结论表 | **部分** | 已落：五组策略列 `sqlite-storage.ts:740-749`（`scope_kind`/`scope_id`/`visibility`/`state`/`ttl_ms`/`injection`）；准入 `fact_assert` 强制 `source_refs` + 谓词闭集；派生索引 `[CLAIMS:]` 每回合注入（`agent-manager.ts:3795`、`context-engine.ts:472`）。**未落**：`knowledge.md`/`NOTEBOOK.md` 降为派生视图（今天仍是 3 个独立介质 + 5 个常驻块）；`observations` 降 `state='draft'`（下一张卡）。**已落（本卡 B）**：观察溢出归档介质在 T 线已整体删除（写入删于 `a3dabf8b`、只读检索删于 `d1501b06`，工具文案改为如实 "nothing is archived"）；`matchInsightsForTask` **T 线已无、`origin/main` 仍持有**（定义消失于 T 线合并 `eff8d007`；`git show origin/main:packages/core/src/context-engine.ts | grep -c "private matchInsightsForTask("` = 1）⇒ 生产生效以 #544 合入为准；检索唯一入口 = `memory_search`、结论唯一入口 = `[CLAIMS:]`/`[FACTS:]` |
| **D2** 需求有 acceptor 且 ≠ creator | **完成** | `requirement-service.ts:39` `acceptor?`；`:416` `completion_criteria` 创建时必填；`api-server.ts:14981/15037` 受理人投 `action_required` 信箱并记录裁决 |
| **D3** 外部人 = guest | **完成** | 提示词侧：`context-engine.ts:1477` `role === 'guest'` 分支。**结构承载（卡 tsk_6a0b0c20）**：`GroupChatMemberRole` 增 `guest`（`storage/src/types.ts`）；「能否被 @ / 能否进团队频道 / 能否扇出 / 能否发言」唯一判定点 `org-manager/src/channel-membership.ts::capabilitiesForRole`；@ 解析唯一执行点 `resolveMentions`（guest 命中⇒可解释拒绝），投递读结构 `planGroupDelivery.roleOf`；`rejectJoinTeamChannel` 拒 guest 进团队频道；storage 读口 `getMemberRoleByChannel`/`listMembers` + 幂等回填。详见 §8.6 |
| **D4** owner 义务 ≤1/消息 | **完成** | 单点纯函数判定 `channel-owner.ts`（返回**单个** id 或 `null`，不兜底全员）；写者唯一 `group_chat_members.role`（`sqlite-storage.ts:641`）；群扇出与自动回写已删（`api-server.ts:5176-5178` 明确不传 `collectReply`、不逐目标 `postReply`） |
| **D5** 信任层级 `manager` 档 | **完成** | `task-service.ts:3007` `approvalTier`；`:3052` `auto|manager ⇒ 直接 in_progress`；`:3353` `approverId = reviewerId`；`TrustService` 已在 `cli/start.ts` 与 `org-manager` 接线 |

## 8.2 七步计划（§6）

| 步 | 阶段 | 状态 | 证据 |
|---|---|---|---|
| 1 | 修账本 | **完成** | `ACTIVITY_DERIVED_COLS`（`sqlite-storage.ts:4725`）是唯一派生定义；`total_tokens` 原列零写者，读数走 `activity_end` 派生 |
| 2 | 接一根线（`elideStaleToolResults`） | **完成** | `tool-result-elision.ts:161` 已是生产调用点；`context-engine.ts:2505` 记录了「曾经 zero production callers」的修复 |
| 3 | 修谎 / 修坏 6 处 | **完成** | T10 线交付；`[CLAIMS:]` 与两个视图替代旧记忆块（`agent-manager.ts:3795`） |
| 4 | 审批与信任层级 | **完成** | 同 D5 |
| 5 | 人类意图入口 | **完成** | T7/T8/T11：`group_chat_members.role`、点名制投递（一条消息最多唤醒一个 agent）、不再自动回写 |
| 6 | 结论层（1 表 + 3 视图 + 3 注入模式） | **部分** | 已落：表 + 五列 + `[CLAIMS:]` 索引 + `injection` 列（index/pull/prereq/audit_only）。**未落**：knowledge/notebook/observations 三视图收口、`visibility` 策略表、拉取率指标 |
| 7 | 删 A2A 与话题化 | **完成** | 四个 A2A 工具在 `packages/*/src` grep = **0**（`agent_ask_agent`/`agent_delegate_task`/`agent_broadcast_status`/`agent_send_message`）。**`packages/a2a` 包已整包删除**（依赖声明 / import / tsconfig references 全仓 0 命中；`DelegationManager` 符号 0 命中）。`DelegationManager` 承载的 agent-card 登记与状态同步为 **写-only 死代码**（唯一读者是测试），随包移除；委派语义的唯一落点是 `task_create`（一张有 owner 的卡）。`dm:a2a` 仅历史行/隔离网残留（生产侧 0 生产者，`splitGroupChats.dmChannels` 桶保留为历史行隔离网）。 |

## 8.3 §6.2 迁移映射里仍未做的

| 项 | 状态 | 证据 |
|---|---|---|
| 删 `packages/gui` | **已完成**（T13 `350eee60`） | T 线 `git ls-files packages/gui` = **0**；`git ls-tree -r origin/main -- packages/gui` = **17** ⇒ 17 文件/2224 行已删，随 #544 合入生效。（本表 12:55 版把这条记为「未做」是错的：当时只看了本地目录名，没查 git 对象） |
| 删 `packages/external` | **无对象可删，从计划划掉** | `git ls-files packages/external` = 0 且 `git ls-tree -r origin/main -- packages/external` = 0 ⇒ 它从来不是 git 对象（无 package.json、无 tracked 文件）；磁盘上只是 untracked 残留，属目录卫生，不是代码动作 |
| 删 `packages/a2a` | **已完成** | 整包删除（`src/{delegation,protocol,index}.ts` + `test/` + `docs/`）；`agent-manager.ts` 移除 `import { DelegationManager }` 及全部接线（字段 / 构造 + `onDelegationReceived` / `registerAgentCard`×2 / `unregisterAgentCard` / `updateAgentStatus` / `getDelegationManager` getter）；`packages/core/package.json`、root `tsconfig.json`、`packages/core/tsconfig.json` references、`pnpm-lock.yaml` 同步 |
| 删观察溢出归档介质（第二个 json） | **T 线已完成，待 #544 上线** | 写入删于 `a3dabf8b`（`origin/main` 祖先）；只读检索删于 `d1501b06`（T4，**不在** `origin/main`）；`3d18552e` 上 `packages/**` grep = **0** ⇒ 生产生效以 #544 合入为准 |
| 删 `matchInsightsForTask` | **T 线已完成，待 #544 上线** | 定义消失于 T 线合并 `eff8d007`（T13 死重清理；`eff8d007^1` count=1、`eff8d007^2` count=0、`eff8d007` count=0）；`3d18552e` grep = **0** ⇒ 生产生效以 #544 合入为准。**更正**：`c0f4012f` 是**新增**该函数的提交（`+ private matchInsightsForTask(`），**不是**删除证据 |
| `tool-profiles.ts` | **已消失** | `packages/*/src` grep = 0 |
| 需求 FSM 补 `acceptor` | **完成** | 同 D2 |

## 8.4 T13 删除后留下的悬空引用（已清零，F 卡 2026-12-11 实测）

| 位置 | 原判 | 实测结论与处置（F 卡） |
|---|---|---|
| `package.json` 的 `test:gui` 脚本 | 指向随 T13 删除的测试文件 ⇒ `pnpm test:gui` 必挂 | **确认悬空**，已删除该脚本条目（其目标文件已不存在，CI 从不调用它） |
| `vitest.config.ts:101` coverage exclude | 曾列为悬空引用 | **误报**：该行是 coverage exclude 的 `packages/cli/src/gui.ts`（与已删测试文件无关；该文件已不存在，但 vitest 对不存在的 exclude 目标静默跳过＝无害 stale），保留不动 |
| `examples/README.md:37` | 曾称「文案与 `packages/gui` 已删的现实不一致」 | **误报**：该 example `import` 的是仍存在的 `@markus/core/dist/tools/gui.js`（`createGUITool`），README 文案与之一致，保留不动 |

**反向边界（别删错）**：`vitest.config.ts:102` 的 `packages/core/src/tools/gui.ts` **不是 stale** —— 该文件仍在，`examples/gui-automation-workflow.ts:10` 正 `import { createGUITool } from '@markus/core/dist/tools/gui.js'`。`packages/gui`（VNC/视觉自动化）与 `core/tools/gui.ts`（GUI 工具面）是两个东西，删后者会打断 example。

## 8.5 一句话结论

**五条决定：4 完成、1 部分（D1 收口最重，卡 `tsk_ddcf9062` 返工中）。七步计划：5 步完成、2 步部分（第 6、7 步的「删」都只做了一半——工具删了、包没删）。**
§6.2 的五个「删」类动作已全部落地：`packages/gui` 由 T13 删完、`packages/external` 从来不是 git 对象（从计划划掉）、`packages/a2a` 整包删除、观察溢出归档介质（`a3dabf8b` 写入 / `d1501b06` 只读检索）与 `matchInsightsForTask`（T 线 `eff8d007` 起已无，`c0f4012f` 是新增该函数的提交、不是删除证据）在 T 线已删净；**`origin/main` 上两者仍有残留**（前者字段 + 只读 5 处、后者定义仍在第 3376 行），随 #544 合入才对生产生效。§8.4 的 3 处悬空引用已由 F 卡清零（其中 2 处实测为误报，无需动作）。
完成的部分全部在 T 线（锚 `commit:58b5769a` 起的同一序列）上，**等 #544 合入 main 才对生产生效**。

## 8.6 D3 结构承载（卡 tsk_6a0b0c20 实施，2026-12-11）

**结论**：把「能不能被 @ / 能不能进团队频道」从身份字段分支改成读 Channel 成员结构的 `role` 列，
@ 解析与投递各只留一个执行点。

**判定点清单（身份 → 频道权限）**

| 位置（改动前） | 判定 | 归属 |
|---|---|---|
| `api-server.ts` 人类群消息分支：`getAgentMemberIds` + `buildAgentNameMap` 解析 `@` | 名字→id，guest 无从表达 ⇒ **静默丢弃** | 改为 `resolveMentions`（读结构 role） |
| `group-delivery.ts::planGroupDelivery` 的 `isAgent` 谓词 | 「能否投递」只看存在性 | 增 `roleOf`：guest/非成员 `canFanOut=false` 不投 |
| 团队群成员添加 / 自建群成员添加（`group_chat_members`） | 无 guest 概念 | `addMember(..., 'guest')` + `setMemberRole` 显式邀请 |

**唯一判定点**：`org-manager/src/channel-membership.ts::capabilitiesForRole(role)` → `{ canBeMentioned, canFanOut, canJoinTeamChannel, canSpeak }`。新增角色只改这一处。
**唯一 @ 解析执行点**：`resolveMentions(names, roster)` —— guest 命中进 `rejected`（带理由），不再静默丢弃。
**唯一投递读结构点**：`planGroupDelivery` 的 `roleOf`（`guest`/非成员⇒不投）；`isAgent` 保留为「存在性护栏」。

**验收 grep 逐条理由**（`agent.type ===` / `.type === 'human'|'agent'` over `packages/**/src/**`）
卡面口径是「0，或逐条落 file:line 证明是**结构不可承载的合法租约**」。实测 **14 文件 / 28 处**，分三类，**无一处是「频道权限靠 agent 身份字段判」**（行号绑本卡交付 src；src 自 `c38d4786` 起未再改）：

| # | file:line | 命中 | 为什么是合法结构租约（不是身份嗅探） |
|---|---|---|---|
| 1 | `org-manager/src/channel-membership.ts:136` | `member.type === 'agent'` | **唯一与频道权限相关**的一处。`member` 是**群成员行**（`group_chat_members.member_type`，DB `CHECK IN ('human','agent')`），不是 agent 实体配置。`role` 只答频道内权限，无法区分同 role 的 human 与 agent；而只有 agent 有 mailbox ⇒ 能否投递必须读 `member_type`。契约同文件 `:99-104` 已写明。 |
| 2 | `org-manager/src/api-server.ts:6129` | `m.type === 'agent'` | D4 owner 设定：owner 必须是 agent 成员（human 不欠回合）。读 `member_type` 结构列。 |
| 3 | `org-manager/src/api-server.ts:6270` | `m.type === 'agent'` | 成员列表过滤出 agent id（投递候选）。同上，读 `member_type`。 |
| 4 | `core/src/tools/manager.ts:269` | `result.type === 'agent'` | **与频道无关**：工具搜索结果里 agent/team 资源类型判别。 |
| 5 | `shared/src/types/package.ts:279` | `o.type === 'agent'` | **与频道无关**：package manifest 的成员类型（agent/team/skill）。 |
| 6–14 | `web-ui/src/**`（9 文件 22 处：ChatTeamSidebar 217/223/224、CommentInput 120/128/550、TeamModals 215/220、InstanceCard 200/432、PlatformCard 210、platformIntegrations 311/325、Home 485、Team 4704/4710、TeamProfile 158/261/320、teamPanels 117/150/152/180） | `*.type === 'agent'` 等 | **呈现层**：头像配色 / 类型标签 / 成员选择器过滤。只渲染，不产生权限裁决；权限裁决唯一在 `channel-membership.ts`。 |

**迁移/回填（幂等）**：`role` 由 T7 `DEFAULT 'member'` 引入 ⇒ 存量行本就 `'member'`；guest 从来不落表（§D3），故**无 guest 存量需要反推**；迁移只把非法值（非三人集合）归一为 `'member'`，重复打开 0 写入。见 `storage/test/group-chat-member-role.test.ts`。

**反向边界（未动）**：`splitGroupChats.dmChannels` 桶保留；`delivery.deliver` 仍是投递唯一入口（本卡只改「判定输入」）。

