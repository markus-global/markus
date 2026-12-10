/**
 * 卡面第 4 项判据：另两条仍在 `rmSync` 的请求路径改成异步 rm 之后，
 * **它们执行期间并发请求不被按住**（复用 3/3 卡的事件循环探针口径）。
 *
 * 实测方式：造一个 6000 文件的 artifact 目录 → 发起 DELETE 路由（异步 rm）→
 * 同时连打 20 次 `GET /api/teams` 并逐次计时，断言 p95 < 200ms。
 *
 * 证伪：把 routes/skills.ts 的 artifact DELETE 改回 `rmSync` ⇒ 事件循环被按住，
 * 20 次 GET 的 p95 会跳到秒级，本用例红。
 */
process.env['AUTH_ENABLED'] = 'false';

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { createTestServer, request } from './api-server-test-helpers.js';

const FILE_COUNT = Number(process.env['HEAVY_DELETE_FILE_COUNT'] ?? 6000);

describe('请求路径不再同步递归删除（第 4 项）', () => {
  it(`DELETE /api/builder/artifacts/:type/:name 期间，并发 20 × GET /api/teams 的 p95 < 200ms`, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'markus-art-del-'));
    const prevHome = process.env['HOME'];
    process.env['HOME'] = tmp;
    try {
      const artDir = join(tmp, '.markus', 'builder-artifacts', 'agents', 'big');
      const subdirs = 40;
      for (let d = 0; d < subdirs; d++) mkdirSync(join(artDir, `d${d}`), { recursive: true });
      for (let i = 0; i < FILE_COUNT; i++) writeFileSync(join(artDir, `d${i % subdirs}`, `f${i}.txt`), 'x');
      expect(existsSync(artDir)).toBe(true);

      const ctx = createTestServer();

      // 先起删除，不等它 —— 与并发请求真正重叠
      const delPromise = request(ctx.server, 'DELETE', '/api/builder/artifacts/agents/big', {});

      const latencies: number[] = [];
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        const r = await request(ctx.server, 'GET', '/api/teams');
        latencies.push(performance.now() - t0);
        expect(r.status).toBe(200);
      }

      const del = await delPromise;
      expect(del.status).toBe(200); // 契约不变：artifacts DELETE 仍是 200
      expect(existsSync(artDir)).toBe(false);

      latencies.sort((a, b) => a - b);
      const p95 = latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] ?? 0;
      // eslint-disable-next-line no-console
      process.stdout.write(`[probe] DELETE artifacts(${FILE_COUNT} files) 期间 GET /api/teams p95=${p95.toFixed(1)}ms\n`);
      expect(p95).toBeLessThan(200);
    } finally {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
