import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withMachineLock } from '../src/tools/machine-lock.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'markus-machine-lock-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('withMachineLock', () => {
  it('fails fast with an owner-naming error while another caller holds the lock', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = withMachineLock('desktop', async () => {
      await gate;
      return 'first';
    }, { dir, owner: 'agent A' });

    expect(existsSync(join(dir, 'desktop.lock'))).toBe(true);
    await expect(
      withMachineLock('desktop', async () => 'second', { dir, owner: 'agent B' }),
    ).rejects.toThrow(/Desktop is busy.*agent A/);

    release();
    await expect(first).resolves.toBe('first');
    expect(existsSync(join(dir, 'desktop.lock'))).toBe(false);
    await expect(withMachineLock('desktop', async () => 'third', { dir })).resolves.toBe('third');
  });

  it('releases the lock when the callback throws', async () => {
    await expect(
      withMachineLock('desktop', async () => { throw new Error('boom'); }, { dir }),
    ).rejects.toThrow('boom');
    expect(existsSync(join(dir, 'desktop.lock'))).toBe(false);
    await expect(withMachineLock('desktop', async () => 'recovered', { dir }))
      .resolves.toBe('recovered');
  });

  it('reclaims a lock whose owner process is gone', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'desktop.lock'), JSON.stringify({
      token: 'stale',
      pid: 99_999_999,
      owner: 'dead agent',
      acquiredAt: Date.now() - 1000,
    }));
    await expect(withMachineLock('desktop', async () => 'reclaimed', { dir }))
      .resolves.toBe('reclaimed');
  });

  it('does not confuse different lock names', async () => {
    await withMachineLock('desktop-a', async () => {
      await expect(withMachineLock('desktop-b', async () => 'other', { dir }))
        .resolves.toBe('other');
    }, { dir });
  });

  it('treats a lock held by a live pid as busy', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'desktop.lock'), JSON.stringify({
      token: 'live',
      pid: process.pid,
      owner: 'agent live',
      acquiredAt: Date.now(),
    }));
    await expect(withMachineLock('desktop', async () => 'no', { dir }))
      .rejects.toThrow(/Desktop is busy.*agent live/);
  });
});
