import type { MCPServerConfig } from '@markus/shared';

/** MCP server config extended with per-server timeouts / lazy descriptor snapshots. */
export type SkillMcpServerConfig = MCPServerConfig;

export interface SkillManifest {
  name: string;
  version: string;
  description: string;
  author: string;
  category: SkillCategory;
  tags?: string[];
  /** Full SKILL.md body content -- the actual skill instructions */
  instructions?: string;
  /**
   * P1-13: set when SKILL.md exists but could not be read. Distinguishes a real
   * load failure from a skill that legitimately has no instructions.
   */
  instructionsLoadError?: string;
  /** @deprecated Kept for backward compat with old manifest.json files; ignored by system */
  tools?: SkillToolDef[];
  requiredEnv?: string[];
  requiredPermissions?: ('shell' | 'file' | 'network' | 'browser')[];
  /** MCP servers this skill provides. Connected when the skill is activated on an agent. */
  mcpServers?: Record<string, SkillMcpServerConfig>;
  /** MCP server isolation mode.
   * - 'shared': one process for all agents (default)
   * - 'per-agent': separate process per agent (legacy, stateful tools)
   * - 'pooled': elastic process pool with exclusive lease per agent (recommended for browser)
   */
  isolation?: 'shared' | 'per-agent' | 'pooled';
  /** Filesystem path where this skill was loaded from */
  sourcePath?: string;
  /** Origin of this skill: skillhub, skillssh, local, builder */
  source?: string;
  sourceUrl?: string;
  /** True for skills shipped with Markus (templates/skills/) */
  builtIn?: boolean;
  /** If true, full instructions are auto-injected into every agent (not just listed as available) */
  alwaysOn?: boolean;
  /**
   * Defer MCP server startup: no process is spawned at agent creation or
   * restore. With per-server `toolDescriptors`, handlers are registered
   * immediately and connect on the first call (or at `discover_tools`
   * activation); without them, connect at `discover_tools` activation.
   */
  lazy?: boolean;
  /** If true, only agents that explicitly list this skill in `config.skills` can see/activate it. */
  assignmentOnly?: boolean;
  /** Icon for UI display — path relative to sourcePath or absolute URL */
  icon?: { path?: string; url?: string } | null;
}

export type SkillCategory =
  | 'development'
  | 'devops'
  | 'communication'
  | 'data'
  | 'productivity'
  | 'browser'
  | 'creative'
  | 'custom';

/** @deprecated Tool definitions inside skills are no longer used */
export interface SkillToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface SkillInstance {
  manifest: SkillManifest;
}

export interface SkillRegistry {
  register(skill: SkillInstance): void;
  unregister(skillName: string): void;
  get(skillName: string): SkillInstance | undefined;
  list(): SkillManifest[];
  /** Return instructions for all prompt-based skills in the given list */
  getInstructionsForSkills(skillNames: string[]): Map<string, string>;
  /**
   * Return instructions for always-on builtin skills.
   * Progressive disclosure: these are NOT auto-injected into the system prompt;
   * agents activate them via `discover_tools`. Kept for registry introspection.
   */
  getBuiltinInstructions(): Map<string, string>;
  /** Return name+description catalog of non-alwaysOn builtin skills (for system prompt discoverability) */
  getBuiltinSkillCatalog(): Array<{ name: string; description: string; category: string }>;
  /**
   * Return name+description catalog of ALL skills (including alwaysOn) for
   * progressive disclosure — full bodies load only via `discover_tools`.
   */
  getSkillCatalog(): Array<{ name: string; description: string; category: string }>;
}
