import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  captureScrollTop,
  decidePreviewLoad,
  restoreScrollTop,
  shouldEnterLoadingState,
  shouldKeepContentOnError,
} from './previewRefresh.ts';

describe('decidePreviewLoad（W11 / LN-17 就地刷新判据）', () => {
  it('首次挂载 = 换对象（允许骨架）', () => {
    expect(decidePreviewLoad(null, 'file:/a.md')).toBe('identity');
  });

  it('同一个 contentKey 重跑 = 就地刷新（不得回骨架）', () => {
    expect(decidePreviewLoad('file:/a.md', 'file:/a.md')).toBe('refresh');
  });

  it('contentKey 变化 = 换对象（允许骨架）', () => {
    expect(decidePreviewLoad('file:/a.md', 'file:/b.md')).toBe('identity');
    expect(decidePreviewLoad('file:/a.md', 'deliverable:dlv_1')).toBe('identity');
  });
});

describe('loading / error 语义表', () => {
  it('只有 identity 进 loading 骨架', () => {
    expect(shouldEnterLoadingState('identity')).toBe(true);
    expect(shouldEnterLoadingState('refresh')).toBe(false);
  });

  it('刷新失败保留旧内容（不清成 unpreviewable）', () => {
    expect(shouldKeepContentOnError('refresh')).toBe(true);
    expect(shouldKeepContentOnError('identity')).toBe(false);
  });
});

describe('scrollTop 捕获 / 还原', () => {
  it('未滚动或没有容器 → null（还原为 no-op）', () => {
    expect(captureScrollTop(null)).toBeNull();
    expect(captureScrollTop(undefined)).toBeNull();
    expect(captureScrollTop({ scrollTop: 0 })).toBeNull();
  });

  it('已滚动 → 记下位置', () => {
    expect(captureScrollTop({ scrollTop: 240 })).toBe(240);
  });

  it('还原写入 scrollTop 并报告成功', () => {
    const el = { scrollTop: 12 };
    expect(restoreScrollTop(el, 240)).toBe(true);
    expect(el.scrollTop).toBe(240);
  });

  it('没有记录 / 无容器 → 不写、不报成功', () => {
    const el = { scrollTop: 12 };
    expect(restoreScrollTop(el, null)).toBe(false);
    expect(el.scrollTop).toBe(12);
    expect(restoreScrollTop(null, 240)).toBe(false);
    expect(restoreScrollTop(el, 0)).toBe(false);
    expect(el.scrollTop).toBe(12);
  });
});

/**
 * 接线守卫：判据在此，接线在 RightPanel。删掉任何一处消费点都应变红
 * （否则纯函数全绿而界面照旧闪骨架 —— 正是这次要杜绝的「权威实现漏网」模式）。
 */
describe('RightPanel 接线守卫', () => {
  // 套件可能从仓库根或 packages/web-ui 跑，两个 cwd 都支持（readFileSync 相对 cwd 不可靠）。
  const sourcePath = [
    resolve(process.cwd(), 'packages/web-ui/src/components/RightPanel.tsx'),
    resolve(process.cwd(), 'src/components/RightPanel.tsx'),
  ].find((p) => existsSync(p));
  if (!sourcePath) throw new Error('RightPanel.tsx 没找到：接线守卫无法取证');
  const source = readFileSync(sourcePath, 'utf-8');

  it('消费 decidePreviewLoad 区分 identity / refresh', () => {
    expect(source).toContain('decidePreviewLoad(prevContentKeyRef.current, contentKey)');
  });

  it('loading 骨架只在非刷新路径被设置', () => {
    const loadingLines = source
      .split('\n')
      .filter((line) => line.includes("setPreview({ mode: 'loading' })"));
    // 只能有一处，且必须由 shouldEnterLoadingState(loadIntent) 把关：
    // 无条件设置会让每次自动刷新重新闪骨架。
    expect(loadingLines).toHaveLength(1);
    expect(loadingLines[0]).toContain('shouldEnterLoadingState(loadIntent)');
  });

  it('刷新前后捕获 / 还原滚动位置', () => {
    expect(source).toContain('captureScrollTop(contentRef.current)');
    expect(source).toContain('restoreScrollTop(contentRef.current, scrollRestoreRef.current)');
  });

  it('刷新失败不清空旧内容', () => {
    expect(source).toContain('shouldKeepContentOnError(loadIntent)');
  });
});
