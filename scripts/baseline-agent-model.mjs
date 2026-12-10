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
 *   窗口是**闭合区间** `[asOf - days, asOf)`。用同一个 `--as-of` 连跑两次，输出逐字节相同
 *   （不含任何 now()/时间戳）；默认 asOf = 当前时间，因此两次默认调用可能相差新到达的行。
 *   验证「连跑两次一致」时必须显式传同一个 `--as-of`。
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
const ACTIVITY_DERIVED_JOIN = `
  FROM agent_activities a
  LEFT JOIN (
    SELECT activity_id, metadata,
           ROW_NUMBER() OVER (PARTITION BY activity_id ORDER BY seq DESC, id DESC) AS rn
    FROM agent_activity_logs
    WHERE type = 'activity_end'
  ) e ON e.activity_id = a.id AND e.rn = 1
  WHERE a.started_at >= '${startIso}' AND a.started_at < '${asOfIso}'`;
const DERIVED_TOKENS = `COALESCE(json_extract(e.metadata,'$.totalTokens'), a.total_tokens)`;

const ledger = query(`
  SELECT
    (SELECT COUNT(*) FROM agent_decisions WHERE decision_type='pick') AS allDecisionsPick,
    (SELECT COUNT(*) FROM mailbox_items)                              AS allMailboxItems,
    (SELECT COUNT(*) FROM agent_activities)                           AS allActivities,
    (SELECT COUNT(*) FROM agent_activities
       WHERE started_at >= '${startIso}' AND started_at < '${asOfIso}')                       AS winActivities,
    (SELECT COALESCE(SUM(CASE WHEN ${DERIVED_TOKENS} = 0 THEN 1 ELSE 0 END),0)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winActivitiesZeroTokens,
    (SELECT CAST(COALESCE(SUM(${DERIVED_TOKENS}),0) AS INTEGER)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winSumTotalTokens,
    (SELECT CAST(COALESCE(SUM(COALESCE(json_extract(e.metadata,'$.totalTools'), a.total_tools)),0) AS INTEGER)
       ${ACTIVITY_DERIVED_JOIN})                                                              AS winSumTotalTools,
    (SELECT COUNT(*) ${ACTIVITY_DERIVED_JOIN} AND ${DERIVED_TOKENS} > 0)                       AS allActivitiesWithTokens;
`)[0];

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
  SELECT COUNT(*) AS n FROM facts;
`)[0];
const factPredicateRows = query(`
  SELECT
    CASE WHEN instr(predicate,'.') > 0
         THEN substr(predicate, 1, instr(predicate,'.'))
         ELSE predicate END AS family,
    COUNT(*) AS n
  FROM facts
  GROUP BY family
  ORDER BY n DESC, family ASC;
`);

// ── 汇总（确定性键序）──────────────────────────────────────────────────────
const report = {
  schema: 'markus.baseline.v1',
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
  for (const k of keys) {
    if (k.startsWith('window.')) continue; // 窗口端点天然随 as-of 漂移
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      changes.push({ key: k, before: a[k] ?? null, after: b[k] ?? null });
    }
  }
  compareResult = { baseline: resolve(String(comparePath)), changedCount: changes.length, changes };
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
