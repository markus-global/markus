# T6 · 信任层级下放审批（D5）+ 需求受理人（D2）交付报告

**代码锚（内容寻址）**：`commit:308ca8f7` · `packages@54e9badd`（**代码树自该提交起未再变**）
**docs 增补**：`commit:05d1ea49` —— ① `docs/architecture/state-machines.md` §5 补「system / 工作流路径（无 actorId）不受此闸」；② 本报告从仓库根移入 `docs/design/`（根目录只放项目级 md）。
（本地分支 `task/tsk_9e3b82293fe7496e6990a21c`，基于 `refactor/agent-model-v1` f6b920f0；未 push、未建 PR、未合 main —— 不可逆/对外动作需 Owner 批。分支名易变；复核认 `packages@` 子树与上文两个 commit。报告自身放在 docs 下，其内容变动只影响 docs 子树，因此不把本文件的哈希写进证据。）

---

## 一、结论先行

四条决定全部落地，并各自有唯一写者：

| 决定 | 落地形态 | 唯一写者 |
|---|---|---|
| **D5** 信任层级下放审批 | `agents.trust_level`（默认 probation）→ `TrustService.adjustApprovalTier` → 建卡 `approvalTier` → `initialStatus` | 层级：`TrustService`（经 `SqliteAgentRepo.updateTrustLevel`）；审批档：`createTask` 一次写下、随卡落库 |
| **D5** trusted 建卡直接执行 | `initialStatus` 判据 `'auto' \| 'manager'`；`manager ⇒ in_progress` | 同上；`approveTask` 仍是 pending→执行 的唯一迁移入口 |
| **D5** manager 档由该卡 reviewer 批 | `approveTask` 对 `approvalTier='manager'` 的卡把 actor 记为 `task.reviewerId`，`approvedVia='manager'` | `approveTask` |
| **D2** 需求必须由受理人裁决 | `completion_criteria` 创建必填；`acceptor`（≠createdBy，缺省组织 manager）；creator 只能 `proposeCompletion`（in_progress→review） | 完成：`updateRequirementStatus('completed')` 单一执行点内 `assertCanCompleteRequirement` |

**判据自检**：这个字段现在有几个写者？`agents.trust_level` = 1（TrustService）；`tasks.approval_tier` = 1（createTask）；`requirements.acceptor` / `completion_criteria` = 1（createRequirement）。

---

## 二、影响面

### 2.1 schema（storage）

| 表 | 列 | 迁移 | 历史数据 |
|---|---|---|---|
| `agents` | `trust_level TEXT NOT NULL DEFAULT 'probation'` | `ALTER TABLE agents ADD COLUMN trust_level ...` | 无需回填：加列前无任何运行时读者，历史行读出 probation = 「从未交付过」的正确语义 |
| `tasks` | `approval_tier TEXT`（可空） | `ALTER TABLE tasks ADD COLUMN approval_tier TEXT` | 历史卡为 NULL = 本列引入前未记录决定 |
| `requirements` | `completion_criteria TEXT`、`acceptor TEXT`（均可空） | 两条 `ALTER TABLE requirements ADD COLUMN ...` | **刻意不回填**：给旧需求编一条判据/一个受理人等于伪造事实；旧行按「未写判据 / 未指定受理人」处理 |

**迁移三件事**
1. 向前：新库直接在 `SCHEMA_SQL` 里拥有四列；旧库走 migrations 的 `ADD COLUMN`（幂等，按 `pragma table_info` 判存在）。
2. 失败怎么退：四列全是「新增可空列」，回退 = `git revert` 单 commit；旧代码不认识这些列，SQLite 允许存在多余列，**无需降级脚本**。
3. 已有数据怎么换算：`trust_level` 用 DEFAULT 'probation' 天然等价；其余三列 NULL 语义即「未知」，由服务层 fail-closed 处理，不做任何自动换算。

**索引影响**：四列均无索引，不改变任何查询计划（`approveTask`/`createTask` 都是内存 Map 命中 + 主键写）。

### 2.2 行为面

- 建卡：agent 建卡的实际档位由「治理政策 × 该 agent 信任层级」决定。probation ⇒ 恒 `human`（必须人批）；standard ⇒ 政策档位不变；trusted/senior ⇒ `human→manager`、`manager→auto`。`manager` 档**不新增任何入口**（与 D5 一致）：卡直接进 `in_progress`，验收责任已写在 `reviewerId` 上。
- 验收：`review` 通过 → `recordDeliveryAccepted`；打回 → `recordRevisionRequested`；`pending` 被拒 → `recordDeliveryRejected`。层级真变了才落库。
- 需求：创建要件增加 `completion_criteria`；`acceptor` 缺省取「显式 `agentRole='manager'` 的成员按 id 排序第一个」（同一问题同一答案）。creator 调 `completed` 会被拒并给出可行动指引（改用 `proposed_completion`）；只有 acceptor 或人类可关单。
- REST（`POST /api/requirements`）：新增可选 `acceptor`、**新增必填 `completionCriteria`（camelCase）**（缺省 400，错误信息指向该字段）。
  ⚠️ 纠正：`completion_criteria`（snake_case）是 **core 工具 `requirement_propose` 的参数名**，不是 REST 字段名 —— `api-server` 读的是 `body['completionCriteria']`（界面与客户端工程师复核时指出）。
- REST（`POST /api/requirements/:id/status`）：新增动作值 `status:"proposed_completion"`（可选 `reason`），映射到 `proposeCompletion()`。它**不是**需求状态值（`RequirementStatus` 里没有它），是动作名；后端会顺带做「给 acceptor 投一条 `action_required` 信箱」这个副作用 —— 若 UI 直接 `status:"review"`，会跳过那条通知，需求静默进 review、受理人毫不知情。
- 以上两条是跨模块契约变更，已通知界面与客户端工程师并开了前端跟进卡 `tsk_eddf9f46c5635d3fec55496e`。

### 2.3 改了哪些文件

```
packages/storage/src/sqlite-storage.ts        DDL ×3 列 / migrations ×3 / repo create+map ×3 / updateTrustLevel（唯一写者）
packages/shared/src/types/requirement.ts      Requirement.completionCriteria/acceptor；REQ_TRANSITIONS 增 in_progress|blocked → review
packages/shared/src/types/task.ts             Task.approvalTier
packages/org-manager/src/trust-service.ts     持久化端口 TrustLevelStore / hydrate / nextTrustLevel 降档守卫 / adjustApprovalTier
packages/org-manager/src/task-service.ts      闸口一行 / initialStatus / approvalTier 落库 / approveTask actor / 三处交付结果写者
packages/org-manager/src/requirement-service.ts criteria 必填 / acceptor 兜底 / proposeCompletion / assertCanCompleteRequirement
packages/org-manager/src/api-server.ts        需求创建透传 completionCriteria + acceptor
packages/org-manager/src/workflow-runner.ts   工作流需求补判据
packages/cli/src/commands/start.ts            去 _trustService 下划线：store + hydrate + setTrustService（唯一装配点）
packages/core/src/agent-manager.ts            ctx：proposeRequirement 透传 completionCriteria；updateRequirementStatus 增 proposed_completion 分支（两处重复块同改）
packages/core/src/tools/task-tools.ts         requirement_propose 增 completion_criteria（required）；requirement_update_status 增 proposed_completion
packages/org-manager/test/trust-acceptor-approval.test.ts   新增 22 条断言
packages/org-manager/test/{approval-single-execution-point,milestone-routes,requirement-fsm-blocked,
  requirement-milestone-invariant,requirement-service}.test.ts   夹具补 completion_criteria（建模新契约）
scripts/e2e-trust-acceptor.mjs                L2 进程级脚本（可重跑）
```

---

## 三、验证读数（全部当场执行）

| 层 | 命令 | 读数 |
|---|---|---|
| L1 类型 | `npx tsc -b packages/{shared,storage,org-manager,core,cli}` | exit 0（无输出） |
| L1 守卫 | `node scripts/architecture-guard.mjs` | exit 0，35 处命中全部在白名单，契约不变量 27/27 |
| L1 守卫 | `node scripts/security-guard.mjs` | exit 0，`ok (no dynamic codegen, API gate invariants hold)` |
| L1 新增单测 | `npx vitest run --project node packages/org-manager/test/trust-acceptor-approval.test.ts` | **22/22 通过** |
| L1 回归 | `npx vitest run --project node packages/org-manager packages/storage` | **164 文件 / 2327 用例全绿** |
| L2 进程级 | `MARKUS_HOME=/tmp/markus-e2e-t6b/.markus HOME=/tmp/markus-e2e-t6b node scripts/e2e-trust-acceptor.mjs` | **13/13 PASS**（见下） |

### L2 读数原文（scratch DB，非线上）

```
PASS  A1 trusted 建卡 → status=in_progress           — db.status=in_progress
PASS  A2 trusted 建卡 → approval_tier=manager        — db.approval_tier=manager
PASS  A3 pending 审批列表里没有这张卡                — pending=0
PASS  B1 probation 建卡 → status=pending             — db.status=pending
PASS  B2 probation 建卡 → approval_tier=human        — db.approval_tier=human
PASS  C1 3 次验收通过 → 层级 standard 并写回列        — before=probation after.db=standard
PASS  D1 缺 completion_criteria ⇒ 拒绝创建
PASS  D2 acceptor 缺省解析为组织 manager              — acceptor=agt_mgr
PASS  D3 creator 自评关单 ⇒ 被拒
PASS  D3b 被拒后状态未被半途改掉                      — status=in_progress
PASS  D4 creator 只能 propose_completion             — status=review
PASS  D5 acceptor 关单 ⇒ completed（且已落库）        — svc=completed db=completed
{"db":"/tmp/markus-e2e-t6b/.markus/data.db","checks":13,"passed":13,"failed":[]}
```

脚本做的是「第二进程 + 真 storage（openSqlite 走完整 DDL+migrations）+ 真 TaskService/RequirementService/TrustService（与 `start.ts` 同一装配）」，断言全部读 scratch DB 的行，不碰 8056、不读线上库。

**L3（Owner / Gate-2）留给 Owner**：UI 里抽验审批中心与群设置的动作。本轮不以「人类 REST 在线上能不能批」当验收。

---

## 四、关键判断（为什么这么做）

1. **审批档位随卡落库，而不是审批时重算。** 政策与信任层级都会变；重算会让同一张卡的「谁有权批」随环境漂移。`approval_tier` 是**已做出的决定**。
2. **信任层级持久的是「层级」，不是计数器。** 进程重启后计数器归零，若直接按 `scoreToLevel(score, total)` 重算，第一个交付结果就会把攒了 25 次通过的 agent 悄悄降成 probation —— 那不是「证据不足」，是把「量不够」误当「负面证据」。所以 `nextTrustLevel` 的规则是：更高 ⇒ 升；更低且 `totalDeliveries≥3 && score<40` ⇒ 降；其余保持。这条被 6 条 table-driven 用例冻结。
3. **`manager` 档不新增入口。** 卡直接进执行，验收责任写在 `reviewerId`（卡面本来就有具名 reviewer）。审批中心不出现该卡，正是 D5 的目的。
4. **需求的「完成」在唯一执行点拦。** `updateRequirementStatus('completed')` 内 `assertCanCompleteRequirement` 在任何变更之前执行，被拒时状态不变（L2 D3b 直接断言）。
5. **`in_progress → review` 是新增的合法转移。** `review` 状态本来就在 FSM 里且有 `review → completed|in_progress`，缺的是入口；补这一条才使「提议完成」成为一条合法路径，而不是第二个「直接置 completed」的旁路。
6. **夹具按新契约改，而不是把闸放松。** 5 个测试文件的夹具补 `completionCriteria`：它们测的是旧契约（无判据也能建需求），生产契约已由 D2 改变。

---

## 五、已知问题 / 交接

1. **未 push / 未建 PR / 未合 main**：不可逆与对外动作需 Owner 批。锚点为本地 `commit:bed503a3`。
2. **`packages/core` 是跨模块改动**（不是我的属地）：`requirement_propose` 增字段 + `requirement_update_status` 增 `proposed_completion` + `agent-manager.ts` 两处 ctx 透传。不做的后果是线上 agent 的所有需求提案会因缺字段失败，所以本轮必须同改；已告知运行时工程师，T14 收口按 tree 去重。
3. **REST 契约变更**：`POST /api/requirements` 现在要求 `completionCriteria`（camelCase；缺省 400，错误信息指向该字段）并新增可选 `acceptor`；`POST /api/requirements/:id/status` 新增动作值 `proposed_completion`。web-ui 表单尚无该输入 ⇒ 从 UI 建需求会拿到 400，且需求详情缺「提议完成」动作（用 `status:"review"` 代替会丢受理人通知）。需界面与客户端工程师补（已开卡 `tsk_eddf9f46c5635d3fec55496e`），本轮不改 web-ui（不在我属地）。
4. **`acceptor` 只支持创建时指定**，`SqliteRequirementRepo.update()` 未开放改 acceptor（有意：改裁决人应当是一次显式动作，别混进字段编辑）。若需要「换受理人」，应单独立项并在服务层加不变量校验。
5. **`tokens/score` 不落库**：`agents.trust_level` 只存层级；分数是进程内观察。这是刻意的（避免给同一事实加第二份持久化口径），代价是「跨重启的分数曲线」不可查 —— 若要看趋势应走活动日志，不是加列。
6. **`resolveDefaultAcceptor` 的 org 口径**：`listAgents()` 不含 orgId，当前单组织部署下取「第一个 manager」。多组织部署前必须补 org 过滤，否则会跨组织兜底。
