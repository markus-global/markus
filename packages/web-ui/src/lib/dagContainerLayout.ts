/**
 * 依赖图的平面布局（Owner 2026-12-22）：需求与任务是**同尺寸节点**（200×84），
 * 不再有容器 / 父子包含 / 折叠。
 *
 * 两类边：
 *   · 任务依赖边（blockedBy）—— 决定 rank（层 = 依赖深度）；
 *   · 成员边（虚线，需求 → 成员任务）—— **只连没有入依赖边的成员任务**
 *     （即每条链的入口），需求因此流入它的入口任务，而不会炸出 O(n) 条边。
 *
 * 为什么不再用容器（历史）：旧视图把成员关系画成空间包含（需求 = 容器），
 * 折叠、聚合边、两级排版都为它服务。Owner 2026-12-22 要求需求与任务同大小、
 * 用连线表达 —— 容器整体退役，成员关系回到**边**。
 *
 * 纯函数、无 React/DOM 依赖，`test/dagContainerLayout.test.ts` 钉住约束。
 */
import dagre from '@dagrejs/dagre';

export type LayoutDirection = 'TB' | 'LR';

/** 节点外框（与 TaskNode / RequirementNode 的 w-[200px] 对齐，dagre 按此尺寸估位）。 */
export const TASK_W = 200;
export const TASK_H = 84;

/** 节点之间间距 / rank 层间距 / 独立子图之间的间距。 */
const NODESEP = 48;
const RANKSEP = 72;
const COMPONENT_GAP = 64;

export interface LayoutTaskLike {
  id: string;
  requirementId?: string;
}

export interface LayoutRequirementLike {
  id: string;
  taskIds: readonly string[];
}

export interface DepEdge {
  /** 阻塞方（前置任务） */
  source: string;
  /** 被阻塞方（后继任务） */
  target: string;
}

export interface FlatLayoutInput {
  tasks: readonly LayoutTaskLike[];
  requirements: readonly LayoutRequirementLike[];
  depEdges: readonly DepEdge[];
}

export interface FlatNodeBox {
  /** 节点 id：任务 id，或 `req-<requirementId>`（需求节点）。 */
  id: string;
  /** 画布绝对坐标（已归一化到左上角 (0,0)）。 */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlatLayoutResult {
  direction: LayoutDirection;
  width: number;
  height: number;
  nodes: FlatNodeBox[];
  /** 成员边（需求 → 入口成员任务），source 带 `req-` 前缀。 */
  membershipEdges: DepEdge[];
}

interface Grouping {
  /** taskId → requirementId（仅可见需求内的归属） */
  groupOf: Map<string, string>;
}

/**
 * 归属判定：`task.requirementId` 优先（当该需求在可见集合里），
 * 否则回退到 `requirement.taskIds` 的包含关系 —— 与 `dagFocus.tasksOfRequirement`
 * 的并集语义一致；但每个任务只进**一个**需求。
 */
export function assignTaskGroups(
  tasks: readonly LayoutTaskLike[],
  requirements: readonly LayoutRequirementLike[],
): Grouping {
  const reqIds = new Set(requirements.map(r => r.id));
  const byTaskIds = new Map<string, string>();
  for (const req of requirements) {
    for (const tid of req.taskIds) {
      if (!byTaskIds.has(tid)) byTaskIds.set(tid, req.id);
    }
  }
  const groupOf = new Map<string, string>();
  for (const task of tasks) {
    const candidate =
      task.requirementId && reqIds.has(task.requirementId)
        ? task.requirementId
        : byTaskIds.get(task.id);
    if (!candidate || !reqIds.has(candidate)) continue;
    groupOf.set(task.id, candidate);
  }
  return { groupOf };
}

interface Size { w: number; h: number }
interface Pos { x: number; y: number }

/** 层轴方向翻转：配合「边反向喂入」把深度 0 放回第一层（见 dagrePositions）。 */
const flipRankDir = (d: LayoutDirection): 'BT' | 'RL' => (d === 'TB' ? 'BT' : 'RL');

/**
 * 用 dagre 排一组节点；返回**归一化到 (0,0)** 的左上角坐标。
 *
 * rank 轴 = 依赖深度层：零入边的节点在第一层，只依赖第一层的在第二层，依次类推。
 * 这个语义靠「边反向喂入 + rankdir 翻转」拿到，理由见函数里的 ranker 注释。
 */
function dagrePositions(
  ids: readonly string[],
  sizes: ReadonlyMap<string, Size>,
  edges: readonly DepEdge[],
  direction: LayoutDirection,
  nodesep: number,
  ranksep: number,
): Map<string, Pos> {
  const out = new Map<string, Pos>();
  if (ids.length === 0) return out;
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  /**
   * 「层」按什么算，是用户一眼能看出来的语义，所以这里钉死。dagre 2.0.4 实测：
   *   · network-simplex（默认）最小化**边总长度** —— 会把卡从第 1、2 行拽到第 3 行；
   *   · longest-path 算的是「**到汇点**」的距离，零入边的根反被顶到最后一层；
   *   · 自定义 ranker 函数、以及 `ranker:'none'` + 预设 rank，都会在 translateGraph
   *     抛 `edge.points` undefined —— 所以不自己算 rank，改用等价变换。
   *
   * 变换：**边反向喂入**。反向图里的汇点 = 原图的根，longest-path 的 rank 就成了
   * 「从根出发的深度」；再把 rankdir 翻转，深度 0 回到第一层（TB→BT 层自上而下，
   * LR→RL 层自左而右）。
   */
  g.setGraph({ rankdir: flipRankDir(direction), nodesep, ranksep, ranker: 'longest-path' });
  for (const id of ids) {
    const s = sizes.get(id)!;
    g.setNode(id, { width: s.w, height: s.h });
  }
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.source === e.target) continue;
    if (!g.hasNode(e.source) || !g.hasNode(e.target)) continue;
    const key = `${e.source}->${e.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 反向喂入：见上面 ranker 注释（阻塞方 = 前置，是反向图里的汇点 = 深度 0）。
    g.setEdge(e.target, e.source);
  }
  dagre.layout(g);
  let minX = Infinity;
  let minY = Infinity;
  const raw = new Map<string, Pos>();
  for (const id of ids) {
    const node = g.node(id);
    const s = sizes.get(id)!;
    const left = (node?.x ?? 0) - s.w / 2;
    const top = (node?.y ?? 0) - s.h / 2;
    raw.set(id, { x: left, y: top });
    minX = Math.min(minX, left);
    minY = Math.min(minY, top);
  }
  for (const [id, p] of raw) out.set(id, { x: p.x - minX, y: p.y - minY });
  return out;
}

/** 无向弱连通分量（按输入顺序稳定）。 */
function weakComponents(ids: readonly string[], edges: readonly DepEdge[]): string[][] {
  const adj = new Map<string, Set<string>>();
  for (const id of ids) adj.set(id, new Set());
  for (const e of edges) {
    if (!adj.has(e.source) || !adj.has(e.target)) continue;
    adj.get(e.source)!.add(e.target);
    adj.get(e.target)!.add(e.source);
  }
  const visited = new Set<string>();
  const comps: string[][] = [];
  for (const id of ids) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      comp.push(cur);
      for (const nb of adj.get(cur)!) if (!visited.has(nb)) stack.push(nb);
    }
    comps.push(comp);
  }
  return comps;
}

function runLayout(input: FlatLayoutInput, direction: LayoutDirection): FlatLayoutResult {
  const { tasks, requirements, depEdges } = input;
  const { groupOf } = assignTaskGroups(tasks, requirements);

  // -------- 节点集：每个可见需求 + 每个任务，全部同尺寸 --------
  const ids: string[] = [];
  const sizes = new Map<string, Size>();
  for (const r of requirements) {
    const id = `req-${r.id}`;
    ids.push(id);
    sizes.set(id, { w: TASK_W, h: TASK_H });
  }
  for (const t of tasks) {
    ids.push(t.id);
    sizes.set(t.id, { w: TASK_W, h: TASK_H });
  }

  // -------- 成员边：需求 → **没有入依赖边**的成员任务（链的入口） --------
  const hasIncoming = new Set(depEdges.map(e => e.target));
  const membershipEdges: DepEdge[] = [];
  for (const t of tasks) {
    const g = groupOf.get(t.id);
    if (!g || hasIncoming.has(t.id)) continue;
    membershipEdges.push({ source: `req-${g}`, target: t.id });
  }

  // -------- 排版：rank 边 = 依赖边 + 成员边（需求因此排在它的入口任务之前） --------
  const rankEdges: DepEdge[] = [...depEdges, ...membershipEdges];
  const comps = weakComponents(ids, rankEdges);
  const placed = new Map<string, Pos>();
  const laidComps: { ids: string[]; pos: Map<string, Pos>; w: number; h: number }[] = [];
  for (const comp of comps) {
    const compSet = new Set(comp);
    const edges = rankEdges.filter(e => compSet.has(e.source) && compSet.has(e.target));
    const pos = dagrePositions(comp, sizes, edges, direction, NODESEP, RANKSEP);
    let w = 0;
    let h = 0;
    for (const id of comp) {
      const p = pos.get(id)!;
      const s = sizes.get(id)!;
      w = Math.max(w, p.x + s.w);
      h = Math.max(h, p.y + s.h);
    }
    laidComps.push({ ids: comp, pos, w, h });
  }
  // 弱连通分量按近似方形的面积做货架式拼装（避免所有独立需求排成一条长龙）。
  laidComps.sort((a, b) => b.h - a.h);
  const totalArea = laidComps.reduce((s, c) => s + (c.w + COMPONENT_GAP) * (c.h + COMPONENT_GAP), 0);
  const targetSide = Math.sqrt(totalArea) * 1.1;
  let curX = 0;
  let curY = 0;
  let rowH = 0;
  for (const comp of laidComps) {
    if (curX > 0 && curX + comp.w > targetSide) {
      curX = 0;
      curY += rowH + COMPONENT_GAP;
      rowH = 0;
    }
    for (const id of comp.ids) {
      const p = comp.pos.get(id)!;
      placed.set(id, { x: curX + p.x, y: curY + p.y });
    }
    curX += comp.w + COMPONENT_GAP;
    rowH = Math.max(rowH, comp.h);
  }

  // -------- 组装结果 --------
  const nodes: FlatNodeBox[] = [];
  let totalW = 0;
  let totalH = 0;
  for (const id of ids) {
    const p = placed.get(id)!;
    nodes.push({ id, x: p.x, y: p.y, width: TASK_W, height: TASK_H });
    totalW = Math.max(totalW, p.x + TASK_W);
    totalH = Math.max(totalH, p.y + TASK_H);
  }
  return { direction, width: totalW, height: totalH, nodes, membershipEdges };
}

/**
 * 平面布局入口。先按 TB 排；若整图过宽（> 3:1）且确有依赖边，再换 LR 重排。
 */
export function layoutDagFlat(input: FlatLayoutInput): FlatLayoutResult {
  const tb = runLayout(input, 'TB');
  const shouldTryLr =
    input.depEdges.length > 0 && input.tasks.length > 4 && tb.width > tb.height * 3;
  if (!shouldTryLr) return tb;
  const lr = runLayout(input, 'LR');
  return lr.width >= tb.width ? tb : lr;
}