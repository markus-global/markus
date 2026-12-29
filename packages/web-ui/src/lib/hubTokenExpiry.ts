/**
 * Client-side Hub JWT expiry math (decode only — never a verification).
 *
 * Hub issues a 7-day JWT (`JWT_EXPIRES = '7d'`, markus-hub src/server/auth.ts)
 * and renews it once ≤ 2 days of life remain (`TOKEN_REFRESH_WINDOW_MS` in the
 * same file; browsers get it via the /api/auth/me cookie roll, app clients via
 * POST /api/auth/refresh). The window below mirrors that policy so the desktop
 * / web client knows *when* to ask for renewal; the Hub stays the authority —
 * it accepts a refresh from any still-valid token and rejects expired ones.
 */
export const HUB_TOKEN_REFRESH_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

/** `exp` claim of a JWT in epoch-ms, or null when absent / malformed. */
export function hubTokenExpMs(token: string | null | undefined): number | null {
  if (!token) return null;
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * True when the token is still (or recently) valid but has at most `windowMs`
 * left — i.e. it should be exchanged for a fresh one before it expires.
 * Malformed / exp-less tokens return false (there is nothing to schedule; a
 * 401 will clear them).
 */
export function hubTokenNeedsRefresh(
  token: string | null | undefined,
  now: number = Date.now(),
  windowMs: number = HUB_TOKEN_REFRESH_WINDOW_MS,
): boolean {
  const exp = hubTokenExpMs(token);
  if (exp === null) return false;
  return exp - now <= windowMs;
}
