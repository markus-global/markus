/**
 * W10(MB-3) 守卫：移动端触控热区 ≥44×44px（WCAG 2.5.5 / review MB-3）。
 *
 * ── 这道守卫要防的是什么 ────────────────────────────────────────────────────
 * 手机最高频的图标按钮（Team L3 返回/更多、L2 返回、composer 工具键、
 * Work 详情返回）此前只有 28–32px 点击区——桌面密度直接搬上手机，误触相邻
 * 区域概率高。机制：index.css 单点定义 .touch-hot（::before 扩热区到
 * max(100%,44px)、不占布局尺寸、仅 ≤767px 生效），调用点只挂类名。
 * 守卫断言「定义存在 + 每个调用点都挂了」——删任何一边都红。
 *
 * 证伪（实测见 t7-w10-fix-report.md）：git checkout 基线 Team.tsx/Work.tsx
 * → 调用点断言红；恢复 → 绿。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', '..', 'src');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

/** 从锚点起取窗口文本，断言其中含 touch-hot（按钮开标签都在锚点附近）。 */
function expectHotAfter(src: string, anchor: string, label: string, win = 420) {
  const idx = src.indexOf(anchor);
  expect(idx, `${label}: 锚点未找到`).toBeGreaterThan(-1);
  expect(src.slice(idx, idx + win), `${label}: 缺 touch-hot`).toContain('touch-hot');
}

describe('W10(MB-3) 触控热区', () => {
  it('index.css 单点定义：::before 扩至 ≥44×44 且仅在移动断点块内', () => {
    const css = read('index.css');
    expect(css).toContain('.touch-hot::before');
    expect(css).toContain('max(100%, 44px)');
    const blockIdx = css.indexOf('.touch-hot::before');
    expect(css.lastIndexOf('@media (max-width: 767px)', blockIdx)).toBeGreaterThan(-1);
  });

  it('Team L3 头部返回/更多按钮挂 touch-hot', () => {
    const team = read(join('pages', 'Team.tsx'));
    expectHotAfter(team, 'window.location.hash = mobileChatBackHash;', 'Team L3 返回');
    expectHotAfter(team, 'setShowMoreMenu(o => !o)', 'Team L3 更多');
  });

  it('W32：移动端 L2 团队页已移除（点团队行直进群聊，旧 #team/t 重定向）', () => {
    const team = read(join('pages', 'Team.tsx'));
    // L2 渲染块及其三个返回调用点已整体删除（split 只剩 1 段 = 无调用点）。
    expect(team.split('window.location.hash = PAGE.TEAM; }}').length).toBe(1);
    // 不再有「进 L2」的入口函数；移动端点团队行 = 直接进群聊。
    expect(team).not.toContain('enterMobileTeam');
    expect(team).toContain('if (isMobile) enterMobileDetail();');
  });

  it('Team composer 工具键（附件/停止/发送 compact 档）挂 touch-hot', () => {
    const team = read(join('pages', 'Team.tsx'));
    expectHotAfter(team, "compactComposer ? 'p-1.5 touch-hot'", 'composer 附件键');
    expectHotAfter(team, "'w-8 h-8 rounded-full flex items-center justify-center touch-hot' : 'px-3 py-2.5 rounded-xl'} bg-red-600", 'composer 停止键');
    expectHotAfter(team, "'w-8 h-8 rounded-full flex items-center justify-center touch-hot bg-brand-600", 'composer 发送键');
  });

  it('W35：移动端团队行右侧箭头独立可点（只展开/收起，绝不进群聊）', () => {
    const src = read(join('components', 'ChatTeamSidebar.tsx'));
    // 用真实 JSX 属性定位（注释里也提到了这个属性名，用裸字符串会被注释骗到）。
    const idx = src.indexOf('data-team-toggle={tid}');
    expect(idx, '找不到独立展开箭头按钮').toBeGreaterThan(-1);
    // 移动端专用：桌面右侧已是 hover 齿轮，两个按钮会重叠。
    expect(src.slice(Math.max(0, idx - 400), idx)).toContain('isMobile && totalAgents > 0');
    const seg = src.slice(idx, idx + 700);
    expect(seg, '缺 aria-expanded（状态要对读屏可见）').toContain('aria-expanded');
    expect(seg, '缺 44px 触控热区').toContain('touch-hot');
    expect(seg, '点箭头必须只切换展开').toContain('toggleTeam(tid)');
    // 回归：这块曾经因为「整行点击=展开+进群聊」导致想展开却误入群聊。
    expect(seg, '箭头不得触发进群聊').not.toContain('onSelectTeam');
  });

  it('W37：移动端团队 item 只展开/收起，进群聊走组内「团队群聊」行', () => {
    const src = read(join('components', 'ChatTeamSidebar.tsx'));
    // ① 团队行 onClick 在移动端必须短路退出（不是「再调 onSelectTeam」——那正是误入群聊的成因）
    const rowShortCircuit = src.indexOf(
      'if (isMobile) {\n                if (totalAgents > 0) toggleTeam(tid);\n                return;\n              }',
    );
    expect(rowShortCircuit, '团队行移动端短路缺失：点团队 item 会再次进群聊').toBeGreaterThan(-1);
    // ② 展开区必须有「团队群聊」入口，它是移动端进群聊的唯一路径
    const chatIdx = src.indexOf('data-team-chat={tid}');
    expect(chatIdx, '缺组内「团队群聊」入口').toBeGreaterThan(-1);
    expect(src.slice(chatIdx, chatIdx + 400), '群聊行必须走 onSelectChannel').toContain('onSelectChannel');
  });

  it('Work 详情返回按钮（两处 isMobile 分支）挂 touch-hot', () => {
    const work = read(join('pages', 'Work.tsx'));
    const hits = work.match(/className="touch-hot text-fg-secondary hover:text-fg-primary transition-colors p-1 -ml-1 shrink-0"/g);
    expect(hits?.length).toBe(2);
  });
});