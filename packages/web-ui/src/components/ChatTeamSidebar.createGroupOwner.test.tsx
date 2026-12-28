/**
 * Create-group contract (2026-12-28): an owner is required at creation time.
 * The modal must not allow Create until an agent member has been chosen as owner,
 * and the chosen ownerId must be passed to the POST callback.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import i18n from '../i18n/index.ts';
import { CreateGroupChatModal } from './ChatTeamSidebar.tsx';

const agents = [
  { id: 'agt_a', name: 'Alpha', role: 'worker', status: 'idle', teamId: null },
  { id: 'agt_b', name: 'Beta', role: 'worker', status: 'idle', teamId: null },
];

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('CreateGroupChatModal — owner is required', () => {
  it('disables Create until an agent owner is selected, then sends ownerId', async () => {
    const onCreate = vi.fn(async (
      _name: string, _memberIds: string[], _memberTypes: Record<string, string>,
      _memberNames: Record<string, string>, _ownerId: string,
    ) => {});
    render(
      <CreateGroupChatModal
        agents={agents as never}
        humans={[]}
        authUser={{ id: 'user_1', name: 'Owner', role: 'owner' } as never}
        onClose={() => {}}
        onCreate={onCreate}
      />,
    );
    const submit = screen.getByTestId('create-group-submit') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('Group name...'), { target: { value: 'Ops' } });
    fireEvent.click(screen.getByText('Alpha'));
    fireEvent.click(screen.getByText('Beta'));
    // Members exist but no owner yet: still blocked.
    expect(submit.disabled).toBe(true);

    const select = screen.getByTestId('create-group-owner-select') as HTMLSelectElement;
    expect(Array.from(select.options).map(o => o.value)).toContain('agt_a');
    expect(Array.from(select.options).map(o => o.value)).toContain('agt_b');
    fireEvent.change(select, { target: { value: 'agt_b' } });
    expect(submit.disabled).toBe(false);

    await act(async () => { fireEvent.click(submit); });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate.mock.calls[0]?.[4]).toBe('agt_b');
  });
});
