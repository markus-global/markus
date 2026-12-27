#!/usr/bin/env node
/**
 * 架构门禁（Architecture Guard）
 * ---------------------------------------------------------------------------
 * 把「工程约束」从口头约定变成**机器可强制**的检查，进 CI 必过。
 *
 * 为什么需要它：这个仓库的问题从来不是「缺人写代码」，而是缺少能自动拦住
 * 「调试残留 / 吞异常」这类持续性腐蚀的门禁。今天实际发生过：
 *   - 12 处 console.error('[HM] ...') 调试打印留在生产代码里，每条消息往 stderr 吐 sessionId；
 *   - 同一个修复被复制粘贴交付两次，守卫代码被写了两遍；
 *   - 只有 `<thinking>` 标签的行「删不掉」这种错误结论，让 1200 行死代码滞留数月。
 *
 * 规则：
 *   1. no-console      生产代码不得直接 console.*（一律走 logger）
 *   2. no-empty-catch  不得吞掉异常（空 catch 块 / 只 return 空的 catch）
 *
 * 用法：
 *   node scripts/architecture-guard.mjs                    # 检查，有违规则 exit 1
 *   node scripts/architecture-guard.mjs --update-allowlist  # 把当前违规写入白名单（基线）
 *   node scripts/architecture-guard.mjs --list              # 只打印，不失败（用于审计）
 *
 * 白名单 `scripts/architecture-allowlist.json` 按**文件**豁免，并且必须写明理由；
 * 新增违规文件不会自动进入白名单 —— 这是本门禁的意义所在。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// 支持用 MARKUS_GUARD_ROOT 指向夹具目录（供 architecture-guard 自测用）。
const ROOT = process.env['MARKUS_GUARD_ROOT'] ? resolve(process.env['MARKUS_GUARD_ROOT']) : process.cwd();

// 夹具模式：ROOT 是一个**合成夹具目录**（只含被测规则需要的若干文件）。
//
// 契约不变量（INVARIANT_RULES）断言的是**真实仓库**的属性 ——「必需文件存在，
// 且内部含指定结构」。在合成夹具里这些文件本就不存在，若照跑必然全红，
// 于是自测永远失败、且失败原因与被测规则无关。因此夹具模式下只跑
// 「路径级规则」（no-console / no-empty-catch / session-identity /
// event-reachability / write-gate …），契约不变量交由真实仓库运行（CI / 本地）强制。
//
// 注意：门禁**自检**（selfTestInvariants，用内置 fixtures 字符串验证检测器
// 不误报/不漏报）在夹具模式下仍然执行 —— 那是「门禁永远不该静默失效」的底线，
// 与 ROOT 无关。
const FIXTURE_MODE = Boolean(process.env['MARKUS_GUARD_ROOT']);
const ALLOWLIST_FILE = join(ROOT, 'scripts', 'architecture-allowlist.json');
const SCAN_ROOTS = ['packages'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'coverage', 'out']);

/** C9-A：`facts` 的唯一 SQL 写者（声明放在规则表之前，规则表在模块初始化时就要读它）。 */
const FACTS_SINGLE_WRITER = 'packages/org-manager/src/fact-service.ts';

// ── 第九刀 C9-C：阶段闭集的辅助函数 ──────────────────────────────────────────
//
// 判据取「`THREAD_STAGES` 数组里那七个字面值」，而不是「文件里出现过这个名字」：
// 注释、文档、其它地方的同名文字都不该被算进来。顺序一起比 —— 顺序就是文档顺序，
// 前端按它渲染图例，一端插一个另一端没插会立刻被这条规则抓到。
const THREAD_STAGE_ORDER = 'waiting_human|running|needs_evidence|in_verification|done|blocked_deps|failed';

function extractStageList(text) {
  const block = text.match(/THREAD_STAGES\s*=\s*\[([\s\S]*?)\]\s*as const/);
  if (!block) return null;
  return [...block[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
}

/** 去掉行注释与块注释：判定「实现体内有没有时钟/IO」时，注释里提到不算违规。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

/**
 * 「同步删除」是**一个语义**，不是一种写法。
 *
 * 第一版这条门禁只匹配 `rmSync(`，于是 `execSync('rm -rf ...')` 从缝里过去 ——
 * 门禁 30/30 全绿，请求路径照样把事件循环按住。模式列表就是「同一语义的全部已知
 * 写法」；结构断言（storage 内禁止文件删除、runner 必须 import fs/promises）才是
 * 不靠穷举的那一半，两者一起用。
 */
const SYNC_DELETE_PATTERNS = [
  /\brmSync\s*\(/,
  /\brmdirSync\s*\(/,
  /\bunlinkSync\s*\(/,
  /\bexecSync\s*\([^)]*\brm\s+-rf/,
  /\bexec\s*\([^)]*\brm\s+-rf/,
];

/** True when the (comment-stripped) text performs a synchronous filesystem delete. */
function hasSyncDelete(commentStrippedText) {
  return SYNC_DELETE_PATTERNS.some(re => re.test(commentStrippedText));
}

/**
 * 取一个方法/函数的近似实现体：从首次出现 `name(` 起，到花括号配平为止。
 *
 * 近似是有意的 —— 门禁只需要「这个方法体内有没有同步删除」，不需要真正的解析器。
 * 配平失败（找不到左花括号）返回 null，由调用方判红，而不是静默放过。
 */
function sliceMethod(commentStrippedText, name) {
  const start = commentStrippedText.indexOf(`${name}(`);
  if (start < 0) return null;
  const open = commentStrippedText.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < commentStrippedText.length; i++) {
    const ch = commentStrippedText[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return commentStrippedText.slice(start, i + 1);
    }
  }
  return null;
}

const updateAllowlist = process.argv.includes('--update-allowlist');
const listOnly = process.argv.includes('--list');

// ─── 契约级门禁（Invariant Guards）────────────────────────────────────────────
/**
 * 与上面「禁止式」规则（no-console / 空 catch / session-identity）不同，这里检查的是
 * **必须存在**的不变量，对应需求 req_236bca1ab0ca8ed425537bed 的两类回归：
 *
 *   1. `mailbox-claim-uniqueness` —— item 认领唯一性：
 *      「同一 mailbox item 同一时刻只能被一个 worker/实例持有」。它由三件事共同保证，
 *      任何一件被后续重构删掉，都会退回「多分身重复处理 + 空转让位」的线上事故：
 *        · 持久层 `claimItem` 必须是**原子条件更新**（`WHERE status='queued' AND 无有效租约`）；
 *        · 部分唯一索引 `uq_mailbox_agent_dedup` 必须存在（同一 agent+幂等键至多一行）；
 *        · core `dequeue` 必须**委托**持久层认领，而非「本地即胜」。
 *   2. `review-request-protected` —— review_request 受保护：
 *      · `CONSOLIDATION_PROTECTED_TYPES` 含 review_request（否则被预合并吞掉 → 评审永不执行）；
 *      · `UNICAST_WAKE_TYPES` 含 review_request（否则广播唤醒 N 个 worker 争抢同一 item）；
 *      · shared `isStrictStateItem()` 把 review_request 判为 strict-state（停机恢复不得误 drop）。
 *   3. `dependency-engine` —— 依赖引擎判死语义（对应缺陷 tsk_e991647e313fbe9a3b07a64f / 2026-09-12）：
 *      · 判定收敛到单一函数 `blockerVerdict()`，且区分「可恢复失败 / 终结失败」；
 *      · 不得回归 `cascadeFailDependents`（blocker 一 failed 就无条件级联判死）；
 *      · auto-fail 仅作用于 `blocked` 依赖方（写入前必须重读当前状态）；
 *      · 每次进入 failed 的系统转移都必须带非空 reason；
 *      · auto-fail 必须有自愈路径（依赖恢复后仅还原引擎自己判死的任务）。
 *      **规则组 id 必须稳定为 `dependency-engine`**：报警日志按 id 打标签，一旦这 5 条
 *      被挂到别的规则组（曾误挂 `review-request-protected`），定位时会把依赖缺陷误读成
 *      「与 review_request 无关的报错」，定位成本陡增。
 *
 * 设计要点：这类规则**不可白名单豁免**（没有 `allowed` 通道，命中即红）—— 并发正确性
 * 的底线不是「可以写理由绕过」的风格问题。并且每条检测器都自带**自检夹具**：门禁每次
 * 运行都会先拿「合规样本 / 违规样本」验证自己仍能命中，避免正则失效后静默放行（一个
 * 永远不会红的门禁比没有门禁更危险）。
 */
const INVARIANT_RULES = [
  // 「同一条流的阶段」此前在四个组件里各拼一次；这份规则锁住派生是**纯函数**、
  // 以及 core 与 web-ui 的闭集**不允许各自漂移**（漏一个 stage = 页面上出现空白徽章）。
  {
    id: 'thread-stage-closed-set',
    title: 'deriveStage 是纯函数，且前后端阶段枚举逐字一致',
    checks: [
      {
        file: 'packages/core/src/facts/derive-stage.ts',
        label: 'core 的 THREAD_STAGES 声明 7 个 stage（顺序即文档顺序）',
        hint: '派生闭集被改动 / 被删 → 前端按闭集渲染时漏项，或出现第 8 个未定义阶段',
        detect: t => extractStageList(t)?.join('|') === THREAD_STAGE_ORDER,
        fixtures: {
          ok: "export const THREAD_STAGES = [\n  'waiting_human',\n  'running',\n  'needs_evidence',\n  'in_verification',\n  'done',\n  'blocked_deps',\n  'failed',\n] as const;",
          bad: "export const THREAD_STAGES = ['waiting_human', 'running', 'done'] as const;",
        },
      },
      {
        file: 'packages/web-ui/src/lib/threadStage.ts',
        label: 'web-ui 的镜像与 core 逐字一致',
        hint: '前端枚举漂移 → 新增 stage 在界面上无文案（空白徽章），或前端编造服务端不会返回的值',
        detect: t => extractStageList(t)?.join('|') === THREAD_STAGE_ORDER,
        fixtures: {
          ok: "export const THREAD_STAGES = [\n  'waiting_human',\n  'running',\n  'needs_evidence',\n  'in_verification',\n  'done',\n  'blocked_deps',\n  'failed',\n] as const;",
          bad: "export const THREAD_STAGES = [\n  'waiting_human',\n  'running',\n  'needs_evidence',\n  'in_verification',\n  'done',\n  'blocked_deps',\n  'failed',\n  'saved',\n] as const;",
        },
      },
      {
        file: 'packages/core/src/facts/derive-stage.ts',
        label: '派生实现体内没有 IO / 时钟 / 随机（去掉注释后不含 Date.now / Math.random / prepare / fetch / readFile）',
        hint: '派生一旦能读时钟或读库，就不再可复现：同一份输入会给出两个答案，测试也就无从证明它',
        detect: t => !/Date\.now|Math\.random|\.prepare\(|fetch\(|readFileSync|readFile\(|process\.env/.test(stripComments(t)),
        fixtures: {
          ok: 'export function deriveStage(input) { return input.fsm.status === "failed" ? "failed" : "done"; }',
          bad: 'export function deriveStage(input) { const now = Date.now(); return input.fsm.status === "failed" ? "failed" : "done"; }',
        },
      },
      {
        file: 'packages/shared/src/facts/predicates.ts',
        label: '`task.completion_evidence` 仍在谓词闭集里（派生的证据谓词不能是孤儿字符串）',
        hint: '谓词改名 → 派生永远找不到证据，所有卡永久停在 needs_evidence',
        detect: t => t.includes("'task.completion_evidence'"),
        fixtures: {
          ok: "predicate: 'task.completion_evidence',",
          bad: "predicate: 'task.done',",
        },
      },
    ],
  },
  // 第九刀 C9-A：facts 的唯一写者必须存在，且真的写 facts。
  // 与路径级规则互补：那条拦住「第二个写者」，这条拦住「唯一的写者被
  // 重构成了不可写的空实现」—— 两个方向都松不得。
  {
    id: 'facts-single-writer',
    title: 'facts 的唯一 SQL 写者存在，且真的包含写语句',
    checks: [
      {
        file: FACTS_SINGLE_WRITER,
        label: 'FactService 实现里同时存在 INSERT INTO facts 与 UPDATE facts',
        hint: '唯一写者丢失了写语句 → facts 永远写不进去（或改由别处写，违背单写者不变量）',
        detect: t => /INSERT\s+INTO\s+facts\b/i.test(t) && /UPDATE\s+facts\b/i.test(t),
        fixtures: {
          ok: "this.db.prepare('INSERT INTO facts (id) VALUES (?)').run(id); this.db.prepare('UPDATE facts SET superseded_by = ? WHERE id = ?').run(a, b);",
          bad: "this.db.prepare('SELECT * FROM facts').all();",
        },
      },
      // T9 6a：策略列必须由写者落，不能靠列 DEFAULT 静默生成（否则忘填的写者
      // 会被悄悄记成 team/active/index，台账就开始说谎）。
      {
        file: FACTS_SINGLE_WRITER,
        label: 'fact 写入携带六个策略列（scope_kind/scope_id/visibility/state/ttl_ms/injection）',
        hint: 'INSERT 丢掉策略列 → 行靠 DEFAULT 或 NULL 落库；策略就不再是数据，而是运气',
        detect: t =>
          /INSERT\s+INTO\s+facts[\s\S]*?scope_kind[\s\S]*?state[\s\S]*?injection/.test(t) &&
          /facts_state_transition|state = CASE WHEN state = 'draft'/.test(t),
        fixtures: {
          ok: "INSERT INTO facts (id, scope_kind, state, injection) VALUES (?,?,?,?); UPDATE facts SET state = CASE WHEN state = 'draft' AND ? = 'pass' THEN 'active' ELSE state END WHERE id = ?",
          bad: "INSERT INTO facts (id) VALUES (?);",
        },
      },
    ],
  },
  // T9 6a：knowledge.md 是导出物（claims 的投影）—— admin REST 不得再直写它。
  // 先例：C9-A 用「唯一写者」拦第二个 SQL 写者；这一条拦第二个**文件**写者。
  {
    id: 'no-admin-knowledge-write',
    title: 'admin REST 不得绕过 claims 直写 knowledge.md',
    checks: [
      {
        file: 'packages/org-manager/src/api-server.ts',
        label: 'api-server 不再调用 updateLongTermMemory（knowledge.md 直接写入口已封）',
        hint: '恢复这条调用 = knowledge.md 又有第二个写者，claims 与文件可以互相打脸',
        detect: t => !/updateLongTermMemory\s*\(/.test(t),
        fixtures: {
          ok: "this.json(res, 410, { error: 'knowledge.md is a derived export of claims' });",
          bad: "const r = await agent.updateLongTermMemory(key, content);",
        },
      },
    ],
  },
  // 第九刀 C9-E：终态钩子只能有一个执行点。
  //
  // 「提交评审必须有完成证据」「agent 打回必须有驳回理由」这两条不变量住在 TaskService ——
  // 它是 agent 工具与 REST 两条入口的**唯一**公共路径。若哪天把它们搬到工具层，
  // REST 调用就会绕过它们（同一个不变量两个执行点 = R2），而且不会有人注意到。
  {
    id: 'terminal-hook-single-point',
    title: '两个终态钩子只在 TaskService 判定，工具层不得另写一份',
    checks: [
      {
        file: 'packages/org-manager/src/task-service.ts',
        label: 'TaskService 同时持有两个钩子的判定（completion_evidence + rejection_reason）',
        hint: '某个钩子被删/被移走 → 提交或打回又可以用口语走通，这正是 C9-E 要关掉的门',
        detect: t =>
          t.includes("predicate: 'task.completion_evidence'") &&
          t.includes("predicate: 'task.rejection_reason'"),
        fixtures: {
          ok: "queryActive({ subjectKind: 'task', subjectId: id, predicate: 'task.completion_evidence' });\n  queryActive({ subjectKind: 'task', subjectId: id, predicate: 'task.rejection_reason' });",
          bad: "queryActive({ subjectKind: 'task', subjectId: id, predicate: 'task.completion_evidence' });",
        },
      },
      {
        file: 'packages/core/src/tools/fact-tools.ts',
        label: '工具层没有第二份钩子（不自己查 completion_evidence 做准入）',
        hint: '工具层重新长出准入判定 → REST 与 agent 两条入口开始给出不同答案',
        detect: t => t.includes('fact_verify') && !/predicate:\s*'task\.completion_evidence'/.test(t),
        fixtures: {
          ok: "name: 'fact_verify', predicate: 'task.completion_evidence',".replace("predicate: 'task.completion_evidence',", 'subject_kind: SUBJECT_KINDS,'),
          bad: "name: 'fact_verify', predicate: 'task.completion_evidence',",
        },
      },
    ],
  },
  // 第九刀 C9-D：Inbox 的成员判定只能有一处实现。这条锁住两个方向 ——
  //   ① 派生层丢掉「无 action ⇒ 丢弃」这条铁律（Inbox 立刻退化成"看着热闹没人能动"）；
  //   ② 呈现层重新长出「谁该进队列」的判定（回到同一事实多个写者的老路）。
  {
    id: 'inbox-single-derivation',
    title: 'Inbox 的成员/去重只在 deriveInbox 决定，无 action 的行必须被丢弃',
    checks: [
      {
        file: 'packages/web-ui/src/lib/deriveInbox.ts',
        label: '派生层仍构造 `subjectKind:subjectId:needKind` 的键，且仍记录 no_action 丢弃',
        hint: '去重键或丢弃规则被删 → 同一件事出现多次，或不可行动的红灯回到列表里',
        detect: t =>
          /\$\{subjectKind\}:\$\{subjectId\}:\$\{needKind\}/.test(t) &&
          /reason:\s*'no_action'/.test(t),
        fixtures: {
          ok: 'export function dedupeKey(a, b, c) { return `${subjectKind}:${subjectId}:${needKind}`; }\n  dropped.push({ source: \'approval\', ref: id, reason: \'no_action\' });',
          bad: 'export function dedupeKey(a, b, c) { return `${subjectKind}:${subjectId}:${needKind}`; }',
        },
      },
      {
        file: 'packages/web-ui/src/lib/attentionQueue.ts',
        label: '呈现层只委托 deriveInbox，不再按状态过滤 / 自己维护实体→行映射',
        hint: '呈现层重新判定成员 → 同一「需要人做什么」的事实有了第二个写者，客户端一多就各自漂移',
        detect: t =>
          t.includes('deriveInbox(') &&
          !/\bstatus\s*[!=]==?\s*'/.test(stripComments(t)) &&
          !/byEntity|entityKeysOf|dedupeKey\s*\(/.test(stripComments(t)),
        fixtures: {
          ok: "const { items } = deriveInbox(snapshot, ports, { lastSeenAt });\nreturn items.map(toRow);",
          bad: "for (const a of approvals) { if (a.status !== 'pending') continue; rows.push(a); }\nconst { items } = deriveInbox(snapshot, ports);",
        },
      },
    ],
  },
  {
    id: 'mailbox-claim-uniqueness',
    title: 'item 认领唯一性（原子条件更新 + 幂等唯一键 + core 委托认领）',
    checks: [
      {
        file: 'packages/storage/src/sqlite-storage.ts',
        label: 'claimItem = 「status=queued 且无有效租约」保护的原子条件更新',
        hint: '认领不再是原子条件更新 → 多个 worker / 实例可同时持有同一 item（重复处理、重复收口）',
        detect: t => /claimItem\([\s\S]{0,800}?SET\s+status\s*=\s*'processing'[\s\S]{0,400}?AND\s+status\s*=\s*'queued'/.test(t),
        fixtures: {
          ok: "claimItem(id, ownerId, leaseUntil, nowIso) { UPDATE mailbox_items SET status='processing', claimed_by=? WHERE id=? AND status='queued' AND (claimed_by IS NULL OR lease_until < ?) }",
          bad: "claimItem(id, ownerId) { UPDATE mailbox_items SET status='processing', claimed_by=? WHERE id=? }",
        },
      },
      {
        file: 'packages/storage/src/sqlite-storage.ts',
        label: 'items 幂等唯一键 uq_mailbox_agent_dedup 存在（部分唯一索引）',
        hint: '缺唯一键 → 重复投递会落第二行，「同一 (agent, task, round) 至多一条」被破坏',
        detect: t => /CREATE UNIQUE INDEX IF NOT EXISTS uq_mailbox_agent_dedup/.test(t),
        fixtures: {
          ok: 'CREATE UNIQUE INDEX IF NOT EXISTS uq_mailbox_agent_dedup ON mailbox_items(agent_id, dedup_key) WHERE dedup_key IS NOT NULL;',
          bad: 'CREATE INDEX IF NOT EXISTS idx_mailbox_agent ON mailbox_items(agent_id);',
        },
      },
      {
        file: 'packages/core/src/mailbox.ts',
        label: 'dequeue 认领委托持久层 claimItem（> 本地即胜），败者必须让位',
        hint: '取件不再委托原子认领 → 各分身「本地即胜」，同一 item 被重复处理',
        detect: t => /if\s*\(!this\.persistence\?\.claimItem\)/.test(t)
          && /this\.tryClaim\(/.test(t)
          && /claimContested/.test(t),
        fixtures: {
          ok: "if (!this.persistence?.claimItem) { /* 旧路径：本地即胜 */ } if (!this.tryClaim(candidate)) { log.info('x', { event: MAILBOX_OBSERVABILITY_EVENTS.claimContested }); continue; }",
          bad: 'const [item] = this.queue.splice(idx, 1); item.status = "processing"; return item;',
        },
      },
    ],
  },
  {
    id: 'review-request-protected',
    title: 'review_request 受保护（禁预合并 + 单播唤醒 + strict-state 判定一致）',
    checks: [
      {
        file: 'packages/core/src/mailbox.ts',
        label: 'CONSOLIDATION_PROTECTED_TYPES 含 review_request',
        hint: 'review_request 被移出受保护集合 → 会被 consolidateGroup 合并进 informational item，评审可能永不执行',
        detect: t => /CONSOLIDATION_PROTECTED_TYPES[^;]*=\s*new Set(?:<[^>]*>)?\s*\(\[[\s\S]{0,300}?['"]review_request['"]/.test(t),
        fixtures: {
          ok: "private static readonly CONSOLIDATION_PROTECTED_TYPES = new Set(['human_chat', 'review_request']);",
          bad: "private static readonly CONSOLIDATION_PROTECTED_TYPES = new Set(['human_chat']);",
        },
      },
      {
        file: 'packages/core/src/mailbox.ts',
        label: 'UNICAST_WAKE_TYPES 含 review_request（单播唤醒，不广播）',
        hint: '单播唤醒缺失 → 广播唤醒 N 个 worker 争抢同一 item，败者让位空转',
        detect: t => /UNICAST_WAKE_TYPES[^=]*=\s*new Set(?:<[^>]*>)?\s*\(\[[\s\S]{0,300}?['"]review_request['"]/.test(t),
        fixtures: {
          ok: "const UNICAST_WAKE_TYPES: ReadonlySet<MailboxItemType> = new Set<MailboxItemType>(['review_request']);",
          bad: 'const UNICAST_WAKE_TYPES: ReadonlySet<MailboxItemType> = new Set<MailboxItemType>([]);',
        },
      },
      {
        file: 'packages/shared/src/types/mailbox.ts',
        label: 'routeMailboxItem 把 review_request 判为 strict-state（registry 表）',
        hint: 'shared strict-state 语义与 core 受保护集合不一致 → 停机恢复会误 drop 未完成的评审请求',
        // 2026-11-10: 这条原先直接 grep `isStrictStateItem()` 函数体里的字面量
        // 'review_request'。cut1 把该函数改成委托 `routeMailboxItem(item).strictState`
        // （一个判别位、一个执行点）之后，函数体里就不再有字面量了 —— 守卫随即红在
        // 「实现形状变了」而不是「不变量破了」。检测目标因此改指向**新的单一事实源**：
        // 类型注册表里 review_request 那一行。仍然是行为等价的断言（strictState 真值
        // 来自这张表），且 bad 夹具证明它依旧会咬人。
        detect: t => /review_request:\s*\{[^\n]*strictState:\s*true/.test(t),
        fixtures: {
          ok: "  review_request:       { label: 'Review Request', category: 'task', icon: '👀', policy: { priority: 1, invokesLLM: true, affinity: ['task'], dedupePerRound: true, triageStaleDrop: false, backgroundWork: false, strictState: true } },",
          bad: "  review_request:       { label: 'Review Request', category: 'task', icon: '👀', policy: { priority: 1, invokesLLM: true, affinity: ['task'], dedupePerRound: true, triageStaleDrop: false, backgroundWork: false, strictState: false } },",
        },
      },
    ],
  },
  {
    id: 'dependency-engine',
    title: '依赖引擎判死语义（禁「瞬时 failed 即判死」+ 可自愈 + reason 可追溯）',
    checks: [
      {
        file: 'packages/org-manager/src/task-service.ts',
        label: '依赖判定收敛到单一函数 blockerVerdict（且区分可恢复/终结）',
        hint: '判定不再是单一函数、或不再区分 failed-recoverable / failed-terminal → 要么瞬时失败就误杀依赖方，要么永远不释放依赖方（本缺陷两端都会复发）',
        detect: t => /private blockerVerdict\(blockerId: string[\s\S]{0,6000}?'failed-recoverable'[\s\S]{0,1200}?'failed-terminal'/.test(t),
        fixtures: {
          ok: "private blockerVerdict(blockerId: string, now = Date.now()) { const status = blocker.status; if (status !== 'failed') return { kind: 'waiting' }; if (failedForMs < grace) return { kind: 'failed-recoverable' }; return { kind: 'failed-terminal' }; }",
          bad: "private blockerVerdict(blockerId: string) { return this.tasks.get(blockerId)?.status === 'failed' ? { kind: 'dead' } : { kind: 'waiting' }; }",
        },
      },
      {
        file: 'packages/org-manager/src/task-service.ts',
        label: '无「blocker 一 failed 就级联判死」的路径（cascadeFailDependents 不得回归）',
        hint: '无条件级联判死回归 → 瞬时 failed 的 blocker（provider/超时类）会立刻杀掉全部阻塞中的依赖方',
        detect: t => !/cascadeFailDependents/.test(t),
        fixtures: {
          ok: "private checkDependentTasks(cause: Task) { if (task.status === 'blocked') this.evaluateBlockedDependent(task); }",
          bad: "private checkDependentTasks(finishedTask: Task) { if (finishedTask.status === 'failed') { this.cascadeFailDependents(finishedTask); return; } }",
        },
      },
      {
        file: 'packages/org-manager/src/task-service.ts',
        label: 'auto-fail 仅作用于 blocked 依赖方（写入前重读现状）',
        hint: '缺少写入前的 status===\'blocked\' 重读 → 陈旧判定可能落在已 in_progress / review 的依赖方上（2026-09-12 事故的第二种形态）',
        detect: t => /private autoFailBlockedDependent\(task: Task[\s\S]{0,4000}?current\.status !== 'blocked'/.test(t),
        fixtures: {
          ok: "private autoFailBlockedDependent(task: Task, verdict: BlockerVerdict) { const current = this.tasks.get(task.id); if (!current || current.status !== 'blocked') { return; } this.updateTaskStatus(task.id, 'failed', undefined, true, false, 'system', reason); }",
          bad: "private autoFailBlockedDependent(task: Task) { this.updateTaskStatus(task.id, 'failed'); }",
        },
      },
      {
        file: 'packages/org-manager/src/task-service.ts',
        label: '每次进入 failed 的系统转移都带非空 reason（可追溯）',
        hint: '存在不传 reason 的 failed 转移 → 状态史 reason 为空，事后无法从记录复现因果（同一个坑已经踩过一次）',
        detect: t => {
          const slices = [];
          let i = t.indexOf('this.updateTaskStatus(');
          while (i >= 0) {
            slices.push(t.slice(i, i + 420));
            i = t.indexOf('this.updateTaskStatus(', i + 1);
          }
          return slices
            .filter(s => /'failed'/.test(s))
            .every(s => /'system',\s*[^)\s]/.test(s));
        },
        fixtures: {
          ok: "this.updateTaskStatus(taskId, 'failed', undefined, false, false, 'system', `Execution failed: ${reason}`);",
          bad: "this.updateTaskStatus(taskId, 'failed');",
        },
      },
      {
        file: 'packages/org-manager/src/task-service.ts',
        label: 'auto-fail 可自愈（依赖恢复时自动还原，且仅还原引擎自己判死的任务）',
        hint: '缺少自愈路径 → 依赖恢复后依赖方永久滞留 failed，必须人工裁决 + 重启（2026-09-12 的恢复链）',
        detect: t => /recoverAutoFailedDependent\(task: Task\)[\s\S]{0,4000}?isDependencyAutoFailed\(task\)/.test(t)
          && /DEPENDENCY_AUTO_FAIL_MARK[\s\S]{0,400}?DEPENDENCY_AUTO_RECOVER_MARK/.test(t),
        fixtures: {
          ok: "const DEPENDENCY_AUTO_FAIL_MARK = '[dependency-auto-fail]'; const DEPENDENCY_AUTO_RECOVER_MARK = '[dependency-auto-recover]'; private recoverAutoFailedDependent(task: Task) { if (!this.isDependencyAutoFailed(task)) return; }",
          bad: "private recoverAutoFailedDependent(task: Task) { this.updateTaskStatus(task.id, 'in_progress'); }",
        },
      },
    ],
  },
  {
    id: 'work-unit-single-writer',
    title: 'WorkUnit 单一写者（唯一 SQL 写点 / 唯一矩阵定义 / 唯一 ref 生成器）',
    checks: [
      {
        file: 'packages/storage/src/sqlite-storage.ts',
        label: 'work_units 表 + uq_work_units_ref 唯一索引存在（幂等键由索引裁决）',
        hint: '缺唯一索引 → 并发 ensure 同一 ref 会长出两行 WU，同一个执行纪元有两张身份证',
        detect: (t) =>
          /CREATE TABLE IF NOT EXISTS work_units/.test(t) &&
          /CREATE UNIQUE INDEX IF NOT EXISTS uq_work_units_ref ON work_units\(ref\)/.test(t),
        fixtures: {
          ok: 'CREATE TABLE IF NOT EXISTS work_units ( id TEXT PRIMARY KEY, ref TEXT NOT NULL );\nCREATE UNIQUE INDEX IF NOT EXISTS uq_work_units_ref ON work_units(ref);',
          bad: 'CREATE TABLE IF NOT EXISTS work_units ( id TEXT PRIMARY KEY, ref TEXT NOT NULL );\nCREATE INDEX IF NOT EXISTS idx_work_units_ref ON work_units(ref);',
        },
      },
      {
        file: 'packages/storage/src/sqlite-storage.ts',
        label: 'ensure = ON CONFLICT(ref) DO NOTHING 的原子幂等插入（不是先查后插）',
        hint: '先查后插在并发下两个 worker 都会看到「不存在」→ 要么两行、要么抛唯一键错误打断业务',
        detect: (t) =>
          /INSERT INTO work_units[\s\S]{0,600}?ON CONFLICT\(ref\) DO NOTHING/.test(t),
        fixtures: {
          ok: "this.db.prepare('INSERT INTO work_units (id, ref) VALUES (?, ?) ON CONFLICT(ref) DO NOTHING').run(id, ref);",
          bad: "const existing = this.getByRef(ref); if (existing) return existing; this.db.prepare('INSERT INTO work_units (id, ref) VALUES (?, ?)').run(id, ref);",
        },
      },
      {
        file: 'packages/storage/src/sqlite-storage.ts',
        label: 'transition = 乐观并发条件更新（WHERE id = ? AND status = ?）',
        hint: '无条件 UPDATE → 读到 running 却被别人先改成 terminated 时，会把终态覆盖回 running',
        detect: (t) =>
          /UPDATE work_units SET[\s\S]{0,600}?WHERE id = \? AND status = \?/.test(t),
        fixtures: {
          ok: "this.db.prepare(`UPDATE work_units SET status = ? WHERE id = ? AND status = ?`).run(to, id, from);",
          bad: "this.db.prepare(`UPDATE work_units SET status = ? WHERE id = ?`).run(to, id);",
        },
      },
      {
        file: 'packages/shared/src/work-unit.ts',
        label: 'WU_TRANSITIONS 矩阵单一定义，且 archived 是终态（不可复活）',
        hint: '矩阵缺项或允许 archived→running → 归档变成可撤销的装饰，历史读数开始漂移',
        detect: (t) =>
          /WU_TRANSITIONS[\s\S]{0,900}?archived:\s*\[\s*\]/.test(t) &&
          /running:\s*\[\s*'idle'/.test(t),
        fixtures: {
          ok: "export const WU_TRANSITIONS = { running: ['idle', 'paused_budget', 'terminated'], idle: ['running'], paused_budget: ['running'], terminated: ['archived'], archived: [] };",
          bad: "export const WU_TRANSITIONS = { running: ['idle'], idle: ['running'], paused_budget: ['running'], terminated: ['archived'], archived: ['running'] };",
        },
      },
      {
        // C7-B：名字里的 turn 就是约束 —— 只读内存里的回合 ref，禁止用库查询实现。
        // 库里只有历史，没有「当前」；按 agentId 反查得到的是错的那一条（父链静默挂错）。
        file: 'packages/core/src/agent-manager.ts',
        label: 'turnWorkUnitRef 只读内存回合 ref（禁止库查询实现）',
        hint: '按 agentId 去库里反查「当前 WU」在结构上无法成立 → 会把子 WU 挂到历史里某条旧 WU 上',
        detect: (t) => {
          const m = t.match(/turnWorkUnitRef\(agentId: string\): string \| null \{([\s\S]*?)\n  \}/);
          if (!m) return false;
          return !/listByAgent|SELECT|\.repo\./.test(m[1]);
        },
        fixtures: {
          ok: "turnWorkUnitRef(agentId: string): string | null {\n    const agent = this.agents.get(agentId);\n    return agent ? agent.turnWorkUnitRef() : null;\n  }",
          bad: "turnWorkUnitRef(agentId: string): string | null {\n    const rows = this.repo.listByAgent(agentId);\n    return rows[0]?.ref ?? null;\n  }",
        },
      },
      {
        // 消费者侧：生产者只许调 service，不许自己写 SQL。命中即红。
        file: 'packages/org-manager/src/task-service.ts',
        label: 'task-service 不自己写 work_units（唯一写者在 storage 层）',
        hint: '第二个 SQL 写者 → 绕过矩阵与唯一索引，WU 状态开始有两个真相',
        detect: (t) => !/(INSERT INTO work_units|UPDATE work_units)/.test(t),
        fixtures: {
          ok: "this.workUnitService.ensure({ ref: WORK_UNIT_REF.task(task.id, round) });",
          bad: "this.db.prepare('UPDATE work_units SET status = ? WHERE ref = ?').run('idle', ref);",
        },
      },
      {
        file: 'packages/org-manager/src/api-server.ts',
        label: 'api-server 不自己写 work_units / 不自己写 work_unit 迁移行',
        hint: '入口直接写表 → 建实体与建引用的顺序不再受控，可能造出悬空引用',
        detect: (t) =>
          !/(INSERT INTO work_units|UPDATE work_units)/.test(t) &&
          !/entityType:\s*'work_unit'/.test(t),
        fixtures: {
          ok: "units.ensure({ ref }); units.linkMailboxItem(itemId, ref);",
          bad: "this.db.prepare('INSERT INTO work_units (id, ref) VALUES (?, ?)').run(id, ref);",
        },
      },
    ],
  },
];

/**
 * 删除异步化（req: 团队/成员删除改为后台异步清理）：
 *
 * 判据：**删除请求路径上不允许出现同步递归删除**。`rmSync(recursive)` 是「一轮
 * 同步系统调用」，期间单线程事件循环不返回 —— 一个含 worktrees 的成员家目录
 * （实测 196 万文件）会让整站请求排队。所以：
 *   · 团队删除语义的唯一家 `org-service.ts` 不得再出现 `rmSync(`；
 *   · 后台执行者 `deletion-job-service.ts` 必须走 `node:fs/promises` 且不得 `rmSync(`；
 *   · `api-server.ts` 的团队 DELETE 必须把活记到删除任务并回 202，
 *     而不是等删完再 `json(200)`。
 *
 * 证伪：把任一删除换回 `rmSync` / 把 202 改回等完成 ⇒ 本规则红。
 */
INVARIANT_RULES.push({
  id: 'deletion-no-sync-rm',
  title: '删除路径不得同步递归删除',
  checks: [
    {
      file: 'packages/org-manager/src/org-service.ts',
      label: '团队删除语义不再含同步递归删除',
      hint: '同步递归删目录会占满事件循环 → 全站卡死（本次需求的根因）',
      detect: t => !hasSyncDelete(t),
      fixtures: {
        ok: 'await rm(teamDir, { recursive: true, force: true });',
        bad: 'rmSync(teamDir, { recursive: true, force: true });',
      },
    },
    {
      file: 'packages/org-manager/src/deletion-job-service.ts',
      label: '后台删除执行者走 fs/promises 且不含同步删除',
      hint: '后台 runner 一旦退回同步删除，事件循环同样被按住',
      detect: t => /node:fs\/promises/.test(t) && !hasSyncDelete(t),
      fixtures: {
        ok: "import { rm } from 'node:fs/promises';\nawait rm(p, { recursive: true, force: true });",
        bad: "import { rmSync } from 'node:fs';\nrmSync(p, { recursive: true, force: true });",
      },
    },
    {
      file: 'packages/org-manager/src/api-server.ts',
      label: '团队 DELETE 把重活记到删除任务（不 await 整棵目录再回 200）',
      hint: '请求路径等待删除完成 = 全站排队；应写任务行后 202',
      // 只断言团队 DELETE 那一段：本文件别处还有启动期孤儿清理的 rmSync，
      // 整文件禁止会制造假红（假红和假绿一样会让人不再相信门禁）。
      // 形状变了（team DELETE 的 `status` 从恒定值改为「只在真有 job 时出现」，
      // 见 req 收口卡第 2 项），断言跟着新形状走，判据没变：
      // ①真的把活记成 job 并回 202（不是等删完回 200） ②请求路径窗口内没有同步删除
      // ③没有 job 时不谎报 pending（`status` 必须是有条件的）。
      detect: t => {
        const cleaned = stripComments(t);
        const anchor = cleaned.indexOf('await this.orgService.deleteTeam(');
        const window = anchor >= 0 ? cleaned.slice(Math.max(0, anchor - 2000), anchor + 1800) : cleaned;
        return (
          anchor >= 0 &&
          /this\.json\(res, 202, \{[\s\S]{0,300}?jobId: jobId \?\? null/.test(window) &&
          /\.\.\.\(jobId \? \{ status: 'pending' \} : \{\}\)/.test(window) &&
          !hasSyncDelete(window)
        );
      },
      fixtures: {
        ok: "({ jobId } = await this.orgService.deleteTeam(teamId, deleteMembers, { purgeFiles }));\n      this.json(res, 202, { deleted: true, purgedFiles: purgeFiles, jobId: jobId ?? null, ...(jobId ? { status: 'pending' } : {}) });",
        bad: "await this.orgService.deleteTeam(teamId, deleteMembers, { purgeFiles });\n      this.json(res, 200, { deleted: true, purgedFiles: purgeFiles });",
      },
    },
    {
      // 真实漏网点：这条规则第一版只匹配 `rmSync(`，于是本文件的
      // `execSync('rm -rf ...')` 同步删目录从缝里过去了 —— 门禁 30/30 全绿，
      // 请求路径照样阻塞事件循环。绿只代表「没匹配到模式」。
      file: 'packages/org-manager/src/routes/skills.ts',
      label: '技能卸载不再同步删目录（走删除任务，202 受理）',
      hint: "execSync('rm -rf') 与 rmSync 同一语义：都是把事件循环按住",
      detect: t => {
        const cleaned = stripComments(t);
        const anchor = cleaned.indexOf('/api/skills/installed/');
        const window = anchor >= 0 ? cleaned.slice(anchor, anchor + 4000) : cleaned;
        return /requestPathDeletion\s*\(/.test(t) && !hasSyncDelete(window);
      },
      fixtures: {
        ok: "server.orgService.requestPathDeletion('default', 'skill', [targetDir], { labels: [name] });",
        bad: 'execSync(`rm -rf "${targetDir}"`, { timeout: 10000 });',
      },
    },
    {
      // 历史事故点：成员 agent 家目录（含 worktrees，实测单目录 196 万文件）正是在这里
      // 被同步删掉的。旧规则一条都没覆盖 agent-manager —— 门禁绿，事故点裸奔。
      // 注意本文件仍有 rmSync（`purgeOrphanedAgentDirs`，启动路径，卡外范围）：
      // 所以只断言**删除入口本身**走 fs/promises，而不是整文件禁止。
      file: 'packages/core/src/agent-manager.ts',
      label: 'agent 删除入口 purgeAgentDataDir 走 fs/promises，不含同步删除',
      hint: '成员家目录大小不可控；同步删除 = 全站卡死的历史事故点',
      detect: t => {
        const body = sliceMethod(stripComments(t), 'purgeAgentDataDir');
        return (
          /import\s*\{\s*rm\s*\}\s*from\s*'node:fs\/promises'/.test(t) &&
          body !== null &&
          body.length > 0 &&
          !hasSyncDelete(body)
        );
      },
      fixtures: {
        ok: "import { rm } from 'node:fs/promises';\n  async purgeAgentDataDir(agentId) {\n    await rm(dir, { recursive: true, force: true });\n  }",
        bad: "import { rmSync } from 'node:fs';\n  async purgeAgentDataDir(agentId) {\n    rmSync(dir, { recursive: true });\n  }",
      },
    },
    {
      // 结构断言，不靠穷举命令变体：repo 只碰 DB。删目录只允许发生在删除 runner 内，
      // 且路径来自已校验列。这条比「再补几个正则」更难绕过。
      file: 'packages/storage/src/sqlite-storage.ts',
      label: '存储层不直接删文件系统（repo 只碰 DB）',
      hint: '持久化层一旦能删目录，删除的唯一写者就不再是 DeletionJobService',
      detect: t => !hasSyncDelete(t) && !/from\s+'node:fs\/promises'/.test(t),
      fixtures: {
        ok: "import { mkdirSync, existsSync } from 'node:fs';",
        bad: "import { rmSync } from 'node:fs';\nrmSync(path, { recursive: true });",
      },
    },
  ],
});

/** 门禁自检：每条检测器都必须「命中违规样本、放过合规样本」。 */
function selfTestInvariants() {
  const failures = [];
  for (const rule of INVARIANT_RULES) {
    for (const c of rule.checks) {
      if (typeof c.detect !== 'function' || !c.fixtures) {
        failures.push({ rule: rule.id, detail: `${c.file} 的检测器缺少 detect/fixtures` });
        continue;
      }
      if (!c.detect(c.fixtures.ok)) {
        failures.push({ rule: rule.id, detail: `${c.label} —— 检测器误报合规样本（规则过严，会误红）` });
      }
      if (c.detect(c.fixtures.bad)) {
        failures.push({ rule: rule.id, detail: `${c.label} —— 检测器漏过违规样本（规则失效，会静默放行）` });
      }
    }
  }
  return failures;
}

/** 在真实源码上执行契约不变量检查。命中 = 违规（无白名单豁免）。
 *  夹具模式（MARKUS_GUARD_ROOT）下跳过：见 FIXTURE_MODE 处说明。 */
function checkInvariants() {
  if (FIXTURE_MODE) return [];
  const out = [];
  for (const rule of INVARIANT_RULES) {
    for (const c of rule.checks) {
      const abs = join(ROOT, c.file);
      if (!existsSync(abs)) {
        out.push({ rule: rule.id, file: c.file, label: c.label, hint: `必需文件缺失：${c.file}` });
        continue;
      }
      if (!c.detect(readFileSync(abs, 'utf-8'))) {
        out.push({ rule: rule.id, file: c.file, label: c.label, hint: c.hint });
      }
    }
  }
  return out;
}

const invariantChecksTotal = INVARIANT_RULES.reduce((n, r) => n + r.checks.length, 0);

/**
 * 每条规则的作用域。
 *
 * 关键决策：`no-empty-catch` 只在**服务端**（core / org-manager）强制。
 * UI（web-ui）里大量 `catch { /* ignore *\/ }` 是渲染/请求的兜底，吞掉它不会
 * 让生产故障变得不可排查；而服务端静默吞错正是今天「会话失忆」能潜伏数月的根因，
 * 所以只在那里设硬门禁——**规则要打在真正出事的地方**，否则只会被白名单稀释。
 */
const RULE_SCOPE = {
  // 服务端运行时必须走 logger：一条漏下的 console.error 只在服务端才是事故
  // （本次实际抓到 12 处 [HM]/[PMC] 调试打印）。CLI / 浏览器扩展的 console 是
  // 面向用户的输出通道，不属于违规。
  'no-console': (relPath) => /^packages\/(core|org-manager)\//.test(relPath),
  'no-empty-catch': (relPath) => /^packages\/(core|org-manager)\//.test(relPath),
  // 会话身份契约只在「服务端入口层」强制（core/org-manager 的 src）。
  'session-identity': (relPath) => /^packages\/(core|org-manager)\/src\//.test(relPath),
  // 事件可达性：所有服务端 src 都可能订阅 agent 级事件（cli 广播 / org-manager 自愈）。
  'event-reachability': (relPath) => /^packages\/(core|org-manager|cli|comms)\/src\//.test(relPath),
  // 写门禁：只针对 shell 工具的接线点。
  'write-gate': (relPath) => relPath === 'packages/core/src/tools/shell.ts',
  // facts 单写者：所有服务端 src 都可能成为「第二个写者」，所以全量扫。
  'facts-single-writer': (relPath) => /^packages\/[^/]+\/src\//.test(relPath),
  // C9-B：「在跑」只能由 work_units 回答 —— 全仓（含 UI / 服务端 / CLI）适用。
  'no-activity-liveness': (relPath) => /^packages\/[^/]+\/src\//.test(relPath),
  // C9 收尾：身份字符串只有一个建造者 —— 全仓服务端 src 适用（排除 builders 在检测器内）。
  'identity-string-single-builder': (relPath) => /^packages\/[^/]+\/src\//.test(relPath),
  // C10-0E：append-only —— 全仓 src 适用（与 facts-single-writer 同口径）。
  'activities-append-only': (relPath) => /^packages\/[^/]+\/src\//.test(relPath),
  // C10-0C：复活守卫 —— 任何包的 src 都不得长出孤儿表读写路径。
  'no-orphan-marketplace': (relPath) => /^packages\/[^/]+\/src\//.test(relPath),
  // C10-0G：复活守卫 —— 产品级每日身份审计机制已删，src 不得长回自动运行路径。
  'no-auto-identity-audit': (relPath) => /^packages\/[^/]+\/src\//.test(relPath),
};

/** 递归收集 packages/<pkg>/src/** 下的源码文件（只看 src，不看测试）。 */
function collectSources() {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        // 只扫各包的 src 目录
        if (entry.name === 'src' || full.includes(`${join('packages')}`)) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!/\.(ts|tsx|mts|cts)$/.test(entry.name)) continue;
      if (/\.d\.ts$/.test(entry.name)) continue;
      if (/packages\/[^/]+\/src\//.test(relative(ROOT, full).split(process.platform === 'win32' ? '\\' : '/').join('/'))) {
        files.push(full);
      }
    }
  };
  for (const root of SCAN_ROOTS) walk(join(ROOT, root));
  return files;
}

/**
 * C9-B：`scripts/` 下的运维脚本。
 *
 * 为什么单独收一遍：`SCAN_ROOTS` 只有 `packages`，于是「用 `ended_at` 判在跑」这条
 * 不变量在 `scripts/` 里**从来没被扫过** —— 上一轮正是漏在这里（`identity-audit.mjs`
 * 里有一条 `ended_at IS NULL` 判据，全仓 grep 时被当成通过）。只对这条规则补扫，
 * 不把 `no-console` 之类的产品规则套到工具脚本上。
 */
function collectScriptSources() {
  const dir = join(ROOT, 'scripts');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(mjs|js|ts)$/.test(e.name))
    // 门禁自身不算读路径：它的正则与自检夹具**必须**含违规字面量，扫自己只会自指。
    .filter(e => e.name !== 'architecture-guard.mjs')
    .map(e => join(dir, e.name));
}

/**
 * 规则 3：入口必须显式表态会话身份（第 0 步「会话身份契约」的静态门禁）。
 *
 * 背景：「同一会话后续请求看不到历史」反复出现的根因是——**入口没带会话身份**，
 * agent 于是静默开一个新会话。运行期已经有 unknown 告警，但那是事后；这里把它提前
 * 到提交前：调用 sendMessage / sendMessageStream / enqueueToMailbox 时，调用的
 * 参数里（含后续十几行，容许多行书写）必须出现会话身份字段之一：
 *   sessionHint | sessionId | dbSessionId | sessionRestore | channelKey
 *
 * 白名单按文件豁免（存量系统消息调用经人工确认后登记）；**新增的裸调用会被拦住**。
 */
const IDENTITY_CALL_RE = /\.(sendMessage|sendMessageStream|enqueueToMailbox|sendTaskExecution)\s*\(/;
const IDENTITY_TOKEN_RE = /sessionHint|sessionId|dbSessionId|sessionRestore|channelKey/;
function checkSessionIdentity(file, text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!IDENTITY_CALL_RE.test(lines[i])) continue;
    const window = lines.slice(i, Math.min(lines.length, i + 14)).join('\n');
    if (IDENTITY_TOKEN_RE.test(window)) continue;
    out.push({ rule: 'session-identity', line: i + 1, snippet: lines[i].trim().slice(0, 120) });
  }
  return out;
}

/**
 * 规则 4：event-reachability —— agent 私有 bus 事件必须先登记转发白名单（P0-1 类，P1-6 / G2）。
 *
 * 背景：`agent:incomplete` 在 agent 私有 bus 上 emit，唯一消费者订阅在 manager bus 上，
 * 转发白名单 `AGENT_FORWARDED_EVENTS` 漏登 → 该自愈路径从引入至今不可达，任务永久卡住。
 *
 * 判据（静态、可复核）：
 *   emit 域 ＝ 在「agent 私有 bus 发射者」文件中出现 `.emit('X'` 的事件名；
 *   订阅域 ＝ 上述文件**之外**、各包 src 中出现 `.on('X'` 的事件名；
 *   要求：X 必须出现在 AGENT_FORWARDED_EVENTS 白名单里。
 * 通用 EventEmitter 名（error/close/data/…）已排除，避免误报。
 */
const AGENT_BUS_EMITTER_FILES = new Set([
  'packages/core/src/agent.ts',
  'packages/core/src/attention.ts',
  'packages/core/src/mailbox.ts',
]);
const GENERIC_EMITTER_EVENTS = new Set([
  'error', 'close', 'data', 'end', 'exit', 'open', 'message', 'text', 'status', 'connection',
]);
const WHITELIST_SOURCE = 'packages/core/src/agent-manager.ts';
const EMIT_NAME_RE = /\.?emit\(\s*['"]([^'"]+)['"]/g;
const ON_NAME_RE = /\.on\(\s*['"]([^'"]+)['"]/g;

function collectAgentBusEmittedEvents() {
  const names = new Set();
  for (const relPath of AGENT_BUS_EMITTER_FILES) {
    const abs = join(ROOT, relPath);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'utf-8');
    for (const m of text.matchAll(EMIT_NAME_RE)) names.add(m[1]);
  }
  return names;
}

function loadForwardedEvents() {
  const abs = join(ROOT, WHITELIST_SOURCE);
  if (!existsSync(abs)) return null;
  const text = readFileSync(abs, 'utf-8');
  const block = text.match(/AGENT_FORWARDED_EVENTS\s*=\s*\[([\s\S]*?)\]\s*as const/);
  if (!block) return null;
  return new Set([...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
}

const AGENT_BUS_EVENTS = collectAgentBusEmittedEvents();
const FORWARDED_EVENTS = loadForwardedEvents();

function checkEventReachability(file, text) {
  const relPath = rel(file);
  if (AGENT_BUS_EMITTER_FILES.has(relPath)) return [];
  if (!FORWARDED_EVENTS) return []; // 白名单源缺失 → 不误报
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(ON_NAME_RE)) {
      const name = m[1];
      if (GENERIC_EMITTER_EVENTS.has(name)) continue;
      if (!AGENT_BUS_EVENTS.has(name)) continue;
      if (FORWARDED_EVENTS.has(name)) continue;
      out.push({ rule: 'event-reachability', line: i + 1, snippet: ".on('" + name + "') 未登记 AGENT_FORWARDED_EVENTS，订阅方永远收不到" });
    }
  }
  return out;
}

/**
 * 规则 6：facts-single-writer —— C9-A
 *
 * `facts` 的唯一写者是 `packages/org-manager/src/fact-service.ts`。任何其他
 * 服务端 src 文件里出现 `INSERT INTO facts` / `UPDATE facts`，就是一个「第二个写者」：
 * 两个写者 = 同一条结论两个当前值，而 supersede 历史会被静默绕过。
 *
 * 这不是代码风格，是不变量，所以它进 CI 而不是进 review 注释。
 */
function checkFactsSingleWriter(file, text) {
  const relPath = rel(file);
  if (!/^packages\/[^/]+\/src\//.test(relPath)) return [];
  if (relPath === FACTS_SINGLE_WRITER) return [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    // 注释里说“这点东西不许写”是**合法**的（而且应该鼓励）——只扫真语句。
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    const m = /\b(INSERT\s+INTO\s+facts|UPDATE\s+facts)\b/i.exec(raw);
    if (!m) continue;
    return [{
      rule: 'facts-single-writer',
      line: i + 1,
      snippet: `${m[1].toUpperCase()} 出现在非唯一写者文件 —— facts 只能由 ${FACTS_SINGLE_WRITER} 写（用 supersede，不得直写）`,
    }];
  }
  return [];
}

/**
 * 规则 5：write-gate —— shell 工具必须接入单一写门禁（P0-2 / G1）。
 * 若有人删掉 `assertShellWriteAllowed(` 调用，shell 重定向即可再次绕过写门禁。
 */
function checkShellWriteGate(file, text) {
  if (rel(file) !== 'packages/core/src/tools/shell.ts') return [];
  if (text.includes('assertShellWriteAllowed(')) return [];
  return [{ rule: 'write-gate', line: 1, snippet: 'shell_execute 未接入 assertShellWriteAllowed —— 写门禁可被 shell 绕过' }];
}

/** 规则 1：禁止 console.*（除白名单文件）。 */
function checkNoConsole(file, text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (/\bconsole\.(log|error|warn|info|debug|trace)\s*\(/.test(lines[i])) {
      out.push({ rule: 'no-console', line: i + 1, snippet: lines[i].trim().slice(0, 120) });
    }
  }
  return out;
}

/**
 * 规则 2：禁止**说不出理由的**空 catch（连注释都没有）。
 *
 * 关键设计：吞异常本身不总是错（“best effort”确实存在），错的是**默默吞**。
 * 所以规则是「空 catch 且无任何注释」才违规：想吞，就得写清楚为什么可以吞。
 * 这样门禁既不会逼着大家往白名单里塞脏数据，也把“静默降级”变成显式选择。
 */
function checkBareEmptyCatch(file, text) {
  const out = [];
  const re = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const line = text.slice(0, m.index).split('\n').length;
    out.push({ rule: 'no-empty-catch', line, snippet: m[0].replace(/\s+/g, ' ').slice(0, 120) });
  }
  return out;
}

function loadAllowlist() {
  if (!existsSync(ALLOWLIST_FILE)) return { 'no-console': {}, 'no-empty-catch': {}, 'session-identity': {} };
  try {
    return JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf-8'));
  } catch (err) {
    console.error(`[guard] 无法解析白名单 ${ALLOWLIST_FILE}: ${err}`);
    process.exit(2);
  }
}

/**
 * 规则 6（C9-B）：观测表是历史，不能回答「在跑」。
 *
 * 判据只有一个：`work_units(status='running' + claimed_by + lease_until)`。
 * `agent_activities.ended_at IS NULL` 不叫在跑，叫「没有记到结束」——worker 被杀时
 * 它会永远为空，于是僵尸行在 UI 上一直显示「在跑」（C8-E 被打回过的同一根因）。
 *
 * 因此本门禁同时拦两侧：
 *   · 读路径把「未结束」当状态用（`!x.endedAt` / `x.endedAt === null`）；
 *   · SQL 用 `ended_at IS NULL` 表达任何状态，以及那个已删除的「收口僵尸」扫库机制
 *     （它存在的唯一作用就是给错误读法铺垫可信度）。
 *
 * 契约见 docs/architecture/derived-views.md。
 */
const ACTIVITY_LIVENESS_PATTERNS = [
  { id: 'negated-endedAt', re: /!\s*[A-Za-z_$][\w$]*(?:\.[\w$]+)*\.endedAt\b/ },
  { id: 'null-endedAt', re: /\.endedAt\s*[!=]==?\s*null/ },
  { id: 'orphan-activity-sweep', re: /\bcloseOrphansAgainstTerminalMailbox\s*\(/ },
  { id: 'ended-at-null-sql', re: /ended_at\s+IS\s+NULL/i },
];

function checkActivityLiveness(_file, text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const p of ACTIVITY_LIVENESS_PATTERNS) {
      if (p.re.test(lines[i])) {
        out.push({ rule: 'no-activity-liveness', line: i + 1, snippet: `${p.id}: ${lines[i].trim().slice(0, 110)}` });
      }
    }
  }
  return out;
}

/** 门禁自检：检测器一旦失效必须报警，否则一个永远不红的门禁比没有更危险。 */
function selfTestActivityLiveness() {
  const fixtures = [
    { ok: 'const finished = Boolean(act.endedAt);', bad: 'const isLive = !act.endedAt;' },
    { ok: 'const label = act.endedAt ?? "—";', bad: 'if (item.activity.endedAt === null) { live = true; }' },
    { ok: 'const running = units.filter(u => u.status === "running");', bad: 'repo.closeOrphansAgainstTerminalMailbox()' },
    { ok: 'SELECT 1 FROM agent_activities WHERE id = ?', bad: 'SELECT 1 FROM agent_activities WHERE ended_at IS NULL' },
  ];
  const failures = [];
  for (const f of fixtures) {
    if (checkActivityLiveness('fixture', f.ok).length !== 0) failures.push({ rule: 'no-activity-liveness', detail: `误报：${f.ok}` });
    if (checkActivityLiveness('fixture', f.bad).length === 0) failures.push({ rule: 'no-activity-liveness', detail: `漏报：${f.bad}` });
  }
  return failures;
}

/**
 * 规则 7（C9 收尾）：**身份字符串只有一个建造者**。
 *
 * 为什么需要它：`task_<id>_r<n>` 既是 WU 身份、又是任务执行会话 id。旧形态下它有
 * 14 个建造点和 1 个反解析点，且都能编译通过 —— 改一次格式必有一处漏改，而漏改的
 * 后果是静默的：C9-E 事故里 `getTaskExecutionRound` 硬编码返回 1，r2 的人类评论被
 * 注入到 r1 会话（当前执行永远看不到，消息也不报错）。删除那个桩解决不了“下一个人
 * 再拼一个”的问题，所以把它变成门禁：
 *
 *   · 建造 —— 模板字面量 `` `task_${…}_r${…}` `` 与 `'task_' +` 拼接；
 *   · 反解析 —— `/^task_/` 、`/_r\d+$/` 这类“从字符串反推实体”。
 *
 * 唯一合法处：`packages/shared/src/work-unit.ts` 的 `WORK_UNIT_REF.task()`（建造）
 * 与该模块内的两个 ref 解析器（`entityKeysOfWorkUnitRef` / `taskIdOfWorkUnitRef`）——
 * 它们解析的是 **WorkUnit ref**（结构事实），不是会话 id（推测身份）。
 *
 * **必须字面量级**：注释里写历史形态（文档/教训）不得误报，否则门禁会逼人删掉
 * 解释性注释 —— 那是把知识当成违规。
 */
const IDENTITY_STRING_OWNER = 'packages/shared/src/work-unit.ts';
/** 浏览器包（packages/web-ui）不能引 @markus/shared（workUnitLiveness.ts 头注的既有口径）：
 *  服务端已把 ref 拆成结构字段（taskId 等），客户端只做集合成员判断。因此 web-ui 的
 *  src 整体豁免本规则 —— 不是逐文件白名单，而是「这一层拿不到唯一 builder」的结构性豁免。 */
const IDENTITY_STRING_EXEMPT = (relPath) => /^packages\/web-ui\/src\//.test(relPath);
const IDENTITY_STRING_PATTERNS = [
  { id: 'builder-template', re: /`task_\$\{[^}`]*\}_r\$\{/ },
  { id: 'builder-concat', re: /(['"])task_\1\s*\+/ },
  { id: 'parse-prefix', re: /\/\^task_/ },
  { id: 'parse-suffix', re: /_r\\d\+\$?\/?/ },
];

/** 去注释但保留行号（块注释里的换行不被吃掉，报错行号才可信）。 */
function stripCommentsKeepLines(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}

function checkIdentitySingleBuilder(file, text) {
  const relPath = relative(ROOT, file).split(process.platform === 'win32' ? '\\' : '/').join('/');
  if (relPath === IDENTITY_STRING_OWNER) return [];
  if (IDENTITY_STRING_EXEMPT(relPath)) return [];
  const out = [];
  const lines = stripCommentsKeepLines(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const p of IDENTITY_STRING_PATTERNS) {
      if (p.re.test(lines[i])) {
        out.push({ rule: 'identity-string-single-builder', line: i + 1, snippet: `${p.id}: ${lines[i].trim().slice(0, 110)}` });
        break;
      }
    }
  }
  return out;
}

/** 门禁自检 3 条：“注释不误报 / 真代码模板必报 / 真代码反解析必报”。 */
function selfTestIdentitySingleBuilder() {
  const fixtures = [
    // ok：注释里的历史形态不得误报（说明性文字是知识，不是违规）
    { ok: '// 旧形态：`task_${taskId}_r${round}` 已收敛到 WORK_UNIT_REF.task()\nconst x = 1;' },
    // bad ①：真代码建造模板
    { bad: 'const sessionId = `task_${taskId}_r${round}`;' },
    // bad ②：真代码反解析（从身份字符串反推实体）
    { bad: "const taskId = sessionId.replace(/^task_/, '').replace(/_r\\d+$/, '');" },
  ];
  const failures = [];
  for (const f of fixtures) {
    if (f.ok !== undefined && checkIdentitySingleBuilder('fixture.ts', f.ok).length !== 0) {
      failures.push({ rule: 'identity-string-single-builder', detail: `误报合规样本：${f.ok}` });
    }
    if (f.bad !== undefined && checkIdentitySingleBuilder('fixture.ts', f.bad).length === 0) {
      failures.push({ rule: 'identity-string-single-builder', detail: `漏过违规样本：${f.bad}` });
    }
  }
  return failures;
}

/**
 * 规则 8（C10-0E / G8）：`agent_activities` 是 append-only。
 *
 * 活动行只写一次（insertActivity）；「结束 / 更正」是 agent_activity_logs 里新的
 * activity_end 事件，当前态由读侧派生（ACTIVITY_CURRENT_SELECT，定义只一份）。
 * 旧 UPDATE 路径让「发生过什么」有第二个写者 —— 历史可以被改写，读者分不清
 * 原始与篡改。现在两层防线：
 *   · 数据库层：BEFORE UPDATE 触发器 agent_activities_no_update（结构拒绝，
 *     行为测试 packages/storage/test/c10-0e-activities-append-only.test.ts）；
 *   · 源码层：本门禁拦 UPDATE / OR REPLACE / OR IGNORE / ON CONFLICT DO UPDATE。
 * 契约见 docs/architecture/derived-views.md §14/§15。
 */
const ACTIVITIES_APPEND_ONLY_PATTERNS = [
  { id: 'update-activities', re: /\bUPDATE\s+agent_activities\b/i },
  { id: 'replace-activities', re: /\bOR\s+(?:REPLACE|IGNORE)\s+INTO\s+agent_activities\b/i },
];
// 多行 upsert：对去注释后的全文扫（有界窗口，避免跨语句误报）。
const ACTIVITIES_UPSERT_RE = /\bINTO\s+agent_activities\b[\s\S]{0,400}?\bON\s+CONFLICT\b[\s\S]{0,200}?\bDO\s+UPDATE\b/i;

function checkActivitiesAppendOnly(_file, text) {
  const out = [];
  const stripped = stripCommentsKeepLines(text);
  const lines = stripped.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const p of ACTIVITIES_APPEND_ONLY_PATTERNS) {
      if (p.re.test(lines[i])) {
        out.push({ rule: 'activities-append-only', line: i + 1, snippet: `${p.id}: ${lines[i].trim().slice(0, 110)}` });
        break;
      }
    }
  }
  const m = ACTIVITIES_UPSERT_RE.exec(stripped);
  if (m) {
    out.push({ rule: 'activities-append-only', line: stripped.slice(0, m.index).split('\n').length, snippet: 'upsert-activities: INSERT ... ON CONFLICT DO UPDATE' });
  }
  return out;
}

/**
 * 门禁自检。夹具用运行时拼接：验收口径要求 packages/+scripts/ 下
 * 「UPDATE 后跟 agent_activities」的语句字面量为 0（含本文件）—— 检测器咬人与 grep 为 0 同时成立。
 */
function selfTestActivitiesAppendOnly() {
  const updateStmt = 'UPDATE ' + 'agent_activities SET summary = ? WHERE id = ?';
  const fixtures = [
    { ok: 'SELECT * FROM agent_activities WHERE id = ?', bad: updateStmt },
    { ok: 'INSERT INTO agent_activities (id) VALUES (?)', bad: 'INSERT OR REPLACE INTO agent_activities (id) VALUES (?)' },
    // ok：注释里的历史形态不得误报（说明性文字是知识，不是违规）
    { ok: '// 历史形态：' + updateStmt + ' 已在 C10-0E 删除', bad: 'INSERT INTO agent_activities (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET summary = excluded.summary' },
  ];
  const failures = [];
  for (const f of fixtures) {
    if (checkActivitiesAppendOnly('fixture.ts', f.ok).length !== 0) failures.push({ rule: 'activities-append-only', detail: `误报合规样本：${f.ok}` });
    if (checkActivitiesAppendOnly('fixture.ts', f.bad).length === 0) failures.push({ rule: 'activities-append-only', detail: `漏过违规样本：${f.bad}` });
  }
  return failures;
}

/**
 * 规则 9（C10-0C / G7）：孤儿 marketplace 表已冻结，不得复活。
 *
 * Owner 裁决（2026-11-19）：不迁移、不 DROP —— 老用户库里那 3 行就地冻结，
 * 逐字档案在 docs/records/marketplace-orphan-freeze-2026-11-22.md（冻结快照，真库为准）。
 * #462 已删两表的 CREATE 与 repo，新库不再建表。源码里任何新的读写路径都是违规 ——
 * 墓碑不能长出第二条命。注释里提到表名是知识，不是违规。
 */
const ORPHAN_MARKETPLACE_RE = /\bmarketplace_(?:templates|skills)\b/;

function checkOrphanMarketplace(_file, text) {
  const out = [];
  const lines = stripCommentsKeepLines(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (ORPHAN_MARKETPLACE_RE.test(lines[i])) {
      out.push({ rule: 'no-orphan-marketplace', line: i + 1, snippet: lines[i].trim().slice(0, 110) });
    }
  }
  return out;
}

/** 门禁自检：表名同样运行时拼接（源码字面量保持 0，档案在 docs/records/）。 */
function selfTestOrphanMarketplace() {
  const tpl = 'marketplace_' + 'templates';
  const skl = 'marketplace_' + 'skills';
  const fixtures = [
    { ok: 'SELECT * FROM skills WHERE id = ?', bad: `SELECT * FROM ${tpl}` },
    { ok: `// ${skl} 已由 C10-0C 冻结，档案见 docs/records/`, bad: `db.prepare('INSERT INTO ${skl} (id) VALUES (?)').run(x)` },
    { ok: 'const marketplaceSkills = [];', bad: `DELETE FROM ${tpl} WHERE id = ?` },
  ];
  const failures = [];
  for (const f of fixtures) {
    if (checkOrphanMarketplace('fixture.ts', f.ok).length !== 0) failures.push({ rule: 'no-orphan-marketplace', detail: `误报合规样本：${f.ok}` });
    if (checkOrphanMarketplace('fixture.ts', f.bad).length === 0) failures.push({ rule: 'no-orphan-marketplace', detail: `漏过违规样本：${f.bad}` });
  }
  return failures;
}

/**
 * 规则 10（C10-0G）：产品级每日身份审计机制已删除，不得复活。
 *
 * Owner 裁决（2026-11-22）：永久防线 = 结构（单一构造器 + fail-closed 装配）+ CI
 * 守卫/行为测试；真库审计是验证仪器，只以 Owner 本地实例的定时任务存在
 * （scripts/identity-audit.mjs --epoch …），绝不随产品发货。因此各包的 src
 * 里不得长出任何自动运行的审计机制：
 *   ① 端口符号族（类型 / option / 字段 / setter / 工厂 / create 函数，任意大小写）；
 *   ② 时钟源名 / logger 名 / records 目录段用的那个连字符字符串字面量。
 * 注释里提及是知识，不是违规；仪器本身（scripts/）不在本规则扫描范围。
 * 检测正则由片段运行时拼接：守卫源码不得含完整违规字面量，否则全仓残留
 * grep 会命中守卫自身（与 no-orphan-marketplace 同一纪律）。
 */
const AUTO_AUDIT_PORT_RE = new RegExp('identity' + 'audit' + 'port', 'i');
const AUTO_AUDIT_NAME_RE = new RegExp('[\'"`]' + 'identity-audit' + '[\'"`]');

function checkNoAutoIdentityAudit(_file, text) {
  const out = [];
  const lines = stripCommentsKeepLines(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (AUTO_AUDIT_PORT_RE.test(lines[i]) || AUTO_AUDIT_NAME_RE.test(lines[i])) {
      out.push({ rule: 'no-auto-identity-audit', line: i + 1, snippet: lines[i].trim().slice(0, 110) });
    }
  }
  return out;
}

/** 门禁自检：违规样本运行时拼接（守卫源码字面量保持 0）。 */
function selfTestNoAutoIdentityAudit() {
  const port = 'Identity' + 'AuditPort';
  const lower = port.charAt(0).toLowerCase() + port.slice(1);
  const name = 'identity' + '-audit';
  const fixtures = [
    { ok: 'const auditPort = null;', bad: `agent.set${port}(port)` },
    { ok: `// ${port} 已由 C10-0G 删除；仪器在 scripts/，不进产品`, bad: `private ${lower}?: ${port};` },
    { ok: "import { makeIdentityGates } from './identity-audit.js';", bad: `this.clock.register({ name: '${name}', everyMs: 86400000 })` },
    { ok: "const dir = join(home, 'records', 'audit');", bad: `const log = createLogger('${name}')` },
    { ok: 'function runDailyAudit() {}', bad: `export function create${port}(opts) { return { runDaily() {} }; }` },
  ];
  const failures = [];
  for (const f of fixtures) {
    if (checkNoAutoIdentityAudit('fixture.ts', f.ok).length !== 0) failures.push({ rule: 'no-auto-identity-audit', detail: `误报合规样本：${f.ok}` });
    if (checkNoAutoIdentityAudit('fixture.ts', f.bad).length === 0) failures.push({ rule: 'no-auto-identity-audit', detail: `漏过违规样本：${f.bad}` });
  }
  return failures;
}

const rel = (abs) => relative(ROOT, abs).split(process.platform === 'win32' ? '\\' : '/').join('/');

const allowlist = loadAllowlist();
const violations = [];
for (const file of collectSources()) {
  const text = readFileSync(file, 'utf-8');
  const relPath = rel(file);
  for (const v of [
    ...checkNoConsole(file, text),
    ...checkBareEmptyCatch(file, text),
    ...checkSessionIdentity(file, text),
    ...checkEventReachability(file, text),
    ...checkShellWriteGate(file, text),
    ...checkFactsSingleWriter(file, text),
    ...checkActivityLiveness(file, text),
    ...checkIdentitySingleBuilder(file, text),
    ...checkActivitiesAppendOnly(file, text),
    ...checkOrphanMarketplace(file, text),
    ...checkNoAutoIdentityAudit(file, text),
  ]) {
    if (!(RULE_SCOPE[v.rule]?.(relPath) ?? true)) continue;
    violations.push({ ...v, file: relPath, allowed: Boolean(allowlist[v.rule]?.[relPath]) });
  }
}

// C9-B/C10：`scripts/` 不属于产品扫描根，但这些路径不变量对运维脚本同样成立。
// **不做白名单豁免** —— 一个可以豁免的「唯一权威」等于没有。
for (const file of collectScriptSources()) {
  const text = readFileSync(file, 'utf-8');
  const relPath = rel(file);
  for (const v of [
    ...checkActivityLiveness(file, text),
    ...checkActivitiesAppendOnly(file, text),
    ...checkOrphanMarketplace(file, text),
  ]) {
    violations.push({ ...v, file: relPath, allowed: false });
  }
}

if (updateAllowlist) {
  const next = { 'no-console': { ...(allowlist['no-console'] ?? {}) }, 'no-empty-catch': { ...(allowlist['no-empty-catch'] ?? {}) } };
  for (const v of violations) {
    if (!next[v.rule][v.file]) next[v.rule][v.file] = 'TODO: 基线（人工复核后写清理由，或改为 logger / 加 log.warn）';
  }
  writeFileSync(ALLOWLIST_FILE, JSON.stringify(next, null, 2) + '\n', 'utf-8');
  console.log(`[guard] 已更新白名单：${ALLOWLIST_FILE}`);
  console.log(`[guard] 现有违规文件 ${new Set(violations.map(v => `${v.rule}:${v.file}`)).size} 条`);
  process.exit(0);
}

const fresh = violations.filter(v => !v.allowed);
if (violations.length) {
  console.log(`\n[guard] 扫描到 ${violations.length} 处命中（白名单内 ${violations.length - fresh.length} 处）：`);
  for (const v of violations) {
    console.log(`  ${v.allowed ? '·' : '✗'} ${v.file}:${v.line}  [${v.rule}]  ${v.snippet}`);
  }
}

// 契约门禁自检：每次运行都做。门禁自身的检测器一旦失效（正则不再命中真实违规形态），
// 必须**拒绝静默放行** —— 一个永远不红的门禁比没有门禁更危险。
const selfTestFailures = [...selfTestInvariants(), ...selfTestActivityLiveness(), ...selfTestIdentitySingleBuilder(), ...selfTestActivitiesAppendOnly(), ...selfTestOrphanMarketplace(), ...selfTestNoAutoIdentityAudit()];
for (const f of selfTestFailures) {
  console.error(`[guard] ✗ 门禁自检失败：${f.rule} —— ${f.detail}`);
}
if (selfTestFailures.length) {
  console.error('[guard] 契约门禁检测器已失效 → 拒绝静默放行（exit 2）。请修复检测器后重试。');
  process.exit(2);
}

const invariantViolations = checkInvariants();

if (listOnly) {
  for (const v of invariantViolations) console.log(`  ✗ [${v.rule}] ${v.file} —— ${v.label}`);
  console.log(FIXTURE_MODE
    ? `\n[guard] 契约不变量：夹具模式跳过（仅真实仓库强制）。\n`
    : `\n[guard] 契约不变量：${invariantChecksTotal - invariantViolations.length}/${invariantChecksTotal} 满足（--list 不失败）。\n`);
  process.exit(0);
}

if (fresh.length) {
  console.error(`\n[guard] ✗ 门禁失败：有 ${fresh.length} 处新违规（未在白名单中）。`);
  console.error('[guard]   no-console     → 改用 log.*（带上下文），或在白名单里写明豁免理由');
  console.error('[guard]   no-empty-catch → 至少 log.warn 说明为什么可以吞；空吞异常会让故障不可观测');
  console.error('[guard]   no-activity-liveness → 「在跑」只认 work_units(status=running + claimed_by + lease_until)；');
  console.error('[guard]                         activity 的 endedAt / ended_at IS NULL 只是历史属性，不是状态');
  console.error('[guard]   identity-string-single-builder → 身份字符串只许 `WORK_UNIT_REF.task()` 造；');
  console.error('[guard]                         消费方读结构、不反解字符串（需要实体 id 就显式传入）');
  console.error('[guard]   activities-append-only → agent_activities 是 append-only：结束/更正 = 新 activity_end 事件，');
  console.error('[guard]                         读侧派生当前态（契约见 docs/architecture/derived-views.md §14/§15）');
  console.error('[guard]   no-orphan-marketplace → marketplace 孤儿表已冻结（Owner 裁决：不迁移、不 DROP），');
  console.error('[guard]                         档案在 docs/records/marketplace-orphan-freeze-2026-11-22.md，不得新增读写路径');
  console.error('[guard]   no-auto-identity-audit → 产品级每日身份审计机制已由 C10-0G 删除（Owner 裁决：审计只作');
  console.error('[guard]                         Owner 本地实例定时任务，仪器在 scripts/identity-audit.mjs，不得长回产品 src');
  console.error('[guard]   （确属安全豁免：把它加进 scripts/architecture-allowlist.json 并写理由）\n');
  process.exit(1);
}

if (invariantViolations.length) {
  console.error(`\n[guard] ✗ 契约门禁失败：${invariantViolations.length} 条不变量被破坏（不可白名单豁免）。`);
  for (const v of invariantViolations) {
    console.error(`  ✗ [${v.rule}] ${v.file} —— ${v.label}`);
    console.error(`      ↳ ${v.hint}`);
  }
  console.error('[guard]   这三类不变量（item 认领唯一性 / review_request 受保护 / 依赖引擎判死语义）是正确性底线：');
  console.error('[guard]   删掉它们会退回「同一评审被多分身重复收口 + 空转让位」「瞬时失败的 blocker 误杀依赖方且永不恢复」的线上事故。\n');
  process.exit(1);
}

console.log(FIXTURE_MODE
  ? `\n[guard] ✓ 通过：${violations.length} 处命中全部在已登记白名单内；契约不变量 跳过（夹具模式，仅真实仓库强制）。\n`
  : `\n[guard] ✓ 通过：${violations.length} 处命中全部在已登记白名单内；契约不变量 ${invariantChecksTotal}/${invariantChecksTotal} 满足。\n`);
