import { describe, it, expect, vi } from 'vitest';
import { createProjectTools, type ProjectToolsContext } from '../src/tools/project-tools.js';

function createMockContext(overrides?: Partial<ProjectToolsContext>): ProjectToolsContext {
  return {
    agentId: 'agt_test',
    orgId: 'org_default',
    webUiBaseUrl: 'http://localhost:3000',
    projectService: {
      listProjects: vi.fn(() => [
        { id: 'proj_001', name: 'Web App', description: 'Main project', status: 'active', teamIds: ['team_001'] },
      ]),
      getProject: vi.fn((id: string) => {
        if (id === 'proj_missing') return undefined;
        return {
          id,
          name: 'Web App',
          description: 'Main project',
          status: 'active',
          repositories: [{ localPath: '/repo', defaultBranch: 'main', role: 'primary' }],
          teamIds: ['team_001'],
          governancePolicy: { enabled: true, defaultTier: 'standard' },
          knowledgeBasePaths: ['/kb/web-app'],
        };
      }),
      createProject: vi.fn((opts) => ({
        id: 'proj_new',
        name: opts.name,
        status: 'active',
      })),
      updateProject: vi.fn((id, data) => ({
        id,
        name: data.name ?? 'Web App',
        status: data.status ?? 'active',
      })),
    },
    getProjectInfo: vi.fn(async (id) => {
      if (id === 'proj_missing') return null;
      return {
        id: id ?? 'proj_001',
        name: 'Web App',
        description: 'Main project',
        status: 'active',
        repositories: [{ localPath: '/repo', defaultBranch: 'main', role: 'primary' }],
        teamIds: ['team_001'],
        governancePolicy: { enabled: true, defaultTier: 'standard' },
        knowledgeBasePaths: ['/kb/web-app'],
      };
    }),
    deliverableCreate: vi.fn(async (opts) => ({
      id: 'dlv_001',
      type: opts.type,
      title: opts.title,
      status: 'active',
    })),
    deliverableSearch: vi.fn(async () => [
      { id: 'dlv_001', type: 'file', title: 'API Doc', summary: 'API reference', reference: '/docs/api.md', status: 'active', tags: ['api'] },
    ]),
    deliverableList: vi.fn(async () => [
      { id: 'dlv_001', type: 'file', title: 'API Doc', summary: 'API reference', reference: '/docs/api.md', status: 'active', tags: ['api'], updatedAt: '2024-01-01' },
    ]),
    deliverableUpdate: vi.fn(async (id) => ({ id, status: 'verified' })),
    ...overrides,
  };
}

function findTool(ctx: ProjectToolsContext, name: string) {
  const tools = createProjectTools(ctx);
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new Error(`Tool "${name}" not found. Available: ${tools.map(t => t.name).join(', ')}`);
  return tool;
}

describe('list_projects', () => {
  it('lists all projects', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'list_projects');
    const result = JSON.parse(await tool.execute({}));
    expect(result.status).toBe('success');
    expect(result.count).toBe(1);
    expect(result.projects[0].id).toBe('proj_001');
  });
});

describe('get_project', () => {
  it('returns full project details with repositories', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'get_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001' }));
    expect(result.status).toBe('success');
    expect(result.project.id).toBe('proj_001');
    expect(result.project.repositories).toHaveLength(1);
    expect(result.project.repositories[0].path).toBe('/repo');
    expect(result.project.repositories[0].role).toBe('primary');
    expect(result.project.teamIds).toEqual(['team_001']);
    expect(result.project.governancePolicy).toEqual({ enabled: true, defaultTier: 'standard' });
    expect(result.project.knowledgeBasePaths).toEqual(['/kb/web-app']);
  });

  it('returns error for missing project', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'get_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_missing' }));
    expect(result.status).toBe('error');
  });

  it('falls back to getProjectInfo when no project_id', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'get_project');
    const result = JSON.parse(await tool.execute({}));
    expect(result.status).toBe('success');
    expect(result.project.name).toBe('Web App');
    expect(result.project.knowledgeBasePaths).toEqual(['/kb/web-app']);
  });
});

describe('create_project', () => {
  it('creates a project (no approval)', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'create_project');
    const result = JSON.parse(await tool.execute({ name: 'New App', description: 'A new project' }));
    expect(result.status).toBe('success');
    expect(result.project.id).toBe('proj_new');
  });

  it('respects approval rejection', async () => {
    const ctx = createMockContext({
      requestApproval: vi.fn(async () => ({ approved: false, comment: 'Not now' })),
    });
    const tool = findTool(ctx, 'create_project');
    const result = JSON.parse(await tool.execute({ name: 'New App', description: 'A new project' }));
    expect(result.status).toBe('rejected');
    expect(result.reason).toContain('Not now');
  });
});

describe('update_project', () => {
  it('updates a project with description only (no approval needed)', async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const ctx = createMockContext({ requestApproval: approval });
    const tool = findTool(ctx, 'update_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', description: 'Updated desc' }));
    expect(result.status).toBe('success');
    expect(approval).not.toHaveBeenCalled();
  });

  it('requires approval for status change', async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const ctx = createMockContext({ requestApproval: approval });
    const tool = findTool(ctx, 'update_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', status: 'paused' }));
    expect(result.status).toBe('success');
    expect(approval).toHaveBeenCalledOnce();
  });

  it('requires approval for repositories change', async () => {
    const approval = vi.fn(async () => ({ approved: false, comment: 'Not now' }));
    const ctx = createMockContext({ requestApproval: approval });
    const tool = findTool(ctx, 'update_project');
    const result = JSON.parse(await tool.execute({
      project_id: 'proj_001',
      repositories: [{ localPath: '/new-repo', role: 'primary' }],
    }));
    expect(result.status).toBe('rejected');
    expect(approval).toHaveBeenCalledOnce();
  });
});

describe('delete_project', () => {
  it('requires approval and deletes', async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const deleteProject = vi.fn();
    const ctx = createMockContext({
      requestApproval: approval,
      projectService: {
        ...createMockContext().projectService!,
        deleteProject,
      },
    });
    const tool = findTool(ctx, 'delete_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', reason: 'No longer needed' }));
    expect(result.status).toBe('success');
    expect(approval).toHaveBeenCalledOnce();
    expect(deleteProject).toHaveBeenCalledWith('proj_001');
  });

  it('rejects when approval denied', async () => {
    const approval = vi.fn(async () => ({ approved: false, comment: 'Keep it' }));
    const ctx = createMockContext({
      requestApproval: approval,
      projectService: {
        ...createMockContext().projectService!,
        deleteProject: vi.fn(),
      },
    });
    const tool = findTool(ctx, 'delete_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', reason: 'Cleanup' }));
    expect(result.status).toBe('rejected');
  });

  it('reports not found WITHOUT asking for approval when the project does not exist', async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const deleteProject = vi.fn();
    const ctx = createMockContext({
      requestApproval: approval,
      projectService: {
        ...createMockContext().projectService!,
        deleteProject,
      },
    });
    const tool = findTool(ctx, 'delete_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_missing', reason: 'Cleanup' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Project not found: proj_missing');
    expect(approval).not.toHaveBeenCalled();
    expect(deleteProject).not.toHaveBeenCalled();
  });
});

describe('project_stats', () => {
  it('returns project statistics', async () => {
    const ctx = createMockContext({
      getProjectStats: vi.fn(async () => ({
        totalTasks: 10, completed: 3, inProgress: 2, inReview: 1, blocked: 0, pending: 4, failed: 0,
        totalRequirements: 4, completedRequirements: 1,
      })),
    } as any);
    const tool = findTool(ctx, 'project_stats');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001' }));
    expect(result.status).toBe('success');
    expect(result.totalTasks).toBe(10);
    expect(result.completed).toBe(3);
  });
});

describe('deliverable_create', () => {
  it('creates a deliverable', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_create');
    const result = JSON.parse(await tool.execute({
      type: 'file',
      title: 'Architecture Doc',
      summary: 'System architecture overview',
      reference: '/docs/arch.md',
    }));
    expect(result.status).toBe('success');
    expect(result.deliverableId).toBe('dlv_001');
    expect(result.accessUrl).toContain('output');
  });

  it('accepts file_path / project_id aliases and coerces document→file', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_create');
    const result = JSON.parse(await tool.execute({
      type: 'document',
      title: 'Debtor Archive',
      summary: 'Structured debtor dossier for litigation prep.',
      file_path: '/workspace/debt-collection/债务人信息档案.md',
      project_id: 'proj_abc123',
      tags: ['债务人', '追债'],
    }));
    expect(result.status).toBe('success');
    expect(result.reference).toBe('/workspace/debt-collection/债务人信息档案.md');
    expect(result.projectId).toBe('proj_abc123');
    expect(ctx.deliverableCreate).toHaveBeenCalledWith(expect.objectContaining({
      type: 'file',
      reference: '/workspace/debt-collection/债务人信息档案.md',
      projectId: 'proj_abc123',
    }));
    const call = vi.mocked(ctx.deliverableCreate!).mock.calls[0]![0]!;
    expect(String(call.tags)).toContain('债务人');
    expect(String(call.tags)).toContain('追债');
  });

  it('rejects create when no reference/file_path/path is provided', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_create');
    const result = JSON.parse(await tool.execute({
      type: 'file',
      title: 'Missing Path',
      summary: 'Should fail without a file reference.',
    }));
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/reference/i);
    expect(ctx.deliverableCreate).not.toHaveBeenCalled();
  });
});

describe('deliverable_search', () => {
  it('searches deliverables', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_search');
    const result = JSON.parse(await tool.execute({ query: 'api' }));
    expect(result.status).toBe('success');
    expect(result.count).toBe(1);
    expect(result.results[0].title).toBe('API Doc');
  });
});

describe('deliverable_list', () => {
  it('lists deliverables with filters', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_list');
    const result = JSON.parse(await tool.execute({ type: 'file' }));
    expect(result.status).toBe('success');
    expect(result.count).toBe(1);
  });
});

describe('deliverable_update', () => {
  it('updates a deliverable', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_update');
    const result = JSON.parse(await tool.execute({
      deliverable_id: 'dlv_001',
      status: 'verified',
    }));
    expect(result.status).toBe('success');
    expect(result.deliverableStatus).toBe('verified');
  });

  it('accepts id alias field', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'deliverable_update');
    const result = JSON.parse(await tool.execute({ id: 'dlv_001', title: 'Renamed' }));
    expect(result.status).toBe('success');
    expect(ctx.deliverableUpdate).toHaveBeenCalledWith('dlv_001', expect.objectContaining({ title: 'Renamed' }));
  });

  it('returns error for missing deliverable', async () => {
    const ctx = createMockContext({
      deliverableUpdate: vi.fn(async () => undefined),
    });
    const tool = findTool(ctx, 'deliverable_update');
    const result = JSON.parse(await tool.execute({ deliverable_id: 'dlv_missing' }));
    expect(result.status).toBe('error');
  });

  it('omits accessUrl when webUiBaseUrl is unset', async () => {
    const ctx = createMockContext({ webUiBaseUrl: undefined });
    const tool = findTool(ctx, 'deliverable_update');
    const result = JSON.parse(await tool.execute({ deliverable_id: 'dlv_001', status: 'verified' }));
    expect(result.accessUrl).toBeUndefined();
  });
});

describe('kb_search', () => {
  it('forwards project_id and forces source="knowledge"', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'kb_search');
    const result = JSON.parse(await tool.execute({ query: 'onboarding', project_id: 'proj_001' }));
    expect(result.status).toBe('success');
    expect(result.source).toBe('knowledge');
    expect(ctx.deliverableSearch).toHaveBeenCalledWith(expect.objectContaining({
      query: 'onboarding',
      projectId: 'proj_001',
      source: 'knowledge',
    }));
  });

  it('accepts camelCase projectId alias', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'kb_search');
    await tool.execute({ query: 'kb', projectId: 'proj_002' });
    expect(ctx.deliverableSearch).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj_002', source: 'knowledge' }));
  });

  it('exposes updatedAt in results (aligned with kb_list)', async () => {
    const ctx = createMockContext({
      deliverableSearch: vi.fn(async () => [
        { id: 'dlv_001', type: 'file', title: 'API Doc', summary: 'API reference', reference: '/docs/api.md', status: 'active', tags: ['api'], updatedAt: '2026-08-29T08:00:00.000Z' },
      ]),
    });
    const tool = findTool(ctx, 'kb_search');
    const result = JSON.parse(await tool.execute({ query: 'api' }));
    expect(result.status).toBe('success');
    expect(result.results[0].updatedAt).toBe('2026-08-29T08:00:00.000Z');
  });

  it('returns error when deliverableSearch throws', async () => {
    const ctx = createMockContext({ deliverableSearch: vi.fn(async () => { throw new Error('boom'); }) });
    const tool = findTool(ctx, 'kb_search');
    const result = JSON.parse(await tool.execute({ query: 'x' }));
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/boom/);
    expect(result.error).toMatch(/Knowledge search failed/);
  });
});

describe('kb_list', () => {
  it('forces source="knowledge" and forwards project filter', async () => {
    const ctx = createMockContext();
    const tool = findTool(ctx, 'kb_list');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001' }));
    expect(result.status).toBe('success');
    expect(result.source).toBe('knowledge');
    expect(ctx.deliverableList).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'proj_001',
      source: 'knowledge',
    }));
  });
});

describe('kb_read', () => {
  it('reads document content via deliverableRead bridge', async () => {
    const ctx = createMockContext({
      deliverableRead: vi.fn(async ({ reference }) => ({ content: '# Title\n\nKB body', reference })),
    });
    const tool = findTool(ctx, 'kb_read');
    const result = JSON.parse(await tool.execute({ path: '/kb/guide.md' }));
    expect(result.status).toBe('success');
    expect(result.content).toBe('# Title\n\nKB body');
    expect(ctx.deliverableRead).toHaveBeenCalledWith({ reference: '/kb/guide.md' });
  });

  it('accepts reference alias', async () => {
    const ctx = createMockContext({
      deliverableRead: vi.fn(async ({ reference }) => ({ content: 'x', reference })),
    });
    const tool = findTool(ctx, 'kb_read');
    const result = JSON.parse(await tool.execute({ reference: '/kb/a.md' }));
    expect(result.status).toBe('success');
    expect(ctx.deliverableRead).toHaveBeenCalledWith({ reference: '/kb/a.md' });
  });

  it('forwards project_id to the bridge for scoped reads', async () => {
    const ctx = createMockContext({
      deliverableRead: vi.fn(async ({ reference }) => ({ content: 'scoped', reference })),
    });
    const tool = findTool(ctx, 'kb_read');
    const result = JSON.parse(await tool.execute({ path: '/kb/guide.md', project_id: 'proj_001' }));
    expect(result.status).toBe('success');
    expect(ctx.deliverableRead).toHaveBeenCalledWith({ reference: '/kb/guide.md', projectId: 'proj_001' });
  });

  it('accepts camelCase projectId alias for the bridge', async () => {
    const ctx = createMockContext({
      deliverableRead: vi.fn(async ({ reference }) => ({ content: 'x', reference })),
    });
    const tool = findTool(ctx, 'kb_read');
    await tool.execute({ path: '/kb/a.md', projectId: 'proj_002' });
    expect(ctx.deliverableRead).toHaveBeenCalledWith({ reference: '/kb/a.md', projectId: 'proj_002' });
  });

  it('requires a path', async () => {
    const ctx = createMockContext({
      deliverableRead: vi.fn(async ({ reference }) => ({ content: 'x', reference })),
    });
    const tool = findTool(ctx, 'kb_read');
    const result = JSON.parse(await tool.execute({}));
    expect(result.status).toBe('error');
    expect(ctx.deliverableRead).not.toHaveBeenCalled();
  });

  it('returns error when document is not readable', async () => {
    const ctx = createMockContext({
      deliverableRead: vi.fn(async () => null),
    });
    const tool = findTool(ctx, 'kb_read');
    const result = JSON.parse(await tool.execute({ path: '/missing.md' }));
    expect(result.status).toBe('error');
  });

  it('not registered when bridge is absent', () => {
    const ctx = createMockContext();
    // deliverableRead not provided by default mock → tool absent
    expect(() => findTool(ctx, 'kb_read')).toThrow();
  });
});

describe('update_project extended', () => {
  it('requires approval for name change', async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const ctx = createMockContext({ requestApproval: approval });
    const tool = findTool(ctx, 'update_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', name: 'Renamed App' }));
    expect(result.status).toBe('success');
    expect(approval).toHaveBeenCalledOnce();
  });

  it('requires approval for team_ids and governance_policy', async () => {
    const approval = vi.fn(async () => ({ approved: true }));
    const ctx = createMockContext({ requestApproval: approval });
    const tool = findTool(ctx, 'update_project');
    await tool.execute({
      project_id: 'proj_001',
      team_ids: ['team_002'],
      governance_policy: { enabled: false, defaultTier: 'lite' },
    });
    expect(approval).toHaveBeenCalledOnce();
  });
});

describe('get_project extended', () => {
  it('returns error when no project_id and no current project', async () => {
    const ctx = createMockContext({ getProjectInfo: vi.fn(async () => null) });
    const tool = findTool(ctx, 'get_project');
    const result = JSON.parse(await tool.execute({}));
    expect(result.status).toBe('error');
    expect(result.error).toContain('No current project');
  });
});

describe('create_project extended', () => {
  it('creates without approval callback', async () => {
    const ctx = createMockContext({ requestApproval: undefined });
    const tool = findTool(ctx, 'create_project');
    const result = JSON.parse(await tool.execute({ name: 'Direct', description: 'No approval gate' }));
    expect(result.status).toBe('success');
  });
});

describe('project_stats extended', () => {
  it('returns error when project not found', async () => {
    const ctx = createMockContext({
      getProjectStats: vi.fn(async () => null),
    } as any);
    const tool = findTool(ctx, 'project_stats');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_missing' }));
    expect(result.status).toBe('error');
  });
});

describe('tools without projectService', () => {
  it('excludes CRUD tools when projectService is missing', () => {
    const ctx = createMockContext({ projectService: undefined });
    const tools = createProjectTools(ctx);
    expect(tools.map(t => t.name)).not.toContain('list_projects');
    expect(tools.map(t => t.name)).toContain('deliverable_create');
  });
});

describe('deliverable error paths', () => {
  it('deliverable_search returns error when search throws', async () => {
    const ctx = createMockContext({
      deliverableSearch: vi.fn(async () => { throw new Error('Search unavailable'); }),
    });
    const tool = findTool(ctx, 'deliverable_search');
    const result = JSON.parse(await tool.execute({ query: 'api' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Search unavailable');
  });

  it('deliverable_list returns error when list throws', async () => {
    const ctx = createMockContext({
      deliverableList: vi.fn(async () => { throw new Error('List failed'); }),
    });
    const tool = findTool(ctx, 'deliverable_list');
    const result = JSON.parse(await tool.execute({}));
    expect(result.status).toBe('error');
    expect(result.error).toContain('List failed');
  });

  it('deliverable_create returns error when create throws', async () => {
    const ctx = createMockContext({
      deliverableCreate: vi.fn(async () => { throw new Error('Create failed'); }),
    });
    const tool = findTool(ctx, 'deliverable_create');
    const result = JSON.parse(await tool.execute({
      type: 'file',
      title: 'Doc',
      summary: 'Summary',
      reference: '/doc.md',
    }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Create failed');
  });

  it('create_project returns error when create throws', async () => {
    const ctx = createMockContext({
      projectService: {
        ...createMockContext().projectService!,
        createProject: vi.fn(() => { throw new Error('Create project failed'); }),
      },
    });
    const tool = findTool(ctx, 'create_project');
    const result = JSON.parse(await tool.execute({ name: 'Bad', description: 'Desc' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Create project failed');
  });

  it('delete_project returns error when deleteProject throws', async () => {
    const ctx = createMockContext({
      requestApproval: vi.fn(async () => ({ approved: true })),
      projectService: {
        ...createMockContext().projectService!,
        deleteProject: vi.fn(() => { throw new Error('Delete failed'); }),
      },
    });
    const tool = findTool(ctx, 'delete_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', reason: 'Cleanup' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Delete failed');
  });

  it('project_stats returns error when getProjectStats throws', async () => {
    const ctx = createMockContext({
      getProjectStats: vi.fn(async () => { throw new Error('Stats unavailable'); }),
    } as Partial<ProjectToolsContext>);
    const tool = findTool(ctx, 'project_stats');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Stats unavailable');
  });

  it('update_project returns error when updateProject throws', async () => {
    const ctx = createMockContext({
      projectService: {
        ...createMockContext().projectService!,
        updateProject: vi.fn(() => { throw new Error('Update failed'); }),
      },
    });
    const tool = findTool(ctx, 'update_project');
    const result = JSON.parse(await tool.execute({ project_id: 'proj_001', description: 'Broken' }));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Update failed');
  });
});
