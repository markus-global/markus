#!/usr/bin/env node
/**
 * migrate-a2a-to-mention-2026-12-10.mjs — A2A removal, forward migration.
 *
 * WHAT IT DOES (one direction only)
 *   mailbox_items.source_type: 'a2a_message'  ->  'mention'
 *
 *   SQL is literally:
 *     UPDATE mailbox_items SET source_type='mention' WHERE source_type='a2a_message'
 *
 *   Before the write it counts the rows that will change; after the write it
 *   re-counts both source types and prints a single JSON report containing
 *   changedRows plus before/after counters. Idempotent: a second run changes
 *   nothing, reports changedRows=0 and still exits 0.
 *
 * SAFETY GATES (hard constraints — violation = process.exit(2), never a warning)
 *   1. MARKUS_HOME must be set and must exist. Its resolved (and realpath'd)
 *      value must NOT be the live home ~/.markus, must NOT be inside it, and
 *      must NOT be the bare user home (~) — a MARKUS_HOME of ~ would silently
 *      resolve data.db to ~/data.db, which is exactly the class of accident
 *      this script is built to prevent.
 *   2. The database actually opened must be a /tmp copy: the realpath must
 *      start with /tmp/ or /private/tmp/ (macOS resolves /tmp there). Anything
 *      under the live ~/.markus is refused.
 *   3. --db <path> selects the file; the default is $MARKUS_HOME/data.db, and
 *      the default goes through gates 1+2 as well (no bypass by omission).
 *   4. Extra belt-and-braces: if the target shares a device+inode with the live
 *      ~/.markus/data.db (hardlink / symlink games), it is refused too.
 *
 * USAGE
 *   MARKUS_HOME=/tmp/t12-mig-home \
 *     node scripts/migrate-a2a-to-mention-2026-12-10.mjs --db /tmp/t12-mig-123.db
 *
 *   exit 0  = done (or already done — idempotent no-op)
 *   exit 1  = runtime error (missing table, sqlite failure, ...)
 *   exit 2  = SAFETY GATE REFUSED, nothing was written
 */
import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TAG = '[migrate a2a_message -> mention]';
const LIVE_HOME = join(homedir(), '.markus');
const USER_HOME = homedir();
const TEMP_ROOTS = ['/tmp', '/private/tmp'];

const FROM = 'a2a_message';
const TO = 'mention';

/**
 * Provenance journal. A bare set-based reversal cannot restore the original
 * state: it would also flip pre-existing 'mention' rows, which are
 * indistinguishable from migrated ones by source_type alone. So the set of ids
 * touched by THIS migration is recorded under MARKUS_HOME and the rollback
 * script reverts exactly those ids.
 */
const JOURNAL_NAME = 'a2a-to-mention-2026-12-10.journal.json';

/** A gate tripped: say exactly why, then leave with a distinct non-zero code. */
function reject(message) {
  process.stderr.write(`${TAG} REJECTED (safety gate): ${message}\n`);
  process.exit(2);
}

function die(message) {
  process.stderr.write(`${TAG} ERROR: ${message}\n`);
  process.exit(1);
}

/** realpath of the live home, tolerating a non-existent ~/.markus. */
function liveHomeReal() {
  try {
    return realpathSync(LIVE_HOME);
  } catch {
    return LIVE_HOME;
  }
}

/** Gate 1 — MARKUS_HOME exists on disk and is not the live home (nor inside it). */
function assertMarkusHome() {
  const raw = process.env.MARKUS_HOME;
  if (typeof raw !== 'string' || raw.trim() === '') {
    reject('MARKUS_HOME is not set. Set it to a throwaway directory (e.g. /tmp/t12-mig-home) — refusing to guess a home.');
  }
  const abs = resolve(raw.trim());
  if (!existsSync(abs)) {
    reject(`MARKUS_HOME does not exist on disk: ${abs}`);
  }
  let real;
  try {
    real = realpathSync(abs);
  } catch (err) {
    reject(`MARKUS_HOME cannot be resolved with realpath: ${abs} (${err.message})`);
  }
  const liveReal = liveHomeReal();
  // Check both the logical and the resolved form: /tmp -> /private/tmp means a
  // path can look innocent before realpath and guilty after, or vice versa.
  for (const candidate of new Set([abs, real])) {
    if (candidate === LIVE_HOME || candidate === liveReal) {
      reject(`MARKUS_HOME points at the LIVE Markus home (${LIVE_HOME}). Use a /tmp copy, never the live install.`);
    }
    if (candidate.startsWith(LIVE_HOME + sep) || candidate.startsWith(liveReal + sep)) {
      reject(`MARKUS_HOME is inside the LIVE Markus home (${candidate}). Use a /tmp copy, never the live install.`);
    }
    if (candidate === USER_HOME) {
      reject(`MARKUS_HOME is the bare user home (${USER_HOME}); data.db would resolve inside the real profile.`);
    }
  }
  return { abs, real };
}

/** Gate 2 (+4) — the DB to be written must be a /tmp copy, never the live file. */
function assertTempDb(dbPath) {
  const abs = resolve(dbPath);
  if (!existsSync(abs)) {
    reject(`database file does not exist: ${abs}`);
  }
  let real;
  try {
    real = realpathSync(abs);
  } catch (err) {
    reject(`database path cannot be resolved with realpath: ${abs} (${err.message})`);
  }
  if (!statSync(real).isFile()) {
    reject(`database path is not a regular file: ${real}`);
  }
  const liveReal = liveHomeReal();
  const liveDb = join(LIVE_HOME, 'data.db');
  for (const candidate of new Set([abs, real])) {
    if (candidate === LIVE_HOME || candidate === liveReal ||
        candidate.startsWith(LIVE_HOME + sep) || candidate.startsWith(liveReal + sep)) {
      reject(`refusing to write a database inside the LIVE Markus home: ${candidate}`);
    }
    if (!TEMP_ROOTS.some((root) => candidate === root || candidate.startsWith(root + sep))) {
      reject(`database must be a copy under /tmp (or /private/tmp); got ${candidate}. This script never touches a non-temp database.`);
    }
  }
  // Gate 4: same inode as the live DB => it IS the live DB (hardlink or symlink).
  try {
    const a = statSync(real);
    const b = statSync(liveDb);
    if (a.dev === b.dev && a.ino === b.ino) {
      reject(`target shares device+inode with the LIVE database (${liveDb}) — it is the real file, not a copy.`);
    }
  } catch {
    /* live DB absent: nothing to collide with */
  }
  return real;
}

function countOf(db, sourceType) {
  const row = db.prepare('SELECT count(*) AS n FROM mailbox_items WHERE source_type = ?').get(sourceType);
  return Number(row.n);
}

// ── args ──────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) reject(`--${name} requires a value`);
  return v;
};

// ── gates run BEFORE anything is opened ──────────────────────────────────────
const home = assertMarkusHome();
const dbArg = opt('db', join(home.real, 'data.db'));
const dbReal = assertTempDb(dbArg);

// ── migrate ───────────────────────────────────────────────────────────────────
let db;
try {
  db = new DatabaseSync(dbReal, { readOnly: false });
  db.exec('PRAGMA busy_timeout = 5000');

  const tableExists = db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='mailbox_items'")
    .get();
  if (Number(tableExists.n) === 0) die(`table mailbox_items not found in ${dbReal}`);

  const before = { [FROM]: countOf(db, FROM), [TO]: countOf(db, TO) };

  // Snapshot provenance BEFORE mutating (ORDER BY id keeps the journal diffable).
  const affectedIds = db
    .prepare('SELECT id FROM mailbox_items WHERE source_type = ? ORDER BY id')
    .all(FROM)
    .map((row) => row.id);

  db.exec('BEGIN IMMEDIATE');
  let changedRows;
  try {
    const res = db.prepare('UPDATE mailbox_items SET source_type = ? WHERE source_type = ?').run(TO, FROM);
    changedRows = Number(res.changes);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already unwound */ }
    throw err;
  }

  const after = { [FROM]: countOf(db, FROM), [TO]: countOf(db, TO) };

  const journalPath = join(home.real, JOURNAL_NAME);
  let journalWritten = false;
  if (changedRows > 0) {
    // Only rewrite when something actually changed: a no-op replay must not
    // clobber the journal the earlier real run produced.
    writeFileSync(
      journalPath,
      JSON.stringify(
        {
          script: 'migrate-a2a-to-mention-2026-12-10.mjs',
          direction: `${FROM} -> ${TO}`,
          db: dbReal,
          count: affectedIds.length,
          ids: affectedIds,
          ranAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );
    journalWritten = true;
  }

  const report = {
    ok: true,
    direction: `${FROM} -> ${TO}`,
    script: 'migrate-a2a-to-mention-2026-12-10.mjs',
    db: dbReal,
    markusHome: home.real,
    changedRows,
    before,
    after,
    journalPath,
    journalWritten,
    idempotentNoop: changedRows === 0,
    ranAt: new Date().toISOString(),
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} catch (err) {
  die(`${err.message}`);
} finally {
  try { db?.close(); } catch { /* ignore */ }
}
