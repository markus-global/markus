import type { TaskGovernancePolicy, ArchivePolicy } from './governance.js';

// ─── Project ─────────────────────────────────────────────────────────────────

export type ProjectStatus = 'active' | 'paused' | 'archived';

export interface Project {
  id: string;
  orgId: string;
  name: string;
  description: string;
  status: ProjectStatus;
  repositories: ProjectRepository[];
  teamIds: string[];
  governancePolicy?: TaskGovernancePolicy;
  archivePolicy?: ArchivePolicy;
  reportSchedule?: ReportSchedule;
  onboardingConfig?: ProjectOnboardingConfig;
  /** 知识库绑定根目录（JSON 数组）。知识库文件 = source='knowledge' 的交付物，经 knowledge_sync 扫描注册 */
  knowledgeBasePaths?: string[];
  /** Human user id who created the project, when known */
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRepository {
  url?: string;
  localPath: string;
  /** Optional — when absent, git operations fall back to the repo's current branch. */
  defaultBranch?: string;
  role: 'primary' | 'secondary';
}

export interface ProjectOnboardingConfig {
  contextFiles: string[];
  architectureDoc?: string;
  conventionsDoc?: string;
  keyDirectories?: string[];
}

// ─── Report ──────────────────────────────────────────────────────────────────

export type ReportPeriod = 'daily' | 'weekly' | 'monthly';
export type ReportScope = 'agent' | 'team' | 'project' | 'org';
export type ReportStatus = 'generating' | 'ready' | 'reviewed' | 'archived';

export interface Report {
  id: string;
  type: ReportPeriod;
  scope: ReportScope;
  scopeId: string;
  periodStart: string;
  periodEnd: string;
  status: ReportStatus;
  metrics: ReportMetrics;
  taskSummary: ReportTaskSummary;
  costSummary: ReportCostSummary;
  highlights?: string;
  blockers?: string;
  learnings?: string;
  upcomingPlan?: ReportPlan;
  generatedAt: string;
  generatedBy: string;
  reviewedBy?: string;
  reviewedAt?: string;
}

export interface ReportMetrics {
  tasksCompleted: number;
  tasksFailed: number;
  tasksCreated: number;
  tasksInProgress: number;
  tasksBlocked: number;
  avgCompletionTimeMs: number;
  totalTokensUsed: number;
  estimatedCost: number;
  knowledgeContributions: number;
  reviewAcceptanceRate?: number;
}

export interface ReportTaskSummary {
  completed: Array<{ id: string; title: string; agent: string; durationMs: number }>;
  inProgress: Array<{ id: string; title: string; agent: string; startedAt: string }>;
  blocked: Array<{ id: string; title: string; agent: string; reason: string }>;
  carriedOver: Array<{ id: string; title: string; reason: string }>;
}

export interface ReportCostSummary {
  totalTokens: number;
  totalCu?: number;
  totalEstimatedCost: number;
  byAgent: Array<{ agentId: string; agentName: string; tokens: number; cost: number }>;
  byCategory: Array<{ category: string; tokens: number; cost: number }>;
  trend: 'increasing' | 'stable' | 'decreasing';
}

export type PlanStatus = 'draft' | 'pending' | 'approved' | 'rejected';

export interface ReportPlan {
  status: PlanStatus;
  goals: string[];
  plannedTasks: Array<{
    title: string;
    description: string;
    assignedAgent?: string;
    priority: string;
    estimatedEffort?: string;
  }>;
  approvedBy?: string;
  approvedAt?: string;
  rejectionReason?: string;
}

export interface ReportSchedule {
  daily?: ReportScheduleEntry & { includePlan?: false };
  weekly?: ReportScheduleEntry & { includePlan: boolean; requirePlanApproval: boolean };
  monthly?: ReportScheduleEntry & { includePlan: boolean; requirePlanApproval: boolean };
}

export interface ReportScheduleEntry {
  enabled: boolean;
  cronExpression: string;
  scope: ReportScope;
  agentEnriched: boolean;
}

// ─── Knowledge ───────────────────────────────────────────────────────────────

export type KnowledgeScope = 'personal' | 'project' | 'org';
export type KnowledgeStatus = 'draft' | 'verified' | 'outdated' | 'disputed';

export type KnowledgeCategory =
  | 'architecture'
  | 'convention'
  | 'api'
  | 'decision'
  | 'gotcha'
  | 'troubleshooting'
  | 'dependency'
  | 'process'
  | 'reference';

export interface KnowledgeEntry {
  id: string;
  scope: KnowledgeScope;
  scopeId: string;
  category: KnowledgeCategory;
  title: string;
  content: string;
  tags: string[];
  source: string;
  importance: number;
  status: KnowledgeStatus;
  verifiedBy?: string;
  supersedes?: string;
  accessCount: number;
  lastAccessedAt?: string;
  createdAt: string;
  updatedAt: string;
}
