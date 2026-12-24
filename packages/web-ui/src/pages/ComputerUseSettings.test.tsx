/**
 * 设置 → Computer Use · Agent 选择器的契约守卫。
 *
 * 事故（2026-12-24，Owner 实测）：
 *  1. 只有「全选所有 Agent」，没有取消全选 —— 全选后想清空只能逐个点。
 *  2. 勾选/取消勾选后**不及时反映**：checkbox 是受控组件但 checked 只读
 *     `status.assignedAgents`，而每次点击都要等一次网络往返 + 全量 refreshStatus
 *     才翻转；请求在途期间点击看起来「没反应」，取消勾选尤其明显。
 *  3. （2026-12-24 Owner 实测，同日二次复现）取消全选后「闪烁一下又弹回全选」：
 *     根因在 api.ts 的 GET 去重缓存（3s TTL）——mutation 后的显式 refresh 命中
 *     mutation 前的缓存响应，陈旧载荷覆盖乐观更新。契约：mutation 后的
 *     refreshStatus 必须以 fresh 旁路缓存（api.test.ts 锁缓存行为，
 *     这里锁组件传参）。
 *
 * 契约：
 *  1. 全选按钮在「已全选」时变为取消全选，点击移除所有已分配的 agent。
 *  2. 单个勾选/取消在请求在途期间立即反映（乐观更新），失败时回滚并报错。
 *  3. 在途期间控件禁用（防重复提交），完成后与服务器状态收敛。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { ComputerUseSettings } from './ComputerUseSettings.tsx';
import { api } from '../api.ts';

const addSkill = vi.fn(async (_id: string, _skill: string) => ({ ok: true, skills: ['computer-use'] }));
const removeSkill = vi.fn(async (_id: string, _skill: string) => ({ ok: true, skills: [] }));
/** 记录 fresh 参数：mutation 后的 refresh 必须传 true（旁路去重缓存）。 */
const getComputerUseStatus = vi.fn(async (_fresh?: boolean) =>
  Promise.resolve(statusPayload(serverAssigned)));

const AGENTS = [
  { id: 'agt_a', name: 'Agent A', role: 'r', status: 'idle', agentRole: null, skills: [] },
  { id: 'agt_b', name: 'Agent B', role: 'r', status: 'idle', agentRole: null, skills: [] },
  { id: 'agt_c', name: 'Agent C', role: 'r', status: 'idle', agentRole: null, skills: [] },
];

/** 可变服务器状态：assignedAgents 由测试控制，refreshStatus 读它。 */
let serverAssigned: Array<{ id: string; name: string }> = [];
const statusPayload = (assigned: Array<{ id: string; name: string }>) => ({
  platformSupported: true,
  platform: 'darwin',
  assignedAgents: assigned,
  dsh: { available: true },
  skillAvailable: true,
});
/** add/remove 成功后同步服务器状态（refreshStatus 读它）。 */
let syncServer: (id: string, assigned: boolean) => void = () => {};
syncServer = (id, assigned) => {
  const rest = serverAssigned.filter((item) => item.id !== id);
  const found = AGENTS.find((a) => a.id === id);
  serverAssigned = assigned && found ? [...rest, { id, name: found.name }] : rest;
};

vi.mock('../api.ts', async () => {
  const actual = await vi.importActual<typeof import('../api.ts')>('../api.ts');
  return {
    ...actual,
    api: {
      settings: {
        getComputerUseStatus: (fresh?: boolean) => getComputerUseStatus(fresh),
        checkComputerUsePermissions: async () => ({ ok: true, accessibility: true, screenRecording: true }),
        requestComputerUsePermission: async () => ({ ok: true }),
        revealComputerUseHelper: async () => ({ ok: true }),
      },
      agents: {
        list: async () => ({ agents: AGENTS }),
        addSkill: async (id: string, skill: string) => {
          const result = await addSkill(id, skill);
          syncServer(id, true);
          return result;
        },
        removeSkill: async (id: string, skill: string) => {
          const result = await removeSkill(id, skill);
          syncServer(id, false);
          return result;
        },
      },
    },
  };
});

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
      opts && typeof opts['error'] === 'string' ? `${key}:${opts['error']}` : key,
      i18n: { language: 'zh-CN' },
    }),
  };
});

function checkedNames(): string[] {
  const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
  return boxes
    .filter((box) => box.checked)
    .map((box) => box.closest('label')!.textContent!.trim());
}

async function openDropdown() {
  render(<ComputerUseSettings />);
  await screen.findByText('computerUse.agentsTitle');
  fireEvent.click(screen.getByRole('button', { name: /computerUse\.agentsPlaceholder|computerUse\.agentsSelected/ }));
  await screen.findByRole('listbox');
}

beforeEach(() => {
  addSkill.mockClear();
  removeSkill.mockClear();
  getComputerUseStatus.mockClear();
  serverAssigned = [];
  syncServer = (id, assigned) => {
    const rest = serverAssigned.filter((item) => item.id !== id);
    const found = AGENTS.find((a) => a.id === id);
    serverAssigned = assigned && found ? [...rest, { id, name: found.name }] : rest;
  };
});

describe('ComputerUseSettings agent picker', () => {
  it('select-all fills every agent; the same button then clears all (取消全选)', async () => {
    await openDropdown();

    // 全选
    fireEvent.click(screen.getByRole('button', { name: 'computerUse.agentsSelectAll' }));
    await waitFor(() => expect(checkedNames()).toEqual(['Agent A', 'Agent B', 'Agent C']));
    expect(addSkill).toHaveBeenCalledTimes(3);

    // 全选后按钮文案变为取消全选
    const toggle = await screen.findByRole('button', { name: 'computerUse.agentsClearAll' });
    fireEvent.click(toggle);
    await waitFor(() => expect(checkedNames()).toEqual([]));
    expect(removeSkill).toHaveBeenCalledTimes(3);
  });

  it('unchecking one agent reflects immediately even while the request is in flight', async () => {
    serverAssigned = AGENTS.map((a) => ({ id: a.id, name: a.name }));
    let releaseRemove: () => void = () => {};
    removeSkill.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseRemove = resolve; }).then(() => { syncServer('agt_a', false); return { ok: true, skills: [] }; }),
    );

    await openDropdown();
    expect(checkedNames()).toEqual(['Agent A', 'Agent B', 'Agent C']);

    // 取消 A：请求挂起期间 checkbox 必须已经取消
    fireEvent.click((screen.getAllByRole('checkbox')[0]!));
    await waitFor(() => expect(checkedNames()).toEqual(['Agent B', 'Agent C']));
    expect(removeSkill).toHaveBeenCalledWith('agt_a', 'computer-use');

    releaseRemove();
    await waitFor(() => expect(checkedNames()).toEqual(['Agent B', 'Agent C']));
  });

  it('rolls back and reports an error when the toggle request fails', async () => {
    removeSkill.mockRejectedValueOnce(new Error('boom'));
    serverAssigned = AGENTS.map((a) => ({ id: a.id, name: a.name }));

    await openDropdown();
    fireEvent.click((screen.getAllByRole('checkbox')[0]!));
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(screen.getAllByRole('alert').map((el) => el.textContent).join(' ')).toContain('boom');
    // 回滚：A 重新回到勾选态
    await waitFor(() => expect(checkedNames()).toEqual(['Agent A', 'Agent B', 'Agent C']));
  });

  it('mutation-driven refreshes bypass the dedup cache (fresh=true)', async () => {
    await openDropdown();

    // 全选：mutation 后的 refresh 必须传 fresh=true（旁路 3s 去重缓存）
    fireEvent.click(screen.getByRole('button', { name: 'computerUse.agentsSelectAll' }));
    await waitFor(() => expect(addSkill).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(getComputerUseStatus).toHaveBeenLastCalledWith(true));

    // 取消全选：同样 fresh
    const toggle = await screen.findByRole('button', { name: 'computerUse.agentsClearAll' });
    fireEvent.click(toggle);
    await waitFor(() => expect(removeSkill).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(getComputerUseStatus).toHaveBeenLastCalledWith(true));
  });

  it('keeps checkboxes disabled while a save is in flight (no double submit)', async () => {
    let releaseAdd: () => void = () => {};
    addSkill.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseAdd = resolve; }).then(() => { syncServer('agt_a', true); return { ok: true, skills: ['computer-use'] }; }),
    );

    await openDropdown();
    fireEvent.click((screen.getAllByRole('checkbox')[0]!));
    await waitFor(() => {
      for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
    });
    releaseAdd();
    await waitFor(() => {
      for (const box of screen.getAllByRole('checkbox')) expect(box).toBeEnabled();
    });
  });
});