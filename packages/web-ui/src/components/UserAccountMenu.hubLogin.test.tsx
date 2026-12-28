/**
 * Guard: the popover's disconnected Hub row is a sign-in entry, not a dead link.
 *
 * Contract:
 *   - Not connected: the row reads "Sign in to Markus Hub" ⇒ clicking it starts
 *     the Hub sign-in flow on the spot (`ensureHubAuth({ force: true })`, so a
 *     stale cached JWT is dropped first). It must NOT bounce the user to
 *     Settings → Account for a second click.
 *   - Connected: clicking the row still re-validates the session and opens
 *     Settings → Account.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  ensureHubAuth: vi.fn(async () => {}),
  refresh: vi.fn(),
  connected: false,
  user: null as { username: string } | null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../api', () => ({
  hubApi: { getUrl: () => 'https://hub.example/' },
  api: {},
  getHubUser: vi.fn(),
  validateHubSession: vi.fn(),
  ensureHubAuth: mocks.ensureHubAuth,
}));
vi.mock('../hooks/useHubAccount', () => ({
  useHubAccount: () => ({
    connected: mocks.connected,
    user: mocks.user,
    credits: null,
    refresh: mocks.refresh,
  }),
}));
vi.mock('../hooks/useElectron', () => ({ openExternal: vi.fn() }));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('../navBus', () => ({ navBus: { navigate } }));

import { UserAccountMenu } from './UserAccountMenu.tsx';

const AUTH_USER = { id: 'u1', name: 'owner', email: 'o@example.com', role: 'owner', orgId: 'org1' };

function renderAndOpenPopover(): void {
  render(<UserAccountMenu authUser={AUTH_USER} />);
  fireEvent.click(screen.getByTitle('owner'));
}

beforeEach(() => {
  mocks.ensureHubAuth.mockClear();
  mocks.refresh.mockClear();
  navigate.mockClear();
  mocks.connected = false;
  mocks.user = null;
});

describe('UserAccountMenu Hub row', () => {
  it('not connected: clicking the row starts Hub sign-in with force', () => {
    renderAndOpenPopover();
    const row = screen.getByText('sidebar.hubDisconnected').closest('button');
    expect(row).not.toBeNull();
    fireEvent.click(row!);
    expect(mocks.ensureHubAuth).toHaveBeenCalledTimes(1);
    expect(mocks.ensureHubAuth).toHaveBeenCalledWith({ force: true });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('connected: clicking the row re-validates and opens Settings → Account', () => {
    mocks.connected = true;
    mocks.user = { username: 'owner' };
    renderAndOpenPopover();
    const row = screen.getByText('sidebar.hubConnectedAs').closest('button');
    expect(row).not.toBeNull();
    fireEvent.click(row!);
    expect(mocks.ensureHubAuth).not.toHaveBeenCalled();
    expect(mocks.refresh).toHaveBeenCalledWith({ validate: true });
    expect(navigate).toHaveBeenCalledTimes(1);
  });
});
