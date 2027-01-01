/**
 * 探索页（StoreDiscovery）首屏加载态必须「像它将要变成的样子」：
 * 三张 featured 卡片位 + 卡片网格占位，而不是几根通用文本行。
 *
 * 起因（2027-01-01，Owner 截图）：内容没加载出来时页面上只剩几条细横条
 * （ListLoading 的文本行），布局与真实内容（大卡片 / 卡片网格）完全对不上，
 * 加上颜色在浅色主题下是白底白条 → 加载态看起来就是一张白页。
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('../src/api.ts', () => ({
  hubApi: { search: () => new Promise(() => {}), getUrl: () => '' },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: unknown) =>
      typeof o === 'string' ? o : ((o as { defaultValue?: string } | undefined)?.defaultValue ?? k),
  }),
}));

import { StoreDiscovery } from '../src/pages/StoreDiscovery.tsx';

describe('StoreDiscovery 首屏加载态', () => {
  it('渲染与真实内容同构的卡片骨架（3 个 hero + 两组卡片网格）', () => {
    const { container } = render(<StoreDiscovery onOpenType={() => {}} />);

    const hero = container.querySelectorAll('.h-44.md\\:h-52.animate-pulse');
    expect(hero.length, 'featured 区应有 3 个大卡片占位').toBe(3);

    // 两个 rail（热门趋势 / 新鲜上架）各 6 张卡片占位
    const cards = container.querySelectorAll('.asset-card.animate-pulse');
    expect(cards.length, '两个 rail 各 6 张卡片占位').toBe(12);

    // 占位必须用主题骨架色，且不得再出现 surface-elevated（浅色主题=白底白条）
    const allPulse = container.querySelectorAll('.animate-pulse');
    expect(allPulse.length).toBeGreaterThan(0);
    for (const el of allPulse) {
      expect(el.className).not.toContain('bg-surface-elevated');
    }
    const filled = [...container.querySelectorAll('[class*="bg-surface-skeleton"]')];
    expect(filled.length).toBeGreaterThanOrEqual(3 + 12);
  });
});
