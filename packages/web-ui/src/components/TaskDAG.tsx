import { useMemo, useCallback, useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  type Node,
  type Edge,
  type NodeTypes,
  type Connection,
  type EdgeMouseHandler,
  type ReactFlowInstance,
  Handle,
  Position,
  useNodesState,
  useEdgesState,
  useUpdateNodeInternals as useUpdateNodeInternalsHook,
  MarkerType,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { TaskInfo, AgentInfo, RequirementInfo, HumanUserInfo } from '../api.ts';
import { api } from '../api.ts';
import { resolveActorName } from '../lib/actorName.ts';
import { blockedReasonOf } from '../lib/blockedReason.ts';
import { BLOCKED_TONE, taskStatusLabel } from '../lib/stateVocabulary.ts';
import { TERMINAL_REQUIREMENT_STATUSES, TERMINAL_STATUSES } from '../lib/taskStatus.ts';
import { resolveDagNodeClick, visibleIdsInFocus, defaultGroupsFor, countArchivedTasks, collectAnchoredTaskIds, isArchivedTask, isRequirementNode, REQ_NODE_PREFIX } from '../lib/dagFocus.ts';
import { layoutDagFlat, assignTaskGroups } from '../lib/dagContainerLayout.ts';

const STATUS_COLORS: Record<string, { bg: string; border: string; text: string }> = {
  pending:     { bg: 'bg-blue-500/10',    border: 'border-blue-500/30',   text: 'text-blue-500' },
  in_progress: { bg: 'bg-amber-500/10',   border: 'border-amber-500/30',  text: 'text-amber-600' },
  blocked:     { bg: 'bg-red-500/8',      border: 'border-red-500/25',    text: 'text-red-500' },
  review:      { bg: 'bg-brand-500/10',   border: 'border-brand-500/30',  text: 'text-brand-500' },
  completed:   { bg: 'bg-green-500/10',   border: 'border-green-500/30',  text: 'text-green-600' },
  failed:      { bg: 'bg-red-500/10',     border: 'border-red-500/30',    text: 'text-red-500' },
  rejected:    { bg: 'bg-red-500/8',      border: 'border-red-500/25',    text: 'text-red-500' },
  cancelled:   { bg: 'bg-gray-500/8',     border: 'border-gray-500/20',   text: 'text-fg-tertiary' },
  archived:    { bg: 'bg-gray-500/5',     border: 'border-gray-500/15',   text: 'text-fg-tertiary' },
};

const PRIORITY_INDICATOR: Record<string, string> = {
  critical: 'bg-red-500',
  high: 'bg-amber-500',
  medium: 'bg-amber-500',
  low: 'bg-blue-500',
};

function TaskNode({ data }: { data: { task: TaskInfo; agentName?: string; selected?: boolean; direction?: 'TB' | 'LR' } }) {
  const { t } = useTranslation(['work', 'common']);
  const { task, agentName, selected, direction = 'TB' } = data;
  // blocked 的缘由（deps/hold/workflow）只读唯一判别位 —— 与列表 / 看板 / 详情同一写者，
  // 不再把 blocked 一律渲染成「已阻塞」（取决于原因：等待依赖 = 中性，被暂停 = 卡住色）。
  const blockedReason = task.status === 'blocked' ? blockedReasonOf(task) : null;
  const blockedTone = blockedReason ? BLOCKED_TONE[blockedReason] : null;
  const colors = STATUS_COLORS[task.status] ?? STATUS_COLORS['pending']!;
  const isSched = task.taskType === 'scheduled' && !!task.scheduleConfig;
  const schedLabel = isSched
    ? (task.scheduleConfig!.every
      ? t('work:task.everyInterval', { interval: task.scheduleConfig!.every })
      : task.scheduleConfig!.cron ? t('work:task.cronLabel') : '')
    : '';
  const targetPos = direction === 'LR' ? Position.Left : Position.Top;
  const sourcePos = direction === 'LR' ? Position.Right : Position.Bottom;

  return (
    <div className={`relative rounded-lg border px-3 py-2 w-[200px] shadow-md backdrop-blur-sm ${isSched ? `${colors.bg} border-blue-500/40 ring-1 ring-blue-500/20` : blockedTone ? blockedTone.card : `${colors.bg} ${colors.border}`} ${selected ? 'ring-2 ring-brand-500 shadow-brand-500/25 shadow-lg' : ''}`}>
      <Handle type="target" position={targetPos} className="!bg-border-default !w-2 !h-2" />
      <div className="flex items-center gap-1.5 mb-1">
        <span className={`w-2 h-2 rounded-full shrink-0 ${PRIORITY_INDICATOR[task.priority] ?? 'bg-gray-500'}`} />
        {blockedReason && blockedTone ? (
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${blockedTone.chip}`}>
            {taskStatusLabel('blocked', t, blockedReason)}
          </span>
        ) : (
          <span className={`text-[10px] font-medium uppercase tracking-wider ${colors.text}`}>
            {t(`work:status.task.${task.status}`, { defaultValue: task.status.replace('_', ' ') })}
          </span>
        )}
        {isSched && (
          <span className="text-[9px] px-1 py-0.5 rounded bg-blue-500/15 text-blue-600 ml-auto whitespace-nowrap inline-flex items-center gap-0.5"><svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.3"/></svg>{schedLabel}</span>
        )}
      </div>
      <div className="text-xs font-medium text-fg-primary leading-snug line-clamp-2 mb-1">
        {task.title}
      </div>
      {agentName && (
        <div className="text-[10px] text-fg-tertiary truncate">
          {agentName}
        </div>
      )}
      {task.blockedBy && task.blockedBy.length > 0 && (
        <div className="text-[10px] text-fg-tertiary mt-0.5">
          {t('work:dag.depCount', { count: task.blockedBy.length })}
        </div>
      )}
      <Handle type="source" position={sourcePos} className="!bg-border-default !w-2 !h-2" />
    </div>
  );
}

const REQ_STATUS_COLORS: Record<string, { border: string; text: string }> = {
  pending:     { border: 'border-amber-500/30',  text: 'text-amber-600' },
  in_progress: { border: 'border-brand-500/30',  text: 'text-brand-500' },
  completed:   { border: 'border-green-500/30',  text: 'text-green-600' },
  rejected:    { border: 'border-red-500/30',    text: 'text-red-500' },
  cancelled:   { border: 'border-gray-500/20',   text: 'text-fg-tertiary' },
};

const REQ_GROUP_MAP: Record<string, string> = {
  pending: 'todo',
  in_progress: 'in_progress',
  completed: 'done',
  rejected: 'done', cancelled: 'done', archived: 'done',
};

interface RequirementNodeData {
  req: RequirementInfo;
  selected?: boolean;
  focused?: boolean;
  direction?: 'TB' | 'LR';
  doneCount?: number;
  totalCount?: number;
  /** 创建者展示名（与任务卡的 agentName 同构；解析不到时由调用方兜底成原始 id）。 */
  creatorName?: string;
}

/**
 * 需求 = 与任务同尺寸的普通节点（Owner 2026-12-22）。
 *
 * 不再有容器 / 父子包含 / 折叠：成员关系由虚线边表达（需求 → 入口成员任务，
 * 见 lib/dagContainerLayout.ts#layoutDagFlat）。卡片与 TaskNode 同构：状态行 +
 * 标题 + 创建者行，外加 REQ 徽标与完成进度。
 *
 * target/source handle 不可连（成员边与依赖边都不从需求拖出），但必须存在 ——
 * ReactFlow 解析不到端点 handle 时会静默丢弃整条边。
 */
function RequirementNode({ data }: { data: RequirementNodeData }) {
  const { t } = useTranslation(['work', 'common']);
  const { req, selected, focused, direction = 'TB', doneCount = 0, totalCount = 0, creatorName } = data;
  const colors = REQ_STATUS_COLORS[req.status] ?? REQ_STATUS_COLORS['pending']!;
  // 需求被 blocked 时同样按缘由显示（deps / hold / workflow），与任务节点同一词表。
  const blockedReason = req.status === 'blocked' ? blockedReasonOf(req) : null;
  const blockedTone = blockedReason ? BLOCKED_TONE[blockedReason] : null;
  const targetPos = direction === 'LR' ? Position.Left : Position.Top;
  const sourcePos = direction === 'LR' ? Position.Right : Position.Bottom;
  const statusLabel = blockedReason
    ? taskStatusLabel('blocked', t, blockedReason)
    : t(`work:status.requirement.${req.status}`, { defaultValue: req.status.replace('_', ' ') });
  return (
    <div className={`relative rounded-lg border px-3 py-2 w-[200px] shadow-md backdrop-blur-sm ${blockedTone ? blockedTone.card : `bg-amber-500/5 ${colors.border}`} ${selected || focused ? 'ring-2 ring-brand-500 shadow-brand-500/25 shadow-lg' : ''}`}>
      <Handle type="target" position={targetPos} isConnectable={false} className="!bg-border-default !w-2 !h-2" />
      <div className="flex items-center gap-1.5 mb-1">
        <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] font-semibold text-amber-600">{t('work:dag.reqLabel')}</span>
        {blockedReason && blockedTone ? (
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${blockedTone.chip}`}>
            {statusLabel}
          </span>
        ) : (
          <span className={`text-[10px] font-medium uppercase tracking-wider ${colors.text}`}>
            {statusLabel}
          </span>
        )}
        {totalCount > 0 && (
          <span className="ml-auto shrink-0 text-[10px] tabular-nums text-fg-tertiary">{doneCount}/{totalCount}</span>
        )}
      </div>
      <div className="text-xs font-medium text-fg-primary leading-snug line-clamp-2 mb-1" title={req.title}>
        {req.title}
      </div>
      {creatorName && (
        <div className="text-[10px] text-fg-tertiary truncate" title={creatorName}>
          {creatorName}
        </div>
      )}
      <Handle type="source" position={sourcePos} isConnectable={false} className="!bg-border-default !w-2 !h-2" />
    </div>
  );
}

const nodeTypes: NodeTypes = {
  task: TaskNode as unknown as NodeTypes[string],
  requirement: RequirementNode as unknown as NodeTypes[string],
};

function PreviewNodeUpdater({ nodeIds, rfRef }: { nodeIds: string[]; rfRef: React.RefObject<ReactFlowInstance | null> }) {
  const updateNodeInternals = useUpdateNodeInternalsHook();
  useEffect(() => {
    if (nodeIds.length === 0) return;
    const t = setTimeout(() => {
      updateNodeInternals(nodeIds);
      requestAnimationFrame(() => {
        rfRef.current?.fitView({ padding: 0.2 });
      });
    }, 300);
    return () => clearTimeout(t);
  }, [nodeIds.length]);
  return null;
}

const isLightSnapshot = () =>
  document.documentElement.classList.contains('light') ||
  (!document.documentElement.classList.contains('dark') &&
   !document.documentElement.classList.contains('cyberpunk') &&
   !document.documentElement.classList.contains('mono') &&
   window.matchMedia('(prefers-color-scheme: light)').matches);
const subscribeLightMode = (cb: () => void) => {
  const obs = new MutationObserver(cb);
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  mq.addEventListener('change', cb);
  return () => { obs.disconnect(); mq.removeEventListener('change', cb); };
};
function useIsLight() { return useSyncExternalStore(subscribeLightMode, isLightSnapshot, () => false); }

function wouldCreateCycle(taskMap: Map<string, TaskInfo>, sourceId: string, targetId: string): boolean {
  const visited = new Set<string>();
  const stack = [sourceId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === targetId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    const t = taskMap.get(id);
    if (t?.blockedBy) {
      for (const dep of t.blockedBy) stack.push(dep);
    }
  }
  return false;
}

interface TaskDAGProps {
  tasks: TaskInfo[];
  requirements?: RequirementInfo[];
  agents: AgentInfo[];
  /** 人类用户表：需求 createdBy 可能是 human 也可能是 agent，缺了它创建者只能显示原始 id。 */
  users?: HumanUserInfo[];
  showArchived?: boolean;
  onShowArchivedChange?: (show: boolean) => void;
  onTaskClick?: (task: TaskInfo) => void;
  onReqClick?: (req: RequirementInfo) => void;
  /** 手机端：三级钻取（概览→聚焦→详情），卡片点击不退出聚焦。 */
  mobile?: boolean;
  onCollapseDAG?: () => void;
  /**
   * 「查看所有」按钮的**另一半**：`onCollapseDAG` 只清图上的聚焦态，聚焦根往往
   * 同时是一个被选中的需求/任务（详情面板开着、节点带选中环）。Owner 2026-12-23：
   * 点「查看所有」要**同时去掉选中状态**，让不相关的需求和任务照常显示——只清
   * 聚焦不清选中，弹窗还挂着，用户看到的就是「点了等于没点」。
   */
  onShowAll?: () => void;
  onDependencyChange?: () => void;
  selectedTaskId?: string | null;
  selectedReqId?: string | null;
  defaultExpandedNodeId?: string | null;
  previewMode?: boolean;
}

const DAG_FILTER_GROUPS = [
  { id: 'todo',        statuses: new Set(['pending']),                                           color: { bg: 'bg-blue-500/10', border: 'border-blue-500/30', text: 'text-blue-500' } },
  { id: 'in_progress', statuses: new Set(['in_progress', 'blocked']),                           color: { bg: 'bg-amber-500/10', border: 'border-amber-500/30', text: 'text-amber-600' } },
  { id: 'review',      statuses: new Set(['review']),                                           color: { bg: 'bg-brand-500/10', border: 'border-brand-500/30', text: 'text-brand-500' } },
  { id: 'done',        statuses: new Set<string>(TERMINAL_STATUSES),     color: { bg: 'bg-green-500/10', border: 'border-green-500/30', text: 'text-green-600' } },
] as const;

const ALL_DAG_GROUP_IDS = DAG_FILTER_GROUPS.map(g => g.id);


export function TaskDAG({ tasks, requirements = [], agents, users = [], showArchived: showArchivedProp, onShowArchivedChange, onTaskClick, onReqClick, mobile = false, onCollapseDAG, onShowAll, onDependencyChange, selectedTaskId, selectedReqId, defaultExpandedNodeId, previewMode }: TaskDAGProps) {
  const { t } = useTranslation(['work', 'common']);
  const isLight = useIsLight();
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Edge | null>(null);
  // 筛选项按**层**作用域：概览与聚焦回答的是不同问题，所以默认勾选不同，
  // 且各自记住自己的勾选（进/出聚焦 = 切到另一层的视图，不是重置）。
  // 规则本体在 lib/dagFocus.ts#defaultGroupsFor（纯函数、可测）。
  const [overviewFilter, setOverviewFilter] = useState<Set<string>>(() => defaultGroupsFor('overview', ALL_DAG_GROUP_IDS));
  const [focusFilter, setFocusFilter] = useState<Set<string>>(() => defaultGroupsFor('focus', ALL_DAG_GROUP_IDS));
  const [expandedNodeId, setExpandedNodeId] = useState<string | null>(defaultExpandedNodeId ?? null);
  const isFocusLayer = expandedNodeId !== null;
  const groupFilter = isFocusLayer ? focusFilter : overviewFilter;
  const setGroupFilter = isFocusLayer ? setFocusFilter : setOverviewFilter;
  const layerDefaultFilter = defaultGroupsFor(isFocusLayer ? 'focus' : 'overview', ALL_DAG_GROUP_IDS);
  const [localShowArchived, setLocalShowArchived] = useState(showArchivedProp ?? false);
  const showArchived = showArchivedProp ?? localShowArchived;
  const setShowArchived = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    const next = typeof v === 'function' ? v(showArchived) : v;
    setLocalShowArchived(next);
    onShowArchivedChange?.(next);
  }, [showArchived, onShowArchivedChange]);

  useEffect(() => {
    if (showArchivedProp !== undefined) setLocalShowArchived(showArchivedProp);
  }, [showArchivedProp]);

  useEffect(() => {
    if (defaultExpandedNodeId) setExpandedNodeId(defaultExpandedNodeId);
  }, [defaultExpandedNodeId]);

  const allowedStatuses = useMemo(() => {
    const s = new Set<string>();
    for (const g of DAG_FILTER_GROUPS) {
      if (groupFilter.has(g.id)) {
        for (const st of g.statuses) s.add(st);
      }
    }
    return s;
  }, [groupFilter]);

  const presentGroups = useMemo(() => {
    const activeGroupIds = new Set<string>();
    for (const t of tasks) {
      for (const g of DAG_FILTER_GROUPS) {
        if (g.statuses.has(t.status)) { activeGroupIds.add(g.id); break; }
      }
    }
    for (const r of requirements) {
      const gid = REQ_GROUP_MAP[r.status];
      if (gid) activeGroupIds.add(gid);
    }
    return DAG_FILTER_GROUPS.filter(g => activeGroupIds.has(g.id));
  }, [tasks, requirements]);

  const toggleGroup = useCallback((groupId: string) => {
    // `setGroupFilter` is layer-scoped (overview vs focus), so it MUST be a dep:
    // with an empty dep array this closure kept the setter of the layer that was
    // active at mount, and a chip click after entering/leaving the focus mutated
    // the other layer's state — the chips would look stuck.
    setGroupFilter(prev => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId); else next.add(groupId);
      return next;
    });
  }, [setGroupFilter]);

  const showToast = useCallback((msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 2500);
  }, []);

  const agentMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of agents) m.set(a.id, a.name);
    return m;
  }, [agents]);

  const taskMap = useMemo(() => {
    const m = new Map<string, TaskInfo>();
    for (const t of tasks) m.set(t.id, t);
    return m;
  }, [tasks]);

  const reqMap = useMemo(() => {
    const m = new Map<string, RequirementInfo>();
    for (const r of requirements) m.set(r.id, r);
    return m;
  }, [requirements]);

  const focusRequirementId = expandedNodeId && isRequirementNode(expandedNodeId)
    ? expandedNodeId.slice(REQ_NODE_PREFIX.length)
    : null;

  // 「N 个已归档」按**当前层**取数：概览 = 整张图，聚焦 = 该需求自己的。
  // 这里曾经是全局 tasks.filter(...)，于是聚焦时显示的是整块看板的归档数，
  // 用户看到的数字与眼前那张图对不上。
  const archivedCount = useMemo(
    () => countArchivedTasks(
      tasks,
      focusRequirementId
        ? { requirementId: focusRequirementId, requirementTaskIds: reqMap.get(focusRequirementId)?.taskIds ?? [] }
        : null,
    ),
    [tasks, focusRequirementId, reqMap],
  );

  const userHasInteracted = useRef(false);

  const collapseDAG = useCallback(() => {
    userHasInteracted.current = false;
    setExpandedNodeId(null);
    onCollapseDAG?.();
  }, [onCollapseDAG]);

  /**
   * 「查看所有」= 退出聚焦 **且** 清掉选中（见 `onShowAll` 的注释）。
   * 与 `exitFocus`（再点一次同一节点）刻意不同：那条规则只退聚焦、面板留着。
   */
  const handleShowAll = useCallback(() => {
    collapseDAG();
    onShowAll?.();
  }, [collapseDAG, onShowAll]);

  const edgeDefault = isLight ? '#94a3b8' : '#6b7280';
  const makeEdge = useCallback((depId: string, taskId: string, status: string): Edge => ({
    id: `${depId}->${taskId}`,
    source: depId,
    target: taskId,
    animated: status === 'blocked',
    markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: status === 'blocked' ? '#ef4444' : edgeDefault },
    style: { stroke: status === 'blocked' ? '#ef4444' : edgeDefault, strokeWidth: 1.5, cursor: 'pointer' },
  }), [edgeDefault]);

  const { initialNodes, initialEdges } = useMemo(() => {
    const buildGraph = (srcTasks: TaskInfo[], srcReqs: RequirementInfo[]) => {
      const taskIdSet = new Set(srcTasks.map(t => t.id));
      const depEdges: { source: string; target: string }[] = [];
      for (const task of srcTasks) {
        for (const depId of task.blockedBy ?? []) {
          if (taskIdSet.has(depId)) depEdges.push({ source: depId, target: task.id });
        }
      }

      const layout = layoutDagFlat({
        tasks: srcTasks,
        requirements: srcReqs,
        depEdges,
      });

      const { groupOf } = assignTaskGroups(srcTasks, srcReqs);
      const localTasks = new Map(srcTasks.map(t => [t.id, t]));
      const localReqs = new Map(srcReqs.map(r => [r.id, r]));

      const nodes: Node[] = layout.nodes.map(box => {
        if (isRequirementNode(box.id)) {
          const req = localReqs.get(box.id.slice(REQ_NODE_PREFIX.length))!;
          const memberIds = srcTasks.filter(t => groupOf.get(t.id) === req.id);
          const doneCount = memberIds.filter(t => TERMINAL_STATUSES.has(t.status)).length;
          return {
            id: box.id,
            type: 'requirement' as const,
            position: { x: box.x, y: box.y },
            data: {
              req,
              selected: req.id === selectedReqId,
              focused: expandedNodeId === box.id,
              direction: layout.direction,
              doneCount,
              totalCount: memberIds.length,
              creatorName: resolveActorName(req.createdBy, agents, users) ?? req.createdBy,
            },
          };
        }
        const task = localTasks.get(box.id)!;
        return {
          id: task.id,
          type: 'task' as const,
          position: { x: box.x, y: box.y },
          data: {
            task,
            agentName: task.assignedAgentId ? agentMap.get(task.assignedAgentId) : undefined,
            selected: task.id === selectedTaskId,
            direction: layout.direction,
          },
        };
      });

      // 任务依赖边是唯一的可交互边（点击 = 确认移除）；成员边是虚线语境边
      // （端点带 req-* 前缀，handleEdgeClick 里不可删）。
      const edges: Edge[] = depEdges.map(e => {
        const tgt = localTasks.get(e.target);
        const blocked = tgt?.status === 'blocked' || tgt?.status === 'failed';
        return makeEdge(e.source, e.target, blocked ? 'blocked' : 'active');
      });
      for (const e of layout.membershipEdges) {
        edges.push({
          id: `m:${e.source}->${e.target}`,
          source: e.source,
          target: e.target,
          style: { stroke: edgeDefault, strokeWidth: 1, strokeDasharray: '4 3', opacity: 0.55 },
        });
      }

      return { nodes, edges };
    };

    // Overview: filtered by status groups
    const filteredTasks = tasks.filter(t => allowedStatuses.has(t.status) && (showArchived || !isArchivedTask(t)));
    const filteredReqs = requirements.filter(r => {
      const gid = REQ_GROUP_MAP[r.status];
      return gid && groupFilter.has(gid);
    });

    // Requirement-anchored tasks: for any VISIBLE requirement that is still in
    // an active (incomplete) state, always show ALL of its tasks — regardless
    // of the status-group filter (e.g. a completed subtask of an in_progress
    // requirement must NOT disappear just because the "done" group is
    // unchecked). This keeps the full dependency picture of an in-flight
    // requirement intact for a better visualization experience.
    //
    // Membership goes through lib/dagFocus.ts#collectAnchoredTaskIds, which unions
    // `requirement.taskIds` with `task.requirementId`. Reading `taskIds` alone here
    // was a second implementation of "which tasks belong to this requirement", and
    // it disagreed with the focus layer whenever either side was incomplete.
    const anchorReqIds = new Set(
      filteredReqs.filter(r => !TERMINAL_REQUIREMENT_STATUSES.has(r.status)).map(r => r.id),
    );
    const anchorTaskIds = collectAnchoredTaskIds(tasks, requirements, anchorReqIds);
    const anchoredTasks = tasks.filter(
      t => anchorTaskIds.has(t.id) && (showArchived || !isArchivedTask(t)),
    );
    const mergedTasks = [...new Map([...filteredTasks, ...anchoredTasks].map(t => [t.id, t])).values()];

    // An explicit focus (e.g. "open this workflow run's requirement") outranks
    // the browsing filters. The focus node may be archived, and archived nodes
    // are dropped by the status-group filter above — so resolving the focus
    // against *filtered* data made the intent lose to the filter, and the user
    // landed on an unrelated overview. Resolve it in the complete requirement
    // map instead: filters decide what to browse, never what was asked for.
    const focusReq = expandedNodeId && isRequirementNode(expandedNodeId)
      ? reqMap.get(expandedNodeId.slice(REQ_NODE_PREFIX.length)) ?? null
      : null;

    if (!expandedNodeId || !focusReq) {
      // Overview: requirement containers + their task children + orphan tasks.
      const g = buildGraph(mergedTasks, filteredReqs);
      return { initialNodes: g.nodes, initialEdges: g.edges };
    }

    // Focused: exactly the requirement the user lowered into, plus its own
    // tasks — and those tasks obey the same status-group chips as the overview.
    // One rule, no exceptions: cross-requirement dependencies no longer drag
    // other requirements into a "focused" view.
    const visible = visibleIdsInFocus({
      focusedNodeId: expandedNodeId,
      requirementTaskIds: focusReq.taskIds ?? [],
      tasks,
      allowedStatuses,
      showArchived,
    });
    const visibleTasks = tasks.filter(t => visible.has(t.id));
    const g = buildGraph(visibleTasks, [focusReq]);
    return { initialNodes: g.nodes, initialEdges: g.edges };
  }, [tasks, requirements, agentMap, reqMap, makeEdge, allowedStatuses, groupFilter, showArchived, selectedTaskId, selectedReqId, expandedNodeId, isLight, agents, users]);

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
  const rfRef = useRef<ReactFlowInstance | null>(null);

  useEffect(() => {
    setNodes(initialNodes);
    setEdges(initialEdges);
    if (!userHasInteracted.current) {
      requestAnimationFrame(() => {
        rfRef.current?.fitView({ padding: 0.2, duration: 300 });
      });
    }
  }, [initialNodes, initialEdges, setNodes, setEdges]);

  const handleMoveEnd = useCallback((_event: MouseEvent | TouchEvent | null) => {
    if (_event) {
      userHasInteracted.current = true;
    }
  }, []);

  const handleNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    // One decision point, one rule: what the click MEANS depends on whether it
    // hits the entity the panel already shows — not on which node is the focus
    // root, and not on the graph's topology. See lib/dagFocus.ts.
    const clickedTask = isRequirementNode(node.id) ? null : taskMap.get(node.id);
    // A task can only lower the view into a requirement we actually hold; when
    // the requirement is filtered out or not loaded there is no layer to enter,
    // so the click degrades to "open the panel".
    const taskRequirementId = clickedTask?.requirementId && reqMap.has(clickedTask.requirementId)
      ? clickedTask.requirementId
      : null;

    const action = resolveDagNodeClick({
      nodeId: node.id,
      focusedNodeId: expandedNodeId,
      selectedEntityId: selectedReqId ?? selectedTaskId ?? null,
      requirementIdOfTask: taskRequirementId,
      profile: mobile ? 'mobile' : 'desktop',
    });

    switch (action.type) {
      case 'exitFocus':
        // Leave the focus ONLY. The panel keeps showing whatever it was showing:
        // "is the graph focused" and "is the inspector open" are independent
        // states, so backing out of a layer must not make the user lose what they
        // were just reading (and must not silently close an unrelated task).
        collapseDAG();
        return;
      case 'focusRequirement': {
        userHasInteracted.current = false;
        setExpandedNodeId(action.requirementNodeId);
        if (action.select === null) return;
        if (action.select.kind === 'requirement') {
          const req = reqMap.get(action.select.requirementId);
          if (req) onReqClick?.(req);
        } else {
          const task = taskMap.get(action.select.taskId);
          if (task) onTaskClick?.(task);
        }
        return;
      }
      case 'selectRequirement': {
        const req = reqMap.get(action.requirementId);
        if (req) onReqClick?.(req);
        return;
      }
      case 'selectTask': {
        const task = taskMap.get(action.taskId);
        if (task) onTaskClick?.(task);
        return;
      }
    }
  }, [taskMap, reqMap, onTaskClick, onReqClick, expandedNodeId, selectedReqId, selectedTaskId, collapseDAG, mobile]);

  // Drag from source (blocker) → target (dependent): source blocks target
  const handleConnect = useCallback(async (connection: Connection) => {
    const { source, target } = connection;
    if (!source || !target || source === target) return;

    // Only tasks are dependency endpoints. A requirement node keeps a
    // non-connectable source handle purely so its membership edges render; guard
    // here anyway so a future UI change cannot write `req-…` into `blockedBy`.
    const sourceTask = taskMap.get(source);
    const targetTask = taskMap.get(target);
    if (!sourceTask || !targetTask) return;

    if (targetTask.blockedBy?.includes(source)) {
      showToast(t('work:dag.toast.dependencyExists'), 'error');
      return;
    }

    if (wouldCreateCycle(taskMap, source, target)) {
      showToast(t('work:dag.toast.cycleError'), 'error');
      return;
    }

    const newBlockedBy = [...(targetTask.blockedBy ?? []), source];
    try {
      await api.tasks.update(target, { blockedBy: newBlockedBy });
      showToast(t('work:dag.toast.dependencyAdded'));
      onDependencyChange?.();
    } catch (err) {
      showToast(t('work:dag.toast.failed', { message: err instanceof Error ? err.message : String(err) }), 'error');
    }
  }, [taskMap, showToast, onDependencyChange, t]);

  const handleEdgeClick: EdgeMouseHandler = useCallback((_event, edge) => {
    // 成员边（端点是 req-* 节点）没有唯一的任务对，无法直接删除。
    if (isRequirementNode(edge.source) || isRequirementNode(edge.target)) return;
    setPendingDelete(edge);
  }, []);

  const confirmDeleteEdge = useCallback(async () => {
    if (!pendingDelete) return;
    const targetTask = taskMap.get(pendingDelete.target);
    if (!targetTask) { setPendingDelete(null); return; }

    const newBlockedBy = (targetTask.blockedBy ?? []).filter(id => id !== pendingDelete.source);
    try {
      await api.tasks.update(pendingDelete.target, { blockedBy: newBlockedBy });
      showToast(t('work:dag.toast.dependencyRemoved'));
      onDependencyChange?.();
    } catch (err) {
      showToast(t('work:dag.toast.failed', { message: err instanceof Error ? err.message : String(err) }), 'error');
    }
    setPendingDelete(null);
  }, [pendingDelete, taskMap, showToast, onDependencyChange, t]);

  // A canvas viewport must own its height. On mobile the document is the
  // scroller (see lib/mobileDocScroll.ts), which deliberately collapses the
  // page's `flex-1` chain — so `height:100%` here resolves against an
  // auto-height parent and ReactFlow paints into nothing.
  //
  // A fixed dvh is also wrong: it ignores whatever chrome sits above the graph,
  // so the canvas either overflows the screen or leaves a dead band below it.
  // Measure instead — the canvas takes exactly the screen height it has left.
  //
  // Declared above the empty-state early return on purpose: hooks must run in
  // the same order on every render.
  const rootRef = useRef<HTMLDivElement>(null);
  const [docViewportHeight, setDocViewportHeight] = useState<number | null>(null);
  useEffect(() => {
    let observed: HTMLElement | Document = document;
    const measure = () => {
      const el = rootRef.current;
      if (!el) { setDocViewportHeight(null); return; }
      // Which box actually bounds this canvas? Not necessarily the window: the same
      // page can be previewed inside a right-side panel, where the available height
      // is the panel's, not the viewport's. Measuring window.innerHeight there gave
      // a canvas several hundred pixels taller than its panel — the graph was
      // cropped and the space below it wasted.
      let host: HTMLElement | null = el.parentElement;
      while (host) {
        const overflowY = getComputedStyle(host).overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll') && host.clientHeight > 0) break;
        host = host.parentElement;
      }
      const docMode = document.documentElement.classList.contains('mobile-doc-scroll');
      const inPanel = host !== null;
      if (!docMode && !inPanel) { setDocViewportHeight(null); return; }
      // Measure against the host's SCROLLPORT, never against its content box.
      // `getBoundingClientRect().bottom` grows with the content we are sizing, so
      // using it as the bound fed the result back into the input: the canvas
      // measured itself at 806px, then 1.6k, then 13.8k… `clientHeight` is the
      // visible box and does not move when content grows.
      //
      // The offset must be taken in the host's CONTENT coordinates too (rect + its
      // own scrollTop), otherwise scrolling the page would inflate the result by
      // exactly the amount scrolled.
      const scrollportHeight = host ? host.clientHeight : window.innerHeight;
      const scrollportTop = host ? host.getBoundingClientRect().top : 0;
      const scrollTop = host ? host.scrollTop : window.scrollY;
      const elRect = el.getBoundingClientRect();
      const offsetInContent = elRect.top - scrollportTop + scrollTop;
      // A canvas is meant to fill one screen, never to become the page: clamping to
      // the viewport is the invariant that breaks any runaway feedback on its own.
      const available = Math.min(scrollportHeight, window.innerHeight) - offsetInContent - 8;
      setDocViewportHeight(Math.max(320, Math.round(available)));
      if (host && observed !== host) {
        observer.disconnect();
        observer.observe(host);
        observed = host;
      }
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(document.documentElement);
    window.addEventListener('resize', measure);
    const classObserver = new MutationObserver(measure);
    classObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => {
      window.removeEventListener('resize', measure);
      observer.disconnect();
      classObserver.disconnect();
    };
  }, []);

  // ReactFlow's `fitView` (the prop) runs ONCE, at init. A canvas that is later
  // resized keeps a transform computed against the old box: the graph stays
  // cropped (or shrunk to minZoom) even though the container is now correct.
  // Re-fit whenever the measured height changes — mount, rotation, panel resize.
  useEffect(() => {
    if (docViewportHeight === null) return;
    const id = requestAnimationFrame(() => {
      rfRef.current?.fitView({ padding: 0.2 });
    });
    return () => cancelAnimationFrame(id);
  }, [docViewportHeight]);

  if (tasks.length === 0) {
    return (
      <div className="doc-scroll-viewport flex-1 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3 max-w-sm text-center">
          <svg className="w-10 h-10 text-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>
          <p className="text-sm font-medium text-fg-secondary">{t('work:task.dagEmptyTitle')}</p>
          <p className="text-xs text-fg-tertiary leading-relaxed">{t('work:task.dagEmptyDesc')}</p>
        </div>
      </div>
    );
  }

  const isDefaultFilter = groupFilter.size === layerDefaultFilter.size
    && [...layerDefaultFilter].every(id => groupFilter.has(id))
    && !showArchived;

  const sourceTask = pendingDelete ? taskMap.get(pendingDelete.source) : null;
  const targetTask = pendingDelete ? taskMap.get(pendingDelete.target) : null;

  return (
    <div ref={rootRef} className="doc-scroll-viewport flex-1 min-h-0 relative" style={{ height: docViewportHeight ?? '100%' }}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={handleNodeClick}
        onConnect={handleConnect}
        onEdgeClick={handleEdgeClick}
        onMoveEnd={handleMoveEnd}
        onInit={(instance) => { rfRef.current = instance; }}
        nodeTypes={nodeTypes}
        fitView
        // Measured on a 39-node graph at 622px wide: the content needs 0.243 to
        // fit, so a 0.3 floor silently cropped the outermost nodes — fitView
        // clamps and reports success, leaving no hint that part of the graph is
        // unreachable by fit. Allow the canvas to shrink far enough to hold the
        // whole graph; the user can still zoom in from there.
        minZoom={0.08}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        connectionLineStyle={{ stroke: '#818cf8', strokeWidth: 2, strokeDasharray: '6 3' }}
      >
        {previewMode && <PreviewNodeUpdater nodeIds={nodes.map(n => n.id)} rfRef={rfRef} />}
        <Background color={isLight ? '#cbd5e1' : '#374151'} gap={20} size={1} />
        <Controls
          showInteractive={false}
          className="!bg-surface-secondary !border-border-default !shadow-xl [&>button]:!bg-surface-elevated [&>button]:!border-border-default [&>button]:!text-fg-secondary [&>button:hover]:!bg-surface-overlay"
        />
        <MiniMap
          nodeColor={(node) => {
            const req = (node.data as { req?: RequirementInfo })?.req;
            if (req) {
              if (req.status === 'completed') return '#10b981';
              if (req.status === 'pending') return '#f59e0b';
              if (req.status === 'rejected' || req.status === 'cancelled') return '#ef4444';
              return '#6366f1';
            }
            const t = (node.data as { task?: TaskInfo })?.task;
            const status = t?.status;
            if (t?.taskType === 'scheduled') return '#8b8fa3';
            if (status === 'completed' || status === 'accepted') return '#10b981';
            if (status === 'in_progress') return '#f59e0b';
            if (status === 'blocked' || status === 'failed') return '#ef4444';
            return isLight ? '#94a3b8' : '#6b7280';
          }}
          maskColor={isLight ? 'rgba(255,255,255,0.7)' : 'rgba(0,0,0,0.7)'}
          className="!bg-surface-secondary !border-border-default"
        />
      </ReactFlow>

      {/* Exit from the focus layer — visible on BOTH profiles whenever the graph
          is focused (Owner 2026-12-23). On a phone the detail panel is a
          full-screen layer, so "tap the selected card again" is not reachable and
          cannot be the way out — the drill-down is 概览 → focus → detail, and this
          button is the only way back up a level. On desktop the focus layer hides
          every other requirement/task, and re-clicking the focused node only exits
          the focus while the detail stays open — this button is the one-click way
          back to the full graph AND a cleared selection. */}
      {expandedNodeId && (
        <button
          onClick={handleShowAll}
          className="absolute top-3 left-3 z-30 flex items-center gap-2 rounded-xl border border-brand-400/60 bg-brand-600 px-3.5 py-2 shadow-xl shadow-brand-500/35 text-on-brand active:bg-brand-500"
          title={t('work:dag.showAll')}
        >
          <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 9V5a2 2 0 0 1 2-2h4M21 9V5a2 2 0 0 0-2-2h-4M3 15v4a2 2 0 0 0 2 2h4M21 15v4a2 2 0 0 1-2 2h-4" />
          </svg>
          <span className="text-[12px] font-semibold tracking-wide">{t('work:dag.showAll')}</span>
        </button>
      )}

      {/* Filter + hint bar */}
      <div className="absolute top-2 left-1/2 -translate-x-1/2 px-3 py-1.5 bg-surface-secondary/90 border border-border-default rounded-lg backdrop-blur-sm z-10 flex flex-col items-center gap-1">
        <div className="flex items-center gap-1 flex-wrap justify-center">
          {presentGroups.map(g => {
            const active = groupFilter.has(g.id);
            return (
              <button key={g.id} onClick={() => toggleGroup(g.id)}
                className={`text-[10px] px-1.5 py-0.5 rounded border transition-colors ${active ? `${g.color.bg} ${g.color.border} ${g.color.text}` : 'bg-surface-elevated/50 border-border-default/50 text-fg-tertiary'}`}>
                {t(`work:dag.filter.${g.id}`)}
              </button>
            );
          })}
          {archivedCount > 0 && (
            <button onClick={() => setShowArchived(v => !v)}
              className={`text-[10px] px-1.5 py-0.5 rounded border transition-colors ${showArchived ? 'bg-surface-overlay/60 border-gray-500/50 text-fg-secondary' : 'bg-surface-elevated/50 border-border-default/50 text-fg-tertiary'}`}>
              {t('work:dag.archivedToggle', { count: archivedCount })}
            </button>
          )}
          {!isDefaultFilter && (
            <button onClick={() => { setGroupFilter(new Set(layerDefaultFilter)); setShowArchived(false); }} className="text-[10px] text-fg-tertiary hover:text-fg-secondary px-1">{t('work:dag.reset')}</button>
          )}
        </div>
        <div className="text-[10px] text-fg-tertiary select-none flex items-center gap-2">
          {!expandedNodeId && (
            <>
              <span>{t('work:dag.expandHint')}</span>
              <span className="text-fg-tertiary/50">·</span>
            </>
          )}
          <span>{t('work:dag.dragHint')}</span>
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className={`absolute bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 rounded-lg text-xs font-medium shadow-xl border backdrop-blur-sm transition-opacity ${
          toast.type === 'success'
            ? 'bg-green-500/15 border-green-500/30 text-green-600'
            : 'bg-red-500/15 border-red-500/30 text-red-600'
        }`}>
          {toast.msg}
        </div>
      )}

      {/* Confirm delete dialog */}
      {pendingDelete && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-50 backdrop-blur-[2px]" onClick={() => setPendingDelete(null)}>
          <div className="bg-surface-secondary border border-border-default rounded-xl p-5 shadow-2xl max-w-sm" onClick={e => e.stopPropagation()}>
            <h4 className="text-sm font-semibold text-fg-primary mb-2">{t('work:dag.removeDependencyTitle')}</h4>
            <p className="text-xs text-fg-secondary mb-4 leading-relaxed">
              {t('work:dag.removeDependencyBody', {
                target: targetTask?.title ?? pendingDelete.target.slice(-8),
                source: sourceTask?.title ?? pendingDelete.source.slice(-8),
              })}
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setPendingDelete(null)} className="px-3 py-1.5 text-xs text-fg-secondary hover:text-fg-primary bg-surface-elevated rounded-lg border border-border-default hover:border-gray-600 transition-colors">
                {t('common:cancel')}
              </button>
              <button onClick={confirmDeleteEdge} className="px-3 py-1.5 text-xs text-red-500 bg-red-600/20 hover:bg-red-600/30 rounded-lg border border-red-500/40 hover:border-red-500/60 transition-colors">
                {t('common:remove')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
