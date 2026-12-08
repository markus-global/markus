/**
 * W15 守卫（review-report §五 W15 / findings-1~4）。
 *
 * 每一条都对应一个「权威实现漏网」或「事实双写」的复发点。守卫分两类：
 *   ① 源码不变量（readFileSync + 断言）——把「只有一个出口」变成可机读判据；
 *   ② 行为断言（renderHook / 纯函数）——证明分叉真的分叉。
 * 证伪口径：把对应源文件 checkout 回 base（400034cb）再跑本文件，应逐条变红。
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const read = (...p: string[]) => readFileSync(join(SRC, ...p), 'utf8');

describe('W15(RI-3) 主题订阅单一出口', () => {
  it('HtmlPreview 订阅 useIsDarkMode，不再嗅探 documentElement 快照', () => {
    const body = read('components', 'ContentRenderer.tsx');
    expect(body).toContain("from '../lib/useDarkMode.ts'");
    expect(body).toContain('const dark = useIsDarkMode();');
    // memo 依赖必须含 dark —— 否则切主题不重渲（原缺陷）
    expect(body).toContain('[content, dark]');
    // 旧的快照嗅探必须清零
    expect(body).not.toContain("document.documentElement.classList.contains('dark')");
  });

  it('MermaidBlock 复用同一模块，不再保留本地副本', () => {
    const body = read('components', 'MermaidBlock.tsx');
    expect(body).toContain("from '../lib/useDarkMode.ts'");
    expect(body).not.toContain('function useIsDarkMode()');
    expect(body).not.toContain('function subscribeToTheme');
  });

  it('lib/useDarkMode.ts 是唯一订阅点（cyberpunk/mono 归深色）', () => {
    const body = read('lib', 'useDarkMode.ts');
    expect(body).toContain('export function useIsDarkMode');
    expect(body).toContain("classList.contains('cyberpunk')");
    expect(body).toContain("classList.contains('mono')");
  });
});

describe('W15(RI-9) 模型列表：错误独立态 + 截断不静默', () => {
  const body = read('components', 'ChatModelMenu.tsx');
  it('加载失败是独立 error 态，有 retry，且不与空态同屏', () => {
    expect(body).toContain('const [error, setError] = useState(false);');
    expect(body).toContain("chatModel.loadFailed");
    expect(body).toContain("common:retry");
    // 空态必须被 error 收口（互斥）
    expect(body).toContain('{!loading && !error && filtered.length === 0 && (');
  });
  it('截断发生在过滤后，并如实提示隐藏条数', () => {
    expect(body).not.toContain('slice(0, 80)');
    expect(body).toContain('MODEL_DISPLAY_LIMIT');
    expect(body).toContain('hiddenCount');
    expect(body).toContain('chatModel.truncated');
  });
});

describe('W15(RI-19) 兜底文案走 i18n', () => {
  it('chatChips lib 不再硬编码英文兜底词（由调用方传入）', () => {
    expect(read('lib', 'chatChips.ts')).not.toMatch(/['"]Context['"]/);
  });
  it('Team 两处 chip 入口都传 t(chatChip.defaultLabel)', () => {
    const body = read('pages', 'Team.tsx');
    const hits = body.split("t('chatChip.defaultLabel')").length - 1;
    expect(hits).toBeGreaterThanOrEqual(2);
  });
  it('CommentInput 提及候选的 type 原词走 i18n', () => {
    const body = read('components', 'CommentInput.tsx');
    expect(body).not.toContain('c.subtitle ?? c.type');
    expect(body).toContain('commentInput.mentionType.${c.type}');
  });
});

describe('W15(LN-22) pageElements 依赖回真', () => {
  const body = read('App.tsx');
  it('theme.setMode 收进 ref，memo 恢复完整依赖且无 eslint-disable', () => {
    expect(body).toContain('themeSetModeRef.current = theme.setMode;');
    expect(body).toContain('}, [currentUser, theme.mode, isMobile]);');
  });
});

describe('W15(LN-25) L1 选中态收成一处语义 token', () => {
  it('人类 DM 选中走 l1SelectedClass(kind=human)，不再自写选中三元', () => {
    const body = read('components', 'ChatTeamSidebar.tsx');
    // 语义令牌的唯一出口（W19：默认选中态改走主题色 brand，与「组底色 / 哈希色」区分开）
    expect(body).toContain(": kind === 'human' ? 'bg-green-500/15' : 'bg-brand-500/15 ring-1 ring-inset ring-brand-500/25')");
    // 消费点走同一函数
    expect(body).toContain("l1SelectedClass(chatMode === 'dm' && activeDmUserId === h.id, 'human')");
    // 旧的「自写 focused 三元」必须清零（第三个选中色写点已删）
    expect(body).not.toContain("? (focused ? 'bg-brand-500/25 ring-1 ring-inset ring-brand-500/40' : 'bg-green-500/15')");
  });

  it('W36：移动端不渲染 L1 选中态（移动端 L1 与主体是不同页面，高亮没有指代对象）', () => {
    const body = read('components', 'ChatTeamSidebar.tsx');
    const idx = body.indexOf('const l1SelectedClass');
    expect(idx, '找不到 l1SelectedClass').toBeGreaterThan(-1);
    const seg = body.slice(idx, idx + 400);
    // 移动端必须短路退出（不是「加个透明类名」——那样 hover/ring 还会漏出来）
    expect(seg, '移动端必须在 l1SelectedClass 里短路').toContain("if (isMobile) return '';");
    // 桌面语义不能被顺手删掉：列表与主体同屏时，高亮标识主体属于哪个 item
    expect(seg, '桌面选中类名被误删').toContain('bg-brand-500/15 ring-1 ring-inset ring-brand-500/25');
    // 乐观高亮在移动端不渲染，就不该白跑一次 flushSync
    const m = body.indexOf('const markOptimisticSelection');
    expect(body.slice(m, m + 300), '移动端乐观高亮应直接 return').toContain('if (isMobile) return;');
  });
});

describe('W15(MB-9) Electron 窄窗不落移动分支', () => {
  it('判定收口在 useIsMobile 一处，App 重定向同源', () => {
    const hook = read('hooks', 'useIsMobile.ts');
    expect(hook).toContain("import { isElectron } from './useElectron.ts'");
    expect(hook).toContain('return forceDesktop || isElectron() ? false : mediaResult;');
    expect(read('App.tsx')).toContain('if (!isElectron() && typeof window !== \'undefined\'');
  });

  it('同一断点：浏览器窄视口 → true；Electron 窄窗 → false', () => {
    const origMatchMedia = window.matchMedia;
    const origDesktop = (window as unknown as { markusDesktop?: unknown }).markusDesktop;
    try {
      window.matchMedia = ((q: string) => ({
        matches: true, media: q, onchange: null,
        addEventListener() {}, removeEventListener() {},
        addListener() {}, removeListener() {},
        dispatchEvent() { return false; },
      })) as unknown as typeof window.matchMedia;

      delete (window as unknown as { markusDesktop?: unknown }).markusDesktop;
      expect(renderHook(() => useIsMobileHook()).result.current).toBe(true);

      (window as unknown as { markusDesktop?: unknown }).markusDesktop = {};
      expect(renderHook(() => useIsMobileHook()).result.current).toBe(false);
    } finally {
      window.matchMedia = origMatchMedia;
      if (origDesktop === undefined) delete (window as unknown as { markusDesktop?: unknown }).markusDesktop;
      else (window as unknown as { markusDesktop?: unknown }).markusDesktop = origDesktop;
    }
  });
});

describe('W15(RI-19 行为) 无 label 的 wire chip 被丢弃而非英文兜底', () => {
  it('normalizeSentChips 丢弃缺 label 的放置', async () => {
    const { normalizeSentChips } = await import('./chatChips.ts');
    const kept = normalizeSentChips([
      { kind: 'file', label: 'a.md', offset: 0, length: 4 },
      { kind: 'file', offset: 4, length: 4 },
    ]);
    expect(kept).toHaveLength(1);
    expect(kept![0]!.label).toBe('a.md');
  });
});

// 静态导入放在末尾以避免与上方 matchMedia 桩的顺序耦合。
import { useIsMobile as useIsMobileHook } from '../hooks/useIsMobile.ts';

afterEach(() => {
  vi.restoreAllMocks();
});
