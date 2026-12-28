/**
 * 弹窗层级守卫（Owner 2026-12-26 复现的三例同型 bug）：
 * 详情弹窗（DetailModalShell）portal 到 body + z-50；页内手写 overlay 无 portal
 * 时与它同 z 竞争恒败（DOM 序在 #root 内，portal 恒在 body 末尾）。
 *
 * 修法分情况（Owner：「有些应该是关闭详情弹窗再显示其他弹窗」）：
 * - 同实体动作（拒绝需求）→ portal + 顶层档位 z-[10050]，叠在详情之上；
 * - 实体转移（详情内「+ Task」）→ 先 handleCloseDetail() 再显示新建弹窗；
 * - 全局命令（SearchModal / Cmd+P）→ portal + 顶层档位。
 *
 * 本测试钉住源码形状：改回页内手写（去 portal）或降回 z-50 会在这里红。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const workSrc = readFileSync(resolve(here, 'Work.tsx'), 'utf8');
const searchSrc = readFileSync(resolve(here, '../components/SearchModal.tsx'), 'utf8');

/** 取 `{flag && createPortal(` 或 `{flag && (` 之后到闭合的块文本。 */
function blockAfter(flag: string): string {
  const re = new RegExp(`\\{${flag} && [\\s\\S]*?\\n      \\)\\}`);
  const m = workSrc.match(re);
  if (!m) throw new Error(`block not found for ${flag}`);
  return m[0];
}

describe('modal layering (portal + top tier)', () => {
  it('拒绝需求弹窗 portal 到 body 且用顶层档位 z-[10050]', () => {
    const block = blockAfter('rejectReqId');
    expect(block).toContain('createPortal(');
    expect(block).toContain('document.body');
    expect(block).toContain('z-[10050]');
    expect(block).not.toMatch(/fixed inset-0 z-50 /);
  });

  it('新建任务 / 新建需求弹窗走 FormDialog（portal 到 body + 顶层档位 z-[10050]）', () => {
    const formDialogSrc = readFileSync(resolve(here, '../components/FormDialog.tsx'), 'utf8');
    for (const flag of ['showCreateTask', 'showCreateReq']) {
      const block = blockAfter(flag);
      expect(block).toContain('<FormDialog');
    }
    expect(formDialogSrc).toContain('createPortal(');
    expect(formDialogSrc).toContain('document.body');
    expect(formDialogSrc).toContain('z-[10050]');
  });

  it('三种创建弹窗共用 FormDialog 壳（项目 / 需求 / 任务，同一版式、扁平无阴影）', () => {
    const projectSrc = readFileSync(resolve(here, '../components/NewProjectModal.tsx'), 'utf8');
    expect(projectSrc).toContain('<FormDialog');
    expect(projectSrc).not.toContain('shadow-2xl');
    expect((workSrc.match(/<FormDialog/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(workSrc).not.toContain('w-[28rem]');
  });

  it('详情内「+ Task」是实体转移：先关详情再显示新建弹窗', () => {
    const m = workSrc.match(/onCreateTask=\{\(reqId, projectId\) => \{[\s\S]*?\n            \}\}/);
    expect(m, 'onCreateTask handler not found').toBeTruthy();
    const handler = m![0];
    const closeIdx = handler.indexOf('handleCloseDetail()');
    const openIdx = handler.indexOf('setShowCreateTask(true)');
    expect(closeIdx).toBeGreaterThan(-1);
    expect(openIdx).toBeGreaterThan(closeIdx);
  });

  it('SearchModal portal 到 body 且用顶层档位 z-[10050]', () => {
    expect(searchSrc).toContain('createPortal(');
    expect(searchSrc).toContain('document.body');
    expect(searchSrc).toMatch(/fixed inset-0[^"]*z-\[10050\]/);
  });
});

/**
 * Owner 2026-12-26：离开 Work（导航去其他页面）必须关掉需求/任务详情弹窗。
 * Work 页是 keep-mounted（PageSlot display:none），state 不主动清就会在
 * 回来时弹出过期的详情。URL 是唯一事实源：离开 item 层 → 关闭。
 * 例外：带 openTask / openRequirement 意图的「进入 Work」导航不关（随后会重开）。
 *
 * 本测试钉住源码形状：删掉 onHashChange / markus:navigate 里的关闭分支
 * 会在这里红。
 */
describe('离开 Work 关闭详情弹窗（URL 是唯一事实源）', () => {
  /** 取 onHashChange 的 !route.pageIsWork 分支文本。 */
  function hashChangeAwayBranch(): string {
    const m = workSrc.match(/const onHashChange = \(\) => \{[\s\S]*?\n    \};/);
    if (!m) throw new Error('onHashChange not found');
    const fn = m[0];
    const b = fn.match(/if \(!route\.pageIsWork\) \{[\s\S]*?\n      \}/);
    if (!b) throw new Error('!route.pageIsWork branch not found');
    return b[0];
  }

  /** 取 markus:navigate handler 的关闭分支文本。 */
  function navHandlerAwayBranch(): string {
    const m = workSrc.match(/const handler = async \(e: Event\)[\s\S]*?\n    \};/);
    if (!m) throw new Error('markus:navigate handler not found');
    const fn = m[0];
    const b = fn.match(/if \(targetPage !== PAGE\.WORK[\s\S]*?\n      \}/);
    if (!b) throw new Error('navigate-away close branch not found');
    return b[0];
  }

  const CLOSE_CALLS = [
    'setSelectedTask(null)',
    'setSelectedReq(null)',
    "setRightDetailMode('closed')",
    'setMobileShowDetail(false)',
  ];

  it('hashchange 离开 Work：关任务/需求详情 + 右栏详情 + 移动端详情', () => {
    const branch = hashChangeAwayBranch();
    // 只在「上一页是 Work」时关（进入 Work 的深链不该被误关）
    expect(branch).toContain('prevHashPageRef.current === PAGE.WORK');
    for (const call of CLOSE_CALLS) expect(branch).toContain(call);
  });

  it('markus:navigate 离开 Work：同样关闭，且带 open 意图的进入不误关', () => {
    const branch = navHandlerAwayBranch();
    expect(branch).toContain('prevHashPageRef.current === PAGE.WORK');
    // 例外：openTask / openRequirement 的导航随后会重开详情
    expect(branch).toContain('!detail.params?.openTask');
    expect(branch).toContain('!detail.params?.openRequirement');
    for (const call of CLOSE_CALLS) expect(branch).toContain(call);
  });

  it('页内 Work→Work 转移不关详情（keepItemDetail 语义保留）', () => {
    // selectProject / selectAllProjects 的 keepItemDetail 分支仍在
    expect(workSrc).toMatch(/keepItemDetail: true/);
    // hashchange 的 pageIsWork 分支不再无条件清空详情
    const fn = workSrc.match(/const onHashChange = \(\) => \{[\s\S]*?\n    \};/)![0];
    const workBranch = fn.slice(fn.indexOf('prevHashPageRef.current = PAGE.WORK;'));
    expect(workBranch).not.toContain('setSelectedTask(null)');
  });
});