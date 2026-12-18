/**
 * 依赖图的两级容器布局（需求 = 容器，任务 = 容器内的节点）。
 *
 * 为什么要有这个模块：
 *   旧视图把「需求 → 任务」的成员关系画成一束虚线、且和任务之间的依赖边一起喂给
 *   同一个 dagre —— 归属被当成了关系，需求节点还参与 rank 计算把任务链拉散。
 *   这里把归属改回**空间包含**：每个需求是一个容器，容器内只按任务依赖排版，
 *   容器之间按聚合后的跨需求依赖排版。成员连线因此不再存在。
 *
 * 纯函数、无 React/DOM 依赖，`test/dagContainerLayout.test.ts` 钉住约束。
 */
import dagre from '@dagrejs/dagre';

export type LayoutDirection = 'TB' | 'LR';

/** 任务节点外框（与 TaskNode 的 w-[200px] 对齐，dagre 按此尺寸估位）。 */
export const TASK_W = 200;
export const TASK_H = 84;
/**
 * 需求容器标题区高度，与 RequirementNode 的 DOM 一一对应（改一边必须改另一边）：
 * pt-2 8 + 状态行 h-5 20 + mt-1 4 + 标题两行 34 + 创建者行(mt-0.5 2 + h-15px) 17 + pb-2 8 + 分隔线 1 = 92。
 */
export const CONTAINER_HEADER_H = 92;
/** 折叠容器底部的「N 个任务」摘要行高度（px-3 pt-1 + 10px 文本）。 */
export const CONTAINER_TASK_COUNT_H = 19;
/** 容器左右内边距（子任务不能贴着边框）。 */
export const CONTAINER_PAD = 28;
/** 标题栏分隔线与第一排任务之间的留白。 */
export const CONTAINER_TOP_GAP = 28;
/** 最后一排任务与容器底边的留白（任务实测高度可比 TASK_H 高 ~22px，需留余量）。 */
export const CONTAINER_BOTTOM_PAD = 64;
/**
 * 任务卡真实渲染高度 = TASK_H(84) + 最多 ~22px（执行人 / 依赖数两行）。
 * 实测 16 张卡：89 / 92 / 106 —— 106 是最高档，与 CONTAINER_BOTTOM_PAD 的余量同源。
 */
export const TASK_H_MAX = 106;
/** 需求容器的尺寸下限：不小于它自己的子节点（一张任务卡）。 */
export const CONTAINER_MIN_W = 220;
/**
 * 空需求 / 折叠需求没有内容把容器撑开，不给下限就会出现「需求框比任务框还小」的倒挂。
 * 取下限时用实测最高档而不是 TASK_H，否则 84 < 真实卡高 89 仍然倒挂。
 */
export const CONTAINER_MIN_H = TASK_H_MAX;

/** 容器内任务间距 / 容器之间间距。 */
const INNER_NODESEP = 36;
const INNER_RANKSEP = 48;
const OUTER_NODESEP = 72;
const OUTER_RANKSEP = 92;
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

export interface ContainerLayoutInput {
  tasks: readonly LayoutTaskLike[];
  requirements: readonly LayoutRequirementLike[];
  collapsedReqIds: ReadonlySet<string>;
  depEdges: readonly DepEdge[];
}

export interface ContainerBox {
  requirementId: string;
  /** 绝对坐标（相对画布） */
  x: number;
  y: number;
  width: number;
  height: number;
  collapsed: boolean;
  /** 容器内可见的子任务 id（折叠时为空） */
  childIds: string[];
}

export interface TaskBox {
  id: string;
  /** 归属的需求容器 id；`null` = 未归属/独立任务（无父节点） */
  parentRequirementId: string | null;
  /** 有父节点时相对容器左上角；否则为画布绝对坐标 */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point { x: number; y: number }

export interface ContainerLayoutResult {
  direction: LayoutDirection;
  width: number;
  height: number;
  containers: ContainerBox[];
  tasks: TaskBox[];
}

interface Grouping {
  /** taskId → requirementId（仅可见需求内的归属） */
  groupOf: Map<string, string>;
  /** requirementId → 成员 task id（按输入 tasks 顺序） */
  members: Map<string, string[]>;
}

/**
 * 归属判定：`task.requirementId` 优先（当该需求在可见集合里），
 * 否则回退到 `requirement.taskIds` 的包含关系 —— 与 `dagFocus.tasksOfRequirement`
 * 的并集语义一致；但每个任务只进**一个**容器（容器是空间划分，不能重复）。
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
  const members = new Map<string, string[]>();
  for (const req of requirements) members.set(req.id, []);
  for (const task of tasks) {
    const candidate =
      task.requirementId && reqIds.has(task.requirementId)
        ? task.requirementId
        : byTaskIds.get(task.id);
    if (!candidate || !reqIds.has(candidate)) continue;
    groupOf.set(task.id, candidate);
    members.get(candidate)!.push(task.id);
  }
  return { groupOf, members };
}

interface Size { w: number; h: number }
interface Pos { x: number; y: number }

/** 层轴方向翻转：配合「边反向喂入」把深度 0 放回第一层（见 dagrePositions）。 */
const flipRankDir = (d: LayoutDirection): 'BT' | 'RL' => (d === 'TB' ? 'BT' : 'RL');

/**
 * 用 dagre 排一组节点；返回**归一化到 (0,0)** 的左上角坐标。
 *
 * rank 轴 = 依赖深度层：零入边的卡在第一层，只依赖第一层的在第二层，依次类推。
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
   *   · network-simplex（默认）最小化**边总长度** —— 7 卡 9 边的容器里把 2 张卡
   *     从第 1、2 行拽到第 3 行去贴后继，「无依赖在第一层」当场失效；
   *   · longest-path 算的是「**到汇点**」的距离（rank(汇)=0、前驱依次 −1，
   *     见 lib/rank/util.js#longestPath），于是**零入边的根反被顶到最后一层**；
   *   · 自定义 ranker 函数、以及 `ranker:'none'` + 预设 rank，都会在 translateGraph
   *     抛 `edge.points` undefined —— 所以不自己算 rank，改用等价变换。
   *
   * 变换：**边反向喂入**。反向图里的汇点 = 原图的根，longest-path 的 rank 就成了
   * 「从根出发的深度」；再把 rankdir 翻转，深度 0 回到第一层（TB→BT 层自上而下，
   * LR→RL 层自左而右）。实测 a→b→c→d + root2→d：rev·BT 得 a/root2 同在第 0 层、
   * b/c/d 依次 1/2/3；x 轴与 rev·TB 逐点相同（BT 只翻 y）。
   * 代价是跨层边变长，由 ranksep 吸收。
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

function runLayout(input: ContainerLayoutInput, direction: LayoutDirection): ContainerLayoutResult {
  const { tasks, requirements, collapsedReqIds, depEdges } = input;
  const { groupOf, members } = assignTaskGroups(tasks, requirements);

  // -------- 第一级：每个需求容器内部，仅按任务依赖排版 --------
  interface ContainerDraft {
    requirementId: string;
    width: number;
    height: number;
    collapsed: boolean;
    childIds: string[];
    /** 子任务相对容器左上角的位置 */
    childPos: Map<string, Pos>;
  }
  const drafts = new Map<string, ContainerDraft>();
  const taskSizes = new Map<string, Size>();
  for (const t of tasks) taskSizes.set(t.id, { w: TASK_W, h: TASK_H });

  for (const req of requirements) {
    const collapsed = collapsedReqIds.has(req.id);
    const ids = members.get(req.id) ?? [];
    if (collapsed || ids.length === 0) {
      drafts.set(req.id, {
        requirementId: req.id,
        width: CONTAINER_MIN_W,
        // 空需求 / 折叠需求没有内容撑开容器：高度 = 标题区（+ 折叠摘要行），
        // 并且不低于一张任务卡——容器不该比自己的子节点还小。
        height: Math.max(
          CONTAINER_MIN_H,
          CONTAINER_HEADER_H + (collapsed ? CONTAINER_TASK_COUNT_H : 0),
        ),
        collapsed,
        childIds: collapsed ? [] : ids,
        childPos: new Map(),
      });
      continue;
    }
    const memberSet = new Set(ids);
    const innerEdges = depEdges.filter(e => memberSet.has(e.source) && memberSet.has(e.target));
    const sizes = new Map<string, Size>();
    for (const id of ids) sizes.set(id, taskSizes.get(id)!);
    const pos = dagrePositions(ids, sizes, innerEdges, direction, INNER_NODESEP, INNER_RANKSEP);
    let contentW = 0;
    let contentH = 0;
    for (const id of ids) {
      const p = pos.get(id)!;
      contentW = Math.max(contentW, p.x + TASK_W);
      contentH = Math.max(contentH, p.y + TASK_H);
    }
    const contentTop = CONTAINER_HEADER_H + CONTAINER_TOP_GAP;
    const width = Math.max(CONTAINER_MIN_W, Math.ceil(contentW) + CONTAINER_PAD * 2);
    const height = contentTop + Math.ceil(contentH) + CONTAINER_BOTTOM_PAD;
    const childPos = new Map<string, Pos>();
    for (const id of ids) {
      const p = pos.get(id)!;
      childPos.set(id, { x: CONTAINER_PAD + p.x, y: contentTop + p.y });
    }
    drafts.set(req.id, {
      requirementId: req.id,
      width,
      height,
      collapsed: false,
      childIds: ids,
      childPos,
    });
  }

  // -------- 第二级：容器 + 未归属任务 作为布局单元 --------
  const unitOf = (taskId: string): string | null => {
    const g = groupOf.get(taskId);
    if (g) return `req-${g}`;
    return taskSizes.has(taskId) ? taskId : null;
  };
  const unitIds: string[] = [];
  const unitSizes = new Map<string, Size>();
  for (const req of requirements) {
    const d = drafts.get(req.id)!;
    const uid = `req-${req.id}`;
    unitIds.push(uid);
    unitSizes.set(uid, { w: d.width, h: d.height });
  }
  const orphanTasks = tasks.filter(t => !groupOf.has(t.id));
  for (const t of orphanTasks) {
    unitIds.push(t.id);
    unitSizes.set(t.id, { w: TASK_W, h: TASK_H });
  }

  const unitEdgeSet = new Set<string>();
  const unitEdges: DepEdge[] = [];
  for (const e of depEdges) {
    const ua = unitOf(e.source);
    const ub = unitOf(e.target);
    if (!ua || !ub || ua === ub) continue;
    const key = `${ua}->${ub}`;
    if (unitEdgeSet.has(key)) continue;
    unitEdgeSet.add(key);
    unitEdges.push({ source: ua, target: ub });
  }

  // 弱连通分量分别排版，再按近似方形的面积做货架式拼装
  // （与旧 view 的多个独立子图处理一致：避免所有独立需求排成一条长龙）。
  const comps = weakComponents(unitIds, unitEdges);
  const placed = new Map<string, Pos>();
  const laidComps: { ids: string[]; pos: Map<string, Pos>; w: number; h: number }[] = [];
  for (const comp of comps) {
    const compSet = new Set(comp);
    const edges = unitEdges.filter(e => compSet.has(e.source) && compSet.has(e.target));
    const pos = dagrePositions(comp, unitSizes, edges, direction, OUTER_NODESEP, OUTER_RANKSEP);
    let w = 0;
    let h = 0;
    for (const id of comp) {
      const p = pos.get(id)!;
      const s = unitSizes.get(id)!;
      w = Math.max(w, p.x + s.w);
      h = Math.max(h, p.y + s.h);
    }
    laidComps.push({ ids: comp, pos, w, h });
  }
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
  const containers: ContainerBox[] = [];
  const taskBoxes: TaskBox[] = [];
  let totalW = 0;
  let totalH = 0;
  for (const req of requirements) {
    const d = drafts.get(req.id)!;
    const p = placed.get(`req-${req.id}`)!;
    containers.push({
      requirementId: req.id,
      x: p.x,
      y: p.y,
      width: d.width,
      height: d.height,
      collapsed: d.collapsed,
      childIds: d.childIds,
    });
    totalW = Math.max(totalW, p.x + d.width);
    totalH = Math.max(totalH, p.y + d.height);
    for (const id of d.childIds) {
      const cp = d.childPos.get(id)!;
      taskBoxes.push({ id, parentRequirementId: req.id, x: cp.x, y: cp.y, width: TASK_W, height: TASK_H });
    }
  }
  for (const t of orphanTasks) {
    const p = placed.get(t.id)!;
    taskBoxes.push({ id: t.id, parentRequirementId: null, x: p.x, y: p.y, width: TASK_W, height: TASK_H });
    totalW = Math.max(totalW, p.x + TASK_W);
    totalH = Math.max(totalH, p.y + TASK_H);
  }
  return { direction, width: totalW, height: totalH, containers, tasks: taskBoxes };
}

/**
 * 两级布局入口。先按 TB 排；若整图过宽（> 3:1）且确有依赖边，再换 LR 重排。
 * 放在一个函数里是因为方向决定容器内/外的**两级**排版，必须同一方向。
 */
export function layoutDagWithContainers(input: ContainerLayoutInput): ContainerLayoutResult {
  const tb = runLayout(input, 'TB');
  const shouldTryLr =
    input.depEdges.length > 0 && input.tasks.length > 4 && tb.width > tb.height * 3;
  if (!shouldTryLr) return tb;
  const lr = runLayout(input, 'LR');
  return lr.width >= tb.width ? tb : lr;
}
