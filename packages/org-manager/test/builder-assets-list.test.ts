/**
 * The asset page ("我的资产", formerly "我的创作") must only ever list the user's
 * own artifacts (under ~/.markus/builder-artifacts). Built-in team templates ship
 * with the product (templates/teams) and are installable via package_list, but
 * they are not user assets — GET /api/builder/artifacts must not return them.
 *
 * 证伪：让 route 继续用未过滤的 listArtifacts() ⇒ content-team 会带
 * source:'builtin' 混进列表，本用例红。
 */
process.env['AUTH_ENABLED'] = 'false';

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTestServer, request } from './api-server-test-helpers.js';

describe('GET /api/builder/artifacts — user assets only', () => {
  const prevHome = process.env['HOME'];
  let tmp: string | undefined;

  afterEach(() => {
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  it('excludes built-in team templates while still returning local artifacts', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'markus-assets-list-'));
    process.env['HOME'] = tmp;

    const localTeam = join(tmp, '.markus', 'builder-artifacts', 'teams', 'my-team');
    mkdirSync(localTeam, { recursive: true });
    writeFileSync(join(localTeam, 'team.json'), JSON.stringify({
      type: 'team', name: 'my-team', version: '1.0.0', description: 'Mine', team: { members: [] },
    }));

    const builtinRoot = join(tmp, 'builtin-teams');
    const builtinTeam = join(builtinRoot, 'content-team');
    mkdirSync(builtinTeam, { recursive: true });
    writeFileSync(join(builtinTeam, 'team.json'), JSON.stringify({
      type: 'team', name: 'content-team', version: '1.0.0', description: 'Shipped', team: { members: [] },
    }));

    const ctx = createTestServer();
    ctx.server.setSkillRegistry({} as never);
    ctx.server.getBuilderService()!.setBuiltinTeamTemplatesDir(builtinRoot);

    const res = await request(ctx.server, 'GET', '/api/builder/artifacts');
    const artifacts = ((res.json as { artifacts?: Array<{ name: string; source?: string }> }).artifacts ?? []);
    expect(artifacts.some(a => a.name === 'my-team')).toBe(true);
    expect(artifacts.some(a => a.name === 'content-team')).toBe(false);
    expect(artifacts.some(a => a.source === 'builtin')).toBe(false);
  });
});
