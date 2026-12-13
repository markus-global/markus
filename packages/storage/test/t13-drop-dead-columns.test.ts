/**
 * T13 — dead-column DROP COLUMN migration is actually exercised.
 *
 * Why this file exists (2026-12-10 review rejection): the two prior assertions
 * were SILENTLY GREEN —
 *   • c10-a's `stripToLegacy` strips C10-A objects off the CURRENT SCHEMA_SQL,
 *     so the four dead columns were never in its fixture;
 *   • `sqlite-comprehensive:154-158` runs `not.toContain` on a FRESH db.
 * Deleting the whole `dropColumns` block left both green. That is not evidence.
 *
 * This test builds a DB that GENUINELY carries the four pre-T13 columns with
 * live data, upgrades it via `openSqlite`, and asserts:
 *   1. the four columns existed BEFORE the upgrade (fixture guard — proves the
 *      fixture is real, not an empty-vs-empty comparison),
 *   2. the four columns are GONE AFTER the upgrade (the DROP actually ran),
 *   3. surviving columns' data is intact (DROP is non-destructive),
 *   4. a second re-open is idempotent (no throw, still gone).
 *
 * Mutation proof (recorded in the T13 report): comment out the `dropColumns`
 * loop in sqlite-storage.ts ⇒ assertions (2) fail (columns remain). Restoring
 * it ⇒ green.
 *
 * Dead columns under test: `agents.compute_config` / `agents.channels` /
 * `agents.active_task_ids` (zero reader/writer at removal, see T13 card) +
 * `teams.lead_agent_id` (defined only in the DDL, zero reader/writer).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openSqlite, closeSqlite } from '../src/sqlite-storage.js';

let tempDir: string;
let dbPath: string;

const AGENT_DEAD = ['compute_config', 'channels', 'active_task_ids'] as const;
const TEAM_DEAD = 'lead_agent_id';

beforeEach(() => {
  closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-t13-drop-'));
  dbPath = join(tempDir, 'legacy.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

/** Physical column shape used for the fresh-vs-upgraded parity assertion:
 *  name/type/notnull/dflt_value/pk, order-independent (ALTER appends columns). */
function shape(db: DatabaseSync, table: string): unknown[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
    .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

describe('T13: a pre-T13 DB still carrying the four dead columns loses them on upgrade', () => {
  it('drops the four dead columns, keeps surviving data, and matches the fresh shape', () => {
    // ── 1. Base schema, then reintroduce the four pre-T13 columns with live data
    //       → a DB that genuinely has them (the old physical shape).
    let db = openSqlite(dbPath);
    db.prepare("INSERT INTO organizations (id, name, owner_id) VALUES ('default', 'Org', 'u1')").run();
    closeSqlite();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      ALTER TABLE agents ADD COLUMN compute_config TEXT DEFAULT '{}';
      ALTER TABLE agents ADD COLUMN channels TEXT DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN active_task_ids TEXT DEFAULT '[]';
      ALTER TABLE teams ADD COLUMN lead_agent_id TEXT;
    `);
    // Fixture guard: the four columns are REALLY present on this DB now.
    const preAgentCols = columnsOf(raw, 'agents');
    for (const c of AGENT_DEAD) expect(preAgentCols).toContain(c);
    expect(columnsOf(raw, 'teams')).toContain(TEAM_DEAD);

    // Seed rows whose values live in both the dead columns (must be dropped) and
    // surviving columns (must be preserved) — proves the DROP is non-destructive.
    raw
      .prepare(
        `INSERT INTO agents (id, name, org_id, role_id, role_name, compute_config, channels, active_task_ids)
         VALUES ('a1', 'Agent One', 'default', 'developer', 'Developer',
                 '{"cpu":2}', '["slack"]', '["tsk_live"]')`,
      )
      .run();
    raw
      .prepare(
        `INSERT INTO teams (id, org_id, name, lead_agent_id)
         VALUES ('t1', 'default', 'Team One', 'agt_lead')`,
      )
      .run();
    raw.close();

    // ── 2. Upgrade. openSqlite runs the guarded ALTER TABLE ... DROP COLUMN loop.
    db = openSqlite(dbPath);

    // (2) DROP actually ran — the four columns are gone.
    const postAgentCols = columnsOf(db, 'agents');
    for (const c of AGENT_DEAD) expect(postAgentCols).not.toContain(c);
    expect(columnsOf(db, 'teams')).not.toContain(TEAM_DEAD);

    // (3) Non-destructive: surviving columns keep the seeded values verbatim.
    const a1 = db
      .prepare("SELECT id, name, role_id, role_name, heartbeat_interval_ms FROM agents WHERE id = 'a1'")
      .get() as Record<string, unknown>;
    expect(a1).toMatchObject({ id: 'a1', name: 'Agent One', role_id: 'developer', role_name: 'Developer' });
    const t1 = db.prepare("SELECT id, name FROM teams WHERE id = 't1'").get() as Record<string, unknown>;
    expect(t1).toMatchObject({ id: 't1', name: 'Team One' });

    const upgradedAgentShape = shape(db, 'agents');
    const upgradedTeamShape = shape(db, 'teams');
    closeSqlite();

    // (parity) The upgraded shape must equal a freshly-created DB's shape —
    // i.e. the DROP left nothing extra behind vs a brand-new install.
    const fresh = openSqlite(join(tempDir, 'fresh.db'));
    expect(upgradedAgentShape).toEqual(shape(fresh, 'agents'));
    expect(upgradedTeamShape).toEqual(shape(fresh, 'teams'));
    closeSqlite();
  });

  it('a second re-open (columns already gone) is a no-op, no throw', () => {
    // Base + reintroduce the dead columns, WITHOUT seeding any row.
    openSqlite(dbPath);
    closeSqlite();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      ALTER TABLE agents ADD COLUMN compute_config TEXT DEFAULT '{}';
      ALTER TABLE agents ADD COLUMN channels TEXT DEFAULT '[]';
      ALTER TABLE agents ADD COLUMN active_task_ids TEXT DEFAULT '[]';
      ALTER TABLE teams ADD COLUMN lead_agent_id TEXT;
    `);
    raw.close();

    // First upgrade drops them.
    let db = openSqlite(dbPath);
    for (const c of AGENT_DEAD) expect(columnsOf(db, 'agents')).not.toContain(c);
    expect(columnsOf(db, 'teams')).not.toContain(TEAM_DEAD);
    closeSqlite();

    // Second re-open: columns are already absent → the guarded loop must no-op,
    // never throw (`ALTER TABLE ... DROP COLUMN` on a missing column would).
    expect(() => {
      db = openSqlite(dbPath);
      for (const c of AGENT_DEAD) expect(columnsOf(db, 'agents')).not.toContain(c);
      expect(columnsOf(db, 'teams')).not.toContain(TEAM_DEAD);
    }).not.toThrow();
    closeSqlite();
  });
});
