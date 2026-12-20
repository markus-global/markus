/**
 * Session usage metrics (`cache-metrics`) join work_units.address_ref through
 * agent_activities to agent_activity_logs. Before this index existed SQLite
 * scanned the multi-million-row activity log for every metrics request, which
 * blocked the Node event loop and made the chat page slow.
 *
 * Contract: old databases receive the index on startup (idempotent DDL, no row
 * rewrite, no manual DB edit); fresh databases get it too; repeated opens are
 * safe.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openSqlite, closeSqlite } from '../src/sqlite-storage.js';

let tempDir: string;
let dbPath: string;

beforeEach(() => {
  closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-wu-address-index-'));
  dbPath = join(tempDir, 'data.db');
});

afterEach(() => {
  closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

function indexNames(db: DatabaseSync): string[] {
  return (db.prepare('PRAGMA index_list(work_units)').all() as Array<{ name: string }>).map(r => r.name);
}

/** A database in the pre-index shape: work_units exists with a row, no address index. */
function createLegacyDatabase(): void {
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE work_units (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES work_units(id),
      ref TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      address_ref TEXT,
      task_id TEXT,
      model TEXT,
      status TEXT NOT NULL,
      budget INTEGER,
      used INTEGER NOT NULL DEFAULT 0,
      claimed_by TEXT,
      lease_until TEXT,
      stop_reason TEXT,
      result_ref TEXT,
      context_ref TEXT,
      archived_at TEXT
    );
    CREATE UNIQUE INDEX uq_work_units_ref ON work_units(ref);
    INSERT INTO work_units (id, ref, agent_id, address_ref, status)
      VALUES ('wu-1', 'session:cs_legacy:r1', 'agt_x', 'cs_legacy', 'completed');
  `);
  legacy.close();
}

describe('work_units(address_ref) startup index', () => {
  it('upgrades an old database on open, keeps rows, and the metrics join uses the index', () => {
    createLegacyDatabase();
    const legacy = new DatabaseSync(dbPath);
    expect(indexNames(legacy)).not.toContain('idx_work_units_address');
    legacy.close();

    const db = openSqlite(dbPath);
    expect(indexNames(db)).toContain('idx_work_units_address');
    const row = db.prepare('SELECT id, ref, address_ref FROM work_units').get() as {
      id: string; ref: string; address_ref: string;
    };
    expect(row).toEqual({ id: 'wu-1', ref: 'session:cs_legacy:r1', address_ref: 'cs_legacy' });

    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT l.id
        FROM agent_activity_logs l
        JOIN agent_activities a ON a.id = l.activity_id
        JOIN work_units w ON w.ref = a.work_unit_ref
       WHERE l.type = 'llm_request'
         AND w.address_ref = 'cs_legacy'
       ORDER BY l.id
    `).all() as Array<{ detail?: string }>;
    const details = plan.map(p => p.detail ?? '').join('\n');
    expect(details).toContain('idx_work_units_address');
    expect(details).not.toMatch(/^SCAN l$/m);
    expect(details).not.toMatch(/^SCAN agent_activity_logs$/m);
  });

  it('is idempotent across restarts and creates the index on a fresh database too', () => {
    const fresh = openSqlite(dbPath);
    expect(indexNames(fresh)).toContain('idx_work_units_address');
    closeSqlite();

    const again = openSqlite(dbPath);
    expect(indexNames(again)).toContain('idx_work_units_address');
    expect((again.prepare('SELECT COUNT(*) AS n FROM work_units').get() as { n: number }).n).toBe(0);
  });
});
