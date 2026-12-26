/**
 * `taskboard:delta` v1 契约守卫 —— 契约正文 docs/architecture/taskboard-delta.md。
 *
 * 两段：
 *   1. 纯 diff 引擎 `TaskBoardDeltaTracker`（无 IO）：seq 只在有变化时 +1、按 org 独立、
 *      epoch 按实例、状态迁移是 upsert 不是 removal、离板行是 removal、resync 判据。
 *   2. 服务集成（createTestServer + 记录式 broadcaster）：GET /api/taskboard 带 boardRev；
 *      写点（createTask / updateTaskStatus / addTaskNote / subtask）各发一条 delta；
 *      客户端按契约 patch 出来的板面 == 重新 GET 的板面（replay）；
 *      terminal 桶容量驱逐 → removals；样本 fixture 与文档内嵌 JSON 一致（防漂移）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Task, TaskStatus } from '@markus/shared';
import {
  TaskBoardDeltaTracker,
  DEFAULT_BOARD_TERMINAL_LIMIT,
  type TaskBoardDeltaPayload,
} from '../src/taskboard-delta.js';
import type { TaskService } from '../src/task-service.js';
import { createTestServer, request, type TestContext } from './api-server-test-helpers.js';

// 本文件只测 payload / 快照 diff（鉴权另有其套）：与 api-response-optimizations 同样在
// 模块作用域关掉 auth，GET /api/taskboard 才会直接返回板面。
process.env['AUTH_ENABLED'] = 'false';

const SAMPLE_PATH = new URL('./fixtures/taskboard-delta-v1.sample.json', import.meta.url);
const DOC_PATH = new URL('../../../docs/architecture/taskboard-delta.md', import.meta.url);
const sample = JSON.parse(readFileSync(SAMPLE_PATH, 'utf8')) as {
  type: string;
  payload: Record<string, unknown>;
  timestamp: string;
};

/** 等一次微任务 flush 落地（markBoardDirty 走 queueMicrotask）。 */
function tick(): Promise<void> {
  return new Promise<void>(resolve => setImmediate(resolve));
}

function makeRow(id: string, status: TaskStatus, updatedAt = '2026-12-26T00:00:00.000Z', extra: Partial<Task> = {}): Task {
  return {
    id,
    orgId: 'default',
    title: id,
    description: '',
    status,
    priority: 'medium',
    assignedAgentId: 'agent-a',
    reviewerId: 'reviewer-1',
    subtasks: [],
    executionRound: 1,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt,
    ...extra,
  } as Task;
}

function emptyBoard(): Record<TaskStatus, Task[]> {
  return {
    pending: [], in_progress: [], blocked: [], review: [],
    completed: [], failed: [], rejected: [], cancelled: [], archived: [],
  };
}

function addToBoard(board: Record<TaskStatus, Task[]>, row: Task): void {
  board[row.status].push(row);
}

function countsOf(board: Record<TaskStatus, Task[]>): Record<TaskStatus, number> {
  const counts = {} as Record<TaskStatus, number>;
  for (const [status, rows] of Object.entries(board)) counts[status as TaskStatus] = rows.length;
  return counts;
}

/** 契约 §4 的参考 patch 实现 —— 客户端接线照此；replay 测试也照此。 */
function applyTaskBoardDelta(board: Record<string, Task[]>, delta: TaskBoardDeltaPayload): void {
  const drop = (id: string) => {
    for (const rows of Object.values(board)) {
      const i = rows.findIndex(r => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    }
  };
  for (const id of delta.removals) drop(id);
  for (const row of delta.upserts) {
    drop(row.id);
    (board[row.status] ??= []).push(row);
  }
}

function sortBoard(board: Record<string, Task[]>): Record<string, Array<Record<string, unknown>>> {
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const [status, rows] of Object.entries(board)) {
    out[status] = [...rows].sort((a, b) => a.id.localeCompare(b.id)) as unknown as Array<Record<string, unknown>>;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1) 纯 diff 引擎
// ─────────────────────────────────────────────────────────────────────────────

describe('TaskBoardDeltaTracker (pure diff engine)', () => {
  it('seed → 无变化 commit 返回 null（不推 seq）；有变化才 +1 且只发变更行', () => {
    const tracker = new TaskBoardDeltaTracker('epoch-a');
    const board = emptyBoard();
    const t1 = makeRow('t1', 'pending');
    addToBoard(board, t1);
    tracker.seed('default', [t1]);
    expect(tracker.hasSnapshot('default')).toBe(true);
    expect(tracker.getRev('default')).toEqual({ epoch: 'epoch-a', seq: 0 });

    // 同一状态：无变化 → null，seq 不动。
    expect(tracker.commit('default', board, countsOf(board))).toBeNull();
    expect(tracker.getRev('default').seq).toBe(0);

    // 改一个字段 → 一条 delta，seq=1，只含这一行。
    const t1b = { ...t1, title: 'renamed' } as Task;
    const board2 = emptyBoard();
    addToBoard(board2, t1b);
    const d = tracker.commit('default', board2, countsOf(board2))!;
    expect(d.seq).toBe(1);
    expect(d.epoch).toBe('epoch-a');
    expect(d.orgId).toBe('default');
    expect(d.upserts.map(r => r.id)).toEqual(['t1']);
    expect(d.removals).toEqual([]);
    expect(d.resync).toBeUndefined();
    expect(d.counts.pending).toBe(1);

    // 再 commit 同一状态 → null；seq 停在 1。
    expect(tracker.commit('default', board2, countsOf(board2))).toBeNull();
    expect(tracker.getRev('default').seq).toBe(1);
  });

  it('状态迁移 = upsert（带上新 status），不产生 removal', () => {
    const tracker = new TaskBoardDeltaTracker('e');
    const board = emptyBoard();
    const row = makeRow('t1', 'in_progress');
    addToBoard(board, row);
    tracker.seed('default', [row]);

    const moved = { ...row, status: 'review' as TaskStatus };
    const board2 = emptyBoard();
    addToBoard(board2, moved);
    const d = tracker.commit('default', board2, countsOf(board2))!;
    expect(d.removals).toEqual([]);
    expect(d.upserts).toHaveLength(1);
    expect(d.upserts[0]!.status).toBe('review');
  });

  it('离板行 = removals（先删后插）', () => {
    const tracker = new TaskBoardDeltaTracker('e');
    const board = emptyBoard();
    const a = makeRow('t1', 'pending');
    const b = makeRow('t2', 'pending');
    addToBoard(board, a);
    addToBoard(board, b);
    tracker.seed('default', [a, b]);

    const board2 = emptyBoard();
    addToBoard(board2, a);
    const d = tracker.commit('default', board2, countsOf(board2))!;
    expect(d.removals).toEqual(['t2']);
    expect(d.upserts).toEqual([]);
  });

  it('resync：大板面（≥64KiB）上变更行 > 整板一半 → resync:true，upserts/removals 为空但 seq 仍 +1', () => {
    const tracker = new TaskBoardDeltaTracker('e');
    const big = 'x'.repeat(4000);
    const rows: Task[] = Array.from({ length: 20 }, (_, i) =>
      makeRow(`t${i}`, 'completed', `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`, { description: big }));
    const board = emptyBoard();
    for (const r of rows) addToBoard(board, r);
    tracker.seed('default', rows);

    // 同一批里改 12/20 行（> 一半字节）→ 打补丁比重拉还贵，发 resync。
    const board2 = emptyBoard();
    rows.forEach((r, i) => {
      addToBoard(board2, i < 12 ? ({ ...r, title: `${r.title} (edited)` } as Task) : r);
    });
    const d = tracker.commit('default', board2, countsOf(board2))!;
    expect(d.resync).toBe(true);
    expect(d.upserts).toEqual([]);
    expect(d.removals).toEqual([]);
    expect(d.counts.completed).toBe(20);
    expect(d.seq).toBe(1);
    // 快照已更新为新板面：同状态再 commit 不再发。
    expect(tracker.commit('default', board2, countsOf(board2))).toBeNull();
    expect(tracker.getRev('default').seq).toBe(1);
  });

  it('小板面（<64KiB）改一行永远走 delta —— 「改一行≈整板一半」只是板小', () => {
    const tracker = new TaskBoardDeltaTracker('e');
    const board = emptyBoard();
    const only = makeRow('t1', 'pending');
    addToBoard(board, only);
    tracker.seed('default', [only]);

    const changed = { ...only, title: 'renamed' } as Task;
    const board2 = emptyBoard();
    addToBoard(board2, changed);
    const d = tracker.commit('default', board2, countsOf(board2))!;
    expect(d.resync).toBeUndefined();
    expect(d.upserts.map(r => r.id)).toEqual(['t1']);
  });

  it('未 seed 直接 commit：静默播种（不发事件、不推 seq）', () => {
    const tracker = new TaskBoardDeltaTracker('e');
    const board = emptyBoard();
    addToBoard(board, makeRow('t1', 'pending'));
    expect(tracker.hasSnapshot('default')).toBe(false);
    expect(tracker.commit('default', board, countsOf(board))).toBeNull();
    expect(tracker.hasSnapshot('default')).toBe(true);
    expect(tracker.getRev('default').seq).toBe(0);
  });

  it('seq 按 org 独立；epoch 按实例不同、同实例稳定', () => {
    const tracker = new TaskBoardDeltaTracker('epoch-1');
    const a1 = makeRow('a1', 'pending');
    const x1 = makeRow('x1', 'pending', '2026-12-26T00:00:00.000Z', { orgId: 'org-2' });
    const o1 = emptyBoard();
    addToBoard(o1, a1);
    const o2 = emptyBoard();
    addToBoard(o2, x1);
    tracker.seed('default', [a1]);
    tracker.seed('org-2', [x1]);

    const a1b = { ...a1, title: 'changed' } as Task;
    const o1b = emptyBoard();
    addToBoard(o1b, a1b);
    expect(tracker.commit('default', o1b, countsOf(o1b))!.seq).toBe(1);

    // org-2 自己的第一条 delta 从 1 起，不吃 default 的 seq。
    const x1b = { ...x1, title: 'changed' } as Task;
    const o2b = emptyBoard();
    addToBoard(o2b, x1b);
    const d2 = tracker.commit('org-2', o2b, countsOf(o2b))!;
    expect(d2.seq).toBe(1);
    expect(d2.orgId).toBe('org-2');
    expect(tracker.getRev('default').seq).toBe(1);
    expect(tracker.getRev('org-2').seq).toBe(1);

    expect(new TaskBoardDeltaTracker('epoch-1').epoch).toBe('epoch-1');
    expect(new TaskBoardDeltaTracker().epoch).not.toBe(new TaskBoardDeltaTracker().epoch);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2) 服务集成（createTestServer）
// ─────────────────────────────────────────────────────────────────────────────

describe('taskboard:delta — TaskService 接线与 GET /api/taskboard boardRev', () => {
  let ctx: TestContext;
  let events: Array<{ type: string; payload: unknown; timestamp: string }>;
  const deltas = (): TaskBoardDeltaPayload[] =>
    events.filter(e => e.type === 'taskboard:delta').map(e => e.payload as TaskBoardDeltaPayload);

  beforeEach(() => {
    ctx = createTestServer();
    events = [];
    ctx.taskService.setWSBroadcaster({
      broadcast: (e: { type: string; payload: unknown; timestamp: string }) => events.push(e),
      broadcastTaskCreate: vi.fn(),
      broadcastTaskUpdate: vi.fn(),
    } as never);
  });

  function createPending(title = 'Card'): Task {
    return ctx.taskService.createTask({
      orgId: 'default', title, description: '',
      assignedAgentId: 'agent-a', reviewerId: 'reviewer-1', creatorRole: 'human',
    } as never);
  }

  it('GET /api/taskboard 下发 boardRev{epoch,seq}；创建任务 → 一条 delta，seq=1，行与 GET 板面逐字段一致', async () => {
    const g0 = await request(ctx.server, 'GET', '/api/taskboard');
    expect(g0.status).toBe(200);
    const rev0 = g0.json.boardRev as { epoch: string; seq: number };
    expect(typeof rev0.epoch).toBe('string');
    expect(rev0.epoch.length).toBeGreaterThan(0);
    expect(rev0.seq).toBe(0);

    const task = createPending('First');
    expect(task.status).toBe('pending');
    await tick();

    const ds = deltas();
    expect(ds).toHaveLength(1);
    const d1 = ds[0]!;
    expect(d1.epoch).toBe(rev0.epoch);
    expect(d1.seq).toBe(1);
    expect(d1.orgId).toBe('default');
    expect(d1.resync).toBeUndefined();
    expect(d1.upserts.map(r => r.id)).toEqual([task.id]);
    expect(d1.removals).toEqual([]);

    // 行对象与 GET /api/taskboard 的板面行同源（逐字段），counts 同源。
    const g1 = await request(ctx.server, 'GET', '/api/taskboard');
    const board1 = g1.json.board as Record<string, Task[]>;
    const wireRow = board1.pending!.find(r => r.id === task.id)!;
    expect(d1.upserts[0]).toEqual(wireRow);
    expect(d1.counts).toEqual(g1.json.counts);
    expect((g1.json.boardRev as { epoch: string; seq: number }).seq).toBe(1);
    expect((g1.json.boardRev as { epoch: string }).epoch).toBe(rev0.epoch);
  });

  it('status 迁移 / addTaskNote / subtask 各发一条 delta，seq 逐条 +1 无缺口', async () => {
    const g0 = await request(ctx.server, 'GET', '/api/taskboard');
    const epoch = (g0.json.boardRev as { epoch: string }).epoch;

    const task = createPending('Flow');
    await tick();

    ctx.taskService.updateTaskStatus(task.id, 'in_progress', 'user-1', true, true, 'human');
    await tick();

    // 历史上没有 WS 事件的写点（备注）也必须让板面缓存刷新。
    ctx.taskService.addTaskNote(task.id, 'note-1', 'user-1');
    await tick();

    const sub = ctx.taskService.addSubtask(task.id, 'sub 1');
    await tick();
    ctx.taskService.completeSubtask(task.id, sub.id);
    await tick();

    const ds = deltas();
    expect(ds.map(d => d.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(ds.map(d => d.epoch))).toEqual(new Set([epoch]));

    expect(ds[1]!.upserts[0]!.status).toBe('in_progress');
    expect(ds[1]!.removals).toEqual([]);
    expect(ds[2]!.upserts[0]!.notes).toContainEqual(expect.stringContaining('note-1'));
    expect(ds[3]!.upserts[0]!.subtasks!.map(s => s.title)).toEqual(['sub 1']);
    expect(ds[4]!.upserts[0]!.subtasks![0]!.status).toBe('completed');

    // 同状态 no-op 不产生 delta。
    const before = deltas().length;
    ctx.taskService.updateTaskStatus(task.id, 'in_progress', 'user-1', true, true, 'human');
    await tick();
    expect(deltas().length).toBe(before);
  });

  it('replay：初始 GET 板面 + 逐条 patch 后的结果 == 重新 GET 的板面（契约 §4）', async () => {
    const g0 = await request(ctx.server, 'GET', '/api/taskboard');
    const board = structuredClone(g0.json.board as Record<string, Task[]>);
    let counts = g0.json.counts as Record<string, number>;
    let lastSeq = (g0.json.boardRev as { seq: number }).seq;

    const t1 = createPending('Replay one');
    await tick();
    ctx.taskService.updateTaskStatus(t1.id, 'in_progress', 'user-1', true, true, 'human');
    await tick();
    ctx.taskService.addTaskNote(t1.id, 'working', 'user-1');
    await tick();
    ctx.taskService.updateTaskStatus(t1.id, 'review', 'user-1', true, true, 'human');
    await tick();
    const t2 = createPending('Replay two');
    await tick();
    ctx.taskService.updateTaskStatus(t2.id, 'completed', 'user-1', true, true, 'human');
    await tick();
    ctx.taskService.updateTask(t1.id, { title: 'Replay one (edited)' }, 'user-1');
    await tick();

    for (const d of deltas()) {
      expect(d.seq).toBe(lastSeq + 1); // 无缺口
      expect(d.resync).toBeUndefined();
      applyTaskBoardDelta(board, d);
      counts = d.counts;
      lastSeq = d.seq;
    }

    const fresh = await request(ctx.server, 'GET', '/api/taskboard');
    expect(sortBoard(board)).toEqual(sortBoard(fresh.json.board as Record<string, Task[]>));
    expect(counts).toEqual(fresh.json.counts);
    expect((fresh.json.boardRev as { seq: number }).seq).toBe(lastSeq);
  });

  it('resync：大板面（≥64KiB）上成片改动 → resync:true，seq 仍前进；小板面改一行仍是 delta', async () => {
    // 20 行 × 4KB 描述 ≈ 84KB 的板面（> 64KiB 下限）。
    const big = 'x'.repeat(4000);
    const tasksMap = (ctx.taskService as unknown as { tasks: Map<string, Task> }).tasks;
    const bigRows: Task[] = [];
    for (let i = 0; i < 20; i++) {
      const r = makeRow(
        `big-${String(i).padStart(2, '0')}`, 'completed',
        `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        { description: big },
      );
      bigRows.push(r);
      tasksMap.set(r.id, r);
    }
    // 客户端 GET 到这张板（顺带播种快照），seq=0。
    const g0 = await request(ctx.server, 'GET', '/api/taskboard');
    expect((g0.json.boardRev as { seq: number }).seq).toBe(0);

    // 同一次调用树里改 12/20 行（> 一半字节）→ 一条 resync。
    for (const r of bigRows.slice(0, 12)) {
      ctx.taskService.updateTask(r.id, { title: `${r.title} (edited)` }, 'user-1');
    }
    await tick();

    const ds = deltas();
    expect(ds.map(d => d.seq)).toEqual([1]);
    const rs = ds[0]!;
    expect(rs.resync).toBe(true);
    expect(rs.upserts).toEqual([]);
    expect(rs.removals).toEqual([]);
    expect(rs.counts.completed).toBe(20);

    const g1 = await request(ctx.server, 'GET', '/api/taskboard');
    expect((g1.json.boardRev as { seq: number }).seq).toBe(1);

    // 只改一行（<< 一半）→ 普通 delta。
    ctx.taskService.updateTask(bigRows[0]!.id, { title: 'one more edit' }, 'user-1');
    await tick();
    const d2 = deltas()[1]!;
    expect(d2.seq).toBe(2);
    expect(d2.resync).toBeUndefined();
    expect(d2.upserts.map(r => r.id)).toEqual([bigRows[0]!.id]);
  });

  it('terminal 桶容量驱逐：第 101 条 completed 挤掉最旧一条 → removals', async () => {
    // 直接种 100 条完成行（桶上限 = DEFAULT_BOARD_TERMINAL_LIMIT），updatedAt 递增。
    const tasksMap = (ctx.taskService as unknown as { tasks: Map<string, Task> }).tasks;
    const rows: Task[] = [];
    for (let i = 0; i < DEFAULT_BOARD_TERMINAL_LIMIT; i++) {
      const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      const r = makeRow(`done-${String(i).padStart(3, '0')}`, 'completed', stamp);
      rows.push(r);
      tasksMap.set(r.id, r);
    }
    // 客户端先 GET 到这张 100 行的默认板 → 快照就位，seq=0。
    const rev = ctx.taskService.getBoardRev('default');
    expect(rev.seq).toBe(0);

    const fresh = createPending('Newest');
    await tick();
    ctx.taskService.updateTaskStatus(fresh.id, 'completed', 'user-1', true, true, 'human');
    await tick();

    const ds = deltas();
    expect(ds.map(d => d.seq)).toEqual([1, 2]);
    const last = ds[1]!;
    expect(last.resync).toBeUndefined();
    expect(last.removals).toEqual(['done-000']);
    expect(last.upserts.map(r => r.id)).toEqual([fresh.id]);
    expect(last.upserts[0]!.status).toBe('completed');
    expect(last.counts.completed).toBe(DEFAULT_BOARD_TERMINAL_LIMIT + 1); // counts 是真实总数，不受截断影响

    const g = await request(ctx.server, 'GET', '/api/taskboard');
    const completedRows = (g.json.board as Record<string, Task[]>).completed!;
    expect(completedRows).toHaveLength(DEFAULT_BOARD_TERMINAL_LIMIT);
    expect(completedRows.some(r => r.id === 'done-000')).toBe(false);
    expect(completedRows.some(r => r.id === fresh.id)).toBe(true);
  });

  it('样本 fixture 与契约文档内嵌 JSON 一致（防漂移）', () => {
    expect(sample.type).toBe('taskboard:delta');
    const doc = readFileSync(DOC_PATH, 'utf8');
    const heading = '### Contract: `taskboard:delta` v1';
    const start = doc.indexOf(heading);
    expect(start).toBeGreaterThan(-1);
    const match = doc.slice(start).match(/```json\n([\s\S]*?)```/);
    expect(match).not.toBeNull();
    expect(JSON.parse(match![1] as string)).toEqual(sample);
  });

  it('线上事件的信封与 payload 键集合 = 样本（v1 形状冻结）', async () => {
    await request(ctx.server, 'GET', '/api/taskboard'); // 播种快照（客户端先有板面）
    createPending('Shape');
    await tick();
    const ev = events.find(e => e.type === 'taskboard:delta')!;
    expect(Object.keys(ev).sort()).toEqual(Object.keys(sample).sort());
    const payload = ev.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(Object.keys(sample.payload).sort());
    expect(Array.isArray(payload.upserts)).toBe(true);
    expect(Array.isArray(payload.removals)).toBe(true);
  });
});
