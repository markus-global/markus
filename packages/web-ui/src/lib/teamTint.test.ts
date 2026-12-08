import { describe, expect, it } from 'vitest';
import { TEAM_TINT_COUNT, teamTintIndex, teamTintStyle } from './teamTint.ts';

describe('teamTint', () => {
  it('同一个 teamId 永远得到同一个颜色（稳定，跨刷新不漂）', () => {
    const ids = ['team_add89e9901b97bce3a50abae', 'team_bf191240a8d6c8b0e791b89', 'team_6e8fe37fc2be0c6f384ddafe'];
    for (const id of ids) {
      expect(teamTintIndex(id)).toBe(teamTintIndex(id));
      expect(teamTintStyle(id)).toEqual(teamTintStyle(id));
    }
  });

  it('索引落在候选色范围内', () => {
    for (let i = 0; i < 200; i += 1) {
      const idx = teamTintIndex(`team_${i}`);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(TEAM_TINT_COUNT);
    }
  });

  it('真实团队 id 能分散到多个颜色（不是全撞一个桶）', () => {
    const ids = [
      'team_add89e9901b97bce3a50abae', 'team_bf191240a8d6c8b0e791b89',
      'team_6e8fe37fc2be0c6f384ddafe', 'team_021e2e639230fcee79235347',
      'team_872f0c46c9f553cc29ea6b1e', 'team_97546a5151c8b609f3bd4f07',
      'team_34ede7e64978677c2bd505ee', 'team_9959304eb01f4b72d50b1a81',
      'team_42ae134f32cc420190204546', 'team_654d0daaff5fd6cf9816dcea',
    ];
    expect(new Set(ids.map(teamTintIndex)).size).toBeGreaterThanOrEqual(4);
  });

  it('只产出背景色，不写描边也不写 className（W47）', () => {
    const style = teamTintStyle('team_add89e9901b97bce3a50abae');
    expect(style.backgroundColor).toMatch(/^rgba\(/);
    // W47（Owner）：展开的团队只靠底色区分，不再有 inset 描边 ——
    // 描边会让整块看起来等于「团队有边框」，且与选中态的主题色 ring 抢注意力。
    expect(style).not.toHaveProperty('boxShadow');
  });
});
