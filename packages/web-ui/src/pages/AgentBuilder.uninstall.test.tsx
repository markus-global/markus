/**
 * Builder 卸载路径 —— 审查打回项 3 的守卫（round 3）。
 *
 * 事实：`POST /api/builder/artifacts/:type/:name/uninstall` **不返回 jobId**
 * （`packages/org-manager/src/routes/skills.ts` 的 uninstallMatch 分支结尾是
 * `200 {uninstalled, type, name, removedAgents, removedTeamId}`，skill 分支里
 * `requestPathDeletion()` 的返回值被丢弃），但 skill 目录**确实**已入队后台删除。
 *
 * 所以 web-ui 这一侧不能假设该字段存在：
 *   1. 卸载成功后必须主动拉一次未完成任务（`GET /api/deletion-jobs?status=…`）才有「清理中」行；
 *      旧实现 `if (result?.jobId) track(...)` 恒假 ⇒ 该路径永远没有行、失败完全静默。
 *   2. skill 条目**不得**被提前移除：目录仍在盘，技能列表来自磁盘扫描 ⇒ 提前移除会让条目复活。
 *      旧实现 `if (jobKind !== 'skill' || !result?.jobId)` 对 skill 恒真 ⇒ 必然提前移除。
 *   3. 卸载请求本身失败时，用户必须看得见失败（notice），且条目仍在（可重试）。
 *
 * 断言全部走 `data-*` / 可见文本，不咬订阅 id 或内部字段。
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
  /** Unfinished jobs the server reports (skill directory deletion enqueued by uninstall). */
  jobs: [] as Array<Record<string, unknown>>,
  uninstall: (_type: string, _name: string): Promise<unknown> =>
    Promise.resolve({ uninstalled: true, type: 'skill', name: 'demo-skill', removedAgents: [] }),
}));

vi.mock('../api.ts', () => ({
  api: {
    builder: {
      artifacts: {
        list: async () => ({ artifacts: h.artifacts }),
        installed: async () => ({ installed: h.installed }),
        install: async () => ({}),
        uninstall: (type: string, name: string) => h.uninstall(type, name),
        delete: async () => ({ deleted: true }),
      },
    },
    agents: { list: async () => ({ agents: [] }) },
    skills: { updates: async () => ({ updates: [] }), builtin: async () => ({ skills: [] }) },
    deletionJobs: {
      list: async () => ({ jobs: h.jobs }),
      get: async (id: string) => ({ job: h.jobs.find(j => j['id'] === id) ?? h.jobs[0] }),
      retry: async (id: string) => ({ job: h.jobs.find(j => j['id'] === id) ?? h.jobs[0], status: 'pending' }),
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

const skillJob = (over: Record<string, unknown> = {}) => ({
  id: 'job_skill_1',
  orgId: 'default',
  kind: 'skill',
  status: 'running',
  teamId: null,
  agentIds: [],
  humanUserIds: [],
  paths: ['/tmp/demo-skill'],
  labels: ['demo-skill'],
  error: null,
  attempts: 0,
  leaseUntil: null,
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

describe('AgentBuilder uninstall — degradation path (backend sends no jobId)', () => {
  beforeEach(async () => {
    h.jobs = [skillJob()];
    h.uninstall = async () => ({ uninstalled: true, type: 'skill', name: 'demo-skill', removedAgents: [] });
    vi.stubGlobal('ResizeObserver', NoopResizeObserver);
    const { deletionJobStore } = await import('../lib/deletionJobStore.ts');
    deletionJobStore.reset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('tracks the enqueued skill deletion without a jobId and keeps the skill entry installed', async () => {
    await renderBuilder();

    const uninstallBtn = await screen.findByTestId('artifact-uninstall-demo-skill');
    fireEvent.click(uninstallBtn);
    // Confirm dialog → its confirm button is the only [data-confirm-button] on screen.
    await waitFor(() => expect(document.querySelector('[data-confirm-button]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-confirm-button]') as HTMLElement);

    // The row must appear even though the response had no jobId: it comes from the
    // re-entrant job-list refresh, which is the only way to see this job.
    await waitFor(() => {
      const row = document.querySelector('[data-deletion-job][data-deletion-kind="skill"]');
      expect(row).toBeTruthy();
    });

    // …and the skill entry must still be installed: its directory is still on disk,
    // so removing the card would make it reappear on the next scan.
    expect(screen.queryByTestId('artifact-uninstall-demo-skill')).toBeTruthy();
  });

  it('surfaces a failed uninstall (visible, retryable) instead of silently swallowing it', async () => {
    h.jobs = [];
    h.uninstall = async () => { throw new Error('ENOTDIR: cannot remove'); };
    await renderBuilder();

    const uninstallBtn = await screen.findByTestId('artifact-uninstall-demo-skill');
    fireEvent.click(uninstallBtn);
    await waitFor(() => expect(document.querySelector('[data-confirm-button]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-confirm-button]') as HTMLElement);

    // Failure must be visible: the notice renders the uninstall-failed copy.
    await waitFor(() => {
      expect(screen.queryByText('uninstallFailed')).toBeTruthy();
    });
    // …and the entry stays installed, so clicking uninstall again is the retry path.
    expect(screen.queryByTestId('artifact-uninstall-demo-skill')).toBeTruthy();
  });
});
