#!/usr/bin/env node
/**
 * baseline-agent-model.mjs — 线上库「只读」基线快照（T1 验收地基）
 *
 * 用途
 *   在 agent 平台重构（refactor/agent-model-v1）前后，对**同一个数据库**取同一组
 *   结构事实的读数，输出可 diff 的 JSON。后续每张卡都用 `--baseline <json>` 或
 *   `diff baseline-a.json baseline-b.json` 证明「改造到底改了什么」。
 *
 * 安全约束（这是本脚本唯一不可协商的部分）
 *   1. 只读打开：`sqlite3 -readonly` 且第一条语句始终是 `PRAGMA query_only=1;`。
 *      线上库 13GB，任何写操作都会污染 Owner 的真实数据。
 *   2. 不建表 / 不 ALTER / 不 VACUUM / 不在 ~/.markus 下写任何文件（包括日志）。
 *      输出只走 stdout 或 `--out`（默认不写文件），脚本自身不落任何日志。
 *   3. 启动时断言 `PRAGMA query_only` 回读为 1，否则立即退出（防 sqlite 版本差异）。
 *
 * 幂等性
 *   窗口是**闭合区间** `[asOf - days, asOf)`。用同一个 `--as-of` 连跑两次，**整份 JSON 逐字节相同**
 *   （不含任何 now()/时间戳）。
 *   实现方式：所有「全表」类键（`all*`、`facts.*`）也按各自的创建时刻列做 `… < asOfIso` 截断 ——
 *   `agent_decisions.created_at` / `mailbox_items.queued_at`（该表**没有** created_at）/
 *   `agent_activities.created_at` / `facts.created_at`。实测这四列在本库均无 NULL。
 *
 *   ⚠ **已知不精确（不是「不可锚」，是「锚了但受保留期影响」）**：`all*` 计的是
 *   「截至 asOf **且仍在表内**的行」。`mailbox_items` 的终态行会被 `db-maintenance` 清理
 *   ⇒ 这些键**不是历史全量总数，不可重建**；跨时间比较时只能当「当时库里的存量」读。
 *   这条限制由数据结构自带（`metricSemantics` 里逐键写明），不依赖读的人记得本注释。
 *
 *   历史注记：本注释上一版写「`all*` 没有窗口可锚，这不是 bug」—— 那句话是**错的**
 *   （研发负责人 2026-12-10 打回）。四张表都有创建时刻列，只是当时没锚。
 *
 * 用法
 *   node scripts/baseline-agent-model.mjs                       # 打印 JSON 到 stdout
 *   node scripts/baseline-agent-model.mjs --out /tmp/base.json  # 落盘
 *   node scripts/baseline-agent-model.mjs --as-of 2026-12-10T07:30:00Z
 *   node scripts/baseline-agent-model.mjs --compare /tmp/base.json
 *   node scripts/baseline-agent-model.mjs --explain               # 同时打印每条 SQL
 *
 * 退出码：0 正常；2 安全断言失败；3 数据库不可读。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const MARKUS_LIVE_HOME = join(homedir(), '.markus');

// ── 参数 ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
function arg(name, fallback = undefined) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(
    [
      'baseline-agent-model.mjs — 只读 7 天窗口基线快照',
      '',
      '  --db <path>       数据库路径（默认 ~/.markus/data.db）',
      '  --days <n>        窗口天数（默认 7）',
      '  --as-of <iso>     窗口右端点，闭合区间右开（默认当前时间；用于幂等对比）',
      '  --out <path>      输出文件（默认 stdout）',
      '  --compare <json>  与既有基线逐项比较，输出差异列表',
      '  --explain         把执行过的 SQL 一并输出（证据用）',
      '  --pretty          2 空格缩进（默认）',
    ].join('\n'),
  );
  process.exit(0);
}

const dbPath = resolve(String(arg('db', join(MARKUS_LIVE_HOME, 'data.db'))));
const days = Number(arg('days', 7));
const asOfArg = arg('as-of', null);
const outPath = arg('out', null);
const comparePath = arg('compare', null);
const explain = Boolean(arg('explain', false));

if (!Number.isFinite(days) || days <= 0) die('--days 必须是正数', 2);
if (!existsSync(dbPath)) die(`数据库不存在：${dbPath}`, 3);

// ── as-of 归一化（闭合窗口右端点）──────────────────────────────────────────
function normaliseAsOf(input) {
  if (input === null || input === true) return new Date();
  const d = new Date(String(input));
  if (Number.isNaN(d.getTime())) die(`--as-of 不是合法 ISO 时间：${input}`, 2);
  return d;
}
const asOf = normaliseAsOf(asOfArg);
const asOfIso = asOf.toISOString();
const startIso = new Date(asOf.getTime() - days * 86_400_000).toISOString();

// ── 只读 SQL 执行器 ─────────────────────────────────────────────────────────
const executedSql = [];

/**
 * 每次都新开一个 `sqlite3 -readonly` 进程，且**第一条语句固定**是 query_only=1。
 * 这样即便 sqlite 版本差异导致 -readonly 没生效，写入也会被 PRAGMA 挡住。
 */
function query(sql) {
  const script = `PRAGMA query_only=1;\n${sql}`;
  if (explain) executedSql.push(sql.trim());
  try {
    const out = execFileSync('sqlite3', ['-readonly', '-json', '-cmd', '.timeout 5000', dbPath, script], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out.length === 0 ? [] : JSON.parse(out);
  } catch (err) {
    die(`只读查询失败（${dbPath}）：${err.stderr || err.message}`, 3);
  }
}

/** 安全断言：确认 query_only 在该 sqlite 版本上真的回读为 1。 */
function assertReadOnly() {
  const rows = query('PRAGMA query_only;');
  const value = rows[0]?.query_only;
  if (Number(value) !== 1) {
    die(`安全断言失败：PRAGMA query_only 回读为 ${JSON.stringify(rows)}（期望 1）`, 2);
  }
  // 再断言一次：写语句必须被拒（绝不真的写，用一个只读事务里的 INSERT 试探）
  try {
    execFileSync(
      'sqlite3',
      ['-readonly', dbPath, 'PRAGMA query_only=1;\nCREATE TABLE __markus_readonly_probe__(i);'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    die('安全断言失败：只读连接上 CREATE TABLE 未被拒绝，中止', 2);
  } catch (err) {
    const text = String(err.stderr ?? err.message ?? '');
    if (!/readonly|read-only|cannot|unable|attempt to write/i.test(text)) {
      die(`安全断言失败：只读写探针返回了非预期错误：${text}`, 2);
    }
  }
}
assertReadOnly();

// ── 读数 ────────────────────────────────────────────────────────────────────

/** 1. LLM 调用：从 agent_activity_logs.metadata 里逐次汇总（唯一有明细的介质）。 */
const llm = query(`
  SELECT
    COUNT(*)                                                    AS calls,
    ROUND(AVG(json_extract(metadata,'$.promptTokens')), 1)      AS avgPromptTokens,
    ROUND(AVG(json_extract(metadata,'$.outputTokens')), 1)      AS avgOutputTokens,
    CAST(COALESCE(SUM(json_extract(metadata,'$.promptTokens')),0) AS INTEGER)  AS sumPromptTokens,
    CAST(COALESCE(SUM(json_extract(metadata,'$.outputTokens')),0) AS INTEGER)  AS sumOutputTokens,
    CAST(COALESCE(SUM(json_extract(metadata,'$.cacheReadTokens')),0) AS INTEGER) AS sumCacheReadTokens,
    ROUND(AVG(json_extract(metadata,'$.cacheHitRate')), 4)      AS avgCacheHitRate,
    SUM(CASE WHEN json_extract(metadata,'$.success') = 0 THEN 1 ELSE 0 END) AS failedCalls
  FROM agent_activity_logs
  WHERE type = 'llm_request'
    AND created_at >= '${startIso}' AND created_at < '${asOfIso}';
`)[0];

/** 2. 三个回合数（设计稿 §0.2：三个表三个答案，必须同时报）。 */
const turns = query(`
  SELECT
    (SELECT COUNT(*) FROM agent_decisions
       WHERE decision_type='pick' AND created_at >= '${startIso}' AND created_at < '${asOfIso}') AS decisionsPick,
    (SELECT COUNT(*) FROM mailbox_items
       WHERE queued_at >= '${startIso}' AND queued_at < '${asOfIso}')                            AS mailboxItems,
    (SELECT COUNT(*) FROM agent_activities
       WHERE started_at >= '${startIso}' AND started_at < '${asOfIso}')                          AS activities,
    (SELECT COUNT(*) FROM agent_activity_logs
       WHERE type='activity_end' AND created_at >= '${startIso}' AND created_at < '${asOfIso}')  AS activityEnds;
`)[0];

/**
 * 3. 账本核对（D1 前置）：三个 total 的口径差 + total_tokens 是否全 0。
 *
 * 【2026-12-10 T2 更正：这里原先读的是 `agent_activities.total_tokens` 原列】
 * 该列自 C10-0E 起**零写者**（全仓 `UPDATE agent_activities SET …total_tokens` = 0 处），
 * 唯一写者是 `SqliteActivityRepo.appendActivityEnd`（追加 `agent_activity_logs` 的
 * `activity_end` 事件，payload 在 metadata）。直读原列 ⇒ 三项读数**结构上恒为 0**，
 * 会把「1,205,375,203 tokens 的账本」测成「没有账本」，进而让 T1/T14 的前后对比失真。
 * 现在改为**派生读**（与 storage 的 ACTIVITY_DERIVED_COLS 同一表达式）：
 * 取每个 activity 的最新一条 activity_end，COALESCE 回原列（仅对无 end 事件的旧行生效）。
 * 键名保持不变，避免破坏既有 baseline JSON 的 --compare 维度。
 */
/**
 * 派生 JOIN 的**两个**变体，刻意分开命名：
 *   - `…_ALL`  不带窗口谓词 ⇒ population = 全表（`allXxx` 类键只能用这个）
 *   - 无后缀   带窗口谓词   ⇒ population = 窗口（`winXxx` 类键只能用这个）
 *
 * 【2026-12-10 复核修复：键名 `all…` 曾配上窗口 population】
 * 上一版把 `allActivitiesWithTokens` 写成 `${ACTIVITY_DERIVED_JOIN} AND tokens>0`，
 * 而那个 JOIN 里带着窗口 WHERE ⇒ 同一个键名**同时**换了口径（原列→派生）和 population
 * （全量→窗口）。全量实测 131,291、窗口 771，`--compare` 会把这次口径修正读成
 * 「token 化活动从 13 万掉到 771」的假回归。**稳定键名下换 population 比换键名更危险**，
 * 故拆成两个键 + 两个 JOIN：`allActivitiesWithTokens`（全表）+ `winActivitiesWithTokens`（窗口）。
 */
const ACTIVITY_DERIVED_JOIN_ALL = `
  FROM agent_activities a
  LEFT JOIN (
    SELECT activity_id, metadata,
           ROW_NUMBER() OVER (PARTITION BY activity_id ORDER BY seq DESC, id DESC) AS rn
    FROM agent_activity_logs
    WHERE type = 'activity_end'
  ) e ON e.activity_id = a.id AND e.rn = 1`;
const ACTIVITY_DERIVED_JOIN = `${ACTIVITY_DERIVED_JOIN_ALL}
  WHERE a.started_at >= '${startIso}' AND a.started_at < '${asOfIso}'`;
const DERIVED_TOKENS = `COALESCE(json_extract(e.metadata,'$.totalTokens'), a.total_tokens)`;
/** 该 activity 是否有过 `activity_end` 事件（无 ⇒ 用量从未记账，不等于「零成本」）。 */
const HAS_END_EVENT = `e.activity_id IS NOT NULL`;

const ledger = query(`
  SELECT
    -- 四个 all* 计数一律按**各自表的创建时刻列**截断到 asOf：
    -- agent_decisions.created_at / mailbox_items.queued_at（该表没有 created_at）/
    -- agent_activities.created_at。
    -- ⚠ all* 与 win* 的 population **不同**（all* = asOf 前创建；win* = 窗口内启动），
    -- 同一个 --as-of 只是同一个**时刻**，落在两个不同列上：
    -- created_at < asOf 但 started_at >= asOf 的行只进 all*、不进 win*。
    -- ⇒ 二者之差**不对应任何真实量**，也不能互为校验；若将来需要衔接，
    -- 新增显式键（如 allActivitiesStartedBeforeAsOf），现在不做。
    (SELECT COUNT(*) FROM agent_decisions
       WHERE decision_type='pick' AND created_at < '${asOfIso}')                                AS allDecisionsPick,
    (SELECT COUNT(*) FROM mailbox_items
       WHERE queued_at < '${asOfIso}')                                                          AS allMailboxItems,
    (SELECT COUNT(*) FROM agent_activities
       WHERE created_at < '${asOfIso}')                                                         AS allActivities,
    (SELECT COUNT(*) FROM agent_activities
       WHERE started_at >= '${startIso}' AND started_at < '${asOfIso}')                       AS winActivities,
    -- 「真零」只数**有 end 事件**的行；无 end 事件的行走下面独立的 winActivitiesUnclosed。
    -- 旧版把两类塞进一个键（246 = 17 无事件 + 229 真零），第三方无法复算「246 是什么」。
    (SELECT COALESCE(SUM(CASE WHEN ${HAS_END_EVENT} AND ${DERIVED_TOKENS} = 0 THEN 1 ELSE 0 END),0)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winActivitiesZeroTokens,
    -- 窗口内**根本没有 activity_end 事件**的 activities：用量从未记账，不等于「零成本」。
    -- （生态工程师提议名为 winActivitiesNoEndEvent，同一量；按研发负责人裁定统一叫 Unclosed。）
    (SELECT COALESCE(SUM(CASE WHEN ${HAS_END_EVENT} THEN 0 ELSE 1 END),0)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winActivitiesUnclosed,
    (SELECT CAST(COALESCE(SUM(${DERIVED_TOKENS}),0) AS INTEGER)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winSumTotalTokens,
    (SELECT CAST(COALESCE(SUM(COALESCE(json_extract(e.metadata,'$.totalTools'), a.total_tools)),0) AS INTEGER)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winSumTotalTools,
    (SELECT COUNT(*) ${ACTIVITY_DERIVED_JOIN} AND ${DERIVED_TOKENS} > 0)                       AS winActivitiesWithTokens,
    -- 全表 population（不带窗口谓词），但**按创建时刻截断到 asOf**：键名带 all ⇒ 全表；
    -- 同一个 --as-of ⇒ 同一个含义。残余不精确见 METRIC_SEMANTICS。
    (SELECT COUNT(*) ${ACTIVITY_DERIVED_JOIN_ALL}
       WHERE a.created_at < '${asOfIso}' AND ${DERIVED_TOKENS} > 0)                            AS allActivitiesWithTokens;
`)[0];

/**
 * 自检不变量（研发负责人 2026-12-10 要求）：窗口内的活动划分必须是**完备且互斥**的。
 * 三条查询是「同一个划分事实的三个执行点」（R2 正形），任何一处漂移都应当场红，
 * 而不是等人去人肉核对 1017 = 771 + 229 + 17。
 */
{
  const total = Number(ledger.winActivities ?? 0);
  const withTokens = Number(ledger.winActivitiesWithTokens ?? 0);
  const zero = Number(ledger.winActivitiesZeroTokens ?? 0);
  const unclosed = Number(ledger.winActivitiesUnclosed ?? 0);
  if (total > 0 && total !== withTokens + zero + unclosed) {
    die(
      `自检不变量失败：winActivities(${total}) ≠ withTokens(${withTokens}) + zero(${zero}) + unclosed(${unclosed})`
      + ` = ${withTokens + zero + unclosed}。三条查询是同一划分的三个执行点，任一漂移都要先修口径再出数。`,
      2,
    );
  }
}

/** 4. channel_messages 命名空间分布（dm / group / notes / …，前缀到第一个冒号）。 */
const channelRows = query(`
  SELECT
    substr(channel, 1, instr(channel, ':') - 1) AS namespace,
    COUNT(*)                                     AS n
  FROM channel_messages
  WHERE created_at >= '${startIso}' AND created_at < '${asOfIso}'
  GROUP BY namespace
  ORDER BY n DESC, namespace ASC;
`);
const channelMessages = {
  windowTotal: channelRows.reduce((a, r) => a + Number(r.n), 0),
  byNamespace: Object.fromEntries(channelRows.map(r => [String(r.namespace), Number(r.n)])),
};

/** 5. activities.type 分布（设计稿 R1：Human Chat 被记成 internal 的证据位）。 */
const activityRows = query(`
  SELECT type, COUNT(*) AS n
  FROM agent_activities
  WHERE started_at >= '${startIso}' AND started_at < '${asOfIso}'
  GROUP BY type
  ORDER BY n DESC, type ASC;
`);
const activities = {
  windowTotal: activityRows.reduce((a, r) => a + Number(r.n), 0),
  byType: Object.fromEntries(activityRows.map(r => [String(r.type), Number(r.n)])),
};

/** 6. mailbox source_type 分布 + 终态分布（信号通路的现状读数）。 */
const mailboxRows = query(`
  SELECT source_type, COUNT(*) AS n
  FROM mailbox_items
  WHERE queued_at >= '${startIso}' AND queued_at < '${asOfIso}'
  GROUP BY source_type
  ORDER BY n DESC, source_type ASC;
`);
const mailboxStatusRows = query(`
  SELECT status, COUNT(*) AS n
  FROM mailbox_items
  WHERE queued_at >= '${startIso}' AND queued_at < '${asOfIso}'
  GROUP BY status
  ORDER BY n DESC, status ASC;
`);

/** 7. 结论层（facts）现状：行数 + 谓词族分布（D1 的基线）。 */
const factRows = query(`
  SELECT COUNT(*) AS n FROM facts WHERE created_at < '${asOfIso}';
`)[0];
const factPredicateRows = query(`
  SELECT
    CASE WHEN instr(predicate,'.') > 0
         THEN substr(predicate, 1, instr(predicate,'.'))
         ELSE predicate END AS family,
    COUNT(*) AS n
  FROM facts
  WHERE created_at < '${asOfIso}'
  GROUP BY family
  ORDER BY n DESC, family ASC;
`);

/**
 * 口径版本 —— 键名不变而语义变化时，`--compare` 必须能看出「不是回归，是换了尺子」。
 *
 * 【为什么必须有这个键（2026-12-10 复核裁定 3）】
 * 本卡把若干键从「读原列 `agent_activities.total_tokens`（结构性恒 0）」改成
 * 「读派生（最新 activity_end 的 metadata）」，**键名没变**。于是拿旧 JSON 跑
 * `--compare` 会把口径修正读成「账本塌了 / 暴涨 12 亿」。版本号 + 逐键语义表是
 * 唯一能让下一个人（和 T14 的前后对比）在 3 秒内分清「口径变了」与「数据变了」的东西。
 *
 * 变更纪律：任何键的**语义**（不是值）变动 ⇒ `BASELINE_VERSION` +1 并在此表写明前后。
 */
const BASELINE_VERSION = 2;

const METRIC_SEMANTICS = {
  'ledger.winActivities': '窗口内按 started_at 归属的 activities 行数（started_at ∈ [asOf-days, asOf)）。与 allActivities（按 created_at < asOf）population 不同：asOf 前创建、asOf 后才启动的行只进 all*、不进 win*。⇒ 二者之差不对应任何真实量，也不能互为校验；若将来需要衔接，新增显式键（如 allActivitiesStartedBeforeAsOf），现在不做。',
  'ledger.winSumTotalTokens': '窗口内派生 token 求和（最新 activity_end 的 $.totalTokens，COALESCE 回原列）。v1 读原列，结构性恒 0 ⇒ v1 的 0 不是「没有用量」。',
  'ledger.winSumTotalTools': '同上，取 $.totalTools。v1 读原列，恒 0。',
  'ledger.winActivitiesZeroTokens': 'v2 起只数「有 activity_end 事件且派生 token = 0」的行（真零）。v1 读原列 ⇒ 所有行都算零。无 end 事件的行见 winActivitiesUnclosed。',
  'ledger.winActivitiesUnclosed': 'v2 新增。窗口内没有 activity_end 事件的 activities 数 = 用量从未记账，不等于零成本。winActivities = winActivitiesWithTokens + winActivitiesZeroTokens + winActivitiesUnclosed。',
  'ledger.winActivitiesWithTokens': 'v2 新增。窗口内派生 token > 0 的行数。',
  'ledger.allActivitiesWithTokens': 'v2 修正 population：全表（不带窗口谓词、按 agent_activities.created_at < asOf 截断）派生 token > 0 的行数，恢复 v1 键名承诺的「全量」语义（v1 读原列 ⇒ 恒 0）。窗口口径见 winActivitiesWithTokens。',
  'ledger.allActivities': '截至 asOf 且**仍在表内**的 activities 行数（agent_activities.created_at < asOf）。不精确来源：保留期清理会少算，历史全量总数不可重建。',
  'ledger.allDecisionsPick': '截至 asOf 的 pick 决策数（agent_decisions.created_at < asOf）。不精确来源：该表不清理 ⇒ 相对稳定，但同一条 item 的 requeue 会重复计 pick。',
  'ledger.allMailboxItems': '截至 asOf 的投递数（**mailbox_items.queued_at** < asOf —— 该表没有 created_at 列）。不精确来源：db-maintenance 清理终态行 ⇒ 只代表「当时库里的存量」，不是历史全量。',
  'facts.total': '截至 asOf 且仍在表内的 facts 行数（facts.created_at < asOf），含已取代行。',
  'facts.byPredicateFamily': '同上，按谓词族分组（facts.created_at < asOf）。',
};

/**
 * **非幂等键**：population 不受 `--as-of` 约束、会随线上库增长而漂的键。
 *
 * 【现在是空数组，这是结论不是遗漏（研发负责人 2026-12-10 打回后修正）】
 * 上一版我写「`all*` 没有窗口可锚，这不是 bug」——**那是错的**。四张表都有创建时刻列
 * （`agent_decisions.created_at` / `mailbox_items.queued_at`（该表无 created_at）/
 * `agent_activities.created_at` / `facts.created_at`），`all*` 与 `facts.*` 现在一律按
 * `… < asOfIso` 截断 ⇒ 同一个 `--as-of` 对所有键只有一个含义（R2），整份 JSON 逐字节可复现。
 *
 * 机制保留而不是删掉：一旦有人再引入「不截断的全表计数」，必须把它登记在这里，
 * 而不是让「不幂等」只活在某条注释里（比对工具不读注释）。
 */
const NON_IDEMPOTENT_KEYS = [];

// ── 汇总（确定性键序）──────────────────────────────────────────────────────
const report = {
  schema: 'markus.baseline.v1',
  baselineVersion: BASELINE_VERSION,
  metricSemantics: METRIC_SEMANTICS,
  nonIdempotentKeys: NON_IDEMPOTENT_KEYS,
  window: { days, startIso, asOfIso },
  // 注意：dbSizeBytes 不进正文——线上库每一秒都在变大，会让「同一闭合窗口连跑两次」不相等。
  // 体积作为易变附注打到 stderr。
  source: { dbPath },
  llm: {
    calls: Number(llm.calls ?? 0),
    // 取整到固定精度：sqlite ROUND 偶尔回 815.4999999999999，会让 diff 出现假差异。
    avgPromptTokens: round(llm.avgPromptTokens, 1),
    avgOutputTokens: round(llm.avgOutputTokens, 1),
    sumPromptTokens: Number(llm.sumPromptTokens ?? 0),
    sumOutputTokens: Number(llm.sumOutputTokens ?? 0),
    sumCacheReadTokens: Number(llm.sumCacheReadTokens ?? 0),
    avgCacheHitRate: round(llm.avgCacheHitRate, 4),
    failedCalls: Number(llm.failedCalls ?? 0),
  },
  turns: {
    decisionsPick: Number(turns.decisionsPick ?? 0),
    mailboxItems: Number(turns.mailboxItems ?? 0),
    activities: Number(turns.activities ?? 0),
    activityEnds: Number(turns.activityEnds ?? 0),
  },
  ledger: {
    allDecisionsPick: Number(ledger.allDecisionsPick ?? 0),
    allMailboxItems: Number(ledger.allMailboxItems ?? 0),
    allActivities: Number(ledger.allActivities ?? 0),
    winActivities: Number(ledger.winActivities ?? 0),
    winActivitiesZeroTokens: Number(ledger.winActivitiesZeroTokens ?? 0),
    winActivitiesUnclosed: Number(ledger.winActivitiesUnclosed ?? 0),
    winActivitiesWithTokens: Number(ledger.winActivitiesWithTokens ?? 0),
    winSumTotalTokens: Number(ledger.winSumTotalTokens ?? 0),
    winSumTotalTools: Number(ledger.winSumTotalTools ?? 0),
    allActivitiesWithTokens: Number(ledger.allActivitiesWithTokens ?? 0),
  },
  channelMessages,
  activities,
  mailbox: {
    bySourceType: Object.fromEntries(mailboxRows.map(r => [String(r.source_type), Number(r.n)])),
    byStatus: Object.fromEntries(mailboxStatusRows.map(r => [String(r.status), Number(r.n)])),
  },
  facts: {
    total: Number(factRows?.n ?? 0),
    byPredicateFamily: Object.fromEntries(factPredicateRows.map(r => [String(r.family), Number(r.n)])),
  },
};

// ── 可选：与既有基线比较 ───────────────────────────────────────────────────
function flatten(obj, prefix = '', out = {}) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    out[prefix] = obj;
    return out;
  }
  for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  return out;
}

let compareResult = null;
if (comparePath && comparePath !== true) {
  const { readFileSync } = await import('node:fs');
  const prev = JSON.parse(readFileSync(resolve(String(comparePath)), 'utf8'));
  const a = flatten(prev);
  const b = flatten(report);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changes = [];
  const nonReproducible = [];
  for (const k of keys) {
    if (k.startsWith('window.')) continue; // 窗口端点天然随 as-of 漂移
    if (k.startsWith('metricSemantics.')) continue; // 语义表随版本走，不是数据
    if (k === 'nonIdempotentKeys') continue;
    // 版本行本身不是数据：不排除它的话，每次升版都会永久多出一条假 diff。
    if (k === 'baselineVersion') continue;
    if (k === 'comparison.baselineVersion' || k === 'comparison.currentVersion') continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      const row = { key: k, before: a[k] ?? null, after: b[k] ?? null };
      // 非幂等键的差异不是回归（population 是全表、线上库一直在长），单独一栏。
      if (NON_IDEMPOTENT_KEYS.includes(k)) nonReproducible.push(row);
      else changes.push(row);
    }
  }
  // 口径版本不一致 ⇒ 差异里混着「换了尺子」和「数据真变了」，必须显式警告，
  // 否则一次口径修正会被读成回归（v1 原列恒 0 → v2 派生 12 亿那次就是这个形态）。
  const prevVersion = prev.baselineVersion ?? 1;
  const versionMismatch = prevVersion !== BASELINE_VERSION;
  if (versionMismatch) {
    console.error(
      `[baseline] 口径版本不一致：baseline v${prevVersion} vs 本脚本 v${BASELINE_VERSION}。`
      + ` 下列差异中凡在 metricSemantics 里登记的键，都是**口径变化**而非回归：\n`
      + Object.keys(METRIC_SEMANTICS).map(k => `  - ${k}`).join('\n'),
    );
  }
  compareResult = {
    baseline: resolve(String(comparePath)),
    baselineVersion: prevVersion,
    currentVersion: BASELINE_VERSION,
    versionMismatch,
    changedCount: changes.length,
    changes,
    // 非幂等键的差异单独一栏：它们是「全表 population 在长」，不是回归。
    nonReproducible,
  };
}

const payload = compareResult ? { ...report, comparison: compareResult } : report;
const json = JSON.stringify(payload, null, 2) + '\n';

console.error(`[baseline] db=${dbPath} sizeBytes=${statSync(dbPath).size} (易变附注，不进正文)`);

if (outPath && outPath !== true) {
  writeFileSync(resolve(String(outPath)), json, 'utf8');
  console.error(`[baseline] wrote ${resolve(String(outPath))}`);
} else {
  process.stdout.write(json);
}

if (explain) {
  console.error('\n[baseline] executed SQL:');
  for (const s of executedSql) console.error(`  ---\n${s.replace(/^/gm, '  ')}`);
}

function round(v, digits) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
  const f = 10 ** digits;
  return Math.round(Number(v) * f) / f;
}

function die(msg, code) {
  console.error(`[baseline] ${msg}`);
  process.exit(code);
}
