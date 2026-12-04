/**
 * R9-2 — `agent_subscriptions`: the durable form of "this agent is waiting".
 *
 * Judgement criteria (behaviour, not source text):
 *   · the table has exactly one writer: `SqliteSubscriptionRepo` (save / remove / loadAll);
 *   · one row per agent is enforced by the SCHEMA (`agent_id` PRIMARY KEY), not by a rule
 *     a recovery path has to re-implement;
 *   · `expires_at` is NOT NULL — a row without a deadline is not expressible;
 *   · fresh init and an upgraded database (created before this table existed) end up with
 *     the same logical column shape; existing rows are untouched; init is repeatable.
 *
 * Red at base (88171bba): the table and the repo do not exist.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import * as storage from '../src/sqlite-storage.js';

let tempDir: string;
let dbPath: string;

beforeEach(() => {
  storage.closeSqlite();
  tempDir = mkdtempSync(join(tmpdir(), 'markus-subs-'));
  dbPath = join(tempDir, 'data.db');
});

afterEach(() => {
  storage.closeSqlite();
  rmSync(tempDir, { recursive: true, force: true });
});

type Row = {
  id: string;
  agentId: string;
  wakeOn?: { kind: string; sourceType?: string };
  note?: string;
  createdAt: number;
  expiresAt: number;
  once: boolean;
  firedAt?: number;
};

type RepoCtor = new (db: DatabaseSync) => {
  save(sub: Row): void;
  remove(id: string): void;
  loadAll(): Row[];
};

function repoCtor(): RepoCtor {
  const ctor = (storage as unknown as Record<string, unknown>)['SqliteSubscriptionRepo'] as RepoCtor | undefined;
  expect(typeof ctor, 'SqliteSubscriptionRepo must be exported').toBe('function');
  return ctor as RepoCtor;
}

/** Logical column shape — sorted by name; never PRAGMA raw output or `cid`. */
function columnShape(db: DatabaseSync) {
  const rows = db.prepare('PRAGMA table_info(agent_subscriptions)').all() as Array<Record<string, unknown>>;
  return rows
    .map(r => ({
      name: r['name'] as string,
      type: r['type'] as string,
      notnull: r['notnull'] as number,
      dflt_value: (r['dflt_value'] ?? null) as unknown,
      pk: r['pk'] as number,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Index / trigger SQL text for the table (shape of the durable object, not cid order). */
function dependentSql(db: DatabaseSync) {
  const rows = db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'agent_subscriptions' AND type IN ('index') ORDER BY name",
  ).all() as Array<Record<string, unknown>>;
  return rows.map(r => `${r['type']}:${r['name']}:${r['sql'] ?? ''}`);
}

describe('R9-2: agent_subscriptions table', () => {
  it('exists after a fresh init, with a NOT NULL deadline and one row per agent', () => {
    const db = storage.openSqlite(dbPath);
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_subscriptions'")
      .get();
    expect(table).toBeDefined();

    const byName = new Map(columnShape(db).map(c => [c.name, c]));
    expect(byName.get('agent_id')?.pk, 'agent_id must be the primary key').toBe(1);
    expect(byName.get('expires_at')?.notnull, 'expires_at must be NOT NULL').toBe(1);
    expect(byName.get('id')?.notnull).toBe(1);
    expect(byName.get('created_at')?.notnull).toBe(1);
  });

  it('round-trips a condition, a deadline-only wait, and the fired marker', () => {
    const db = storage.openSqlite(dbPath);
    const Repo = repoCtor();
    const repo = new Repo(db);

    repo.save({
      id: 'sub_1',
      agentId: 'agt_a',
      wakeOn: { kind: 'mailbox-type', sourceType: 'a2a_message' },
      note: 'waiting for the peer',
      createdAt: 1000,
      expiresAt: 61000,
      once: true,
    });
    repo.save({
      id: 'sub_2',
      agentId: 'agt_b',
      createdAt: 2000,
      expiresAt: 93000,
      once: false,
      firedAt: 5000,
    });

    const loaded = repo.loadAll().sort((a, b) => a.id.localeCompare(b.id));
    expect(loaded).toHaveLength(2);
    expect(loaded[0]).toMatchObject({
      id: 'sub_1',
      agentId: 'agt_a',
      note: 'waiting for the peer',
      createdAt: 1000,
      expiresAt: 61000,
      once: true,
    });
    expect(loaded[0]!.wakeOn).toEqual({ kind: 'mailbox-type', sourceType: 'a2a_message' });
    // deadline-only wait: no condition at all, and the deadline is still there
    expect(loaded[1]!.wakeOn).toBeUndefined();
    expect(loaded[1]!.expiresAt).toBe(93000);
    expect(loaded[1]!.once).toBe(false);
    expect(loaded[1]!.firedAt).toBe(5000);
  });

  it('cannot hold two waits for one agent (the schema is the enforcement)', () => {
    const db = storage.openSqlite(dbPath);
    const repo = new (repoCtor())(db);

    repo.save({ id: 'sub_old', agentId: 'agt_a', createdAt: 1000, expiresAt: 61000, once: true });
    repo.save({ id: 'sub_new', agentId: 'agt_a', createdAt: 2000, expiresAt: 62000, once: true });

    const rows = db.prepare("SELECT id FROM agent_subscriptions WHERE agent_id = 'agt_a'").all();
    expect(rows).toHaveLength(1);
    expect(repo.loadAll()).toHaveLength(1);
    expect(repo.loadAll()[0]!.id).toBe('sub_new');
  });

  it('remove deletes only its own row', () => {
    const db = storage.openSqlite(dbPath);
    const repo = new (repoCtor())(db);
    repo.save({ id: 'sub_1', agentId: 'agt_a', createdAt: 1, expiresAt: 2, once: true });
    repo.save({ id: 'sub_2', agentId: 'agt_b', createdAt: 1, expiresAt: 2, once: true });

    repo.remove('sub_1');

    expect(repo.loadAll().map(r => r.id)).toEqual(['sub_2']);
  });

  it('a database created before this table existed upgrades to the same shape, losing nothing', () => {
    // Simulate a pre-R9-2 database: full schema, some real rows, no agent_subscriptions.
    const db1 = storage.openSqlite(dbPath);
    db1.prepare("INSERT INTO organizations (id, name, owner_id, org_slug) VALUES ('acme','acme','usr_o','acme')").run();
    db1.exec('DROP TABLE agent_subscriptions');
    storage.closeSqlite();

    // First boot on the upgraded code (init runs SCHEMA_SQL again).
    const db2 = storage.openSqlite(dbPath);
    expect(
      db2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_subscriptions'").get(),
    ).toBeDefined();
    const upgradedShape = columnShape(db2);
    const upgradedIndexes = dependentSql(db2);

    // Repeatable: init must be idempotent, not additive.
    storage.closeSqlite();
    const db3 = storage.openSqlite(dbPath);
    expect(columnShape(db3)).toEqual(upgradedShape);
    expect(dependentSql(db3)).toEqual(upgradedIndexes);
    expect(
      db3.prepare("SELECT COUNT(*) AS c FROM organizations WHERE id = 'acme'").get() as { c: number },
    ).toMatchObject({ c: 1 });

    // Same logical shape as a brand-new database.
    storage.closeSqlite();
    const freshPath = join(tempDir, 'fresh.db');
    const fresh = storage.openSqlite(freshPath);
    expect(columnShape(fresh)).toEqual(upgradedShape);
    expect(dependentSql(fresh)).toEqual(upgradedIndexes);
  });

  it('writes are visible to a second connection (durable, not process-local)', () => {
    const db = storage.openSqlite(dbPath);
    new (repoCtor())(db).save({
      id: 'sub_durable',
      agentId: 'agt_a',
      note: 'survive me',
      createdAt: 1000,
      expiresAt: 61000,
      once: true,
    });

    // Independent reader on the same file — no repo, no cache.
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = reader
        .prepare("SELECT id, agent_id, note, expires_at FROM agent_subscriptions WHERE agent_id = 'agt_a'")
        .get() as Record<string, unknown>;
      expect(row).toMatchObject({ id: 'sub_durable', agent_id: 'agt_a', note: 'survive me', expires_at: 61000 });
    } finally {
      reader.close();
    }
  });
});
