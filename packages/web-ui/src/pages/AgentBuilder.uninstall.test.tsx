/**
 * Builder uninstall wiring —— 收口卡的守卫。
 *
 * 新契约（后端 `task/tsk_4c138b4cc68d0cae31674c22`，routes/skills.ts 的 uninstallMatch）：
 * `POST /builder/artifacts/:type/:name/uninstall` → 202
 * `{uninstalled, type, name, jobId: string|null, removedAgents[], removedTeamId?}`。
 *
 * 旧实现替后端补漏：响应不带 jobId，于是每次卸载都额外拉一次未完成任务列表按 label 反绑。
 * 本卡把它降级为「只有 jobId === null（降级：无 job 服务）才查一次」，并用 spy 把这条
 * 不变量钉死 —— 改回「有 jobId 也 refresh」时，`list` 调用次数断言必须红。
 *
 * 断言全部走 `data-*` / 可见文本，不咬文案、不咬内部字段名。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

const h = vi.hoisted(() => ({
  /** One installed skill artifact in "My creations". */
  artifacts: [
    {
      type: 'skill',
      name: 'demo-skill',
      meta: { displayName: 'Demo Skill', version: '1.0.0' },
      path: '/tmp/demo-skill',
      updatedAt: '2026-12-08T00:00:00.000Z',
    },
  ],
  installed: { 'skill/demo-skill': {} } as Record<string, unknown>,
  /** Unfinished jobs the server reports (only used on the degradation path). */
  jobs: [] as Array<Record<string, unknown>>,
  list: vi.fn(),
  uninstall: vi.fn(),
}));

vi.mock('../api.ts', () => ({
  api: {
    builder: {
      artifacts: {
        list: async () => ({ artifacts: h.artifacts }),
        installed: async () => ({ installed: h.installed }),
        install: async () => ({}),
        uninstall: (...args: unknown[]) => h.uninstall(...args),
        delete: async () => ({ deleted: true }),
      },
    },
    agents: { list: async () => ({ agents: [] }) },
    skills: { updates: async () => ({ updates: [] }), builtin: async () => ({ skills: [] }) },
    deletionJobs: {
      list: (...args: unknown[]) => h.list(...args),
      get: async (id: string) => ({ job: h.jobs.find(j => j['id'] === id) ?? skillJob(id) }),
      retry: async (id: string) => ({ job: h.jobs.find(j => j['id'] === id) ?? skillJob(id), status: 'pending' }),
    },
  },
  hubApi: {
    myItems: async () => ({ items: [] }),
    getUrl: () => 'https://hub.test',
    getUser: () => null,
  },
  toPackageSlug: (s: string) => s,
}));

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    // Key-echo: assertions read the key, so a missing dictionary entry can never
    // make this test pass for the wrong reason.
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

/** A realistic deletion-job payload. Note: no `attempts` / `leaseUntil` — those columns are gone. */
const skillJob = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  orgId: 'default',
  kind: 'skill',
  status: 'running',
  teamId: null,
  agentIds: [],
  humanUserIds: [],
  paths: ['/tmp/demo-skill'],
  labels: ['demo-skill'],
  error: null,
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:01.000Z',
  startedAt: null,
  finishedAt: null,
  ...over,
});

async function renderBuilder() {
  const { AgentBuilder } = await import('./AgentBuilder.tsx');
  return render(<AgentBuilder />);
}

async function triggerUninstall() {
  const uninstallBtn = await screen.findByTestId('artifact-uninstall-demo-skill');
  fireEvent.click(uninstallBtn);
  // Confirm dialog → its confirm button is the only [data-confirm-button] on screen.
  await waitFor(() => expect(document.querySelector('[data-confirm-button]')).toBeTruthy());
  fireEvent.click(document.querySelector('[data-confirm-button]') as HTMLElement);
}

describe('AgentBuilder uninstall — binds from the 202 jobId', () => {
  beforeEach(async () => {
    h.jobs = [];
    h.list.mockReset();
    h.list.mockResolvedValue({ jobs: [] });
    h.uninstall.mockReset();
    vi.stubGlobal('ResizeObserver', NoopResizeObserver);
    const { deletionJobStore } = await import('../lib/deletionJobStore.ts');
    deletionJobStore.reset();
    // Subscribe once to flip the store's `recovered` flag (only `subscribe` sets it),
    // then settle its fire-and-forget recovery and start from zero so the assertions
    // below measure ONLY the reads the uninstall handler itself triggers.
    const unsub = deletionJobStore.subscribe(() => {});
    await deletionJobStore.recover();
    await new Promise(r => setTimeout(r, 0));
    unsub();
    deletionJobStore.reset();
    h.list.mockClear();
  });

  afterEach(async () => {
    cleanup();
    vi.unstubAllGlobals();
    const { deletionJobStore } = await import('../lib/deletionJobStore.ts');
    deletionJobStore.reset();
  });

  it('tracks the returned jobId immediately and makes NO extra job-list read', async () => {
    h.uninstall.mockResolvedValue({
      uninstalled: true,
      type: 'skill',
      name: 'demo-skill',
      jobId: 'job_live_1',
      removedAgents: [],
    });

    await renderBuilder();
    await triggerUninstall();

    // The row exists because the handler bound the jobId directly.
    await waitFor(() => {
      expect(document.querySelector('[data-deletion-job="job_live_1"]')).toBeTruthy();
    });

    // CORE INVARIANT: the 202 carried the jobId, so nothing had to be re-queried.
    // Re-introducing `refreshFromServer()` on this path makes this assertion red.
    expect(h.list).not.toHaveBeenCalled();

    // A skill's directory is still on disk until its job finishes ⇒ the entry stays
    // installed (GET /api/skills would otherwise resurrect it on the next scan).
    expect(screen.queryByTestId('artifact-uninstall-demo-skill')).toBeTruthy();
  });

  it('reads the job list exactly once only when the response reports jobId: null (degradation path)', async () => {
    h.uninstall.mockResolvedValue({
      uninstalled: true,
      type: 'skill',
      name: 'demo-skill',
      jobId: null,
      removedAgents: [],
    });
    h.list.mockResolvedValue({ jobs: [skillJob('job_deg_1')] });

    await renderBuilder();
    await triggerUninstall();

    // No jobId ⇒ the handler asks the list once and binds by the write-once label.
    await waitFor(() => {
      expect(document.querySelector('[data-deletion-job="job_deg_1"]')).toBeTruthy();
    });
    expect(h.list).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('artifact-uninstall-demo-skill')).toBeTruthy();
  });

  it('surfaces a failed uninstall (visible, retryable) instead of silently swallowing it', async () => {
    h.uninstall.mockRejectedValue(new Error('ENOTDIR: cannot remove'));

    await renderBuilder();
    await triggerUninstall();

    await waitFor(() => {
      expect(screen.queryByText('uninstallFailed')).toBeTruthy();
    });
    expect(screen.queryByTestId('artifact-uninstall-demo-skill')).toBeTruthy();
    // A failed request never touches the job list.
    expect(h.list).not.toHaveBeenCalled();
  });
});
