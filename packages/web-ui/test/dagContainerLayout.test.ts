/**
 * 平面布局约束（Owner 2026-12-22：需求与任务 = 同尺寸节点，成员关系 = 虚线边）。
 * 这些断言守的是用户能一眼看出来的东西：没有容器、节点不互相压、
 * 需求排在它的入口任务之前、层 = 依赖深度。
 */
import { describe, expect, it } from 'vitest';
import {
  layoutDagFlat,
  assignTaskGroups,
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
  it('task.requirementId 优先，其次回退 requirement.taskIds；每个任务只进一个分组', () => {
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

describe('layoutDagFlat', () => {
  const base = layoutDagFlat({
    tasks,
    requirements,
    depEdges: [
      { source: 't1', target: 't2' }, // 需求内依赖
      { source: 't3', target: 't4' }, // 跨需求依赖：r1 → r2
    ],
  });

  const boxOf = (id: string) => {
    const box = base.nodes.find(n => n.id === id);
    if (!box) throw new Error(`missing node ${id}`);
    return box;
  };

  it('每个可见需求 + 每个任务各生成一个节点，全部同尺寸（没有容器）', () => {
    expect(base.nodes).toHaveLength(tasks.length + requirements.length);
    for (const box of base.nodes) {
      expect(box.width).toBe(TASK_W);
      expect(box.height).toBe(TASK_H);
    }
    expect(boxOf('req-r1').id).toBe('req-r1');
    expect(boxOf('t1').id).toBe('t1');
  });

  it('成员边只连链的入口任务：t1→req-r1 边存在；有入依赖边的 t4 不连', () => {
    const targets = new Set(base.membershipEdges.map(e => e.target));
    expect(targets.has('t1')).toBe(true); // r1 的入口（零入依赖边）
    expect(targets.has('t4')).toBe(false); // t4 有入依赖边 t3 ⇒ 不是入口
    expect(base.membershipEdges.some(e => e.target === 't4')).toBe(false);
    expect(base.membershipEdges.every(e => e.source.startsWith('req-'))).toBe(true);
  });

  it('需求排在它的入口任务之前（TB：y 更小；LR：x 更小）', () => {
    const req = boxOf('req-r1');
    const entry = boxOf('t1');
    if (base.direction === 'TB') {
      expect(req.y).toBeLessThan(entry.y);
    } else {
      expect(req.x).toBeLessThan(entry.x);
    }
  });

  it('节点互不重叠', () => {
    const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
      a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
    for (let i = 0; i < base.nodes.length; i++) {
      for (let j = i + 1; j < base.nodes.length; j++) {
        expect(overlap(base.nodes[i]!, base.nodes[j]!)).toBe(false);
      }
    }
  });

  it('未归属需求的任务没有成员边', () => {
    expect(base.membershipEdges.some(e => e.target === 't6')).toBe(false);
  });

  it('空需求也有节点，且不崩溃', () => {
    const out = layoutDagFlat({
      tasks: [],
      requirements: [{ id: 'r-empty', taskIds: [] }],
      depEdges: [],
    });
    expect(out.nodes).toHaveLength(1);
    expect(out.nodes[0]!.id).toBe('req-r-empty');
  });

  it('层 = 依赖深度：零入边的卡都在第一层，之后逐层递进且层距均匀', () => {
    const out = layoutDagFlat({
      tasks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'root2' }],
      requirements: [{ id: 'r', taskIds: ['a', 'b', 'c', 'd', 'root2'] }],
      depEdges: [
        { source: 'a', target: 'b' },
        { source: 'b', target: 'c' },
        { source: 'c', target: 'd' },
        { source: 'root2', target: 'd' },
      ],
    });
    const at = (id: string) => {
      const box = out.nodes.find(n => n.id === id)!;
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
      layoutDagFlat({
        tasks,
        requirements,
        depEdges: [{ source: 't1', target: 't2' }],
      });
    expect(run()).toEqual(run());
  });
});