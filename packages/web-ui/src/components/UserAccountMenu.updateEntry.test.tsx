/**
 * Guard: the account-popover update entry must never be a dead button.
 *
 * 事故（2026-12-24，Owner 实测 0.12.8-rc.3，跑在 /Applications 之外）：主进程
 * 判定 updater `not-installed`，`checkForUpdatesNow` 静默返回、不发布任何状态；
 * 浮窗入口却仍渲染可点的「检查更新」——点击后无文案变化、无提示、无禁用态。
 *
 * 契约：
 *  1. 主进程声明 `unsupportedReason` ⇒ 入口禁用，文案改为「自动更新不可用」，
 *     title 给出原因（not-installed / unpackaged / 其余泛化）。
 *  2. updater 可用（reason 为 null）⇒ 入口可点，点击调用 `checkForUpdates`。
 *
 * 证伪：把 UserAccountMenu.tsx checkout 回 base 再跑，两条都应变红。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { UserAccountMenu } from './UserAccountMenu.tsx';
import type { DesktopUpdateState } from '../hooks/useDesktopUpdateState.ts';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../api', () => ({
  hubApi: { getUrl: () => 'https://hub.example/' },
  api: {},
  getHubUser: vi.fn(),
  validateHubSession: vi.fn(),
}));
vi.mock('../hooks/useHubAccount', () => ({
  useHubAccount: () => ({ connected: true, user: { username: 'owner' }, credits: null, refresh: vi.fn() }),
}));
vi.mock('../hooks/useElectron', () => ({ openExternal: vi.fn() }));

const checkForUpdates = vi.fn(async () => ({}));

function setDesktopUpdateState(state: DesktopUpdateState | null): void {
  (window as unknown as { markusDesktop: unknown }).markusDesktop = {
    isMAS: false,
    getUpdateState: async () => state,
    onUpdateState: () => () => {},
    installUpdate: async () => ({ ok: true }),
    checkForUpdates,
  };
}

const BASE = { version: null, percent: null, error: null };

async function openPopoverAndFindUpdateEntry(): Promise<HTMLElement> {
  render(<UserAccountMenu authUser={{ id: 'u1', name: 'owner', email: 'o@example.com', role: 'owner', orgId: 'org1' }} />);
  fireEvent.click(screen.getByTitle('owner'));
  // The hook reads getUpdateState() asynchronously; findBy* retries until the
  // entry renders — same path the real popover takes.
  return screen.findByText(/^common:update\./) as Promise<HTMLElement>;
}

beforeEach(() => {
  checkForUpdates.mockClear();
});

afterEach(() => {
  delete (window as unknown as { markusDesktop?: unknown }).markusDesktop;
});

describe('UserAccountMenu update entry', () => {
  it('unsupported device: disabled entry that says so, with the reason as tooltip', async () => {
    setDesktopUpdateState({ ...BASE, phase: 'idle', unsupportedReason: 'not-installed' });
    const entry = await openPopoverAndFindUpdateEntry();
    expect(entry.textContent).toBe('common:update.unavailable');
    const button = entry.closest('button');
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('title')).toBe('common:update.whyNotInstalled');
  });

  it('unpackaged dev build: the unpackaged reason, not the generic one', async () => {
    setDesktopUpdateState({ ...BASE, phase: 'idle', unsupportedReason: 'unpackaged' });
    const entry = await openPopoverAndFindUpdateEntry();
    expect(entry.textContent).toBe('common:update.unavailable');
    expect(entry.closest('button')?.getAttribute('title')).toBe('common:update.whyUnpackaged');
  });

  it('updater available: the entry is clickable and asks the main process to check', async () => {
    setDesktopUpdateState({ ...BASE, phase: 'idle', unsupportedReason: null });
    const entry = await openPopoverAndFindUpdateEntry();
    expect(entry.textContent).toBe('common:update.check');
    const button = entry.closest('button');
    expect(button?.disabled).toBe(false);
    fireEvent.click(button!);
    await vi.waitFor(() => expect(checkForUpdates).toHaveBeenCalledTimes(1));
  });
});