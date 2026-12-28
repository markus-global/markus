/**
 * Hub JWT expiry math (pure).
 *
 * Hub issues 7-day JWTs and renews when ≤ 2 days remain. These are the guard
 * assertions for "does the client know when to renew":
 *   - decode exp (ms) from a real base64url JWT payload;
 *   - fresh 7-day token → no refresh; 1-day-left token → refresh due;
 *   - malformed / exp-less / null tokens → never "due" (a 401 clears them).
 */
import { describe, expect, it } from 'vitest';
import { HUB_TOKEN_REFRESH_WINDOW_MS, hubTokenExpMs, hubTokenNeedsRefresh } from './hubTokenExpiry.ts';

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64url');
}

function fakeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

const DAY = 24 * 60 * 60 * 1000;

describe('hubTokenExpMs', () => {
  it('decodes exp seconds into epoch-ms', () => {
    const expSec = 1_900_000_000;
    expect(hubTokenExpMs(fakeJwt({ exp: expSec }))).toBe(expSec * 1000);
  });

  it('returns null for missing, malformed or exp-less tokens', () => {
    expect(hubTokenExpMs(null)).toBeNull();
    expect(hubTokenExpMs('')).toBeNull();
    expect(hubTokenExpMs('not-a-jwt')).toBeNull();
    expect(hubTokenExpMs(fakeJwt({ sub: 'x' }))).toBeNull();
  });
});

describe('hubTokenNeedsRefresh', () => {
  const now = 1_800_000_000_000;

  it('window mirrors the Hub policy: 2 days of a 7-day token', () => {
    expect(HUB_TOKEN_REFRESH_WINDOW_MS).toBe(2 * DAY);
  });

  it('a fresh 7-day token does not need refresh', () => {
    const token = fakeJwt({ exp: Math.floor((now + 7 * DAY) / 1000) });
    expect(hubTokenNeedsRefresh(token, now)).toBe(false);
  });

  it('a token with 1 day left needs refresh', () => {
    const token = fakeJwt({ exp: Math.floor((now + DAY) / 1000) });
    expect(hubTokenNeedsRefresh(token, now)).toBe(true);
  });

  it('boundary: exactly the window left is due, a second more is not', () => {
    // JWT exp is whole seconds; `now` is a multiple of 1000 so this lands exactly.
    const atWindow = fakeJwt({ exp: (now + HUB_TOKEN_REFRESH_WINDOW_MS) / 1000 });
    expect(hubTokenNeedsRefresh(atWindow, now)).toBe(true);
    const outside = fakeJwt({ exp: Math.floor((now + HUB_TOKEN_REFRESH_WINDOW_MS + 2000) / 1000) });
    expect(hubTokenNeedsRefresh(outside, now)).toBe(false);
  });

  it('an already-expired token is due (refresh will 401 and clear it)', () => {
    const token = fakeJwt({ exp: Math.floor((now - DAY) / 1000) });
    expect(hubTokenNeedsRefresh(token, now)).toBe(true);
  });

  it('malformed or exp-less tokens are never due', () => {
    expect(hubTokenNeedsRefresh(null, now)).toBe(false);
    expect(hubTokenNeedsRefresh('garbage', now)).toBe(false);
    expect(hubTokenNeedsRefresh(fakeJwt({}), now)).toBe(false);
  });
});
