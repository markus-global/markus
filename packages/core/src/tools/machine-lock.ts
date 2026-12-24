/**
 * Machine-wide exclusive lock for resources that must not be driven by two
 * agents at once (e.g. the desktop).
 *
 * A lock is a small JSON file under `<MARKUS_HOME>/locks`. Acquisition is
 * fail-fast (the second caller gets a clear "busy, held by …" error instead of
 * waiting), and a lock whose owner process is gone is reclaimed as stale.
 * The `finally` releases only the token this caller acquired, so a stale
 * cleanup racing with a new holder cannot delete the new holder's lock.
 */
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createLogger, markusPath } from '@markus/shared';

const log = createLogger('machine-lock');

export interface MachineLockOptions {
  /** Override the lock directory (tests). Default: markusPath('locks'). */
  dir?: string;
  /** Human-readable holder for the "busy" message (usually an agent id). */
  owner?: string;
}

interface LockRecord {
  token?: unknown;
  pid?: unknown;
  owner?: unknown;
  acquiredAt?: unknown;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

function readRecord(file: string): LockRecord | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as LockRecord;
  } catch {
    return undefined;
  }
}

function isStale(file: string, record: LockRecord | undefined): boolean {
  if (record) {
    const pid = typeof record.pid === 'number' ? record.pid : undefined;
    if (pid !== undefined) return !isPidAlive(pid);
  }
  // Unparseable / pid-less lock: only reclaim it once it is clearly old.
  try {
    return Date.now() - statSync(file).mtimeMs > 60_000;
  } catch {
    return false;
  }
}

function busyError(name: string, record: LockRecord | undefined): Error {
  const holder = typeof record?.owner === 'string' && record.owner ? record.owner : 'another agent';
  const since = typeof record?.acquiredAt === 'number'
    ? new Date(record.acquiredAt).toISOString()
    : 'an unknown time';
  return new Error(
    `Desktop is busy: lock "${name}" is held by ${holder} since ${since}. ` +
    'Wait for that agent to finish and try again later; do not operate the desktop concurrently.',
  );
}

export async function withMachineLock<T>(
  name: string,
  fn: () => Promise<T>,
  opts: MachineLockOptions = {},
): Promise<T> {
  const dir = opts.dir ?? markusPath('locks');
  mkdirSync(dir, { recursive: true });
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const file = join(dir, `${safeName}.lock`);
  const token = randomUUID();
  const payload = JSON.stringify({
    token,
    pid: process.pid,
    owner: opts.owner ?? 'unknown',
    acquiredAt: Date.now(),
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        writeFileSync(fd, payload);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw err;
      const existing = readRecord(file);
      if (attempt === 0 && isStale(file, existing)) {
        try {
          unlinkSync(file);
        } catch {
          // Another caller reclaimed it first — the next attempt will fail fast or acquire it.
        }
        continue;
      }
      throw busyError(name, existing);
    }

    try {
      return await fn();
    } finally {
      try {
        const current = readRecord(file);
        if (current?.token === token) unlinkSync(file);
      } catch (err) {
        log.debug('Machine lock release failed', { name, error: String(err) });
      }
    }
  }

  throw new Error(`Desktop is busy: could not acquire lock "${name}". Wait and try again later.`);
}
