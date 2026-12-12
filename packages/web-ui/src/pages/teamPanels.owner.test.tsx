/**
 * 群「负责人（owner）」选择器契约守卫。
 *
 * 事故背景（D4 / T7）：群消息「谁该回」过去没有数据答案，只能兜底成「全员」。
 * 现在 owner 由后端 `group_chat_members.role` 决定，界面只读 `ownerId`、只经
 * `onSetOwner → PATCH /group-chats/:id {ownerId}` 这一条写通道。
 *
 * 钉死的行为：
 *  1. 无 owner（null）是合法状态，必须显式提示，**不静默兜底**。
 *  2. 只有 agent 能当负责人（human 不欠 agent 回合）—— human 不进候选。
 *  3. 选中 agent → onSetOwner(agentId)；选「无负责人」→ onSetOwner(null)（清空而非省略）。
 *  4. owner 已设 → 不显示空提示，且对应成员带有「负责人」徽标。
 */
import { describe, expect, it, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { GroupMemberPanel } from './teamPanels.tsx';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { translation: {} } },
    interpolation: { escapeValue: false },
  });
});

const members = [
  { id: 'agt_a', name: 'Alpha', type: 'agent' as const },
  { id: 'agt_b', name: 'Beta', type: 'agent' as const },
  { id: 'human_1', name: 'Dana', type: 'human' as const },
];

const baseProps = {
  members,
  candidates: [],
  memberCount: members.length,
  onClose: () => {},
  onRemoveMember: () => {},
  onAddMember: () => {},
};

describe('GroupMemberPanel — 群负责人选择器', () => {
  it('无 owner 时显示明确「本群无负责人」提示，select 值为空', () => {
    render(<GroupMemberPanel {...baseProps} ownerId={null} onSetOwner={() => {}} />);
    expect(screen.getByTestId('group-owner-empty')).toBeTruthy();
    expect((screen.getByTestId('group-owner-select') as HTMLSelectElement).value).toBe('');
  });

  it('只有 agent 进候选：human 不在 owner 选项里', () => {
    render(<GroupMemberPanel {...baseProps} ownerId={null} onSetOwner={() => {}} />);
    const values = Array.from((screen.getByTestId('group-owner-select') as HTMLSelectElement).options).map(o => o.value);
    expect(values).toContain('agt_a');
    expect(values).toContain('agt_b');
    expect(values).not.toContain('human_1');
  });

  it('选中某 agent → onSetOwner(agentId)', () => {
    const onSetOwner = vi.fn();
    render(<GroupMemberPanel {...baseProps} ownerId={null} onSetOwner={onSetOwner} />);
    fireEvent.change(screen.getByTestId('group-owner-select'), { target: { value: 'agt_b' } });
    expect(onSetOwner).toHaveBeenCalledWith('agt_b');
  });

  it('选「无负责人」→ onSetOwner(null)（清空，不是省略字段）', () => {
    const onSetOwner = vi.fn();
    render(<GroupMemberPanel {...baseProps} ownerId="agt_a" onSetOwner={onSetOwner} />);
    fireEvent.change(screen.getByTestId('group-owner-select'), { target: { value: '' } });
    expect(onSetOwner).toHaveBeenCalledWith(null);
  });

  it('owner 已设 → 不显示空提示，且对应成员带「负责人」徽标', () => {
    render(<GroupMemberPanel {...baseProps} ownerId="agt_a" onSetOwner={() => {}} />);
    expect(screen.queryByTestId('group-owner-empty')).toBeNull();
    const badges = screen.getAllByTestId('group-owner-badge');
    expect(badges).toHaveLength(1);
  });
});
