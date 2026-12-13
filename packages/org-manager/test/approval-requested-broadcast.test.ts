import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import WebSocket from 'ws';
import { HITLService, type ApprovalRequest } from '../src/hitl-service.js';
import type { WSEvent } from '../src/ws-server.js';
import { createTestServer } from './api-server-test-helpers.js';

/**
 * Contract `approval-requested` v1 — the two things the card demands, proved:
 *
 *  1. CREATION PUSHES. `requestApproval()` emits `approval:requested` in the
 *     same call that persists the pending record, so a subscribed client sees
 *     it in <1s without leaving and re-entering the chat page (the defect that
 *     started this: the banner only appeared after a manual re-navigation).
 *  2. DELIVERY IS PER USER, NOT PER SOCKET — two tabs of the same user both
 *     fire; and the old silent `targetUserId ?? 'all'` fallback is gone: with
 *     nobody to address, recipients are `[]` (warned), never the literal 'all'
 *     that no connection registers.
 *
 * The wire payload is compared field-for-field against the frozen sample
 * (`test/fixtures/approval-requested-v1.sample.json`) — no eyeballing — and
 * the contract doc is asserted to embed the same sample (drift guard).
 */

const SAMPLE_PATH = new URL('./fixtures/approval-requested-v1.sample.json', import.meta.url);
const DOCS_PATH = new URL('../../../docs/api/guides/websocket.md', import.meta.url);
const sample = JSON.parse(readFileSync(SAMPLE_PATH, 'utf8')) as {
  type: string;
  payload: { approval: ApprovalRequest };
  timestamp: string;
};

/** Field-for-field shape check: identical key sets + same primitive types, recursively. */
function shapeDiffs(actual: unknown, expected: unknown, path = '$'): string[] {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}: expected array, got ${typeof actual}`];
    const diffs: string[] = [];
    if (actual.length !== expected.length) diffs.push(`${path}: length ${actual.length} != ${expected.length}`);
    expected.forEach((e, i) => diffs.push(...shapeDiffs(actual[i], e, `${path}[${i}]`)));
    return diffs;
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return [`${path}: expected object`];
    const diffs: string[] = [];
    const ek = Object.keys(expected).sort();
    const ak = Object.keys(actual).sort();
    if (ek.join() !== ak.join()) diffs.push(`${path}: keys [${ak.join(',')}] != [${ek.join(',')}]`);
    for (const k of ek) {
      diffs.push(...shapeDiffs((actual as Record<string, unknown>)[k], (expected as Record<string, unknown>)[k], `${path}.${k}`));
    }
    return diffs;
  }
  if (typeof actual !== typeof expected) return [`${path}: ${typeof actual} != ${typeof expected}`];
  return [];
}

const s = sample.payload.approval;
/** A request that populates every optional field — so the wire shape equals the sample's. */
const FULL_OPTS = {
  agentId: s.agentId,
  agentName: s.agentName,
  type: s.type,
  title: s.title,
  description: s.description,
  details: s.details,
  expiresInMs: new Date(s.expiresAt as string).getTime() - new Date(s.requestedAt).getTime(),
  options: s.options,
  allowFreeform: s.allowFreeform,
  questions: s.questions,
  approverUserIds: s.approverUserIds,
};

const HUMANS = [
  { id: 'user-1', name: 'Alice' },
  { id: 'user-2', name: 'Bob' },
];

describe('HITLService.onApprovalRequested — recipients rule', () => {
  let service: HITLService;

  beforeEach(() => {
    service = new HITLService();
  });

  it('fires exactly once on creation, carrying the created record and its recipients', () => {
    service.setOrgService({ listHumanUsers: () => HUMANS } as never);
    const seen: Array<{ approval: ApprovalRequest; recipients: string[] }> = [];
    service.onApprovalRequested((a, r) => seen.push({ approval: a, recipients: r }));

    const approval = service.requestApproval({ ...FULL_OPTS, targetUserId: 'user-1' });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.approval).toBe(approval);
    expect(seen[0]!.approval.status).toBe('pending');
    expect(seen[0]!.recipients).toEqual(['user-1']);
  });

  it('omitted targetUserId ⇒ every human user of the default org', () => {
    service.setOrgService({ listHumanUsers: () => HUMANS } as never);
    const seen: string[][] = [];
    service.onApprovalRequested((_a, r) => seen.push(r));

    service.requestApproval({ ...FULL_OPTS });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(['user-1', 'user-2']);
  });

  it('no orgService ⇒ [] — the literal \'all\' fallback is gone', () => {
    const seen: string[][] = [];
    service.onApprovalRequested((_a, r) => seen.push(r));

    service.requestApproval({ ...FULL_OPTS });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual([]);
  });

  it('a terminal transition fires approval:changed, NOT a second requested', () => {
    service.setOrgService({ listHumanUsers: () => HUMANS } as never);
    let requested = 0;
    let changed = 0;
    service.onApprovalRequested(() => requested++);
    service.onApprovalChanged(() => changed++);

    // Minimal gate (no questions/options): the completeness check in
    // respondToApproval must NOT be the reason `changed` stays 0 here — this
    // test is about the emission streams, not about response validation.
    const approval = service.requestApproval({
      agentId: s.agentId,
      agentName: s.agentName,
      type: s.type,
      title: s.title,
      description: s.description,
      targetUserId: 'user-1',
    });
    service.respondToApproval(approval.id, true, 'user-1');

    expect(requested).toBe(1);
    expect(changed).toBe(1);
  });

  it('requestApprovalAndWait emits exactly once (same single creation point)', () => {
    service.setOrgService({ listHumanUsers: () => HUMANS } as never);
    let requested = 0;
    service.onApprovalRequested(() => requested++);

    void service.requestApprovalAndWait({ ...FULL_OPTS, targetUserId: 'user-1' });

    expect(requested).toBe(1);
  });

  it('notify() no longer persists user_id=\'all\' rows when nobody can be addressed', () => {
    // Old contract: fell back to ['all'] → the WS push reached nobody, while
    // the bell still showed the row (SqliteNotificationRepo reads
    // `(user_id = ? OR user_id = 'all')`). New contract: [] + warn — no row is
    // written, so the bell shows nothing either; the channel event still fires.
    const insert = vi.fn();
    service.setNotificationRepo({ insert, list: () => [], count: () => 0, markRead: () => true, markAllRead: () => 0 } as never);
    const channel: ApprovalRequest[] = [];
    service.onChannelNotification((n) => channel.push(n as never));

    service.notify({ targetUserId: 'all', type: 'system', title: 'T', body: 'B' });

    expect(insert).not.toHaveBeenCalled();
    expect(channel).toHaveLength(1);
  });
});

describe('approval:requested over WebSocket (integration)', () => {
  let httpServer: Server;
  let port: number;
  let ctx: ReturnType<typeof createTestServer>;
  let hitl: HITLService;
  const sockets: WebSocket[] = [];
  const received: Array<{ userId: string; event: WSEvent; at: number }> = [];
  let t0 = 0;

  const connect = (userId: string): Promise<WebSocket> =>
    new Promise((res, rej) => {
      const sock = new WebSocket(`ws://127.0.0.1:${port}/ws?userId=${userId}`);
      sock.on('open', () => res(sock));
      sock.on('error', rej);
      sock.on('message', (data) => {
        const ev = JSON.parse(String(data)) as WSEvent;
        if (ev.type === 'approval:requested') received.push({ userId, event: ev, at: Date.now() });
      });
      sockets.push(sock);
    });

  const waitFor = async (pred: () => boolean, ms = 2000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('waitFor: condition never met');
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const forApproval = (id: string) => received.filter((r) => (r.event.payload as { approval: ApprovalRequest }).approval.id === id);

  beforeEach(async () => {
    received.length = 0;
    sockets.length = 0;
    ctx = createTestServer();
    hitl = new HITLService();
    hitl.setOrgService({ listHumanUsers: () => HUMANS } as never);
    ctx.server.setHITLService(hitl);
    httpServer = createServer();
    ctx.server.ws.attach(httpServer);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    port = (httpServer.address() as { port: number }).port;
    // Two tabs of user-1 (same userId ⇒ same connection set) + one of user-2.
    await connect('user-1');
    await connect('user-1');
    await connect('user-2');
  });

  afterEach(async () => {
    for (const sock of sockets) {
      try { sock.close(); } catch { /* already closed */ }
    }
    ctx.server.ws.detach();
    await new Promise<void>((r) => httpServer.close(r));
  });

  it('targeted creation: both tabs of the target user receive it <1s later, payload field-for-field the v1 sample', async () => {
    t0 = Date.now();
    const approval = hitl.requestApproval({ ...FULL_OPTS, targetUserId: 'user-1' });

    await waitFor(() => forApproval(approval.id).length >= 2);
    const got = forApproval(approval.id);

    // Every open socket of the recipient — two tabs, two events.
    expect(got.map((g) => g.userId)).toEqual(['user-1', 'user-1']);
    // <1s from creation to arrival (card acceptance: synchronous push, not a poll).
    expect(Math.max(...got.map((g) => g.at - t0))).toBeLessThan(1000);
    // Nobody else hears it.
    expect(received.filter((r) => r.userId === 'user-2')).toHaveLength(0);

    // The wire payload is the frozen sample, field for field — and equal to the
    // entity requestApproval returned (the list-API item shape).
    const wire = got[0]!.event;
    expect(wire.type).toBe('approval:requested');
    expect(shapeDiffs(wire, sample)).toEqual([]);
    expect(wire.payload).toEqual({ approval });
  });

  it('omitted targetUserId: every human user receives it, on every tab', async () => {
    t0 = Date.now();
    const approval = hitl.requestApproval({ ...FULL_OPTS });

    await waitFor(() => forApproval(approval.id).length >= 3);
    const got = forApproval(approval.id);

    expect(got.map((g) => g.userId).sort()).toEqual(['user-1', 'user-1', 'user-2']);
    expect(Math.max(...got.map((g) => g.at - t0))).toBeLessThan(1000);
    // With no targetUserId the key is absent from the wire JSON (undefined is
    // dropped by JSON.stringify) — checked on the approval itself, which is
    // where the field lives.
    const wireApproval = got[0]!.event.payload as { approval: ApprovalRequest };
    expect('targetUserId' in wireApproval.approval).toBe(false);
    expect(wireApproval.approval.targetUserId).toBeUndefined();
  });

  it('no human recipients ⇒ nothing sent — no silent delivery to the literal \'all\'', async () => {
    const sendSpy = vi.spyOn(ctx.server.ws, 'sendToUsers');
    const orphan = new HITLService(); // no orgService, no notification repo
    ctx.server.setHITLService(orphan);

    const approval = orphan.requestApproval({ ...FULL_OPTS });
    await new Promise((r) => setTimeout(r, 100));

    expect(sendSpy).not.toHaveBeenCalled();
    expect(forApproval(approval.id)).toHaveLength(0);
  });

  it('the contract doc embeds the same sample (no drift)', () => {
    const doc = readFileSync(DOCS_PATH, 'utf8');
    const heading = '## Contract: `approval:requested` v1';
    const start = doc.indexOf(heading);
    expect(start).toBeGreaterThan(-1);
    const match = doc.slice(start).match(/```json\n([\s\S]*?)```/);
    expect(match).not.toBeNull();
    expect(JSON.parse(match![1] as string)).toEqual(sample);
  });
});