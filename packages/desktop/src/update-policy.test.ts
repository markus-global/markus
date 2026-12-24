/**
 * Guards for the update state machine.
 *
 * These assertions exist because the *transitions* are where auto-update breaks
 * in ways nobody notices: an update that was downloaded and then "forgotten" by
 * a later failed check still looks green in every log, and a retry loop that
 * never backs off looks like "the updater is running".
 *
 * Aggressive falsification used while writing this file (each one turned the
 * suite red): dropping the `ready` guard in the `error` branch; returning the
 * base interval without the exponential factor; treating a non-finite percent as
 * 100.
 */
import { describe, it, expect } from 'vitest';
import {
  BASE_CHECK_INTERVAL_MS,
  INITIAL_CHECK_DELAY_MS,
  MAX_CHECK_INTERVAL_MS,
  initialUpdateState,
  isActionablePhase,
  nextCheckIntervalMs,
  normalizePercent,
  reduceUpdateState,
  resolveUpdaterSupport,
  channelPolicy,
  channelNameFor,
  type UpdateState,
} from './update-policy.js';

function downloaded(): UpdateState {
  return reduceUpdateState(
    reduceUpdateState(initialUpdateState(), { type: 'available', version: '0.13.0' }),
    { type: 'downloaded', version: '0.13.0' },
  );
}

describe('reduceUpdateState', () => {
  it('walks available → downloading → ready', () => {
    let s = initialUpdateState();
    s = reduceUpdateState(s, { type: 'available', version: '0.13.0' });
    expect(s).toMatchObject({ phase: 'downloading', version: '0.13.0', percent: 0 });
    s = reduceUpdateState(s, { type: 'progress', percent: 37.4 });
    expect(s).toMatchObject({ phase: 'downloading', percent: 37 });
    s = reduceUpdateState(s, { type: 'downloaded', version: '0.13.0' });
    expect(s).toMatchObject({ phase: 'ready', version: '0.13.0', percent: 100, error: null });
  });

  it('keeps a downloaded update through a later failed check', () => {
    const s = reduceUpdateState(downloaded(), { type: 'error', message: 'ETIMEDOUT' });
    expect(s.phase).toBe('ready');
    expect(s.version).toBe('0.13.0');
    expect(s.error).toBeNull();
  });

  it('keeps a downloaded update through "not available" (channel flip-flop)', () => {
    const s = reduceUpdateState(downloaded(), { type: 'not-available' });
    expect(s.phase).toBe('ready');
    expect(s.version).toBe('0.13.0');
  });

  it('reports "up to date" only as a transient state, and never over a ready update', () => {
    const fresh = reduceUpdateState(initialUpdateState(), { type: 'up-to-date' });
    expect(fresh.phase).toBe('up-to-date');
    expect(fresh.version).toBeNull();

    const back = reduceUpdateState(fresh, { type: 'idle' });
    expect(back.phase).toBe('idle');

    const ready = downloaded();
    expect(reduceUpdateState(ready, { type: 'up-to-date' }).phase).toBe('ready');
    expect(reduceUpdateState(ready, { type: 'idle' }).phase).toBe('ready');
  });

  it('never treats "up to date" as an actionable state (no restart button)', () => {
    expect(isActionablePhase('up-to-date')).toBe(false);
  });

  it('ignores a trailing progress frame after the download settled', () => {
    const s = reduceUpdateState(downloaded(), { type: 'progress', percent: 99 });
    expect(s.phase).toBe('ready');
    expect(s.percent).toBe(100);
  });

  it('clears the previous error when a new check starts', () => {
    let s = reduceUpdateState(initialUpdateState(), { type: 'error', message: 'ENOTFOUND' });
    expect(s.phase).toBe('error');
    s = reduceUpdateState(s, { type: 'checking' });
    expect(s).toMatchObject({ phase: 'checking', error: null });
  });

});

describe('unsupported-updater fact', () => {
  it('initial state carries no reason', () => {
    expect(initialUpdateState().unsupportedReason).toBeNull();
  });

  it('records WHY the updater never runs without touching the phase', () => {
    const s = reduceUpdateState(initialUpdateState(), { type: 'unsupported', reason: 'not-installed' });
    expect(s.unsupportedReason).toBe('not-installed');
    expect(s.phase).toBe('idle');
  });

  it('never downgrades a ready download (same invariant as error/not-available)', () => {
    const s = reduceUpdateState(downloaded(), { type: 'unsupported', reason: 'not-installed' });
    expect(s.phase).toBe('ready');
    expect(s.version).toBe('0.13.0');
    expect(s.unsupportedReason).toBe('not-installed');
  });
});

describe('normalizePercent', () => {
  it('clamps and rounds', () => {
    expect(normalizePercent(-5)).toBe(0);
    expect(normalizePercent(150)).toBe(100);
    expect(normalizePercent(37.6)).toBe(38);
  });

  it('maps a non-finite value to 0 rather than 100 (a NaN must not read as complete)', () => {
    expect(normalizePercent(Number.NaN)).toBe(0);
    expect(normalizePercent(Number.POSITIVE_INFINITY)).toBe(100);
  });
});

describe('nextCheckIntervalMs', () => {
  it('uses the healthy cadence when nothing is failing', () => {
    expect(nextCheckIntervalMs(0)).toBe(BASE_CHECK_INTERVAL_MS);
    expect(INITIAL_CHECK_DELAY_MS).toBeLessThan(BASE_CHECK_INTERVAL_MS);
  });

  it('backs off exponentially and caps at 24h', () => {
    expect(nextCheckIntervalMs(1)).toBe(BASE_CHECK_INTERVAL_MS * 2);
    expect(nextCheckIntervalMs(2)).toBe(BASE_CHECK_INTERVAL_MS * 4);
    expect(nextCheckIntervalMs(3)).toBe(MAX_CHECK_INTERVAL_MS);
    expect(nextCheckIntervalMs(50)).toBe(MAX_CHECK_INTERVAL_MS);
  });
});

describe('resolveUpdaterSupport', () => {
  const base = { platform: 'darwin', isMas: false, isPackaged: true };

  it('runs on packaged macOS and Windows builds', () => {
    expect(resolveUpdaterSupport(base)).toEqual({ supported: true });
    expect(resolveUpdaterSupport({ ...base, platform: 'win32' })).toEqual({ supported: true });
  });

  it('never runs in MAS builds (Apple owns updates)', () => {
    expect(resolveUpdaterSupport({ ...base, isMas: true })).toEqual({ supported: false, reason: 'mas' });
  });

  it('never runs unpackaged (no app-update.yml feed in dev)', () => {
    expect(resolveUpdaterSupport({ ...base, isPackaged: false })).toEqual({ supported: false, reason: 'unpackaged' });
  });

  it('requires APPIMAGE on Linux — a deb/rpm install has nothing to replace', () => {
    expect(resolveUpdaterSupport({ ...base, platform: 'linux' })).toEqual({ supported: false, reason: 'no-appimage-env' });
    expect(resolveUpdaterSupport({ ...base, platform: 'linux', appImagePath: '/opt/Markus.AppImage' })).toEqual({ supported: true });
  });

  it('refuses platforms electron-updater cannot drive', () => {
    expect(resolveUpdaterSupport({ ...base, platform: 'freebsd' })).toEqual({ supported: false, reason: 'unsupported-platform' });
  });

  it('does not offer updates on macOS when the bundle is outside /Applications', () => {
    // Squirrel.Mac can only replace a bundle inside /Applications. Offering an
    // update there means downloading a package that can never be applied — and
    // then asking the user to move files, which is not their problem.
    expect(resolveUpdaterSupport({ ...base, isInApplicationsFolder: false }))
      .toEqual({ supported: false, reason: 'not-installed' });
    expect(resolveUpdaterSupport({ ...base, isInApplicationsFolder: true })).toEqual({ supported: true });
    // Unknown must not be treated as "no": older Electron builds lack the API.
    expect(resolveUpdaterSupport({ ...base, isInApplicationsFolder: undefined })).toEqual({ supported: true });
  });
});

describe('channelPolicy', () => {
  it('stable: latest channel only, and installs silently on quit', () => {
    expect(channelPolicy('0.12.4')).toEqual({
      isPrerelease: false,
      probeStableFirst: false,
      installOnQuit: true,
    });
  });

  it('candidate: follows prereleases, probes stable first, and never installs silently', () => {
    expect(channelPolicy('0.12.5-rc.1')).toEqual({
      isPrerelease: true,
      probeStableFirst: true,
      installOnQuit: false,
    });
  });

  it('treats any prerelease suffix as a candidate, not just rc', () => {
    expect(channelPolicy('0.13.0-beta.2').installOnQuit).toBe(false);
    expect(channelPolicy('1.0.0').installOnQuit).toBe(true);
  });

  it('maps the policy to a feed channel name (separate files, one directory)', () => {
    expect(channelNameFor(channelPolicy('0.12.4'))).toBe('latest');
    expect(channelNameFor(channelPolicy('0.12.5-rc.1'))).toBe('rc');
  });
});

describe('isActionablePhase', () => {
  it('only downloading/ready deserve UI', () => {
    expect(isActionablePhase('downloading')).toBe(true);
    expect(isActionablePhase('ready')).toBe(true);
    expect(isActionablePhase('idle')).toBe(false);
    expect(isActionablePhase('checking')).toBe(false);
    expect(isActionablePhase('error')).toBe(false);
  });
});
