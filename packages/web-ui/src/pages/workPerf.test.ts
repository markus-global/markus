/**
 * Work 页性能源码不变量守卫（req_5f1e0030464b0c632830c1b1）。
 *
 * 钉住本卡的六项形状——任何一项被改回旧写法（去 memo / 去 SWR / 回无条件
 * setInterval / 回内联 JSX 行）都在这里红。与 modalLayering.test.ts 同一惯例：
 * 读源码断言形状，不做渲染。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const workSrc = readFileSync(resolve(here, 'Work.tsx'), 'utf8');

describe('P1-2 日志渲染 memo 化', () => {
  it('TaskLogTimeline = React.memo(TaskLogTimelineBase)', () => {
    expect(workSrc).toContain('function TaskLogTimelineBase({');
    expect(workSrc).toMatch(/const TaskLogTimeline = memo\(TaskLogTimelineBase\);/);
  });

  it('单轮日志转换 useMemo 化（RoundLogTimeline 按 logs 引用 memo）', () => {
    expect(workSrc).toMatch(/const RoundLogTimeline = memo\(function RoundLogTimeline\(/);
    expect(workSrc).toMatch(/useMemo\(\(\) => logs\.map\(l => taskLogToStreamEntry\(l\)\), \[logs\]\)/);
  });

  it('kanban 渲染走 RoundLogTimeline（不再内联 logs.map 转换）', () => {
    expect(workSrc).toContain('<RoundLogTimeline');
    expect(workSrc).not.toMatch(/<TaskLogTimeline\n\s+entries=\{logs\.map/);
  });
});

describe('P1-3 board 行 memo 组件', () => {
  it('两类卡片都是 memo 组件且在 kanban map 中使用', () => {
    expect(workSrc).toMatch(/const KanbanReqCard = memo\(function KanbanReqCard\(/);
    expect(workSrc).toMatch(/const KanbanTaskCard = memo\(function KanbanTaskCard\(/);
    expect(workSrc).toContain('<KanbanReqCard key={`req-${req.id}`}');
    expect(workSrc).toContain('<KanbanTaskCard key={task.id}');
  });

  it('refreshBoard 走身份保持合并（未变行复用旧引用）', () => {
    expect(workSrc).toMatch(/setBoard\(prev => mergeBoardPreservingIdentity\(prev, b\)\)/);
  });

  it('agents / requirements 轮询重拉走列表身份保持', () => {
    expect(workSrc).toMatch(/setAgents\(prev => preserveListIdentity\(/);
    expect(workSrc).toMatch(/setAllRequirements\(prev => preserveListIdentity\(/);
  });

  it('拖拽 handler 全部 useCallback（memo props 稳定性）', () => {
    expect(workSrc).toMatch(/const onDragStartTask = useCallback\(/);
    expect(workSrc).toMatch(/const onDragStartReq = useCallback\(/);
    expect(workSrc).toMatch(/const onDragEnd = useCallback\(/);
  });
});

describe('P1-1 详情弹窗 SWR 缓存', () => {
  it('TaskExecutionLogs 挂载读取 /tasks/<id>/rounds 缓存（先出缓存再后台刷新）', () => {
    expect(workSrc).toMatch(/const roundsKey = `\/tasks\/\$\{taskId\}\/rounds`;[\s\S]*?swrRead/);
    expect(workSrc).toMatch(/const commentsKey = `\/tasks\/\$\{taskId\}\/comments`;[\s\S]*?swrRead/);
  });

  it('全 fresh = 0 请求（allFresh 早退）', () => {
    expect(workSrc).toMatch(/const allFresh = !!hitR\?\.fresh && !!hitC\?\.fresh/);
    expect(workSrc).toMatch(/if \(allFresh\) \{ setLoading\(false\); return; \}/);
  });

  it('loadRound / subtasks / deliverables / history 均走 swrRead', () => {
    expect(workSrc).toMatch(/const logsKey = `\/tasks\/\$\{taskId\}\/logs\/\$\{round\}`;[\s\S]*?swrRead/);
    expect(workSrc).toMatch(/const key = `\/tasks\/\$\{task\.id\}\/subtasks`;[\s\S]*?swrRead/);
    expect(workSrc).toMatch(/const key = `\/tasks\/\$\{task\.id\}\/deliverables`;[\s\S]*?swrRead/);
    expect(workSrc).toMatch(/const key = entityType === 'task' \? `\/tasks\/\$\{entityId\}\/history`[\s\S]*?swrRead/);
  });

  it('WS task:log / task:comment 失效对应缓存（重开不显示旧快照）', () => {
    expect(workSrc).toMatch(/wsClient\.on\('task:log'[\s\S]*?swrInvalidate\(`\/tasks\/\$\{taskId\}\/logs`\)/);
    expect(workSrc).toMatch(/wsClient\.on\('task:comment'[\s\S]*?swrInvalidate\(`\/tasks\/\$\{taskId\}\/comments`\)/);
  });

  it('活动流 / work-units 读路径也走 SWR（重开弹窗 0 网络请求的实测缺口）', () => {
    expect(workSrc).toMatch(/const actKey = `\/agents\/\$\{agentId\}\/activities\/\$\{taskId\}\?limit=20`;[\s\S]*?swrRead/);
    expect(workSrc).toMatch(/const unitKey = `\/agents\/\$\{agentId\}\/work-units\/running`;[\s\S]*?swrRead/);
    // 全 fresh 早退：两项都命中 fresh 时不再打网络
    expect(workSrc).toMatch(/if \(hitA\?\.fresh && hitU\?\.fresh\) \{ setLoadingActivities\(false\); return; \}/);
    // 单项 stale 只刷该项（不整段重拉）
    expect(workSrc).toMatch(/if \(!hitA\?\.fresh\) \{[\s\S]*?swrWrite\(actKey, d\)/);
    expect(workSrc).toMatch(/if \(!hitU\?\.fresh\) \{[\s\S]*?swrWrite\(unitKey, r\)/);
  });
});

describe('P1-4 Workflows 跨 tab SWR 缓存', () => {
  it('refresh 读 /workflows/snapshot 快照（fresh = 0 请求；force 跳过）', () => {
    expect(workSrc).toMatch(/const snapshotKey = `\/workflows\/snapshot:\$\{teamId \?\? '__all__'\}`;/);
    expect(workSrc).toMatch(/swrRead<WfSnapshotData>\(snapshotKey\)/);
    expect(workSrc).toMatch(/void refresh\(\{ force: true \}\);/);
  });

  it('模板详情 / run 任务按实体缓存', () => {
    expect(workSrc).toMatch(/const key = `\/workflows\/\$\{tid\}\/\$\{name\}\/template`;[\s\S]*?swrRead/);
    expect(workSrc).toMatch(/const key = `\/workflows\/runs\/\$\{run\.id\}\/tasks`;[\s\S]*?swrRead/);
  });
});

describe('P2 轮询收口', () => {
  it('单一防抖刷新入口：data-changed 的 requirements 走 debouncedRefreshReqs', () => {
    const idx = workSrc.indexOf('const onDataChanged = () => {');
    expect(idx).toBeGreaterThan(-1);
    const body = workSrc.slice(idx, idx + 700);
    expect(body).toContain('debouncedRefreshReqs()');
    expect(body).not.toMatch(/\n\s+refreshRequirements\(\);/);
  });

  it('动态轮询间隔：schedulePoll + nextPollMs（无活跃 run → 120s），无旧 setInterval', () => {
    expect(workSrc).toMatch(/const nextPollMs = \(\) => \{/);
    expect(workSrc).toMatch(/return hasActive \? 45000 : 120000;/);
    expect(workSrc).toMatch(/const schedulePoll = \(\) => \{/);
    expect(workSrc).not.toMatch(/const pollMs = selectedTaskRef\.current \? 120000 : 45000;/);
    expect(workSrc).not.toMatch(/setInterval\(\(\) => \{ refreshBoard\(\); refreshAgents\(\); refreshRequirements\(\); \}, pollMs\)/);
  });

  it('taskboard:delta 接线：决策表 + 行语义纯函数 + boardRev 起点（唯一写者 = refreshBoard）', () => {
    expect(workSrc).toContain("wsClient.on('taskboard:delta'");
    expect(workSrc).toMatch(/decideDeltaAction\(boardRevRef\.current, DEFAULT_BOARD_ORG_ID, p\)/);
    expect(workSrc).toMatch(/applyTaskBoardDelta\(prev, rows, p\.removals \?\? \[\]\)/);
    // boardRev 只在 refreshBoard 落 ref，且只对未过滤默认板有效（项目板 ⇒ null ⇒ delta 忽略）
    expect(workSrc).toMatch(/boardRevRef\.current = filters\.projectId \? null : \(boardRev \?\? null\);/);
  });

  it('task:update / task:create：默认板由 delta 治理，项目板保留防抖全量重拉', () => {
    expect(workSrc).toMatch(/wsClient\.on\('task:update'[\s\S]*?if \(boardScopeRef\.current === 'project'\) debouncedRefreshBoard\(\);/);
    expect(workSrc).toMatch(/wsClient\.on\('task:create'[\s\S]*?if \(boardScopeRef\.current === 'project'\) debouncedRefreshBoard\(\);/);
    // 旧形状（无条件防抖重拉 + patchBoardTask 部分 patch）不得回来
    expect(workSrc).not.toMatch(/patchBoardTask/);
  });

  it('WS 重连 ⇒ 整板重拉（契约 §5：断线期间的 delta 已丢）', () => {
    expect(workSrc).toMatch(/wsClient\.onStateChange\(\(connected\) => \{\s+if \(connected\) \{ invalidateApiCache\('\/taskboard'\); refreshBoard\(\); \}\s+\}\)/);
  });
});

describe('P1-4 Workflows 聚合读口接线', () => {
  it('网络路径 = GET /api/workflow-templates（13+3 请求 → 1），无 per-team 扇出', () => {
    expect(workSrc).toMatch(/api\.workflows\.templates\(targetTeams, 5\)/);
    expect(workSrc).not.toMatch(/api\.workflows\.list\(/);
    expect(workSrc).not.toMatch(/api\.workflows\.listRuns\(/);
  });
});