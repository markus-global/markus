/**
 * 「连接 Markus Hub」必须走唯一的登录通道（ensureHubAuth），不得手拼 Hub 页面 URL。
 *
 * 事故（2026-11-30）：Windows 桌面「设置 → 账户」的连接按钮打开了
 * `https://www.markus.global/auth/login?redirect=markus://auth`。Hub 上**不存在**
 * `/auth/login`——Hub 的登录页是 SPA 路由 `/login`，而 `/auth/*` 被 Vercel 重写到
 * serverless 函数，函数包里没有 SPA build，于是生产上直接回 503
 * 「Client build is missing on this deployment.」，浏览器停在一页纯文本报错。
 *
 * 咬人的是行为：点按钮时 `ensureHubAuth({ force: true })` 必须被调用一次，且
 * 不允许出现任何 `/auth/login` 的地址。把实现改回 `openExternal(hubLoginUrl(...))`
 * 时本文件变红（撤修复验证过）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import i18n from '../src/i18n/index.ts';

const ensureHubAuth = vi.fn(async () => {});
const openExternalSpy = vi.fn();

vi.mock('../src/api.ts', () => ({
  api: {
    hubOrgs: {
      mine: async () => ({ orgs: [] }),
      invitations: async () => ({ invitations: [] }),
    },
  },
  hubApi: {
    getUrl: () => 'https://www.markus.global',
    user: { plan: async () => ({}) },
  },
  getHubUser: () => null,
  getHubToken: () => null,
  ensureHubAuth: (...args: unknown[]) => ensureHubAuth(...(args as [])),
}));

vi.mock('../src/hooks/useElectron.ts', () => ({
  openExternal: (...args: unknown[]) => openExternalSpy(...(args as [])),
}));

const { OrgSummarySection } = await import('../src/components/OrgAccountSection.tsx');

beforeEach(async () => {
  await i18n.changeLanguage('en');
  ensureHubAuth.mockClear();
  openExternalSpy.mockClear();
});

describe('账户页 · 连接 Markus Hub', () => {
  it('uses the session-based connect flow instead of a hand-built /auth/login URL', async () => {
    render(<OrgSummarySection />);

    const button = await screen.findByRole('button', { name: /connect markus hub/i });
    await userEvent.click(button);

    await waitFor(() => expect(ensureHubAuth).toHaveBeenCalledTimes(1));
    expect(ensureHubAuth.mock.calls[0]?.[0]).toEqual({ force: true });

    // Hub 上不存在 /auth/login：任何被打开的地址都不得包含它。
    const opened = openExternalSpy.mock.calls.map((c) => String(c[0]));
    expect(opened.filter((u) => u.includes('/auth/login'))).toEqual([]);
  });
});
