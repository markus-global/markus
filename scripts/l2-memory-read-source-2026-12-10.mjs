#!/usr/bin/env node
/**
 * L2 验收 —— 记忆单一读源（T10b，进程级 + 真 SQLite）
 *
 * 为什么是进程级：L1（`packages/core/test/memory-read-source.test.ts`）用端口桩，
 * 测不到「查询构造 → 真 SqliteFactService → SQL → 行 → 读源」。这里用真
 * `SqliteFactService` + scratch 库跑**产品代码本身**（`ClaimsMemoryReadSource`），
 * 不复制一份查询形状。
 *
 * 判据（卡面 L2）：
 *   ① core 读出的条目集合与 direct sqlite 读 claims **逐条一致**（id 集合相等）；
 *   ② draft 不出现（默认 states=['active']）；显式索取才出现，且 provenance='observation'；
 *   ③ 过期行不出现（includeExpired 缺省 false）；
 *   ④ provenance 按谓词族映射（procedure/conclusion → curated，focus → observation）；
 *   ⑤ 读者越权读不到别的 agent 的 private 行。
 *
 * 跑法：`node scripts/l2-memory-read-source-2026-12-10.mjs [--keep]`
 * 前提：`pnpm build:ts`（本脚本读 dist，不读 src）。
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const KEEP = process.argv.includes('--keep');

const DIST = {
  storage: '../packages/storage/dist/index.js',
  om: '../packages/org-manager/dist/fact-service.js',
  readSource: '../packages/core/dist/memory/read-source.js',
};
for (const [name, p] of Object.entries(DIST)) {
  if (!existsSync(new URL(p, import.meta.url))) {
    console.error(`✗ 缺 dist: ${name} (${p}) —— 先跑 pnpm build:ts`);
    process.exit(2);
  }
}
const { openSqlite, closeSqlite } = await import(DIST.storage);
const { SqliteFactService } = await import(DIST.om);
const { ClaimsMemoryReadSource } = await import(DIST.readSource);

const AGENT = 'agt_l2_mem';
const OTHER = 'agt_l2_other';
const NOW = () => '2026-12-10T09:00:00.000Z';
const OLD = '2026-11-25T00:00:00.000Z'; // > 96h 之前 ⇒ focus 族 TTL 过期

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures += 1; console.log(`  ❌ ${name}${detail === undefined ? '' : ` — ${detail}`}`); }
}

const scratch = mkdtempSync(join(tmpdir(), 'markus-t10b-l2-'));
const dbPath = join(scratch, 'l2.db');
console.log(`scratch: ${dbPath}`);

const db = openSqlite(dbPath);
const svc = new SqliteFactService(db, { now: NOW });
const viewer = { agentId: AGENT, teamIds: [] };

function seed(label, over) {
  const { draft, ...rest } = over;
  const input = {
    workUnitRef: 'task:l2:r1',
    assertedBy: AGENT,
    sourceRefs: ['dlv_l2'],
    confidence: 1,
    subjectKind: 'agent',
    subjectId: AGENT,
    ...rest,
  };
  // 观察 = draft 态。`assert()` 总是按族策略落状态 —— agent.focus 不需第二核验 ⇒ active，
  // 所以夹具必须走 `assertDraft()`（与迁移脚本同一入口，否则产出的不是 draft，假绿）。
  const res = draft ? svc.assertDraft(input) : svc.assert(input);
  if (res.status !== 'asserted') {
    failures += 1;
    console.log(`  ❌ seed[${label}] rejected: ${JSON.stringify(res).slice(0, 200)}`);
    return undefined;
  }
  return res.fact;
}

try {
  // ─── 夹具（25 条：10 curated active + 3 procedure active + 5 draft 观察 + 2 过期 + 5 他人） ──
  const curatedIds = [];
  for (let i = 0; i < 10; i += 1) {
    const f = seed(`conclusion-${i}`, {
      predicate: `agent.conclusion.lesson_${String(i).padStart(2, '0')}`,
      value: `curated conclusion ${i} about memory read paths`,
    });
    if (f) curatedIds.push(f.id);
  }
  for (let i = 0; i < 3; i += 1) {
    const f = seed(`procedure-${i}`, {
      predicate: `agent.procedure.proc_${i}`,
      value: `procedure step ${i}: how to do the thing`,
    });
    if (f) curatedIds.push(f.id);
  }
  const draftIds = [];
  for (let i = 0; i < 5; i += 1) {
    const f = seed(`obs-${i}`, {
      predicate: `agent.focus.obs_l2_${i}`,
      value: `raw observation ${i}: something i noticed during work`,
      // 观察 = draft（未判断）；写入侧用 assertDraft（评审闸族不需要）
      draft: true,
    });
    if (f) draftIds.push(f.id);
  }
  // 过期：focus 族 96h TTL，createdAt 拉回 15 天前 ⇒ 派生成 expired，不进默认读结果
  const expired = seed('expired-obs', {
    predicate: 'agent.focus.obs_l2_expired',
    value: 'old observation that should be expired',
    draft: true,
    createdAt: OLD,
  });
  // 他人的 private 行（读者越权断言）
  for (let i = 0; i < 5; i += 1) {
    svc.assert({
      workUnitRef: 'task:l2:r2',
      assertedBy: OTHER,
      sourceRefs: ['dlv_l2_other'],
      confidence: 1,
      subjectKind: 'agent',
      subjectId: OTHER,
      predicate: `agent.conclusion.other_${i}`,
      value: `other agent private conclusion ${i}`,
    });
  }

  const source = new ClaimsMemoryReadSource({
    facts: svc,
    agentId: AGENT,
    viewer: () => viewer,
  });

  // ─── ① 逐条一致：core 读出的 active 集合 == direct SQL 的 active 集合 ─────────
  const active = source.read({ limit: 200 });
  const dbActive = db.prepare(
    "SELECT id FROM facts WHERE subject_kind='agent' AND subject_id=? AND state='active' ORDER BY id",
  ).all(AGENT).map((r) => r.id);
  const coreIds = active.map((e) => e.id).slice().sort();
  check('① core 读出的 active 集合与 direct sqlite 逐条一致', JSON.stringify(coreIds) === JSON.stringify(dbActive),
    `core=${coreIds.length} db=${dbActive.length}`);
  check('① 只读本 agent 的 agent.* 行（他人 private 一条不进）',
    active.every((e) => !e.predicate.includes('other_')) && active.length === 13,
    `rows=${active.length}`);

  // ─── ② draft 默认不出现；显式索取才出现 ────────────────────────────────────
  check('② draft 观察默认不出现', active.every((e) => !draftIds.includes(e.id)));
  const withDrafts = source.read({ states: ['active', 'draft'], limit: 200 });
  const draftInPull = withDrafts.filter((e) => draftIds.includes(e.id));
  check('② 显式 states=[active,draft] 时 draft 观察出现', draftInPull.length === 5, `got=${draftInPull.length}`);
  check("② draft 观察的 provenance = 'observation'", draftInPull.every((e) => e.provenance === 'observation'));

  // ─── L2 四腿（仓储评审必做）：记录型代理包住**真** SqliteFactService ──────────
  // 为什么是代理而不是 stub：stub 自己给 state / 自己给行，永远发现不了 `toRecord`
  // 漏映射；只有转调真实现 + 真 SQL 才能证「读源拿到的 state 是数据，不是编的」。
  // 代理由此必须**透明**：未记录的方法原样转发并 bind 到真 svc（否则 `this` 丢原型）。
  const recorded = [];
  const recordingFacts = new Proxy(svc, {
    get(target, prop) {
      if (prop === 'queryActive') {
        return (query) => {
          // 只记 states（本轮四腿关心的量）；不记 limit/orderBy —— 窗口常量合法漂移会让断言假红。
          recorded.push({ states: Array.isArray(query?.states) ? [...query.states] : query?.states });
          return target.queryActive(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const recordedSource = new ClaimsMemoryReadSource({
    facts: recordingFacts,
    agentId: AGENT,
    viewer: () => viewer,
  });

  // (a) 参数侧 + 先证代理被经过：read 一次 ⇒ 记录恰 1 条，且 states 深等于 ['active','draft']。
  //     先证「代理被经过」是把「代理挂错位」与「参数写错」两类红分开；空序列在 (a) 上必红。
  const draftViaProxy = recordedSource.read({ states: ['active', 'draft'], limit: 200 });
  check(
    'L2(a) 读源向端口索取的 states 深等于 [active,draft]（且代理确被经过：read 一次 = 记录一次）',
    recorded.length === 1 && JSON.stringify(recorded[0]?.states) === JSON.stringify(['active', 'draft']),
    `recorded=${JSON.stringify(recorded.map((r) => r.states))}`,
  );

  // (b) 夹具侧：按**稳定 draft id** 逐条定位（不是「有若干行」——换掉一行也绿）。
  const missingDraftIds = draftIds.filter((id) => !draftViaProxy.some((e) => e.id === id));
  check(
    'L2(b) 5 条 draft 观察逐条按 id 命中（按稳定 id，不看条数）',
    missingDraftIds.length === 0,
    `missing=${JSON.stringify(missingDraftIds)}`,
  );

  // (c) 数据侧：真 SQL 逐行取 state —— 三条件写全（null、undefined、闭集），不用 `∈` 简写。
  //     这条是 `claimsRowState` 抛错唯一的测试闸：读源若把 state 静默压成 null，这里立刻红。
  const proxyIds = draftViaProxy.map((e) => e.id);
  const stateRows = proxyIds.length
    ? db.prepare(`SELECT id, state FROM facts WHERE id IN (${proxyIds.map(() => '?').join(',')})`).all(...proxyIds)
    : [];
  const badStateRows = stateRows.filter(
    (r) => !(r.state !== null && r.state !== undefined && (r.state === 'active' || r.state === 'draft')),
  );
  check(
    'L2(c) 真 SQL 逐行 state 非 null/undefined 且属闭集 {active,draft}（三条件写全）',
    stateRows.length === proxyIds.length && badStateRows.length === 0,
    `rows=${stateRows.length}/${proxyIds.length} bad=${JSON.stringify(badStateRows.slice(0, 3))}`,
  );

  // (d) 反向控制：同库、同读源以 states:['active'] 再跑 ⇒ (b) 的 draft id 一条不出现。
  //     正向出现只证「索取有效」，反向缺席才证「出现是索取造成的」；缺 (d)，忽略 query 直读全表的实现也绿。
  const activeOnlyViaProxy = recordedSource.read({ states: ['active'], limit: 200 });
  const leakedDraftIds = draftIds.filter((id) => activeOnlyViaProxy.some((e) => e.id === id));
  check(
    "L2(d) states=['active'] 再跑：draft id 一条不出现（反向缺席才证「出现是索取造成的」）",
    leakedDraftIds.length === 0
      && recorded.length === 2
      && JSON.stringify(recorded[1]?.states) === JSON.stringify(['active']),
    `leaked=${JSON.stringify(leakedDraftIds)} recorded=${JSON.stringify(recorded.map((r) => r.states))}`,
  );

  // ─── ③ 过期行不出现 ──────────────────────────────────────────────────────
  if (expired) {
    check('③ 过期行不出现在默认读结果', !active.some((e) => e.id === expired.id));
  }

  // ─── ④ provenance 按谓词族映射 ──────────────────────────────────────────
  const badProv = active.filter((e) =>
    e.predicate.startsWith('agent.conclusion.') ? e.provenance !== 'curated'
      : e.predicate.startsWith('agent.procedure.') ? e.provenance !== 'curated'
        : e.provenance !== 'observation');
  check('④ provenance 映射：conclusion/procedure → curated，focus → observation', badProv.length === 0,
    JSON.stringify(badProv.slice(0, 3)));

  // ─── ⑤ 读者越权：换成别人的 viewer ⇒ 本 agent 的 private 行一条读不到 ─────
  const strangerSource = new ClaimsMemoryReadSource({
    facts: svc,
    agentId: AGENT,
    viewer: () => ({ agentId: 'agt_l2_stranger', teamIds: [] }),
  });
  check('⑤ 陌生读者读不到本 agent 的 private 行', strangerSource.read({ limit: 200 }).length === 0);

  // ─── 关键词路径也只在同一读源内（不会把 draft 混进来） ────────────────────
  const kw = source.read({ text: 'raw observation 3', limit: 20 });
  check('关键词路径不返回 draft（同一默认 states）', kw.every((e) => !draftIds.includes(e.id)), `got=${kw.length}`);

  console.log(failures === 0 ? '\n✅ L2 全绿' : `\n❌ L2 失败 ${failures} 条`);
} finally {
  try { closeSqlite(db); } catch { /* noop */ }
  if (!KEEP) rmSync(scratch, { recursive: true, force: true });
  else console.log(`kept: ${scratch}`);
}
process.exit(failures === 0 ? 0 : 1);
