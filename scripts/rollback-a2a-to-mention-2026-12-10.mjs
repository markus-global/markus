#!/usr/bin/env node
/**
 * rollback-a2a-to-mention-2026-12-10.mjs — A2A removal, ROLLBACK of the
 * forward migration.
 *
 * WHAT IT DOES (one direction only — the exact inverse)
 *   mailbox_items.source_type: 'mention'  ->  'a2a_message'
 *
 *   SQL is literally:
 *     UPDATE mailbox_items SET source_type='a2a_message' WHERE source_type='mention'
 *
 *   SCOPED BY DEFAULT (provenance journal). A plain set-based reversal is
 *   WRONG for restoring state: 'mention' rows that existed before the migration
 *   are indistinguishable from migrated ones by source_type alone, so a blind
 *   `WHERE source_type='mention'` also flips them and the a2a_message count ends
 *   up too high (measured on the 2026-12-10 replay: 628 -> 651, mention 23 -> 0).
 *   The forward script therefore records the exact ids it touched in
 *   $MARKUS_HOME/a2a-to-mention-2026-12-10.journal.json, and this script reverts
 *   exactly those ids (and asserts the journal was written for the same DB).
 *   A no-journal blunt reversal is still possible, but must be asked for
 *   explicitly with --all-mentions, and it is NOT a state restore.
 *
 *   Counts before/after are printed as one JSON report, changedRows included.
 *   Idempotent: a second run changes nothing and still exits 0.
 *
 * SAFETY GATES (identical to the forward script — violation = process.exit(2))
 *   1. MARKUS_HOME must be set + exist, and its resolved/realpath'd value must
 *      not be ~/.markus, not be inside it, and not be the bare user home.
 *   2. The database realpath must be under /tmp or /private/tmp; anything in
 *      the live ~/.markus is refused.
 *   3. --db <path> selects the file; the default $MARKUS_HOME/data.db is gated
 *      by 1+2 as well.
 *   4. Refuses a target that shares device+inode with the live ~/.markus/data.db.
 *
 * USAGE
 *   MARKUS_HOME=/tmp/t12-mig-home \
 *     node scripts/rollback-a2a-to-mention-2026-12-10.mjs --db /tmp/t12-mig-123.db
 *
 *   exit 0 = rolled back (or nothing to roll back)
 *   exit 1 = runtime error
 *   exit 2 = SAFETY GATE REFUSED, nothing was written
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TAG = '[rollback mention -> a2a_message]';
const LIVE_HOME = join(homedir(), '.markus');
const USER_HOME = homedir();
const TEMP_ROOTS = ['/tmp', '/private/tmp'];

const FROM = 'mention';
const TO = 'a2a_message';
const JOURNAL_NAME = 'a2a-to-mention-2026-12-10.journal.json';

function reject(message) {
  process.stderr.write(`${TAG} REJECTED (safety gate): ${message}\n`);
  process.exit(2);
}

function die(message) {
  process.stderr.write(`${TAG} ERROR: ${message}\n`);
  process.exit(1);
}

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
  for (const candidate of new Set([abs, real])) {
    if (candidate === LIVE_HOME || candidate === liveReal) {
      reject(`MARKUS_HOME points at the LIVE Markus home (${LIVE_HOME}). A rollback against the live install is never allowed.`);
    }
    if (candidate.startsWith(LIVE_HOME + sep) || candidate.startsWith(liveReal + sep)) {
      reject(`MARKUS_HOME is inside the LIVE Markus home (${candidate}). A rollback against the live install is never allowed.`);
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

// ── roll back ────────────────────────────────────────────────────────────────
let db;
try {
  db = new DatabaseSync(dbReal, { readOnly: false });
  db.exec('PRAGMA busy_timeout = 5000');

  const tableExists = db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='mailbox_items'")
    .get();
  if (Number(tableExists.n) === 0) die(`table mailbox_items not found in ${dbReal}`);

  const before = { a2a_message: countOf(db, 'a2a_message'), mention: countOf(db, 'mention') };

  // ── choose rollback scope ──────────────────────────────────────────────────
  const journalPath = opt('journal', join(home.real, JOURNAL_NAME));
  let mode = 'all-mentions';
  let journalIds = [];
  if (existsSync(journalPath)) {
    let journal;
    try {
      journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    } catch (err) {
      die(`rollback journal at ${journalPath} is unreadable: ${err.message}`);
    }
    let journalDb = journal.db;
    try { journalDb = realpathSync(journal.db); } catch { /* keep as written */ }
    if (journalDb !== dbReal) {
      reject(`journal ${journalPath} was written for a different database (${journal.db}); refusing to apply it to ${dbReal}`);
    }
    journalIds = Array.isArray(journal.ids) ? journal.ids : [];
    mode = 'journal-scoped';
  } else if (!argv.includes('--all-mentions')) {
    process.stderr.write(
      `${TAG} REFUSED: no rollback journal at ${journalPath}.\n` +
        "A set-based reversal would also convert pre-existing 'mention' rows and would NOT restore the original state.\n" +
        'Pass --journal <path> to point at the migration journal, or --all-mentions to force the blunt reversal.\n',
    );
    process.exit(3);
  }

  db.exec('BEGIN IMMEDIATE');
  let changedRows = 0;
  try {
    if (mode === 'journal-scoped') {
      const stmt = db.prepare('UPDATE mailbox_items SET source_type = ? WHERE id = ? AND source_type = ?');
      for (const id of journalIds) {
        changedRows += Number(stmt.run(TO, id, FROM).changes);
      }
    } else {
      const res = db.prepare('UPDATE mailbox_items SET source_type = ? WHERE source_type = ?').run(TO, FROM);
      changedRows = Number(res.changes);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already unwound */ }
    throw err;
  }

  const after = { mention: countOf(db, 'mention'), a2a_message: countOf(db, 'a2a_message') };

  const report = {
    ok: true,
    direction: `${FROM} -> ${TO}`,
    script: 'rollback-a2a-to-mention-2026-12-10.mjs',
    db: dbReal,
    markusHome: home.real,
    changedRows,
    mode,
    journalPath,
    journalIds: journalIds.length,
    before,
    after,
    idempotentNoop: changedRows === 0,
    ranAt: new Date().toISOString(),
  };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} catch (err) {
  die(`${err.message}`);
} finally {
  try { db?.close(); } catch { /* ignore */ }
}
