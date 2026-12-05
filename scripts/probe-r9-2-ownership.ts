/* eslint-disable no-console */
/**
 * R9-2' ownership probe — two real agents, three real processes, one real SQLite file,
 * independent read-backs.
 *
 * The unit tests pin ownership; this probe proves it on the real wiring (real `Agent`,
 * real `SqliteSubscriptionRepo`, real mailbox) across process deaths — which no in-process
 * test can do (restarting the serving instance from inside an agent would kill the agent).
 *
 * Phases (each phase is its OWN node process; the driver shell runs them in order and
 * makes the independent `sqlite3` CLI read-backs BETWEEN phases — never this script's
 * own repo code):
 *
 *   declare  — agent A (3s) and agent B (5s) declare waits through the real
 *              `Agent#restOn` + real repo, then the process exits with no cleanup
 *              (simulated crash: no stop, no sweep, no cancel).
 *   restore-a — fresh process, agent A only: recovery must hold ONLY A's row (unfiltered
 *               read — under the old rule it also held B's). A's deadline (3s) passes:
 *               A's clock sweeps only A's row and wakes only A's mailbox; B's row is
 *               still in the file — proven by the driver's independent `sqlite3` CLI
 *               read AFTER this process exits (expected: exactly one row, B's).
 *   restore-b — fresh process, agent B only: recovery holds ONLY B's row (A's is gone —
 *               swept by A's own clock). B's deadline (5s) passes: B's clock wakes B.
 *               CLI read-back after exit: 0 rows.
 *   third     — a third instance over the same file restores NOTHING: an expired,
 *               already-woken wait is never resurrected (R9-3's observation, now proven
 *               across restarts).
 *
 * Run (from the repo root; tsx reads the branch's SOURCE, not a stale dist):
 *
 *   export PROBE_DB=/tmp/markus-r9-2-ownership-probe/data.db
 *   npx tsx scripts/probe-r9-2-ownership.ts declare
 *   sqlite3 "$PROBE_DB" 'SELECT agent_id, id, note FROM agent_subscriptions ORDER BY agent_id;'   # 2 rows
 *   npx tsx scripts/probe-r9-2-ownership.ts restore-a
 *   sqlite3 "$PROBE_DB" 'SELECT agent_id, id, note FROM agent_subscriptions ORDER BY agent_id;'   # B only
 *   npx tsx scripts/probe-r9-2-ownership.ts restore-b
 *   sqlite3 "$PROBE_DB" 'SELECT agent_id, id, note FROM agent_subscriptions ORDER BY agent_id;'   # empty
 *   npx tsx scripts/probe-r9-2-ownership.ts third
 */
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LLMRouter } from '../packages/core/src/llm/router.ts';
import { Agent } from '../packages/core/src/agent.ts';
import type { RoleTemplate } from '@markus/shared';
import { closeSqlite, openSqlite, SqliteSubscriptionRepo } from '../packages/storage/src/sqlite-storage.ts';

const PHASE = process.argv[2] ?? '';
const PROBE_DB = process.env['PROBE_DB'] ?? '/tmp/markus-r9-2-ownership-probe/data.db';
const DATA_DIR = join(dirname(PROBE_DB), 'agent-data');
const AGENT_A = 'agt_r9_2_own_a';
const AGENT_B = 'agt_r9_2_own_b';

const PROBE_ROLE: RoleTemplate = {
  id: 'r9-2-ownership-probe',
  name: 'R9-2 Ownership Probe',
  description: 'cross-agent wait ownership, probed on the real wiring',
  category: 'engineering',
  systemPrompt: 'You are a probe agent.',
  defaultSkills: [],
  heartbeatChecklist: '- Check inbox',
  defaultPolicies: [],
  builtIn: false,
};

function makeMockRouter(): LLMRouter {
  return {
    chat: async () => ({ content: 'ok', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }),
    chatStream: async () => ({ content: 'ok', finishReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }),
    getActiveModelContextWindow: () => 200000,
    getActiveModelName: () => 'probe',
    getActiveModelMaxOutput: () => 8000,
    getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000,
    getModelCost: () => undefined,
    isCompactionSupported: () => true,
    modelSupportsVision: () => false,
    listProviders: () => ['probe'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'probe',
    defaultProviderName: 'probe',
    resolveModalityCandidates: () => [],
  } as unknown as LLMRouter;
}

function createAgent(id: string): Agent {
  mkdirSync(DATA_DIR, { recursive: true });
  return new Agent({
    config: {
      id,
      name: id,
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic' },
      createdAt: new Date().toISOString(),
    } as never,
    role: PROBE_ROLE,
    llmRouter: makeMockRouter(),
    dataDir: DATA_DIR,
  });
}

type LiveSub = { id: string; agentId: string; note?: string };

/** UNFILTERED read — `list(agentId)` would hide exactly the leak this probe exists for. */
function listOf(agent: Agent): LiveSub[] {
  return (agent as unknown as { triggers: { list(): LiveSub[] } }).triggers.list();
}

function sweepOf(agent: Agent, now?: number): LiveSub[] {
  return (agent as unknown as { triggers: { sweepExpired(now?: number): LiveSub[] } }).triggers.sweepExpired(now);
}

/** The production wake pair's second statement, called on the real agent. */
function wakeOf(agent: Agent, sub: LiveSub): void {
  (agent as unknown as { wakeForTriggerExpiry(s: LiveSub): void }).wakeForTriggerExpiry(sub);
}

/** Capture what the real mailbox receives (the wake IS the enqueue). */
function captureWakes(agent: Agent): Array<Record<string, unknown>> {
  const captured: Array<Record<string, unknown>> = [];
  const mailbox = (agent as unknown as { mailbox: { enqueue: (...args: unknown[]) => unknown } }).mailbox;
  const orig = mailbox.enqueue.bind(mailbox);
  mailbox.enqueue = (...args: unknown[]) => {
    const payload = args[1] as { extra?: Record<string, unknown> } | undefined;
    captured.push(payload?.extra ?? {});
    return orig(...args);
  };
  return captured;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

function emit(obj: Record<string, unknown>): void {
  console.log(JSON.stringify(obj));
}

if (!['declare', 'restore-a', 'restore-b', 'third'].includes(PHASE)) {
  console.error(`unknown phase "${PHASE}" — expected declare | restore-a | restore-b | third`);
  process.exit(2);
}

if (PHASE === 'declare') {
  // Fresh file per run: WAL sidecars included (a stale -wal would resurrect old rows).
  rmSync(PROBE_DB, { force: true });
  rmSync(`${PROBE_DB}-wal`, { force: true });
  rmSync(`${PROBE_DB}-shm`, { force: true });
}

const db = openSqlite(PROBE_DB);
const repo = new SqliteSubscriptionRepo(db);

if (PHASE === 'declare') {
  const a = createAgent(AGENT_A);
  const b = createAgent(AGENT_B);
  a.setSubscriptionPersistence(repo);
  b.setSubscriptionPersistence(repo);

  const subA = a.restOn({ note: 'probe: A waits', timeoutMs: 3_000 });
  const subB = b.restOn({ note: 'probe: B waits', timeoutMs: 5_000 });

  emit({ phase: 'declare', pid: process.pid, subA: { id: subA.id, expiresAt: subA.expiresAt }, subB: { id: subB.id, expiresAt: subB.expiresAt } });
  // No stop(), no cancel, no sweep — the process exits with both waits still declared.
  closeSqlite();
  process.exit(0);
}

if (PHASE === 'restore-a') {
  const a = createAgent(AGENT_A);
  a.setSubscriptionPersistence(repo); // recovery: only A's own rows may come back

  // UNFILTERED read: under the old rule A's registry also held B's row.
  emit({ phase: 'restore-a', pid: process.pid, liveA: listOf(a).map(s => s.agentId) });

  const wakesA = captureWakes(a);

  // A's deadline (3s) passes — A's OWN clock sweeps, exactly the production pair.
  const rowA = repo.loadAll().find(r => r.agentId === AGENT_A);
  if (!rowA) { emit({ phase: 'restore-a', step: 'A-sweep', error: 'A row missing' }); process.exit(1); }
  await sleep(rowA.expiresAt - Date.now() + 100);
  const expiredA = sweepOf(a);
  for (const s of expiredA) wakeOf(a, s);
  emit({
    phase: 'restore-a', step: 'A-sweep',
    expiredA: expiredA.map(s => s.agentId),
    wakesA: wakesA.map(w => w['wakeCause'] ?? null),
    rowsAfter: repo.loadAll().map(r => r.agentId), // B's row must still be here
  });

  closeSqlite();
  process.exit(0);
}

if (PHASE === 'restore-b') {
  const b = createAgent(AGENT_B);
  b.setSubscriptionPersistence(repo); // recovery: only B's own rows may come back

  emit({ phase: 'restore-b', pid: process.pid, liveB: listOf(b).map(s => s.agentId) });

  const wakesB = captureWakes(b);

  // B's deadline (5s) passes — B's OWN clock wakes B.
  const rowB = repo.loadAll().find(r => r.agentId === AGENT_B);
  if (!rowB) { emit({ phase: 'restore-b', step: 'B-sweep', error: 'B row missing' }); process.exit(1); }
  await sleep(rowB.expiresAt - Date.now() + 100);
  const expiredB = sweepOf(b);
  for (const s of expiredB) wakeOf(b, s);
  emit({
    phase: 'restore-b', step: 'B-sweep',
    expiredB: expiredB.map(s => s.agentId),
    wakesB: wakesB.map(w => w['wakeCause'] ?? null),
    rowsAfter: repo.loadAll().map(r => r.agentId),
  });

  closeSqlite();
  process.exit(0);
}

// PHASE === 'third': a third instance over the same file must restore NOTHING.
const a3 = createAgent(AGENT_A);
const b3 = createAgent(AGENT_B);
a3.setSubscriptionPersistence(repo);
b3.setSubscriptionPersistence(repo);
emit({
  phase: 'third', pid: process.pid,
  restoredA: listOf(a3).length,
  restoredB: listOf(b3).length,
  rows: repo.loadAll().map(r => ({ agentId: r.agentId, id: r.id })),
});
closeSqlite();
process.exit(0);