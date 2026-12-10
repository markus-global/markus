/**
 * tsk_6f1f9d —— `/memory` 响应诚实化（entries 四键闭集 + sessions 时间别名）
 * 与 `/heartbeat` 时间值域（L1 断言，编号对应卡面「断言」段）。
 *
 * 断言编号：
 *   ① 幂等：同一状态连发两次 GET，`JSON.stringify(body)` 逐字相同
 *   ② 结构守卫：两个响应映射体内禁 `as unknown as Record<…>`，禁 `new Date(` / `Date.now(`
 *   ③(负) `/heartbeat` 的 `lastSummaryAt` 值域 = `undefined` 或非空串（对象层 + JSON 层）
 *   ③(正) 单条非 Z 命中 ⇒ 逐字相等（**不用** `new Date(v).toISOString() === v` 当量具）
 *   ④ 四互异非 Z 哨兵按 id 取行 + `state` 闭集 + `messageCount` 用 1/2 条区分
 *
 * 为什么不断言 "ISO"：`addEntry` 不写 timestamp，写者负责；本卡只锁 **wire 值域**，
 * 锁 "必是 ISO" 会变成实现锁（卡面「测试禁令」）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { request, createTestServer, AGENT_A } from './api-server-test-helpers.js';
import { toSessionsResponse } from '../src/api-server.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '../src/api-server.ts');

/** 4 个互异、**非 Z 时区**的哨兵：逐字比对能抓到任何 `new Date(...).toISOString()` 改写。 */
const S1 = '2026-01-02T11:04:05+08:00';
const S2 = '2026-01-02T11:09:05+08:00';
const S3 = '2026-03-04T05:06:07-07:00';
const S4 = '2026-03-04T05:16:07-07:00';

function sessionsFixture() {
  return [
    { id: 'sess-1', agentId: AGENT_A, messages: [{ id: 'm1' }], startedAt: S1, lastActivityAt: S2 },
    { id: 'sess-2', agentId: AGENT_A, messages: [{ id: 'm2' }, { id: 'm3' }], startedAt: S3, lastActivityAt: S4 },
  ];
}

describe('④ toSessionsResponse —— 时间是真实字段的别名，不是请求时刻', () => {
  it('按 id 逐行对齐，createdAt=startedAt / updatedAt=lastActivityAt，messageCount 用 1|2 区分', () => {
    const rows = toSessionsResponse(sessionsFixture() as never);
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get('sess-1')).toMatchObject({ createdAt: S1, updatedAt: S2, messageCount: 1 });
    expect(byId.get('sess-2')).toMatchObject({ createdAt: S3, updatedAt: S4, messageCount: 2 });
    // 四个值互不相同（否则「逐字相等」抓不到串台）
    expect(new Set([S1, S2, S3, S4]).size).toBe(4);
  });
});

describe('② 结构守卫 —— 映射体里不许 cast 成 Record 也不许就地取 now', () => {
  it('`toSessionsResponse` 与 entries 映射体均无 `as unknown as Record<` / `new Date(` / `Date.now(`', () => {
    const text = readFileSync(SRC, 'utf8');
    const sessionsBody = text.slice(
      text.indexOf('export function toSessionsResponse'),
      text.indexOf('export interface NonStreamingToolEvent'),
    );
    expect(sessionsBody.length).toBeGreaterThan(100); // 守卫自证：切片真取到了正文
    expect(sessionsBody).not.toMatch(/as unknown as Record</);
    expect(sessionsBody).not.toMatch(/new Date\(/);
    expect(sessionsBody).not.toMatch(/Date\.now\(/);

    const entriesStart = text.indexOf('entries: entries.map(');
    const entriesBody = text.slice(entriesStart, entriesStart + 2000);
    expect(entriesStart).toBeGreaterThan(0);
    expect(entriesBody).not.toMatch(/as unknown as Record</);
    expect(entriesBody).not.toMatch(/new Date\(/);
    expect(entriesBody).not.toMatch(/Date\.now\(/);
  });
});

describe('/memory 与 /heartbeat —— 端点级读数', () => {
  let ctx: ReturnType<typeof createTestServer>;
  let mem: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    // 与 api-server.test.ts:736 同口径：鉴权门默认开，用例里关掉；不改路由。
    process.env['AUTH_ENABLED'] = 'false';
    ctx = createTestServer();
    const agent = ctx.agentManager.getAgent(AGENT_A) as unknown as { getMemory: () => Record<string, ReturnType<typeof vi.fn>> };
    mem = agent.getMemory();
    mem['readMemory']!.mockReturnValue([]);
    mem['listSessions']!.mockReturnValue(sessionsFixture());
  });

  afterEach(() => {
    delete process.env['AUTH_ENABLED'];
    vi.restoreAllMocks();
  });

  it('① 幂等：同一状态两次 GET /memory，JSON 逐字相同（前置 sessions≥2）', async () => {
    const a = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/memory`);
    const b = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/memory`);
    expect(a.status).toBe(200);
    const sessionsA = a.json['sessions'] as unknown[];
    expect(sessionsA.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(b.json)).toBe(JSON.stringify(a.json));
  });

  it('entries 恰四键闭集 + state 闭集 + 读口 states 实参', async () => {
    mem['readMemory']!.mockReturnValue([
      { id: 'r1', provenance: 'claims', content: 'c1', state: 'active', timestamp: S1 },
      { id: 'r2', provenance: 'curated', content: 'c2', state: null, timestamp: null },
    ]);
    const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/memory`);
    expect(res.status).toBe(200);
    const entries = res.json['entries'] as Array<Record<string, unknown>>;
    // 集合断言（不比计数）：删 `importance` 后键集恰为这四个
    expect(Object.keys(entries[0]!).sort()).toEqual(['content', 'provenance', 'state', 'timestamp']);
    expect(entries.map((e) => e['state'])).toEqual(['active', null]);
    for (const e of entries) {
      expect(['active', 'draft', null]).toContain(e['state']);
      const ts = e['timestamp'];
      expect(ts === null || (typeof ts === 'string' && ts !== '')).toBe(true);
    }
    // states 只断言实参
    expect(mem['readMemory']).toHaveBeenCalledWith({ limit: 50, states: ['active', 'draft'] });
  });

  it('③(负) lastSummaryAt 值域：null 与字段缺失都不得上线（对象层 + JSON 层）', async () => {
    // 只喂**契约合法**的两态：`MemoryReadEntry.timestamp` 声明是 `string | null`，
    // 空串已在唯一归一点（core `toReadEntry`）折成 `null`——喂 `''` 会违反声明类型，
    // 那是撒谎的夹具。`'' ⇒ null` 由 `packages/core/test/memory-read-source.test.ts`
    // 的 `toReadEntry` 单测锁住，两段合成完整链。
    for (const bad of [null, undefined]) {
      mem['readMemory']!.mockReturnValue([
        { id: 'x', provenance: 'curated', content: 's', state: null, ...(bad === undefined ? {} : { timestamp: bad }) },
      ]);
      const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/heartbeat`);
      expect(res.status).toBe(200);
      expect(res.json['lastSummaryAt']).toBeUndefined();
      expect(res.raw).not.toMatch(/"lastSummaryAt":\s*(""|null)/);
    }
  });

  it('③(正) 非 Z 命中逐字相等（对象层 + JSON 层），不做时区规范化', async () => {
    mem['readMemory']!.mockReturnValue([
      { id: 'y', provenance: 'observation', content: 'heartbeat:summary ok', state: 'active', timestamp: S1 },
    ]);
    const res = await request(ctx.server, 'GET', `/api/agents/${AGENT_A}/heartbeat`);
    expect(res.json['lastSummaryAt']).toBe(S1);
    expect(res.raw).toContain(`"lastSummaryAt":"${S1}"`);
    // 反向自检：若被改写成 Z 形式，下面这条会红（证明量具抓得住）
    expect(res.json['lastSummaryAt']).not.toBe(new Date(S1).toISOString());
  });
});
