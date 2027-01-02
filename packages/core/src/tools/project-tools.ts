import type { AgentToolHandler } from '../agent.js';
import { checkTagsInput } from '@markus/shared';

export interface DeliverableServiceBridge {
  create(opts: {
    type: string;
    title: string;
    summary: string;
    reference?: string;
    format?: string;
    tags?: string[];
    taskId?: string;
    agentId?: string;
    projectId?: string;
    requirementId?: string;
    source?: 'agent' | 'knowledge';
    knowledgeRoot?: string;
    content?: string;
  }): Promise<{ id: string; type: string; title: string; status: string }>;
  search(opts: {
    query?: string;
    projectId?: string;
    agentId?: string;
    taskId?: string;
    type?: string;
    status?: string;
    source?: 'agent' | 'knowledge';
    offset?: number;
    limit?: number;
  }): { results: Array<{ id: string; type: string; title: string; summary: string; reference: string; status: string; tags: string[]; agentId?: string; projectId?: string; taskId?: string; updatedAt?: string }>; total: number };
  update(id: string, data: {
    title?: string;
    summary?: string;
    reference?: string;
    status?: string;
    type?: string;
    tags?: string[];
  }): Promise<{ id: string; status: string } | undefined>;
  list(opts: {
    projectId?: string;
    agentId?: string;
    type?: string;
    status?: string;
    limit?: number;
  }): Array<{ id: string; type: string; title: string; summary: string; reference: string; status: string; tags: string[]; agentId?: string; projectId?: string; taskId?: string; updatedAt?: string }>;
}

/**
 * Normalise a `due_date` tool argument.
 *
 * Tool args arrive JSON-encoded, and a cleared deadline has shown up as the STRING `"null"`
 * (live test 2026-11-28: `milestone_update {due_date: null}` answered
 * `Invalid milestone due date "null"`, i.e. the tool could never clear a deadline). The service
 * is right to reject a non-date; the tool is the layer that must decode the intent.
 */
function dueDateArg(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed || /^null$/i.test(trimmed)) return null;
  return trimmed;
}

export interface MilestoneServiceBridge {
  list(opts: { orgId?: string; projectId?: string }): Array<{
    id: string; projectId: string; name: string; description: string; dueDate: string | null;
    progress: { total: number; done: number; active: number; blocked: number; percent: number };
  }>;
  get(id: string): { id: string; projectId: string; name: string; description: string; dueDate: string | null } | undefined;
  create(opts: { orgId: string; projectId: string; name: string; description?: string; dueDate?: string | null; createdBy?: string }): { id: string; name: string };
  update(id: string, data: { name?: string; description?: string; dueDate?: string | null }): { id: string; name: string };
  delete(id: string): { deleted: boolean; detachedRequirements: number };
  /**
   * Bind/unbind requirements. Implemented by the requirement write path (single writer for
   * `milestone_id`) and reported per id so a partial failure is visible, never a silent half-win.
   */
  assignRequirements(reqIds: string[], milestoneId: string | null): {
    updated: string[]; failed: Array<{ id: string; error: string }>;
  };
}

export interface ProjectServiceBridge {  listProjects(orgId?: string): Array<{
    id: string;
    name: string;
    description: string;
    status: string;
    teamIds: string[];
  }>;
  getProject(id: string): {
    id: string;
    name: string;
    description: string;
    status: string;
    repositories: Array<{ localPath: string; defaultBranch?: string; role: string }>;
    teamIds: string[];
    governancePolicy?: { enabled: boolean; defaultTier: string };
    knowledgeBasePaths?: string[];
  } | undefined;
  createProject?(opts: {
    orgId: string;
    name: string;
    description: string;
    createdBy?: string;
  }): { id: string; name: string; status: string };
  updateProject?(id: string, data: Record<string, unknown>): { id: string; name: string; status: string };
  deleteProject?(id: string): void;
}

export interface ProjectToolsContext {
  agentId: string;
  orgId: string;
  webUiBaseUrl?: string;
  projectService?: ProjectServiceBridge;
  /** Milestones (里程碑) — project-owned checkpoints grouping requirements. */
  milestoneService?: MilestoneServiceBridge;
  requestApproval?: (request: { toolName: string; toolArgs: Record<string, unknown>; reason: string }) => Promise<{ approved: boolean; comment?: string }>;
  getProjectInfo?: (projectId?: string) => Promise<{
    id: string;
    name: string;
    description: string;
    status: string;
    repositories: Array<{ localPath: string; defaultBranch?: string; role: string }>;
    teamIds: string[];
    governancePolicy?: { enabled: boolean; defaultTier: string };
    knowledgeBasePaths?: string[];
  } | null>;
  getProjectStats?: (projectId: string) => Promise<{
    totalTasks: number;
    completed: number;
    inProgress: number;
    inReview: number;
    blocked: number;
    pending: number;
    failed: number;
    totalRequirements: number;
    completedRequirements: number;
  } | null>;
  deliverableCreate?: (opts: {
    type: string;
    title: string;
    summary: string;
    reference?: string;
    format?: string;
    tags?: string[];
    projectId?: string;
    source?: 'agent' | 'knowledge';
    knowledgeRoot?: string;
    content?: string;
  }) => Promise<{ id: string; type: string; title: string; status: string }>;
  deliverableSearch?: (opts: {
    query?: string;
    projectId?: string;
    agentId?: string;
    type?: string;
    source?: 'agent' | 'knowledge';
    limit?: number;
  }) => Promise<Array<{ id: string; type: string; title: string; summary: string; reference: string; status: string; tags: string[]; updatedAt?: string }>>;
  deliverableList?: (opts: {
    projectId?: string;
    agentId?: string;
    type?: string;
    status?: string;
    source?: 'agent' | 'knowledge';
    limit?: number;
  }) => Promise<Array<{ id: string; type: string; title: string; summary: string; reference: string; status: string; tags: string[]; updatedAt?: string }>>;
  deliverableUpdate?: (id: string, data: {
    title?: string;
    summary?: string;
    reference?: string;
    status?: string;
    tags?: string[];
  }) => Promise<{ id: string; status: string } | undefined>;
  /** Read a knowledge-base document's text content (by file path/reference).
   *  projectId is forwarded when the caller scopes the read to a project; the
   *  bridge may use it to enforce knowledge_base_paths prefix checks. */
  deliverableRead?: (opts: { reference: string; projectId?: string }) => Promise<{ content: string; reference: string } | null>;
}

export function createProjectTools(ctx: ProjectToolsContext): AgentToolHandler[] {
  return [
    ...(ctx.projectService
      ? [
          {
            name: 'list_projects',
            description:
              'List all projects in the organization. Use this to discover available projects before taking action on a specific one.',
            inputSchema: {
              type: 'object',
              properties: {},
            },
            async execute(): Promise<string> {
              try {
                const projects = ctx.projectService!.listProjects(ctx.orgId);
                return JSON.stringify({
                  status: 'success',
                  count: projects.length,
                  projects: projects.map(p => ({
                    id: p.id,
                    name: p.name,
                    description: p.description,
                    status: p.status,
                    teamIds: p.teamIds,
                  })),
                });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
          {
            name: 'get_project',
            description:
              'Get detailed information about a specific project including repositories (with paths and branches), teams, and governance policy. Use project_id or omit to get your current project.',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: {
                  type: 'string',
                  description: 'The project ID (omit to get current project if available)',
                },
              },
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const projectId = args['project_id'] as string | undefined;
                if (projectId) {
                  const project = ctx.projectService!.getProject(projectId);
                  if (!project) return JSON.stringify({ status: 'error', error: 'Project not found' });
                  return JSON.stringify({
                    status: 'success',
                    project: {
                      id: project.id,
                      name: project.name,
                      description: project.description,
                      status: project.status,
                      repositories: (project.repositories ?? []).map(r => ({
                        path: r.localPath,
                        ...(r.defaultBranch ? { branch: r.defaultBranch } : {}),
                        role: r.role,
                      })),
                      teamIds: project.teamIds ?? [],
                      governancePolicy: project.governancePolicy ?? null,
                      knowledgeBasePaths: project.knowledgeBasePaths ?? [],
                    },
                  });
                }
                if (ctx.getProjectInfo) {
                  const info = await ctx.getProjectInfo();
                  if (!info) return JSON.stringify({ status: 'error', error: 'No current project found' });
                  return JSON.stringify({
                    status: 'success',
                    project: {
                      id: info.id,
                      name: info.name,
                      description: info.description,
                      status: info.status,
                      repositories: (info.repositories ?? []).map(r => ({
                        path: r.localPath,
                        ...(r.defaultBranch ? { branch: r.defaultBranch } : {}),
                        role: r.role,
                      })),
                      teamIds: info.teamIds ?? [],
                      governancePolicy: info.governancePolicy ?? null,
                      knowledgeBasePaths: info.knowledgeBasePaths ?? [],
                    },
                  });
                }
                return JSON.stringify({ status: 'error', error: 'project_id is required' });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
          ...(ctx.projectService?.createProject
            ? [
                {
                  name: 'create_project',
                  description:
                    'Create a new project in the organization. Requires user approval before execution.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      name: { type: 'string', description: 'Project name' },
                      description: { type: 'string', description: 'What this project is about' },
                    },
                    required: ['name', 'description'],
                  },
                  async execute(args: Record<string, unknown>): Promise<string> {
                    try {
                      const name = args['name'] as string;
                      const description = args['description'] as string;
                      if (ctx.requestApproval) {
                        const { approved, comment } = await ctx.requestApproval({
                          toolName: 'create_project',
                          toolArgs: { name, description },
                          reason: `Agent wants to create project "${name}"`,
                        });
                        if (!approved) return JSON.stringify({ status: 'rejected', reason: comment || 'User denied project creation' });
                      }
                      const project = ctx.projectService!.createProject!({
                        orgId: ctx.orgId,
                        name,
                        description,
                        createdBy: ctx.agentId,
                      });
                      return JSON.stringify({ status: 'success', project: { id: project.id, name: project.name, status: project.status } });
                    } catch (error) {
                      return JSON.stringify({ status: 'error', error: String(error) });
                    }
                  },
                } as AgentToolHandler,
              ]
            : []),
          ...(ctx.projectService?.updateProject
            ? [
                {
                  name: 'update_project',
                  description:
                    'Update an existing project. Supports name, description, status, repositories, teamIds, and governancePolicy. ' +
                    'Changing description alone executes directly; all other changes require user approval.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      project_id: { type: 'string', description: 'The project ID to update' },
                      name: { type: 'string', description: 'New project name (optional)' },
                      description: { type: 'string', description: 'New description (optional)' },
                      status: { type: 'string', enum: ['active', 'paused', 'archived'], description: 'New status (optional)' },
                      repositories: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            localPath: { type: 'string', description: 'Local filesystem path to the repository' },
                            defaultBranch: { type: 'string', description: 'Default branch name (e.g. main) — optional; falls back to the repo current branch' },
                            role: { type: 'string', enum: ['primary', 'secondary'], description: 'Role of this repository' },
                          },
                          required: ['localPath', 'role'],
                        },
                        description: 'Full list of repositories (replaces existing). Requires approval.',
                      },
                      team_ids: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Team IDs to associate with this project. Requires approval.',
                      },
                      governance_policy: {
                        type: 'object',
                        properties: {
                          enabled: { type: 'boolean' },
                          defaultTier: { type: 'string' },
                        },
                        description: 'Governance policy settings. Requires approval.',
                      },
                    },
                    required: ['project_id'],
                  },
                  async execute(args: Record<string, unknown>): Promise<string> {
                    try {
                      const projectId = args['project_id'] as string;
                      const data: Record<string, unknown> = {};
                      if (args['name']) data.name = args['name'] as string;
                      if (args['description']) data.description = args['description'] as string;
                      if (args['status']) data.status = args['status'] as string;
                      if (args['repositories']) data.repositories = args['repositories'];
                      if (args['team_ids']) data.teamIds = args['team_ids'];
                      if (args['governance_policy']) data.governancePolicy = args['governance_policy'];

                      const APPROVAL_FIELDS = ['name', 'status', 'repositories', 'teamIds', 'governancePolicy'];
                      const needsApproval = APPROVAL_FIELDS.some(f => data[f] !== undefined);

                      if (needsApproval && ctx.requestApproval) {
                        const changedFields = Object.keys(data).filter(k => k !== 'description');
                        const { approved, comment } = await ctx.requestApproval({
                          toolName: 'update_project',
                          toolArgs: { project_id: projectId, ...data },
                          reason: `Agent wants to update project ${projectId} (fields: ${changedFields.join(', ')})`,
                        });
                        if (!approved) return JSON.stringify({ status: 'rejected', reason: comment || 'User denied project update' });
                      }
                      const project = ctx.projectService!.updateProject!(projectId, data);
                      return JSON.stringify({ status: 'success', project: { id: project.id, name: project.name, status: project.status } });
                    } catch (error) {
                      return JSON.stringify({ status: 'error', error: String(error) });
                    }
                  },
                } as AgentToolHandler,
              ]
            : []),
        ]
      : []),
    ...(ctx.projectService?.deleteProject
      ? [
          {
            name: 'delete_project',
            description:
              'Delete a project. This is a destructive operation that unlinks all tasks and requirements. Always requires user approval.',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: { type: 'string', description: 'The project ID to delete' },
                reason: { type: 'string', description: 'Why this project should be deleted' },
              },
              required: ['project_id', 'reason'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const projectId = args['project_id'] as string;
                const reason = args['reason'] as string;
                // Existence is decided BEFORE a human is asked: an approval card
                // for a delete that cannot happen is noise, and "success" for a
                // project that was never there is a lie. `getProjectInfo` is the
                // same read `list_projects`/`get_project` use; when it is not
                // wired the service's own not-found error still surfaces below.
                if (ctx.getProjectInfo) {
                  const existing = await ctx.getProjectInfo(projectId);
                  if (!existing) {
                    return JSON.stringify({
                      status: 'error',
                      error: `Project not found: ${projectId}. Use list_projects to find valid IDs.`,
                    });
                  }
                }
                if (ctx.requestApproval) {
                  const { approved, comment } = await ctx.requestApproval({
                    toolName: 'delete_project',
                    toolArgs: { project_id: projectId, reason },
                    reason: `Agent wants to DELETE project ${projectId}: ${reason}`,
                  });
                  if (!approved) return JSON.stringify({ status: 'rejected', reason: comment || 'User denied project deletion' });
                }
                ctx.projectService!.deleteProject!(projectId);
                return JSON.stringify({ status: 'success', deleted: projectId });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.getProjectStats
      ? [
          {
            name: 'project_stats',
            description:
              'Get task and requirement statistics for a project: counts by status (completed, in_progress, blocked, etc.).',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: { type: 'string', description: 'The project ID' },
              },
              required: ['project_id'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const stats = await ctx.getProjectStats!(args['project_id'] as string);
                if (!stats) return JSON.stringify({ status: 'error', error: 'Project not found' });
                return JSON.stringify({ status: 'success', ...stats });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.milestoneService
      ? [
          {
            name: 'milestone_list',
            description:
              'List milestones (里程碑) of a project, each with DERIVED progress (total/done/active/blocked/percent). A milestone is a project-owned checkpoint grouping requirements — use it to answer "how far along is this phase". Progress excludes cancelled/rejected requirements from the denominator and counts completed+archived as done; do not recompute it yourself.',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: { type: 'string', description: 'Project id. Omit to list every milestone in the org.' },
              },
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const milestones = ctx.milestoneService!.list({
                  orgId: ctx.orgId,
                  projectId: args['project_id'] as string | undefined,
                });
                return JSON.stringify({ status: 'success', milestones });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
          {
            name: 'milestone_create',
            description:
              'Create a milestone inside a project. Requirements are attached later (milestone_assign, or requirement_propose/requirement_update with milestone_id). `due_date` is an ISO date (YYYY-MM-DD) and optional. A milestone cannot leave its project — plan the grouping before creating it.',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: { type: 'string', description: 'Owning project (required).' },
                name: { type: 'string', description: 'Milestone name in the user\'s language.' },
                description: { type: 'string', description: 'What this checkpoint delivers.' },
                due_date: { type: 'string', description: 'Optional deadline, ISO date YYYY-MM-DD.' },
              },
              required: ['project_id', 'name'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const m = ctx.milestoneService!.create({
                  orgId: ctx.orgId,
                  projectId: args['project_id'] as string,
                  name: args['name'] as string,
                  description: args['description'] as string | undefined,
                  dueDate: dueDateArg(args['due_date']),
                  createdBy: ctx.agentId,
                });
                return JSON.stringify({ status: 'success', milestone: m });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
          {
            name: 'milestone_update',
            description:
              'Update a milestone\'s name, description or deadline. Pass `due_date: null` to clear the deadline. The owning project cannot be changed (that would silently re-home every attached requirement).',
            inputSchema: {
              type: 'object',
              properties: {
                milestone_id: { type: 'string' },
                name: { type: 'string' },
                description: { type: 'string' },
                due_date: { type: ['string', 'null'], description: 'ISO date YYYY-MM-DD, or null to clear it.' },
              },
              required: ['milestone_id'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const m = ctx.milestoneService!.update(args['milestone_id'] as string, {
                  name: args['name'] as string | undefined,
                  description: args['description'] as string | undefined,
                  dueDate: args['due_date'] === undefined ? undefined : dueDateArg(args['due_date']),
                });
                return JSON.stringify({ status: 'success', milestone: m });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
          {
            name: 'milestone_delete',
            description:
              'Delete a milestone. Its requirements are UNLINKED, never deleted — the response reports `detachedRequirements`. Use this only when the checkpoint itself was wrong; to re-plan, prefer milestone_update or milestone_assign.',
            inputSchema: {
              type: 'object',
              properties: { milestone_id: { type: 'string' } },
              required: ['milestone_id'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const result = ctx.milestoneService!.delete(args['milestone_id'] as string);
                return JSON.stringify({ status: 'success', ...result });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
          {
            name: 'milestone_assign',
            description:
              'Attach requirements to a milestone (or detach them with `detach: true`). Requirements must belong to the milestone\'s own project — the server rejects a cross-project bind and the per-id results below show exactly which succeeded and why the others failed.',
            inputSchema: {
              type: 'object',
              properties: {
                milestone_id: { type: 'string' },
                requirement_ids: { type: 'array', items: { type: 'string' }, description: 'Requirement ids to attach or detach.' },
                detach: { type: 'boolean', description: 'true = remove these requirements from the milestone.' },
              },
              required: ['milestone_id', 'requirement_ids'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const ids = (args['requirement_ids'] as string[]) ?? [];
                const detach = args['detach'] === true;
                const result = ctx.milestoneService!.assignRequirements(ids, detach ? null : (args['milestone_id'] as string));
                return JSON.stringify({ status: result.failed.length === 0 ? 'success' : 'partial', ...result });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.deliverableCreate
      ? [
          {
            name: 'deliverable_create',
            description:
              'Register a **human-facing** deliverable (file, directory, or artifact) that has already been created on disk — a report, document, product, dataset, or spec that a person will open and read. Do NOT register each code/config/intermediate file you touched; if you need to reference code changes, write them (with their file paths) inside one markdown deliverable doc and register that single doc instead. Write the actual content to a file FIRST using shell_execute or other file tools, then call this to track it. Pass the absolute path as `reference` (aliases: `file_path`, `path`). Optionally link a project via `project_id`. If the reference path already exists as a deliverable, the existing record is updated instead of creating a duplicate.',
            inputSchema: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: ['file', 'directory'],
                  description: 'file = a human-facing file (docs, reports, spreadsheets, datasets, product artifacts — NOT each source/config file you touched), directory = folder of such deliverables. Aliases like "document"/"report" are coerced to "file".',
                },
                title: {
                  type: 'string',
                  description:
                    'Short, human-readable title in the user\'s language (aim for under ~80 characters). Do NOT stuff the full content outline or a "+"-separated feature list here, and do NOT copy the summary into it. Do not default to English when the user works in another language.',
                },
                summary: {
                  type: 'string',
                  description:
                    'A distinct 1–3 sentence description in the user\'s language of what this deliverable contains and why it matters (not the full content — that lives in the referenced file). Must be different from the title; do not repeat the title verbatim.',
                },
                reference: {
                  type: 'string',
                  description: 'Absolute path to the file or directory that contains the actual content (must already exist). Prefer absolute workspace paths.',
                },
                file_path: {
                  type: 'string',
                  description: 'Alias for `reference` (absolute path to the file on disk).',
                },
                path: {
                  type: 'string',
                  description: 'Alias for `reference` (absolute path to the file or directory on disk).',
                },
                project_id: {
                  type: 'string',
                  description: 'Optional project ID to associate this deliverable with (e.g. proj_…).',
                },
                format: {
                  type: 'string',
                  description: 'Content format of the deliverable file: markdown, html, text, json, csv, etc. Auto-detected from file extension if omitted.',
                },
                tags: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Tags for discoverability (optional)',
                },
                source: {
                  type: 'string',
                  enum: ['agent', 'knowledge'],
                  description: "来源：'agent'（Agent 产出物，默认）| 'knowledge'（知识库文档，知识库同步流程使用，可选）",
                },
                knowledge_root: {
                  type: 'string',
                  description: '归属知识库根路径（source="knowledge" 时由知识库同步填写，可选）',
                },
                content: {
                  type: 'string',
                  description: '扫描抽取的文本内容，供全文搜索（source="knowledge" 时由知识库同步填写，可选）',
                },
              },
              required: ['type', 'title', 'summary'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const rawType = String(args['type'] ?? 'file').trim().toLowerCase();
                const source = args['source'] === 'knowledge' ? 'knowledge' : 'agent';
                const knowledgeRoot = (args['knowledge_root'] ?? args['knowledgeRoot']) as string | undefined;
                const content = (args['content']) as string | undefined;
                const type = rawType === 'directory' || rawType === 'dir' || rawType === 'folder'
                  ? 'directory'
                  : 'file';
                const title = (typeof args['title'] === 'string' && args['title']?.trim()) || '';
                if (!title) {
                  return JSON.stringify({ status: 'error', error: 'title is required and must be a non-empty string' });
                }
                const summary = (typeof args['summary'] === 'string' && args['summary']?.trim()) || '';
                if (!summary) {
                  return JSON.stringify({ status: 'error', error: 'summary is required and must be a non-empty string' });
                }
                const reference = (
                  (typeof args['reference'] === 'string' && args['reference'])
                  || (typeof args['file_path'] === 'string' && args['file_path'])
                  || (typeof args['path'] === 'string' && args['path'])
                  || ''
                ).trim();
                if (!reference) {
                  return JSON.stringify({
                    status: 'error',
                    error: 'reference (or file_path/path) is required — pass the absolute path of the file/directory you already wrote to disk',
                  });
                }
                const projectId = (
                  (typeof args['project_id'] === 'string' && args['project_id'])
                  || (typeof args['projectId'] === 'string' && args['projectId'])
                  || ''
                ).trim() || undefined;
                // `tags` 全程是 string[]。这里以前先把数组 join 成逗号串，再由
                // agent-manager 用 split(',') 拆回数组——一次毫无意义的往返；
                // 而同一套“逗号串”约定写到需求上时没人拆，于是库里落了
                // `"a,b"`（JSON 字符串，不是数组）。
                const tagsCheck = checkTagsInput(args['tags']);
                if (!tagsCheck.ok) return JSON.stringify({ status: 'error', error: tagsCheck.error });
                const tags = tagsCheck.tags;
                const result = await ctx.deliverableCreate!({
                  type,
                  title,
                  summary,
                  reference,
                  format: args['format'] as string | undefined,
                  tags,
                  projectId,
                  source,
                  knowledgeRoot,
                  content,
                });
                const resp: Record<string, unknown> = {
                  status: 'success',
                  deliverableId: result.id,
                  deliverableType: result.type,
                  deliverableStatus: result.status,
                  reference,
                  ...(projectId ? { projectId } : {}),
                };
                if (ctx.webUiBaseUrl) {
                  resp.accessUrl = `${ctx.webUiBaseUrl}/#output/${result.id}`;
                }
                return JSON.stringify(resp);
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.deliverableSearch
      ? [
          {
            name: 'deliverable_search',
            description:
              'Search shared deliverables across the team. Search by query, project, type, or agent.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Search keywords or question' },
                project_id: { type: 'string', description: 'Filter by project ID (optional)' },
                agent_id: { type: 'string', description: 'Filter by agent ID (optional)' },
                type: {
                  type: 'string',
                  enum: ['file', 'directory'],
                  description: 'Filter by deliverable type (optional)',
                },
                source: {
                  type: 'string',
                  enum: ['agent', 'knowledge'],
                  description: "Filter by source: 'agent' (Agent 产出物, 默认) | 'knowledge' (知识库文档, optional)",
                },
                limit: { type: 'number', description: 'Max results (default: 20)' },
              },
              required: ['query'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const results = await ctx.deliverableSearch!({
                  query: args['query'] as string,
                  projectId: (args['project_id'] ?? args['projectId']) as string | undefined,
                  agentId: (args['agent_id'] ?? args['agentId']) as string | undefined,
                  type: args['type'] as string | undefined,
                  source: args['source'] as 'agent' | 'knowledge' | undefined,
                  limit: args['limit'] as number | undefined,
                });
                return JSON.stringify({
                  status: 'success',
                  count: results.length,
                  results: results.map(d => ({
                    id: d.id, type: d.type, title: d.title,
                    summary: d.summary, reference: d.reference,
                    status: d.status, tags: d.tags,
                  })),
                });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.deliverableList
      ? [
          {
            name: 'deliverable_list',
            description:
              'List deliverables with optional filters (project, type, agent, status).',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: { type: 'string', description: 'Filter by project ID' },
                agent_id: { type: 'string', description: 'Filter by agent ID' },
                type: {
                  type: 'string',
                  enum: ['file', 'directory'],
                  description: 'Filter by type',
                },
                status: {
                  type: 'string',
                  enum: ['active', 'verified', 'outdated'],
                  description: 'Filter by status (default: active)',
                },
                source: {
                  type: 'string',
                  enum: ['agent', 'knowledge'],
                  description: "Filter by source: 'agent' (Agent 产出物, 默认) | 'knowledge' (知识库文档, optional)",
                },
                limit: { type: 'number', description: 'Max results (default: 50)' },
              },
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const results = await ctx.deliverableList!({
                  projectId: (args['project_id'] ?? args['projectId']) as string | undefined,
                  agentId: (args['agent_id'] ?? args['agentId']) as string | undefined,
                  type: args['type'] as string | undefined,
                  status: args['status'] as string | undefined,
                  source: args['source'] as 'agent' | 'knowledge' | undefined,
                  limit: args['limit'] as number | undefined,
                });
                return JSON.stringify({
                  status: 'success',
                  count: results.length,
                  results: results.map(d => ({
                    id: d.id, type: d.type, title: d.title,
                    summary: d.summary, reference: d.reference,
                    status: d.status, tags: d.tags,
                    updatedAt: d.updatedAt,
                  })),
                });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.deliverableUpdate
      ? [
          {
            name: 'deliverable_update',
            description:
              "Update a deliverable's metadata: status, title, summary, or tags. This only changes the registry record — to update the actual file content, modify the file directly first, then call this to update the summary.",
            inputSchema: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'The deliverable ID' },
                title: { type: 'string', description: 'New title (optional)' },
                summary: { type: 'string', description: 'Updated brief summary (optional — not the full file content)' },
                reference: { type: 'string', description: 'Updated file path or URL (optional)' },
                status: {
                  type: 'string',
                  enum: ['active', 'verified', 'outdated'],
                  description: 'New status (optional)',
                },
                tags: { type: 'array', items: { type: 'string' }, description: 'Tags for this deliverable (optional)' },
              },
              required: ['id'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const tagsCheck = checkTagsInput(args['tags']);
                if (!tagsCheck.ok) return JSON.stringify({ status: 'error', error: tagsCheck.error });
                const result = await ctx.deliverableUpdate!(
                  (args['id'] ?? args['deliverable_id']) as string,
                  {
                    title: args['title'] as string | undefined,
                    summary: args['summary'] as string | undefined,
                    reference: args['reference'] as string | undefined,
                    status: args['status'] as string | undefined,
                    tags: tagsCheck.tags,
                  }
                );
                if (!result) return JSON.stringify({ status: 'error', error: 'Deliverable not found' });
                // Versioning (STATE-MACHINES Spec): bump version + changelog when present
                const meta = result as unknown as {
                  id: string;
                  status: string;
                  version?: number;
                  changelog?: string[];
                };
                const version = typeof meta.version === 'number' ? meta.version : undefined;
                const changelog = Array.isArray(meta.changelog) ? meta.changelog : undefined;
                const resp: Record<string, unknown> = {
                  status: 'success',
                  deliverableId: result.id,
                  deliverableStatus: result.status,
                  ...(version !== undefined && version !== null ? { version } : {}),
                  ...(changelog ? { changelog } : {}),
                };
                if (ctx.webUiBaseUrl) {
                  resp.accessUrl = `${ctx.webUiBaseUrl}/#output/${result.id}`;
                }
                return JSON.stringify(resp);
              } catch (error) {
                return JSON.stringify({ status: 'error', error: String(error) });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    // ── Knowledge-base tools (T4): thin wrappers over deliverable_* that
    // default source='knowledge' and support project filtering. No new infra.
    ...(ctx.deliverableSearch
      ? [
          {
            name: 'kb_search',
            description:
              'Search the project knowledge base (documents synced from bound knowledge directories). ' +
              'Thin wrapper over deliverable_search with source forced to "knowledge". ' +
              'Use when the user asks about project docs, knowledge base, or synced documents.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Search keywords or question (matched against title, summary and full text)' },
                project_id: { type: 'string', description: 'Filter by project ID (recommended for scoped knowledge bases)' },
                limit: { type: 'number', description: 'Max results (default: 20)' },
              },
              required: ['query'],
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const results = await ctx.deliverableSearch!({
                  query: args['query'] as string,
                  projectId: (args['project_id'] ?? args['projectId']) as string | undefined,
                  // Knowledge-base documents only — never Agent deliverables.
                  source: 'knowledge',
                  limit: args['limit'] as number | undefined,
                });
                return JSON.stringify({
                  status: 'success',
                  source: 'knowledge',
                  count: results.length,
                  results: results.map(d => ({
                    id: d.id, type: d.type, title: d.title,
                    summary: d.summary, reference: d.reference,
                    status: d.status, tags: d.tags,
                    updatedAt: d.updatedAt,
                  })),
                });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: `Knowledge search failed: ${String(error)}` });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.deliverableList
      ? [
          {
            name: 'kb_list',
            description:
              'List knowledge-base documents (source="knowledge") with optional project filter. ' +
              'Thin wrapper over deliverable_list with source forced to "knowledge".',
            inputSchema: {
              type: 'object',
              properties: {
                project_id: { type: 'string', description: 'Filter by project ID' },
                limit: { type: 'number', description: 'Max results (default: 50)' },
              },
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              try {
                const results = await ctx.deliverableList!({
                  projectId: (args['project_id'] ?? args['projectId']) as string | undefined,
                  source: 'knowledge',
                  limit: args['limit'] as number | undefined,
                });
                return JSON.stringify({
                  status: 'success',
                  source: 'knowledge',
                  count: results.length,
                  results: results.map(d => ({
                    id: d.id, type: d.type, title: d.title,
                    summary: d.summary, reference: d.reference,
                    status: d.status, tags: d.tags,
                    updatedAt: d.updatedAt,
                  })),
                });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: `Knowledge list failed: ${String(error)}` });
              }
            },
          } as AgentToolHandler,
        ]
      : []),

    ...(ctx.deliverableRead
      ? [
          {
            name: 'kb_read',
            description:
              'Read the text content of a knowledge-base document by its file path (reference). ' +
              'Use the "reference" from kb_search / kb_list results. ' +
              'When project_id is provided, the read is scoped to that project\'s bound knowledge directories. ' +
              'Thin wrapper that returns the extracted plain-text content for context.',
            inputSchema: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Absolute file path (reference) of the knowledge document' },
                reference: { type: 'string', description: 'Alias for "path" — use whichever is available' },
                project_id: { type: 'string', description: 'Project ID (recommended) — scopes the read to the project\'s bound knowledge directories' },
              },
            },
            async execute(args: Record<string, unknown>): Promise<string> {
              const reference = (args['path'] ?? args['reference'] ?? '') as string;
              if (!reference) {
                return JSON.stringify({ status: 'error', error: 'path (or reference) is required' });
              }
              const projectId = (args['project_id'] ?? args['projectId']) as string | undefined;
              try {
                const result = await ctx.deliverableRead!({ reference, ...(projectId ? { projectId } : {}) });
                if (!result) {
                  return JSON.stringify({
                    status: 'error',
                    error: `Document not readable: ${reference}${projectId ? ' (可能不在该项目绑定的知识库目录内)' : ''}`,
                  });
                }
                return JSON.stringify({
                  status: 'success',
                  source: 'knowledge',
                  reference: result.reference,
                  content: result.content,
                });
              } catch (error) {
                return JSON.stringify({ status: 'error', error: `Knowledge read failed: ${String(error)}` });
              }
            },
          } as AgentToolHandler,
        ]
      : []),
  ];
}
