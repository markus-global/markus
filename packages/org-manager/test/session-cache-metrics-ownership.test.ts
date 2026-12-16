import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { signToken } from '../src/middleware/auth.js';
import { createTestServer, request, type TestContext } from './api-server-test-helpers.js';

/**
 * GET /api/sessions/:id/cache-metrics — session ownership gate.
 *
 * A logged-in member must not read another user's session cache metrics.
 * Mirrors /messages and /title: owner/admin stay exempt, everyone else is 403.
 */

const TEST_JWT_SECRET = 'test-session-cache-metrics-ownership-secret-0a1b2c';
const nowSec = () => Math.floor(Date.now() / 1000);

describe('GET /api/sessions/:id/cache-metrics — ownership', () => {
  let ctx: TestContext;

  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', TEST_JWT_SECRET);
    vi.stubEnv('AUTH_ENABLED', 'true');
    ctx = createTestServer();
  });

  afterEach(() => {
    ctx?.taskService?.stopTimeoutChecker();
    vi.unstubAllEnvs();
  });

  const cookieFor = async (userId: string, role: string) =>
    `markus_token=${await signToken({ userId, orgId: 'default', role, exp: nowSec() + 3600 }, TEST_JWT_SECRET)}`;

  const sessionOwnedBy = (userId: string) => {
    vi.mocked(ctx.storage.chatSessionRepo.getSession).mockReturnValue({
      id: 'sess-owned', userId, title: 'Owned',
    } as never);
    (ctx.storage as unknown as Record<string, unknown>)['sessionCacheRepo'] = {
      forSession: () => ({
        sessionId: 'sess-owned',
        cacheReadTokens: 12300,
        cacheWriteTokens: 0,
        inputTokens: 5000,
        cacheHitRate: 0.71,
        cacheHitSamples: 3,
      }),
    };
  };

  it('403 for a member reading another user session', async () => {
    sessionOwnedBy('owner-1');
    const res = await request(ctx.server, 'GET', '/api/sessions/sess-owned/cache-metrics', undefined, {
      cookie: await cookieFor('user-member', 'member'),
    });
    expect(res.status).toBe(403);
    expect(res.json.error).toContain('belongs to another user');
  });

  it('200 for the session owner reading their own session', async () => {
    sessionOwnedBy('user-member');
    const res = await request(ctx.server, 'GET', '/api/sessions/sess-owned/cache-metrics', undefined, {
      cookie: await cookieFor('user-member', 'member'),
    });
    expect(res.status).toBe(200);
    expect(res.json.sessionId).toBe('sess-owned');
  });

  it('owner role is exempt (can read any session)', async () => {
    sessionOwnedBy('someone-else');
    const res = await request(ctx.server, 'GET', '/api/sessions/sess-owned/cache-metrics', undefined, {
      cookie: await cookieFor('user-1', 'owner'),
    });
    expect(res.status).toBe(200);
  });
});
