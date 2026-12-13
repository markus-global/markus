#!/usr/bin/env node
/**
 * migrate-claims-2026-12-10.mjs — T9 6a 迁移：observations.json / knowledge.md -> claims。
 *
 * 数据隔离（Owner 强制，不可协商）
 *   1. 本脚本**只允许**在 /tmp 副本上运行：`--db` 与 `--agents-root` 必须落在
 *      /tmp（或 /private/tmp）下，且在 ~/.markus 之内一律拒绝。
 *   2. 启动时断言 `MARKUS_HOME` 已设置且**不**指向 ~/.markus（退出码 2）。
 *   3. 写入全部走 `SqliteFactService`（唯一写者），脚本自己不写一行 SQL DML。
 *      数据库的建表 / ALTER / 回填由 `openSqlite()` 走**应用同一条升级路径**完成。
 *
 * 幂等
 *   行身份 = (subject, predicate)。重复运行：已存在的行跳过（记 skipped），
 *   不会因 `must_supersede` 被打断。
 *
 * 用法
 *   node scripts/migrate-claims-2026-12-10.mjs --db /tmp/mig-x/data.db \
 *        --agents-root /tmp/mig-x/agents [--apply] [--report /tmp/mig-x/report.json]
 *   --apply  才真正写 knowledge.md（先备份 .bak）并把 observations.json 改名为 .migrated
 *   --strict 有任何 content-diff 时退出码 3（给 CI / 复核用）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  SqliteFactService,
  parseKnowledgeMd,
  renderKnowledgeMd,
  predicateForSection,
  normalizeKnowledgeMd,
} from '../packages/org-manager/dist/index.js';
import { openSqlite, closeSqlite } from '../packages/storage/dist/index.js';

const LIVE_HOME = join(homedir(), '.markus');
const TEMP_ROOTS = ['/tmp', '/private/tmp'];

function fail(code, message) {
  process.stderr.write(`[migrate] REJECTED: ${message}\n`);
  process.exit(code);
}

function assertTempPath(p, label) {
  const abs = resolve(p);
  if (abs === LIVE_HOME || abs.startsWith(LIVE_HOME + sep)) {
    fail(2, `${label} points inside the live home (${LIVE_HOME}): ${abs}`);
  }
  if (!TEMP_ROOTS.some(root => (abs === root || abs.startsWith(root + sep)))) {
    fail(2, `${label} must live under /tmp (or /private/tmp), got ${abs}`);
  }
  return abs;
}

const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const opt = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};

// ── 安全闸 ─────────────────────────────────────────────────────────────────
const mk = process.env.MARKUS_HOME;
if (!mk) fail(2, 'MARKUS_HOME must be set to the scratch home this run is acting on');
if (resolve(mk) === LIVE_HOME || resolve(mk).startsWith(LIVE_HOME + sep)) {
  fail(2, `MARKUS_HOME points at the live home (${mk}) — this script only runs on a /tmp copy`);
}
const dbPath = opt('db');
const agentsRoot = opt('agents-root');
if (!dbPath || !agentsRoot) fail(2, 'usage: --db <copy.db> --agents-root <copy/agents>');
const absDb = assertTempPath(dbPath, '--db');
const absAgents = assertTempPath(agentsRoot, '--agents-root');
if (!existsSync(absDb)) fail(2, `db copy not found: ${absDb}`);
if (!existsSync(absAgents)) fail(2, `agents copy not found: ${absAgents}`);
const apply = flag('apply');
const strict = flag('strict');

// ── 1. 数据库升级（应用同一条路径：openSqlite -> SCHEMA + ALTER + 回填 + 守卫） ──
const db = openSqlite(absDb);
const facts = new SqliteFactService(db);
const count = sql => Number(db.prepare(sql).get()?.c ?? 0);
const dbBefore = {
  rows: count('SELECT COUNT(*) c FROM facts'),
};
const dbAfter = {
  rows: count('SELECT COUNT(*) c FROM facts'),
  byState: db.prepare("SELECT COALESCE(state,'NULL') s, COUNT(*) c FROM facts GROUP BY 1 ORDER BY 1").all(),
  byInjection: db.prepare("SELECT COALESCE(injection,'NULL') i, COUNT(*) c FROM facts GROUP BY 1 ORDER BY 1").all(),
  nullStateRows: count('SELECT COUNT(*) c FROM facts WHERE state IS NULL'),
};

// ── 2. 逐 agent：observations.json -> draft；knowledge.md 段 -> procedure/conclusion ──
const report = {
  generatedAt: new Date().toISOString(),
  mode: apply ? 'apply' : 'dry-run',
  db: { path: absDb, before: dbBefore, after: dbAfter },
  agents: [],
  totals: {
    observationsSeen: 0,
    observationsMigrated: 0,
    observationsSkipped: 0,
    knowledgeFiles: 0,
    sectionsMigrated: 0,
    sectionsManual: 0,
    sectionsSkippedBuffer: 0,
    bufferRowsMigrated: 0,
    filesIdentical: 0,
    filesCosmeticDiff: 0,
    filesStructuralDiff: 0,
    filesContentDiff: 0,
    // rejected 不再静默：按 code 分桶（must_supersede / unknown_predicate / ...）
    rejectedByCode: {},
  },
  contentDiffFiles: [],
};

/**
 * 三类 diff，每一类都能用一句话说清：
 *   identical  —— 逐字相同（normalize 后）
 *   cosmetic   —— 只差“空章节”（没有行的标题不存）与 `_observations` 缓冲区
 *                （缓冲区被抽成 draft 行，不再属于 knowledge 投影）
 *   structural —— 正文完全相同，但标题换成了确定性 slug / 章节排序变了
 *   content    —— 正文本身不同 ⇒ 必须解释，否则迁移不合格
 */
function bodiesOf(md) {
  return parseKnowledgeMd(md).sections
    .filter(s => !s.skipped && s.body.trim().length > 0 && s.body.trim() !== '<!-- keep -->')
    .map(s => s.body.trim())
    .sort();
}

function classifyDiff(original, rendered) {
  if (normalizeKnowledgeMd(original) === normalizeKnowledgeMd(rendered)) return 'identical';
  if (JSON.stringify(bodiesOf(original)) === JSON.stringify(bodiesOf(rendered))) {
    // 正文集合一致：再区分「只有空章节 / 缓冲区差异」与「标题或顺序变化」
    const headingsOf = md => parseKnowledgeMd(md).sections.filter(s => s.body.trim().length > 0).map(s => s.name).sort();
    return JSON.stringify(headingsOf(original)) === JSON.stringify(headingsOf(rendered)) ? 'cosmetic' : 'structural';
  }
  return 'content';
}

/**
 * rejected / 非 asserted 一律记账 + stderr 一行，别让 must_supersede 静默消失。
 * 计数进 report.totals.rejectedByCode（按 code 分桶），stderr 带 code + predicate 便于复核。
 */
function noteRejected(res, predicate) {
  if (!res || res.status === 'asserted') return;
  const code = res.code || 'unknown';
  report.totals.rejectedByCode[code] = (report.totals.rejectedByCode[code] || 0) + 1;
  process.stderr.write(`rejected ${code} ${predicate}\n`);
}

const insertKey = new Map();
function alreadyThere(subjectId, predicate) {
  const key = `${subjectId}\u0000${predicate}`;
  if (insertKey.has(key)) return true;
  // 存在性 ≡ findActive（含 draft；含 TTL 已过期但 state 仍 active 的行）——
  // 幂等检查必须与写入路径的 must_supersede 判定同语义，否则前次部分运行留下的
  // draft 会被漏判 ⇒ 再 assert 撞 must_supersede ⇒ 幂等性破。故 states 显式含 draft
  // 且 includeExpired:true（findActive 不做 TTL 过滤）。此处语义 ≠ render 的可见性口径。
  const rows = facts.queryActive({
    subjectKind: 'agent',
    subjectId,
    predicate,
    states: ['active', 'draft'],
    includeExpired: true,
    limit: 1,
  });
  const exists = rows.length > 0;
  if (exists) insertKey.set(key, true);
  return exists;
}

const obsSlug = id => String(id).replace(/[^\p{L}\p{N}._-]/gu, '-').slice(0, 50);

for (const agentId of readdirSync(absAgents).sort()) {
  const dir = join(absAgents, agentId);
  const entry = { agentId, observations: null, knowledge: null };

  // 2a. observations.json -> agent.focus.obs-<id> (draft)
  const obsPath = join(dir, 'observations.json');
  if (existsSync(obsPath)) {
    let rows = [];
    try {
      const parsed = JSON.parse(readFileSync(obsPath, 'utf8'));
      rows = Array.isArray(parsed) ? parsed : [];
    } catch {
      entry.observations = { error: 'unparseable observations.json' };
    }
    if (entry.observations === null) {
      let migrated = 0;
      let skipped = 0;
      for (const row of rows) {
        report.totals.observationsSeen += 1;
        const content = typeof row.content === 'string' ? row.content : '';
        const predicate = `agent.focus.obs-${obsSlug(row.id ?? `idx${migrated + skipped}`)}`;
        if (content.trim().length === 0 || alreadyThere(agentId, predicate)) {
          skipped += 1;
          continue;
        }
        const res = facts.assertDraft({
          subjectKind: 'agent',
          subjectId: agentId,
          predicate,
          value: content,
          workUnitRef: 'migration:observations',
          assertedBy: agentId,
          sourceRefs: [`observations.json#${row.id ?? 'unknown'}`],
          createdAt: typeof row.timestamp === 'string' ? row.timestamp : undefined,
        });
        if (res.status === 'asserted') migrated += 1;
        else { skipped += 1; noteRejected(res, predicate); }
      }
      entry.observations = { rows: rows.length, migrated, skipped };
      report.totals.observationsMigrated += migrated;
      report.totals.observationsSkipped += skipped;
      if (apply && migrated + skipped === rows.length) {
        renameSync(obsPath, `${obsPath}.migrated`);
        entry.observations.archiveRenamed = true;
      }
    }
  }

  // 2b. knowledge.md 段 -> agent.procedure.* / agent.conclusion.*
  const kmPath = join(dir, 'knowledge.md');
  if (existsSync(kmPath)) {
    report.totals.knowledgeFiles += 1;
    const original = readFileSync(kmPath, 'utf8');
    const parsed = parseKnowledgeMd(original);
    let migrated = 0;
    let manual = 0;
    let buffer = 0;
    let bufferIndex = 0;
    for (const section of parsed.sections) {
      if (section.skipped === 'observations-buffer') {
        buffer += 1;
        // 缓冲区不是 knowledge（不进投影），但也不能“迁移即丢”：
        // 落成 draft 观察行（agent.focus.*，draft 不进目录），与 observations.json 同口径。
        if (section.body.trim().length > 0) {
          const predicate = `agent.focus.obs-md-${bufferIndex}`;
          bufferIndex += 1;
          if (!alreadyThere(agentId, predicate)) {
            const res = facts.assertDraft({
              subjectKind: 'agent',
              subjectId: agentId,
              predicate,
              value: section.body,
              workUnitRef: 'migration:knowledge-buffer',
              assertedBy: agentId,
              sourceRefs: [`knowledge.md#_observations`],
            });
            if (res.status === 'asserted') {
              migrated += 1;
              report.totals.bufferRowsMigrated += 1;
            } else {
              noteRejected(res, predicate);
            }
          }
        }
        continue;
      }
      if (section.body.length === 0) continue;
      let { predicate, manual: isManual } = predicateForSection(section);
      // 同一个文件里可能出现两个同名 ## 章节（实测有）。行身份是 (subject, predicate)，
      // 不区分就只能丢掉第二段 —— 那是迁移即丢。用确定性后缀保留：段二 -> <slug>-2。
      if (alreadyThere(agentId, predicate)) {
        const base = predicate;
        let n = 2;
        while (alreadyThere(agentId, `${base}-${n}`)) n += 1;
        predicate = `${base}-${n}`;
      }
      const input = {
        subjectKind: 'agent',
        subjectId: agentId,
        predicate,
        value: section.body,
        workUnitRef: 'migration:knowledge',
        assertedBy: agentId,
        sourceRefs: [isManual ? `manual:knowledge.md#${section.name}` : `knowledge.md#${section.name}`],
      };
      const res = isManual ? facts.assertDraft(input) : facts.assert(input);
      if (res.status === 'asserted') {
        migrated += 1;
        if (isManual) manual += 1;
      } else {
        noteRejected(res, predicate);
      }
    }
    report.totals.sectionsMigrated += migrated;
    report.totals.sectionsManual += manual;
    report.totals.sectionsSkippedBuffer += buffer;

    const claims = [
      // 重建 knowledge.md 是「可见性口径」：含 draft（manual 段走 assertDraft），但**不加**
      // includeExpired（与 alreadyThere 的存在性口径不同，分别写死、不共用常量）。
      ...facts.queryActive({ subjectKind: 'agent', subjectId: agentId, predicatePrefix: 'agent.procedure.', states: ['active', 'draft'], limit: 1000 }),
      ...facts.queryActive({ subjectKind: 'agent', subjectId: agentId, predicatePrefix: 'agent.conclusion.', states: ['active', 'draft'], limit: 1000 }),
    ].map(c => ({ predicate: c.predicate, value: typeof c.value === 'string' ? c.value : JSON.stringify(c.value), createdAt: c.createdAt, id: c.id }));
    const rendered = renderKnowledgeMd(claims, parsed.preamble.replace(/^\s+/, '') || '# Knowledge');
    const kind = classifyDiff(original, rendered);
    if (kind === 'identical') report.totals.filesIdentical += 1;
    else if (kind === 'cosmetic') report.totals.filesCosmeticDiff += 1;
    else if (kind === 'structural') report.totals.filesStructuralDiff += 1;
    else {
      report.totals.filesContentDiff += 1;
      report.contentDiffFiles.push({ agentId, predicateCount: claims.length });
    }
    entry.knowledge = {
      sections: parsed.sections.length,
      migrated,
      manual,
      buffer,
      claims: claims.length,
      diff: kind,
    };
    // content 差异不自动改写：得人看过（不猜）。apply 下只重写 identical/cosmetic/structural。
    if (apply && kind !== 'content') {
      copyFileSync(kmPath, `${kmPath}.bak`);
      writeFileSync(kmPath, rendered, 'utf8');
      entry.knowledge.rewritten = true;
    }
  }

  if (entry.observations || entry.knowledge) report.agents.push(entry);
}

closeSqlite();

report.verdict =
  report.totals.filesContentDiff === 0 && dbAfter.nullStateRows === 0 ? 'clean' : 'needs-review';
const reportPath = opt('report');
if (reportPath) {
  mkdirSync(join(reportPath, '..'), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
}
process.stdout.write(JSON.stringify({
  mode: report.mode,
  db: report.db.after,
  totals: report.totals,
  verdict: report.verdict,
  contentDiffFiles: report.contentDiffFiles,
}, null, 2) + '\n');

if (strict && report.verdict !== 'clean') process.exit(3);
