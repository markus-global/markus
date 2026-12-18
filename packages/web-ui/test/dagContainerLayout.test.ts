/**
 * 两级容器布局约束（需求 = 容器，任务 = 容器内节点）。
 * 这些断言守的是用户能一眼看出来的东西：任务不会跑出需求框、容器不互相压、
 * 跨需求依赖的先后顺序在容器层面成立、折叠后的容器不占内容区。
 */
import { describe, expect, it } from 'vitest';
import {
  layoutDagWithContainers,
  assignTaskGroups,
  CONTAINER_HEADER_H,
  CONTAINER_PAD,
  CONTAINER_TOP_GAP,
  CONTAINER_BOTTOM_PAD,
  CONTAINER_MIN_W,
  CONTAINER_MIN_H,
  CONTAINER_TASK_COUNT_H,
  TASK_W,
  TASK_H,
} from '../src/lib/dagContainerLayout.ts';

const tasks = [
  { id: 't1', requirementId: 'r1' },
  { id: 't2', requirementId: 'r1' },
  { id: 't3', requirementId: 'r1' },
  { id: 't4', requirementId: 'r2' },
  { id: 't5', requirementId: 'r2' },
  { id: 't6' }, // 未归属需求
];

const requirements = [
  { id: 'r1', taskIds: ['t1', 't2', 't3'] },
  { id: 'r2', taskIds: ['t4', 't5'] },
];

describe('assignTaskGroups', () => {
  it('task.requirementId 优先，其次回退 requirement.taskIds；每个任务只进一个容器', () => {
    const { groupOf } = assignTaskGroups(
      [
        { id: 'a', requirementId: 'r2' },
        { id: 'b' }, // 仅出现在 r1.taskIds
        { id: 'c' }, // 无归属
      ],
      [
        { id: 'r1', taskIds: ['a', 'b'] },
        { id: 'r2', taskIds: [] },
      ],
    );
    expect(groupOf.get('a')).toBe('r2');
    expect(groupOf.get('b')).toBe('r1');
    expect(groupOf.has('c')).toBe(false);
  });

  it('需求不可见时，任务的 requirementId 不产生幽灵分组', () => {
    const { groupOf } = assignTaskGroups([{ id: 'a', requirementId: 'missing' }], []);
    expect(groupOf.has('a')).toBe(false);
  });
});

describe('layoutDagWithContainers', () => {
  const base = layoutDagWithContainers({
    tasks,
    requirements,
    collapsedReqIds: new Set<string>(),
    depEdges: [
      { source: 't1', target: 't2' }, // 需求内依赖
      { source: 't3', target: 't4' }, // 跨需求依赖：r1 → r2
    ],
  });

  it('每个可见需求生成一个容器，成员任务全部落在容器边界内', () => {
    expect(base.containers.map(c => c.requirementId).sort()).toEqual(['r1', 'r2']);
    const containerByReq = new Map(base.containers.map(c => [c.requirementId, c]));
    for (const box of base.tasks) {
      if (!box.parentRequirementId) continue;
      const c = containerByReq.get(box.parentRequirementId)!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(CONTAINER_HEADER_H);
      expect(box.x + box.width).toBeLessThanOrEqual(c.width);
      expect(box.y + box.height).toBeLessThanOrEqual(c.height);
    }
  });

  it('容器尺寸随内容撑开（不是固定 200×80）', () => {
    const r1 = base.containers.find(c => c.requirementId === 'r1')!;
    expect(r1.width).toBeGreaterThanOrEqual(TASK_W);
    expect(r1.height).toBeGreaterThan(CONTAINER_HEADER_H + TASK_H * 0.9);
  });

  it('任务与容器四边都留出内边距（左右 = CONTAINER_PAD，上方 CONTAINER_TOP_GAP，底部 CONTAINER_BOTTOM_PAD）', () => {
    const containerByReq = new Map(base.containers.map(c => [c.requirementId, c]));
    for (const box of base.tasks) {
      if (!box.parentRequirementId) continue;
      const c = containerByReq.get(box.parentRequirementId)!;
      expect(box.x).toBeGreaterThanOrEqual(CONTAINER_PAD - 0.01);
      expect(box.y).toBeGreaterThanOrEqual(CONTAINER_HEADER_H + CONTAINER_TOP_GAP - 0.01);
      expect(c.width - (box.x + box.width)).toBeGreaterThanOrEqual(CONTAINER_PAD - 1);
      expect(c.height - (box.y + box.height)).toBeGreaterThanOrEqual(CONTAINER_BOTTOM_PAD - 1);
    }
  });

  it('顶部/底部留白明显大于最外层间距的旧值（顶部 ≥ 24，底部 ≥ 40）', () => {
    expect(CONTAINER_TOP_GAP).toBeGreaterThanOrEqual(24);
    expect(CONTAINER_BOTTOM_PAD).toBeGreaterThanOrEqual(40);
  });

  it('未归属需求的任务作为独立节点，不挂父容器', () => {
    const t6 = base.tasks.find(t => t.id === 't6')!;
    expect(t6.parentRequirementId).toBeNull();
    expect(base.containers.some(c => c.childIds.includes('t6'))).toBe(false);
  });

  it('跨需求依赖在容器层面成立：阻塞方容器排在依赖方之前（TB 时为上方）', () => {
    // 强制 TB：给一个不适合翻转的紧凑形状——直接断言若 direction=TB 则 y 关系，
    // 若算法因过宽选了 LR，则等价断言 x 关系（同一语义的两种排版）。
    const r1 = base.containers.find(c => c.requirementId === 'r1')!;
    const r2 = base.containers.find(c => c.requirementId === 'r2')!;
    if (base.direction === 'TB') {
      expect(r2.y).toBeGreaterThan(r1.y);
    } else {
      expect(r2.x).toBeGreaterThan(r1.x);
    }
  });

  it('容器之间互不重叠', () => {
    const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
    for (let i = 0; i < base.containers.length; i++) {
      for (let j = i + 1; j < base.containers.length; j++) {
        expect(overlap(base.containers[i]!, base.containers[j]!)).toBe(false);
      }
    }
  });

  it('折叠的需求容器不再摊开子任务，尺寸收成摘要卡', () => {
    const collapsed = layoutDagWithContainers({
      tasks,
      requirements,
      collapsedReqIds: new Set(['r1']),
      depEdges: [{ source: 't1', target: 't2' }],
    });
    const r1 = collapsed.containers.find(c => c.requirementId === 'r1')!;
    expect(r1.collapsed).toBe(true);
    expect(r1.childIds).toEqual([]);
    expect(r1.height).toBe(Math.max(CONTAINER_MIN_H, CONTAINER_HEADER_H + CONTAINER_TASK_COUNT_H));
    expect(r1.width).toBe(CONTAINER_MIN_W);
    // r1 的子任务不再出现在节点列表里
    expect(collapsed.tasks.some(t => ['t1', 't2', 't3'].includes(t.id))).toBe(false);
    // 其它需求照常展开
    const r2 = collapsed.containers.find(c => c.requirementId === 'r2')!;
    expect(r2.collapsed).toBe(false);
    expect(r2.childIds.sort()).toEqual(['t4', 't5']);
  });

  it('空需求（没有可见任务）也有容器，且不崩溃', () => {
    const out = layoutDagWithContainers({
      tasks: [],
      requirements: [{ id: 'r-empty', taskIds: [] }],
      collapsedReqIds: new Set(),
      depEdges: [],
    });
    expect(out.containers).toHaveLength(1);
    expect(out.containers[0]!.width).toBeGreaterThanOrEqual(CONTAINER_MIN_W);
    expect(out.containers[0]!.childIds).toEqual([]);
  });

  it('需求容器不小于一张任务卡（空需求也不倒挂）', () => {
    expect(CONTAINER_MIN_W).toBeGreaterThanOrEqual(TASK_W);
    expect(CONTAINER_MIN_H).toBeGreaterThanOrEqual(TASK_H);
    const out = layoutDagWithContainers({
      tasks: [],
      requirements: [{ id: 'r-empty', taskIds: [] }],
      collapsedReqIds: new Set(),
      depEdges: [],
    });
    const box = out.containers[0]!;
    expect(box.width).toBeGreaterThanOrEqual(TASK_W);
    expect(box.height).toBeGreaterThanOrEqual(TASK_H);
    // 标题区本身也要装得下（否则标题被裁）
    expect(box.height).toBeGreaterThanOrEqual(CONTAINER_HEADER_H);
  });

  it('层 = 依赖深度：零入边的卡都在第一层，之后逐层递进且层距均匀', () => {
    // 这条守的是 ranker 的选择：dagre 默认 network-simplex 最小化边总长度，
    // 会把零入边的 root2 拽到 d 旁边（实测真实图上 7 卡错 2 张），深度语义就丢了。
    const out = layoutDagWithContainers({
      tasks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'root2' }],
      requirements: [{ id: 'r', taskIds: ['a', 'b', 'c', 'd', 'root2'] }],
      collapsedReqIds: new Set(),
      depEdges: [
        { source: 'a', target: 'b' },
        { source: 'b', target: 'c' },
        { source: 'c', target: 'd' },
        { source: 'root2', target: 'd' },
      ],
    });
    const at = (id: string) => {
      const box = out.tasks.find(t => t.id === id)!;
      return out.direction === 'TB' ? box.y : box.x;
    };
    // a 与 root2 都零入边 ⇒ 同处第一层
    expect(at('a')).toBe(at('root2'));
    // 链上严格逐层递进，且层距均匀（= 卡高/卡宽 + ranksep，同一常量）
    expect(at('b')).toBeGreaterThan(at('a'));
    expect(at('c')).toBeGreaterThan(at('b'));
    expect(at('d')).toBeGreaterThan(at('c'));
    expect(at('b') - at('a')).toBe(at('c') - at('b'));
    expect(at('c') - at('b')).toBe(at('d') - at('c'));
  });

  it('相同输入结果稳定（纯函数、可复跑）', () => {
    const run = () =>
      layoutDagWithContainers({
        tasks,
        requirements,
        collapsedReqIds: new Set(),
        depEdges: [{ source: 't1', target: 't2' }],
      });
    expect(run()).toEqual(run());
  });
});
