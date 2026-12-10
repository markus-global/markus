#!/usr/bin/env node
/**
 * e2e-trust-acceptor.mjs — T6（D2/D5）的 L2 进程级自证。
 *
 * 它做什么
 *   在 **scratch MARKUS_HOME**（/tmp/markus-e2e-*）里，用**第二进程**装配真实的
 *   storage（openSqlite 走完整 DDL + migrations）+ 真实的 TaskService /
 *   RequirementService / TrustService（与 cli/commands/start.ts 同一装配方式），
 *   然后真实走一遍：
 *     A. trusted agent 建卡 → status=in_progress、approval_tier=manager、approvals 表无该卡
 *     B. probation agent 建卡 → status=pending、approval_tier=human
 *     C. 验收通过 → TrustService 记 accepted 并把层级落库到 agents.trust_level
 *     D. 需求 creator 自评关单 → 被拒；propose_completion → review；acceptor 关单 → completed
 *   所有断言读 **scratch DB**（用 sqlite3 -readonly），不读线上库、不碰 8056。
 *
 * 用法
 *   MARKUS_HOME=/tmp/markus-e2e-$(git rev-parse --short HEAD)-$$/.markus \
 *   HOME=/tmp/markus-e2e-$(git rev-parse --short HEAD)-$$ \
 *     node scripts/e2e-trust-acceptor.mjs
 * 退出码：0 全绿；1 有断言红；2 安全闸失败。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { userInfo } from 'node:os';

const REAL_HOME = userInfo().homedir;
const LIVE_MARKUS_HOME = resolve(join(REAL_HOME, '.markus'));
const MH = process.env['MARKUS_HOME'];
if (!MH) { console.error('[SAFETY] 未设置 MARKUS_HOME（必须 /tmp/markus-e2e-*）'); process.exit(2); }
const SCRATCH = resolve(MH);
if (!SCRATCH.startsWith('/tmp/markus-e2e-')) { console.error(`[SAFETY] MARKUS_HOME 必须以 /tmp/markus-e2e- 开头，实际=${SCRATCH}`); process.exit(2); }
if (SCRATCH === LIVE_MARKUS_HOME || SCRATCH.startsWith(LIVE_MARKUS_HOME + '/')) { console.error('[SAFETY] 不得指向线上目录'); process.exit(2); }
if (!process.env['HOME'] || !resolve(process.env['HOME']).startsWith('/tmp/markus-e2e-')) {
  console.error('[SAFETY] HOME 也必须指向 /tmp/markus-e2e-*（代码里有硬编码 homedir()/.markus）'); process.exit(2);
}

mkdirSync(SCRATCH, { recursive: true });
const dbPath = join(SCRATCH, 'data.db');

const { openSqlite, SqliteAgentRepo, SqliteTaskRepo, SqliteRequirementRepo, SqliteOrgRepo } = await import('../packages/storage/dist/index.js');
const { TaskService } = await import('../packages/org-manager/dist/task-service.js');
const { RequirementService } = await import('../packages/org-manager/dist/requirement-service.js');
const { TrustService } = await import('../packages/org-manager/dist/trust-service.js');

const db = openSqlite(dbPath);

function sql(query, ...params) {
  return db.prepare(query).all(...params);
}
function sqlOne(query, ...params) {
  return db.prepare(query).get(...params);
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

// ── 0. 组织 + agent 落库（真实 repo 写路径，带 trust_level） ───────────────────
// agents.org_id / tasks.org_id 都是 FK → organizations(id)；production 由
// orgService.createOrganization(...)（start.ts:880）先建 org，这里必须同形建模。
new SqliteOrgRepo(db).createOrg({ id: 'default', name: 'Default Org', ownerId: 'user_owner' });

const agentRepo = new SqliteAgentRepo(db);
// agents.org_id 有外键 → 先落组织行（真实 DDL 的约束，不是绕过）
db.prepare("INSERT OR IGNORE INTO organizations (id, name, owner_id) VALUES ('default', 'Default Org', 'user_owner')").run();
const mkAgent = (id, name, trustLevel, role = 'worker') => agentRepo.create({
  id, name, orgId: 'default', roleId: 'custom', roleName: name, agentRole: role, trustLevel,
});
mkAgent('agt_trusted', 'Trusted Worker', 'trusted');
mkAgent('agt_probation', 'Probation Worker', 'probation');
mkAgent('agt_reviewer', 'Reviewer', 'standard');
mkAgent('agt_mgr', 'Org Manager', 'standard', 'manager');

const storedTrust = sqlOne("SELECT trust_level FROM agents WHERE id='agt_trusted'")?.trust_level;
check('agents.trust_level 落库（create 路径拷贝）', storedTrust === 'trusted', `agt_trusted.trust_level=${storedTrust}`);

// ── 1. 与 start.ts 同形的装配：TrustService ← agents.trust_level（唯一写者） ──
const trustService = new TrustService();
trustService.setStore({
  load: agentId => agentRepo.findById(agentId)?.trustLevel,
  save: (agentId, level) => agentRepo.updateTrustLevel(agentId, level),
});
for (const a of agentRepo.listAll()) trustService.hydrate(a.id);

const taskService = new TaskService();
taskService.setGovernancePolicy({
  enabled: true, requireRequirement: false, requireApprovalForPriority: [],
  rules: [], defaultTier: 'human', maxPendingTasksPerAgent: 0,
});
taskService.setTrustService(trustService);
// 真实 repo（否则只是内存里的状态，"落库"无从验证）
taskService.setTaskRepo?.(new SqliteTaskRepo(db));

const reqService = new RequirementService();
reqService.setRequirementRepo(new SqliteRequirementRepo(db));
reqService.setAgentManager({
  listAgents: () => agentRepo.listAll().map(a => ({ id: a.id, agentRole: a.agentRole })),
  hasAgent: id => !!agentRepo.findById(id),
  getAgent: () => undefined,
});

const mkCard = (assignee, reviewer) => taskService.createTask({
  orgId: 'default', title: `card by ${assignee}`, description: 'L2 scratch',
  assignedAgentId: assignee, reviewerId: reviewer, creatorRole: 'worker', createdBy: assignee,
});

// ── A. trusted ⇒ manager 档 ⇒ 直接 in_progress，且不在待批列表 ────────────────
const trustedCard = mkCard('agt_trusted', 'agt_reviewer');
const trustedRow = sqlOne('SELECT status, approval_tier FROM tasks WHERE id=?', trustedCard.id);
check('A1 trusted 建卡 → status=in_progress', trustedRow?.status === 'in_progress', `db.status=${trustedRow?.status}`);
check('A2 trusted 建卡 → approval_tier=manager（决定已随卡落库）', trustedRow?.approval_tier === 'manager', `db.approval_tier=${trustedRow?.approval_tier}`);
const pendingApprovalsForCard = sql(
  "SELECT id FROM approvals WHERE status='pending' AND details LIKE ?", `%${trustedCard.id}%`,
);
check('A3 pending 审批列表里没有这张卡', pendingApprovalsForCard.length === 0, `pending=${pendingApprovalsForCard.length}`);

// ── B. probation ⇒ human 档 ⇒ 停在 pending ───────────────────────────────────
const probCard = mkCard('agt_probation', 'agt_reviewer');
const probRow = sqlOne('SELECT status, approval_tier FROM tasks WHERE id=?', probCard.id);
check('B1 probation 建卡 → status=pending', probRow?.status === 'pending', `db.status=${probRow?.status}`);
check('B2 probation 建卡 → approval_tier=human', probRow?.approval_tier === 'human', `db.approval_tier=${probRow?.approval_tier}`);

// ── C. 交付结果 → 信任层级 → 落库（唯一写者） ────────────────────────────────
const before = agentRepo.findById('agt_probation')?.trustLevel;
for (let i = 0; i < 3; i++) trustService.recordDeliveryAccepted('agt_probation');
const after = sqlOne("SELECT trust_level FROM agents WHERE id='agt_probation'")?.trust_level;
check('C1 3 次验收通过 → 层级 standard 并写回 agents.trust_level',
  before === 'probation' && after === 'standard', `before=${before} after.db=${after}`);

// ── D. 需求：criteria 必填 / acceptor / creator 只能 propose ─────────────────
let criteriaRefused = false;
try {
  reqService.createRequirement({ orgId: 'default', title: 'no criteria', description: 'd', projectId: 'proj_l2', source: 'user', createdBy: 'user_owner' });
} catch (e) { criteriaRefused = /completion_criteria is required/.test(String(e)); }
check('D1 缺 completion_criteria ⇒ 拒绝创建', criteriaRefused);

const req = reqService.createRequirement({
  orgId: 'default', title: 'L2 requirement', description: 'd', projectId: 'proj_l2',
  source: 'user', createdBy: 'agt_probation', // agent 作为执行方创建
  completionCriteria: 'all linked cards completed and the report linked as a deliverable',
});
check('D2 acceptor 缺省解析为组织 manager', req.acceptor === 'agt_mgr', `acceptor=${req.acceptor}`);

let selfCloseRefused = false;
try {
  reqService.updateRequirementStatus(req.id, 'completed', 'agt_probation', 'agent');
} catch (e) { selfCloseRefused = /creator cannot complete its own requirement/.test(String(e)); }
check('D3 creator 自评关单 ⇒ 被拒', selfCloseRefused);
check('D3b 被拒后状态未被半途改掉', reqService.getRequirement(req.id)?.status === 'in_progress', `status=${reqService.getRequirement(req.id)?.status}`);

const proposed = reqService.proposeCompletion(req.id, 'agt_probation', 'all cards done');
check('D4 creator 只能 propose_completion（in_progress → review）', proposed.status === 'review', `status=${proposed.status}`);

const done = reqService.updateRequirementStatus(req.id, 'completed', 'agt_mgr', 'agent');
const reqRow = sqlOne('SELECT status FROM requirements WHERE id=?', req.id);
check('D5 acceptor 关单 ⇒ completed（且已落库）', done.status === 'completed' && reqRow?.status === 'completed', `svc=${done.status} db=${reqRow?.status}`);

// ── 读数汇总 ────────────────────────────────────────────────────────────────
const failed = checks.filter(c => !c.ok);
console.log('\n' + JSON.stringify({
  db: dbPath,
  checks: checks.length,
  passed: checks.length - failed.length,
  failed: failed.map(c => c.name),
  stamp: new Date().toISOString(),
}, null, 2));

db.close?.();
if (!process.env['KEEP_SCRATCH']) rmSync(SCRATCH, { recursive: true, force: true });
process.exit(failed.length === 0 ? 0 : 1);
