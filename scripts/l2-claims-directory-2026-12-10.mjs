#!/usr/bin/env node
/**
 * L2 验收 —— `[CLAIMS:]` 目录 + `[FACTS:]` 任务块（T10，进程级 + 真 SQLite）
 *
 * 为什么是进程级：L1（`packages/core/test/facts-block.test.ts`）只喂渲染器，测不到
 * 「查询构造 → port → SQL → 行 → 渲染」这条链。这里用真 `SqliteFactService` + scratch 库
 * 跑**产品代码本身**（`queryClaimsDirectory`），不复制一份查询形状 —— 复制形状等于测试
 * 跟着实现走。
 *
 * 夹具遵守写入侧契约（2026-12-10 实测，写错会变成假红）：
 *   · `agent.conclusion.*` / `team.*` 是 open family ⇒ **value 必须是非空字符串**；
 *   · 同一 subject + 谓词只允许一条 live 行（`must_supersede`），所以
 *     「21 条 task 主体行」= **21 个不同的 task 主体**，不是同一主体 21 条。
 *
 *   21 × `agent.conclusion.lesson_NN`（index / active / private）→ 造目录溢出
 *   21 × `task.completion_evidence`（21 个 task 主体；prereq / draft）→ 反向断言：一条都不进目录
 *    2 × `team.lesson_NN`（index / **draft**，需第二核验）→ 证明 states 过滤（index 但不是 active）
 *    2 × 本回合 task 主体的 `completion_evidence` + `rejection_reason`（prereq / draft）→ [FACTS:]
 *
 * 跑法：`node scripts/l2-claims-directory-2026-12-10.mjs [--keep]`
 * 前提：`pnpm build:ts`（本脚本读 dist，不读 src）。
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const KEEP = process.argv.includes('--keep');

const DIST = {
  storage: '../packages/storage/dist/index.js',
  om: '../packages/org-manager/dist/fact-service.js',
  claimsDir: '../packages/core/dist/facts/claims-directory.js',
  block: '../packages/core/dist/facts/facts-block.js',
};
for (const [name, p] of Object.entries(DIST)) {
  if (!existsSync(new URL(p, import.meta.url))) {
    console.error(`✗ 缺 dist: ${name} (${p}) —— 先跑 pnpm build:ts`);
    process.exit(2);
  }
}
const { openSqlite, closeSqlite } = await import(DIST.storage);
const { SqliteFactService } = await import(DIST.om);
const { queryClaimsDirectory } = await import(DIST.claimsDir);
const {
  renderClaimsDirectory,
  renderFactsBlock,
  toClaimsRow,
  toFactView,
  CLAIMS_DIR_MAX_ROWS,
  CLAIMS_DIR_MAX_CHARS,
} = await import(DIST.block);

const TASK = 'tsk_l2_claims_directory';
const VIEWER = 'agt_l2_viewer';
const STRANGER = 'agt_l2_stranger';
const TEAM = 'team_l2';
const NOW = () => '2026-12-10T09:00:00.000Z';
const N_INDEX = 21;
const N_TASK_SUBJECTS = 21;

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    failures += 1;
    console.log(`  ❌ ${name}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'markus-t10-l2-'));
const dbPath = join(scratch, 'l2.db');
console.log(`scratch: ${dbPath}`);

const db = openSqlite(dbPath);
const svc = new SqliteFactService(db, { now: NOW });
const viewer = { agentId: VIEWER, teamIds: [TEAM] };

function seed(label, over) {
  const res = svc.assert({
    workUnitRef: 'task:l2:r1',
    // `agent.conclusion` 是 owner-only（asserted_by 必须等于 agent 主体 id），
    // 所以默认用 VIEWER 本人署名 —— 夹具也不能绕过这条规则。
    assertedBy: VIEWER,
    sourceRefs: ['dlv_l2'],
    confidence: 1,
    ...over,
  });
  if (res.status !== 'asserted') {
    failures += 1;
    console.log(`  ❌ seed[${label}] rejected: ${JSON.stringify(res).slice(0, 200)}`);
    return undefined;
  }
  return res.fact;
}

try {
  // ─── 夹具 ────────────────────────────────────────────────────────────────
  const indexIds = [];
  for (let i = 0; i < N_INDEX; i += 1) {
    const f = seed(`conclusion-${i}`, {
      subjectKind: 'agent',
      subjectId: VIEWER,
      predicate: `agent.conclusion.lesson_${String(i).padStart(2, '0')}`,
      value: `lesson ${i}: a conclusion that needs no second verification`,
    });
    if (f) indexIds.push(f.id);
  }
  const taskSubjectIds = [];
  for (let i = 0; i < N_TASK_SUBJECTS; i += 1) {
    const sid = `tsk_l2_other_${String(i).padStart(2, '0')}`;
    const f = seed(`task-${i}`, {
      subjectKind: 'task',
      subjectId: sid,
      predicate: 'task.completion_evidence',
      value: { summary: `evidence ${i}`, evidence_refs: [`dlv_l2_${i}`] },
      sourceRefs: [`dlv_l2_${i}`],
      // task 族 visibility='team'：不传 scopeId 时 insert 默认 ''（空归属）⇒
      // viewer.teamIds 匹配不上，行会静默不可见（夹具必须显式声明归属）。
      scopeKind: 'team',
      scopeId: TEAM,
    });
    if (f) taskSubjectIds.push(sid);
  }
  for (let i = 0; i < 2; i += 1) {
    seed(`team-${i}`, {
      subjectKind: 'agent',
      subjectId: VIEWER,
      predicate: `team.lesson_${String(i).padStart(2, '0')}`,
      value: `team lesson ${i}: index visible but requires second verification`,
      scopeKind: 'team',
      scopeId: TEAM,
    });
  }
  // 本回合 task 主体的两行（[FACTS:] 用；同 subject 两个不同谓词 ⇒ 都合法）
  const ownEvidence = seed('own-ce', {
    subjectKind: 'task',
    subjectId: TASK,
    predicate: 'task.completion_evidence',
    value: { summary: 'own evidence', evidence_refs: ['dlv_own'] },
    sourceRefs: ['dlv_own'],
    scopeKind: 'team',
    scopeId: TEAM,
  });
  seed('own-rejection', {
    subjectKind: 'task',
    subjectId: TASK,
    predicate: 'task.rejection_reason',
    value: { reason: 'own rejection', blocking_refs: ['x'] },
    sourceRefs: ['x'],
    scopeKind: 'team',
    scopeId: TEAM,
  });

  const total = db.prepare('SELECT count(*) AS c FROM facts').get().c;
  const drafts = db.prepare("SELECT count(*) AS c FROM facts WHERE state = 'draft'").get().c;
  const byState = db.prepare('SELECT injection, state, count(*) AS c FROM facts GROUP BY injection, state ORDER BY injection, state').all();
  console.log(`\n夹具: ${total} 行, draft ${drafts} 行`);
  console.log('  分布:', byState.map(r => `${r.injection}/${r.state}=${r.c}`).join(' '));
  check('夹具落库总数 = 46', total === 46, `实测 ${total}`);
  check('draft = 25（21 task + 2 team + 2 own）', drafts === 25, `实测 ${drafts}`);
  check('index/active = 21（只有 agent.conclusion 族）',
    byState.some(r => r.injection === 'index' && r.state === 'active' && r.c === 21),
    JSON.stringify(byState));

  // ─── ① 目录：窗口 / injections / states / 无重复 ─────────────────────────
  console.log('\n① [CLAIMS:] 目录（taskId = 本回合主体）');
  const dir = queryClaimsDirectory(svc, {
    taskId: TASK,
    viewer,
    window: CLAIMS_DIR_MAX_ROWS * 4,
    maxRows: CLAIMS_DIR_MAX_ROWS,
  });
  check('窗口截断到 20 行', dir.rows.length === CLAIMS_DIR_MAX_ROWS, `实测 ${dir.rows.length}`);
  check('truncated = true（21 > 20）', dir.truncated === true);
  check('只有 index/active 族（21 条 task 主体行一条都不进目录：injections 过滤）',
    dir.rows.every(r => r.predicate.startsWith('agent.conclusion.') && r.subjectKind === 'agent'),
    `实测族: ${[...new Set(dir.rows.map(r => r.predicate.split('.').slice(0, 2).join('.')))].join(', ')}`);
  check('index 但 draft 的 2 条 team 行被 states 过滤掉',
    dir.rows.every(r => !r.predicate.startsWith('team.')));
  check('无重复 id', new Set(dir.rows.map(r => r.id)).size === dir.rows.length);

  // ─── ② 渲染：页脚 / 无数字 / 点名 claim_get / 行首 id 形状 ───────────────
  console.log('\n② 目录渲染');
  const rendered = renderClaimsDirectory(dir.rows.map(toClaimsRow), { now: Date.parse(NOW()), truncated: dir.truncated });
  check('总字符 ≤ 1200', rendered.length <= CLAIMS_DIR_MAX_CHARS, `实测 ${rendered.length}`);
  console.log(`  [读数] ${rendered.length} 字符 / ${rendered.split('\n').length} 行`);
  const footerLines = rendered.split('\n').filter(l => l.includes('claim_get'));
  check('有页脚（截断必出，静默切不可接受）', footerLines.length === 1, `命中 ${footerLines.length} 行`);
  check('页脚无数字（不编造条数）', footerLines.length === 1 && !/[0-9]/.test(footerLines[0]), footerLines[0]);
  check('页脚点名 claim_get（F10 终稿措辞）', footerLines.length === 1 && footerLines[0].includes('claim_get'), footerLines[0]);
  console.log(`  [读数] footer = ${footerLines[0]}`);
  const bodyLines = rendered.split('\n').slice(1).filter(l => l.startsWith('·'));
  const ID_RE = /^· fact_[0-9a-f]{24} /;
  check('每行行首 token 是完整 fact id（29 字符）',
    bodyLines.length > 0 && bodyLines.every(l => ID_RE.test(l)),
    `${bodyLines.filter(l => !ID_RE.test(l)).length} 行不合格`);
  check('未核验标记不进目录（族门控：agent.conclusion 无需第二核验）',
    !rendered.includes('⚠unverified'), rendered.includes('⚠unverified') ? '出现了 ⚠unverified' : '');

  // ─── ③ 可达性腿：被窗口切掉的行必须能再读到（页脚从散文变事实）─────────
  console.log('\n③ 可达性（被窗口切掉的行）');
  const all = svc.queryActive({
    states: ['active'],
    injections: ['index'],
    orderBy: 'created_at_asc',
    limit: 1000,
    viewer,
  });
  const keptIds = new Set(dir.rows.map(r => r.id));
  const dropped = indexIds.filter(id => !keptIds.has(id));
  check('恰好切掉 1 行', dropped.length === 1, `实测 ${dropped.length}`);
  check('全量 index/active = 21（窗口 80 内取全）', all.length === 21, `实测 ${all.length}`);
  check('被切掉的行可再读到（active 不受限）',
    dropped.length === 1 && all.some(r => r.id === dropped[0]));

  // ─── ④ excludeSubject（端口层：同一条 WHERE 排除，不是内存丢弃）──────────
  console.log('\n④ excludeSubject（端口层）');
  // 说明：目录的 T1 层（本回合 subject 的 index 行）在当前族策略下**不可达** ——
  // task 族 injection='prereq'，所以 task 主体没有任何 index 行；而 DB 触发器拒绝
  // `draft → active`（实测 "illegal facts.state transition"），夹具也无法造出
  // 「task 主体 + index + active」的行。因此 T1 用**端点断言**（拼成后总集与无重复）
  // 覆盖，excludeSubject 则在它真正起作用的那一层验证：端口 WHERE。
  const withoutExclude = svc.queryActive({ states: ['active'], injections: ['index'], orderBy: 'created_at_asc', limit: 80, viewer });
  const withExclude = svc.queryActive({
    states: ['active'],
    injections: ['index'],
    orderBy: 'created_at_asc',
    limit: 80,
    excludeSubject: { kind: 'agent', id: VIEWER },
    viewer,
  });
  check('不带 excludeSubject 时取到 21 行', withoutExclude.length === 21, `实测 ${withoutExclude.length}`);
  check('带 excludeSubject 时被排除到 0 行（走 WHERE，不是先取后丢）', withExclude.length === 0, `实测 ${withExclude.length}`);
  check('目录结果去重（无重复 id）', new Set(dir.rows.map(r => r.id)).size === dir.rows.length);
  check('T1 不可达已核实：task 主体没有任何 index 行',
    svc.queryActive({ subjectKind: 'task', subjectId: TASK, states: ['active', 'draft'], injections: ['index'], limit: 80, viewer }).length === 0);

  // ─── ⑤ [FACTS:] 任务块（prereq，含 draft）────────────────────────────────
  console.log('\n⑤ [FACTS:] 任务块（prereq + draft）');
  const prereqRows = svc.queryActive({
    subjectKind: 'task',
    subjectId: TASK,
    states: ['active', 'draft'],
    injections: ['prereq'],
    orderBy: 'created_at_desc',
    limit: 1000,
    viewer,
  });
  check('取到本回合主体的 2 行（limit 1000 = 取数完整，截断在渲染层）', prereqRows.length === 2, `实测 ${prereqRows.length}`);
  const factsBlock = renderFactsBlock('task', TASK, prereqRows.map(toFactView), { truncated: prereqRows.length === 1000 });
  const fLines = factsBlock.split('\n').slice(1).filter(l => l.startsWith('·'));
  check('渲染出 2 行 fact（不是「0 行 + +N more」）', fLines.length === 2, `实测 ${fLines.length} 行`);
  check('每行行首是完整 id', fLines.every(l => ID_RE.test(l)));
  check('draft 行带「未核验」标记（reviewer 看得到未核验证据）', fLines.every(l => l.includes('⚠unverified')));
  check('未截断时不出页脚', !factsBlock.includes('more ('));
  // truncated 是调用方的独立输入（行数 == limit）：即使全部放得下也必须出页脚，否则=声明完整。
  const truncatedBlock = renderFactsBlock('task', TASK, prereqRows.map(toFactView), { truncated: true });
  check('truncated:true 时必出页脚（即使行全放得下）',
    truncatedBlock.split('\n').some(l => l.includes('pull by id')), truncatedBlock.split('\n').pop());

  // ─── ⑥ viewer 注入：别的 agent 读不到 private 结论 ───────────────────────
  console.log('\n⑥ viewer 注入（可见性端到端）');
  const stranger = svc.queryActive({ states: ['active'], injections: ['index'], orderBy: 'created_at_asc', limit: 1000, viewer: { agentId: STRANGER, teamIds: [] } });
  check('陌生 agent 读不到本 agent 的 private 结论', stranger.length === 0, `实测 ${stranger.length} 行`);
  const noViewer = svc.queryActive({ states: ['active'], injections: ['index'], orderBy: 'created_at_asc', limit: 1000 });
  check('不传 viewer 就不过滤（⇒ viewer 必须由运行时注入，不能是模型面可选键）', noViewer.length === 21, `实测 ${noViewer.length}`);
} catch (err) {
  failures += 1;
  console.error('\n✗ harness 异常:', err);
} finally {
  closeSqlite();
  if (!KEEP) rmSync(scratch, { recursive: true, force: true });
  else console.log(`\n取证保留: ${scratch}`);
}

console.log(`\n${failures === 0 ? '✅ L2 全绿' : `❌ L2 失败 ${failures} 项`}`);
process.exit(failures === 0 ? 0 : 1);
