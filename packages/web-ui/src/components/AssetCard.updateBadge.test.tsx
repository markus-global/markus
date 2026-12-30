/**
 * 资产卡的「有可用更新」状态。
 *
 * 已装副本比可用版本旧时，卡片必须给出可操作信号（琥珀徽标，钩子
 * `data-card-update`），不能仍画成「已安装」的绿勾 —— 那是假话，用户看不到
 * 可升级提示（老板 12-30 截图：内置 Chrome 开发者工具 v1.1.0 + 绿勾）。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import React from 'react';
import { render } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { AssetCard } from './AssetCard.tsx';
import zhStore from '../locales/zh-CN/store.json';
import zhCommon from '../locales/zh-CN/common.json';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    defaultNS: 'store',
    ns: ['store', 'common'],
    resources: { 'zh-CN': { store: zhStore, common: zhCommon } },
    interpolation: { escapeValue: false },
  });
});

describe('AssetCard · 有可用更新', () => {
  it('updateAvailable → 画更新徽标，不画「已安装」绿勾', () => {
    const { container } = render(
      <AssetCard
        type="skill"
        name="Chrome 开发者工具"
        version="1.1.0"
        installed
        updateAvailable
        updateLabel="有可用更新"
        hideStats
      />,
    );
    const badge = container.querySelector('[data-card-update]');
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toContain('有可用更新');
    // 绿勾是 <svg><polyline points="20 6 9 17 4 12"/></svg> —— 有更新时不能出现
    expect(container.querySelectorAll('svg polyline')).toHaveLength(0);
  });

  it('已安装且最新 → 仍画绿勾，没有更新徽标', () => {
    const { container } = render(
      <AssetCard type="skill" name="Git" version="1.0.0" installed hideStats />,
    );
    expect(container.querySelector('[data-card-update]')).toBeNull();
    expect(container.querySelectorAll('svg polyline')).toHaveLength(1);
  });

  it('未安装（cornerLabel）→ 不发生冲突：既不画更新徽标也不画绿勾', () => {
    const { container } = render(
      <AssetCard type="skill" name="New" version="1.0.0" cornerLabel="内置" hideStats />,
    );
    expect(container.querySelector('[data-card-update]')).toBeNull();
    expect(container.textContent).toContain('内置');
  });
});
