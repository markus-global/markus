import { join } from 'node:path';
import { readdirSync, readFileSync, existsSync, writeFileSync, mkdirSync, copyFileSync, statSync, cpSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  createLogger,
  kebab,
  readManifest,
  manifestFilename,
  validateManifest,
  type PackageType,
  type MarkusPackageManifest,
} from '@markus/shared';
import {
  discoverSkillsInDir,
  resolveMcpServerPaths,
  WELL_KNOWN_SKILL_DIRS,
  type SkillCategory,
  type SkillRegistry,
} from '@markus/core';
import type { OrganizationService } from './org-service.js';
import type { TaskService } from './task-service.js';

const log = createLogger('builder-service');

/**
 * Resolve the manifest icon field to an absolute avatar URL that can be
 * stored on the agent row.  Handles three cases:
 *   1. Remote URL (https://…)  → pass through as-is
 *   2. Local image path (images/*.png, etc.) → construct /api/builder/artifacts/… URL
 *   3. Emoji / named-icon string → null (UI can fall back to glyph)
 */
function resolveAvatarUrl(
  manifest: MarkusPackageManifest,
  artifactName: string,
  artifactType: 'agent' | 'team' | 'skill',
): string | null {
  const icon = manifest.icon?.trim();
  if (!icon) return null;

  // Remote URL — use directly (Hub CDN, etc.)
  if (icon.startsWith('http://') || icon.startsWith('https://')) return icon;

  // Local image file path (images/icon.png, icon.svg, etc.)
  if (/\.(png|jpe?g|gif|webp|svg)$/i.test(icon)) {
    const filename = icon.split('/').pop() ?? icon;
    const typeDir = artifactType === 'agent' ? 'agents' : artifactType === 'team' ? 'teams' : 'skills';
    return `/api/builder/artifacts/${typeDir}/${encodeURIComponent(artifactName)}/images/${encodeURIComponent(filename)}`;
  }

  // Emoji or named icon — skip (UI renders glyph fallback)
  return null;
}

export interface ArtifactInfo {
  type: string;
  name: string;
  description?: string;
  meta: Record<string, unknown>;
  path: string;
  updatedAt: string;
  /** local = builder-artifacts; builtin = shipped templates/teams */
  source?: 'local' | 'builtin';
}

export interface InstallResult {
  type: string;
  installed: unknown;
}

export interface WSBroadcastFn {
  (msg: { type: string; payload: unknown; timestamp: string }): void;
}

const FS_HELPER = {
  existsSync,
  readFileSync: (p: string, _enc: 'utf-8') => readFileSync(p, 'utf-8'),
  join,
};

export class BuilderService {
  private taskService?: TaskService;
  private builtinTeamTemplatesDir?: string;

  constructor(
    private orgService: OrganizationService,
    private skillRegistry?: SkillRegistry,
    private wsBroadcast?: WSBroadcastFn,
  ) {
    this.ensureArtifactDirs();
  }

  setTaskService(taskService: TaskService): void {
    this.taskService = taskService;
  }

  setBuiltinTeamTemplatesDir(dir: string): void {
    this.builtinTeamTemplatesDir = dir;
    this.ensureArtifactDirs();
  }

  private get baseDir(): string {
    return join(homedir(), '.markus', 'builder-artifacts');
  }

  /**
   * Ensure builder-artifacts/{agents,teams,skills} exist so package_list /
   * file_write / Builder UI share one predictable layout from first boot.
   */
  ensureArtifactDirs(): void {
    for (const typeDir of ['agents', 'teams', 'skills'] as const) {
      const dir = join(this.baseDir, typeDir);
      try {
        mkdirSync(dir, { recursive: true });
      } catch (error) {
        log.warn('Failed to create builder-artifacts dir', { dir, error: String(error) });
      }
    }
  }

  /**
   * The user's builder artifacts — everything under ~/.markus/builder-artifacts.
   * Built-in team templates (shipped in templates/teams) are NOT user assets and
   * are excluded by default; only package_list-style installable-package discovery
   * opts in via `{ includeBuiltin: true }`. The asset page
   * (GET /api/builder/artifacts) must use the default.
   */
  listArtifacts(
    type?: 'agent' | 'team' | 'skill',
    opts?: { includeBuiltin?: boolean },
  ): ArtifactInfo[] {
    this.ensureArtifactDirs();
    const types = type
      ? [type === 'agent' ? 'agents' : type === 'team' ? 'teams' : 'skills'] as const
      : (['agents', 'teams', 'skills'] as const);
    const artifacts: ArtifactInfo[] = [];
    const seenTeamNames = new Set<string>();

    for (const typeDir of types) {
      const dir = join(this.baseDir, typeDir);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const artDir = join(dir, entry.name);
        const artType = (typeDir === 'agents' ? 'agent' : typeDir === 'teams' ? 'team' : 'skill') as PackageType;
        const manifest = readManifest(artDir, artType, FS_HELPER);
        const meta: Record<string, unknown> = manifest ? { ...manifest } : { name: entry.name };
        let updatedAt = new Date().toISOString();
        try { updatedAt = statSync(artDir).mtime.toISOString(); } catch { /* ignore */ }
        if (artType === 'team') seenTeamNames.add(entry.name);
        artifacts.push({
          type: artType,
          name: entry.name,
          description: (manifest?.description as string) ?? undefined,
          meta,
          path: artDir,
          updatedAt,
          source: 'local',
        });
      }
    }

    // Mirror package_install's builtin-team fallback so package_list can discover them.
    if (opts?.includeBuiltin && (!type || type === 'team') && this.builtinTeamTemplatesDir && existsSync(this.builtinTeamTemplatesDir)) {
      try {
        for (const entry of readdirSync(this.builtinTeamTemplatesDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || seenTeamNames.has(entry.name)) continue;
          const artDir = join(this.builtinTeamTemplatesDir, entry.name);
          const manifest = readManifest(artDir, 'team', FS_HELPER);
          if (!manifest) continue;
          let updatedAt = new Date().toISOString();
          try { updatedAt = statSync(artDir).mtime.toISOString(); } catch { /* ignore */ }
          artifacts.push({
            type: 'team',
            name: entry.name,
            description: (manifest.description as string) ?? undefined,
            meta: { ...manifest },
            path: artDir,
            updatedAt,
            source: 'builtin',
          });
        }
      } catch (error) {
        log.warn('Failed to list builtin team templates', { error: String(error) });
      }
    }

    artifacts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return artifacts;
  }

  async installArtifact(type: 'agent' | 'team' | 'skill', name: string, teamId?: string): Promise<InstallResult> {
    const typeDir = type === 'agent' ? 'agents' : type === 'team' ? 'teams' : 'skills';
    let artDir = join(this.baseDir, typeDir, name);

    if (!existsSync(artDir)) {
      if (type === 'team' && this.builtinTeamTemplatesDir) {
        const builtinDir = join(this.builtinTeamTemplatesDir, name);
        if (existsSync(builtinDir)) {
          artDir = builtinDir;
        } else {
          throw new Error(
            `Team template not found: ${name}. ` +
            `Custom teams must live at ~/.markus/builder-artifacts/teams/${name}/ (with team.json). ` +
            `Use package_list type "team" for local + builtin templates.`,
          );
        }
      } else {
        throw new Error(
          `Artifact not found: ${type}/${name}. ` +
          `Write it under ~/.markus/builder-artifacts/${typeDir}/${name}/ first, then retry package_install. ` +
          `Use package_list to see available packages.`,
        );
      }
    }

    const installType = type as PackageType;
    const manifest = readManifest(artDir, installType, FS_HELPER);
    if (!manifest) {
      throw new Error(`No ${manifestFilename(installType)} found in artifact package`);
    }

    const validationErrors = validateManifest(manifest);
    if (validationErrors.length > 0) {
      throw new Error(`Invalid manifest: ${validationErrors.join('; ')}`);
    }

    const mfName = manifestFilename(installType);

    if (type === 'agent') {
      return this.installAgent(artDir, manifest, mfName, name, teamId);
    } else if (type === 'team') {
      return this.installTeam(artDir, manifest, mfName, name);
    } else {
      return this.installSkill(artDir, manifest, name);
    }
  }

  private async installAgent(
    artDir: string,
    manifest: MarkusPackageManifest,
    mfName: string,
    artifactName: string,
    teamId?: string,
  ): Promise<InstallResult> {
    const agentManager = this.orgService.getAgentManager();
    const agentName = manifest.displayName ?? manifest.name ?? artifactName;
    const hasCustomRole = existsSync(join(artDir, 'ROLE.md'));
    const skills = manifest.dependencies?.skills ?? [];
    const agentRole = (manifest.agent?.agentRole ?? 'worker') as 'worker' | 'manager';

    const agent = await this.orgService.hireAgent({
      name: agentName,
      roleName: manifest.agent?.roleName || (hasCustomRole ? 'custom' : 'developer'),
      orgId: 'default',
      teamId,
      agentRole,
      skills,
      skipAutoStart: true,
      skipTemplateCopy: hasCustomRole,
    });

    const agentRoleDir = join(agentManager.getDataDir(), agent.id, 'role');
    mkdirSync(agentRoleDir, { recursive: true });
    for (const fname of readdirSync(artDir)) {
      if (fname === mfName) continue;
      const srcFile = join(artDir, fname);
      if (statSync(srcFile).isFile()) {
        copyFileSync(srcFile, join(agentRoleDir, fname));
      }
    }
    writeFileSync(
      join(agentRoleDir, '.role-origin.json'),
      JSON.stringify({ customRole: true, source: 'builder-artifact', artifact: artifactName, artifactType: 'agent' }),
    );
    agent.reloadRole();

    // Apply package avatar/image if present in manifest
    const avatarUrl = resolveAvatarUrl(manifest, artifactName, 'agent');
    if (avatarUrl) {
      try {
        const storage = this.orgService.getStorage();
        if (storage?.agentRepo?.updateAvatarUrl) {
          storage.agentRepo.updateAvatarUrl(agent.id, avatarUrl);
        }
      } catch (err) {
        log.warn('Failed to set agent avatar', { agentId: agent.id, error: String(err) });
      }
    }

    await agentManager.startAgent(agent.id);

    return {
      type: 'agent',
      installed: {
        id: agent.id,
        name: agent.config.name,
        role: agent.role.name,
        status: agent.getState().status,
      },
    };
  }

  private async installTeam(
    artDir: string,
    manifest: MarkusPackageManifest,
    mfName: string,
    artifactName: string,
  ): Promise<InstallResult> {
    const agentManager = this.orgService.getAgentManager();
    const teamName = manifest.displayName ?? manifest.name ?? artifactName;
    const team = await this.orgService.createTeam('default', teamName, manifest.description ?? '');

    this.wsBroadcast?.({
      type: 'chat:group_created',
      payload: { chatId: `group:${team.id}`, name: teamName, creatorId: '', creatorName: '' },
      timestamp: new Date().toISOString(),
    });

    const announcementPath = join(artDir, 'ANNOUNCEMENT.md');
    const normsPath = join(artDir, 'NORMS.md');
    const announcements = existsSync(announcementPath) ? readFileSync(announcementPath, 'utf-8') : '';
    const norms = existsSync(normsPath) ? readFileSync(normsPath, 'utf-8') : '';
    this.orgService.ensureTeamDataDir(team.id, announcements, norms);

    // Apply team-level avatar from manifest icon
    const teamAvatarUrl = resolveAvatarUrl(manifest, artifactName, 'team');
    if (teamAvatarUrl) {
      try {
        const storage = this.orgService.getStorage();
        if (storage?.teamRepo?.updateAvatarUrl) {
          storage.teamRepo.updateAvatarUrl(team.id, teamAvatarUrl);
        }
      } catch (err) {
        log.warn('Failed to set team avatar', { teamId: team.id, error: String(err) });
      }
    }

    const members = manifest.team?.members ?? [];
    const createdAgents: Array<{ id: string; name: string; role: string }> = [];
    const usedMemberDirs = new Set<string>();

    for (const member of members) {
      const count = member.count ?? 1;
      const memberRole = (member.role ?? 'worker') as 'worker' | 'manager';
      const memberName = member.name ?? 'Agent';
      const memberSkills = member.skills ?? [];
      const memberFilesDir = this.findMemberDir(artDir, memberName, usedMemberDirs, member.roleName);
      const hasCustomRole = !!memberFilesDir && existsSync(join(memberFilesDir, 'ROLE.md'));
      if (memberFilesDir) usedMemberDirs.add(memberFilesDir);
      log.info('installTeam: member lookup', { memberName, memberFilesDir, hasCustomRole });

      for (let i = 0; i < count; i++) {
        const displayName = count > 1 ? `${memberName} ${i + 1}` : memberName;
        const agent = await this.orgService.hireAgent({
          name: displayName,
          roleName: member.roleName || (hasCustomRole ? 'custom' : 'developer'),
          orgId: 'default',
          teamId: team.id,
          agentRole: memberRole,
          skills: memberSkills.length > 0 ? memberSkills : undefined,
          skipAutoStart: true,
          skipTemplateCopy: hasCustomRole,
        });

        const agentRoleDir = join(agentManager.getDataDir(), agent.id, 'role');
        mkdirSync(agentRoleDir, { recursive: true });
        if (memberFilesDir && existsSync(memberFilesDir)) {
          for (const fname of readdirSync(memberFilesDir)) {
            const srcFile = join(memberFilesDir, fname);
            if (statSync(srcFile).isFile()) {
              copyFileSync(srcFile, join(agentRoleDir, fname));
            }
          }
          // Also copy member images/ directory if it exists (e.g. avatar.jpg)
          const memberImagesDir = join(memberFilesDir, 'images');
          if (existsSync(memberImagesDir) && statSync(memberImagesDir).isDirectory()) {
            const agentImagesDir = join(agentRoleDir, 'images');
            cpSync(memberImagesDir, agentImagesDir, { recursive: true });
            // Set agent avatar from the first image found in member's images/
            try {
              const imageFiles = readdirSync(agentImagesDir).filter(f => /\.(png|jpe?g|gif|webp|svg)$/i.test(f));
              if (imageFiles.length > 0) {
                const ext = (imageFiles[0]!.split('.').pop() ?? 'png').replace('jpeg', 'jpg');
                const avatarDir = join(homedir(), '.markus', 'avatars');
                mkdirSync(avatarDir, { recursive: true });
                const avatarFilename = `agent_${agent.id}.${ext}`;
                copyFileSync(join(agentImagesDir, imageFiles[0]!), join(avatarDir, avatarFilename));
                const avatarUrl = `/api/avatars/${avatarFilename}`;
                const storage = this.orgService.getStorage();
                if (storage?.agentRepo?.updateAvatarUrl) {
                  storage.agentRepo.updateAvatarUrl(agent.id, avatarUrl);
                }
              }
            } catch (imgErr) {
              log.warn('Failed to set member agent avatar', { agentId: agent.id, error: String(imgErr) });
            }
          }
        }
        writeFileSync(
          join(agentRoleDir, '.role-origin.json'),
          JSON.stringify({ customRole: true, source: 'builder-artifact', artifact: artifactName, artifactType: 'team' }),
        );
        agent.reloadRole();

        if (memberRole === 'manager') {
          await this.orgService.updateTeam(team.id, { managerId: agent.id, managerType: 'agent' });
        }
        await agentManager.startAgent(agent.id);
        createdAgents.push({ id: agent.id, name: agent.config.name, role: agent.role.name });
      }
    }

    const starterTasks = manifest.starterTasks ?? manifest.team?.starterTasks ?? [];
    const createdTaskIds: string[] = [];
    if (starterTasks.length > 0 && this.taskService) {
      const managerId = createdAgents.find(a => a.role === 'manager' || members.find(m => m.name === a.name)?.role === 'manager')?.id
        ?? createdAgents[0]?.id;
      if (managerId) {
        for (const st of starterTasks) {
          try {
            const task = this.taskService.createTask({
              orgId: 'default',
              title: st.title,
              description: st.description,
              priority: (st.priority as 'low' | 'medium' | 'high' | 'urgent') ?? 'medium',
              assignedAgentId: managerId,
              reviewerId: managerId,
              reviewerType: 'human',
              creatorRole: 'human',
              taskType: 'standard',
            });
            createdTaskIds.push(task.id);
            log.info('installTeam: created starterTask', { taskId: task.id, title: st.title });
          } catch (err) {
            log.warn('installTeam: failed to create starterTask', { title: st.title, error: String(err) });
          }
        }
      }
    }

    // Copy workflow YAML files from the package to the team's workflows directory
    const workflowFiles = manifest.team?.workflows ?? [];
    const copiedWorkflows: string[] = [];
    if (workflowFiles.length > 0) {
      const wfDir = join(homedir(), '.markus', 'teams', team.id, 'workflows');
      mkdirSync(wfDir, { recursive: true });
      for (const wfRelPath of workflowFiles) {
        const srcPath = join(artDir, wfRelPath);
        if (existsSync(srcPath)) {
          const destName = wfRelPath.split('/').pop() ?? wfRelPath;
          copyFileSync(srcPath, join(wfDir, destName));
          copiedWorkflows.push(destName);
          log.info('installTeam: copied workflow', { workflow: destName, teamId: team.id });
        } else {
          log.warn('installTeam: workflow file not found', { path: wfRelPath });
        }
      }
    }

    return {
      type: 'team',
      installed: { team: { id: team.id, name: teamName }, agents: createdAgents, starterTaskIds: createdTaskIds, workflows: copiedWorkflows },
    };
  }

  /**
   * Find the member directory under artDir/members/ by trying multiple slug strategies.
   * Returns the absolute path to the member directory, or null if not found.
   */
  private findMemberDir(artDir: string, memberName: string, usedDirs: Set<string>, roleName?: string): string | null {
    const membersBase = join(artDir, 'members');
    if (!existsSync(membersBase)) return null;

    // Strategy 1: exact slug match on member name
    const nameSlug = kebab(memberName);
    if (nameSlug && !/^pkg-/.test(nameSlug)) {
      const exact = join(membersBase, nameSlug);
      if (existsSync(exact) && !usedDirs.has(exact)) return exact;
    }

    // Strategy 2: slug match on roleName (directory is often named after the role)
    if (roleName) {
      const roleSlug = kebab(roleName);
      if (roleSlug && !/^pkg-/.test(roleSlug)) {
        const roleDir = join(membersBase, roleSlug);
        if (existsSync(roleDir) && !usedDirs.has(roleDir)) return roleDir;
      }
    }

    // Strategy 3: scan directories for matching ROLE.md title (partial match)
    try {
      for (const entry of readdirSync(membersBase, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidateDir = join(membersBase, entry.name);
        if (usedDirs.has(candidateDir)) continue;
        const rolePath = join(candidateDir, 'ROLE.md');
        if (!existsSync(rolePath)) continue;
        try {
          const content = readFileSync(rolePath, 'utf-8');
          const title = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
          if (title) {
            const tLower = title.toLowerCase();
            const nLower = memberName.toLowerCase();
            if (tLower === nLower || tLower.includes(nLower) || nLower.includes(tLower)) return candidateDir;
          }
        } catch { /* skip */ }
      }
    } catch { /* skip */ }

    // Strategy 4: if only one unmatched directory remains, use it
    try {
      const remaining = readdirSync(membersBase, { withFileTypes: true })
        .filter(e => e.isDirectory() && !usedDirs.has(join(membersBase, e.name)));
      if (remaining.length === 1) return join(membersBase, remaining[0]!.name);
    } catch { /* skip */ }

    return null;
  }

  private async installSkill(
    artDir: string,
    manifest: MarkusPackageManifest,
    artifactName: string,
  ): Promise<InstallResult> {
    const skillDir = join(homedir(), '.markus', 'skills', artifactName);
    mkdirSync(skillDir, { recursive: true });
    for (const fname of readdirSync(artDir)) {
      const srcFile = join(artDir, fname);
      const destFile = join(skillDir, fname);
      if (statSync(srcFile).isFile()) {
        copyFileSync(srcFile, destFile);
      } else if (statSync(srcFile).isDirectory()) {
        cpSync(srcFile, destFile, { recursive: true });
      }
    }

    if (this.skillRegistry) {
      try {
        const skillFile = manifest.skill?.skillFile ?? 'SKILL.md';
        const instrPath = join(skillDir, skillFile);
        const instructions = existsSync(instrPath)
          ? readFileSync(instrPath, 'utf-8').replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '').trim()
          : undefined;

        // Resolve skill icon from manifest
        let skillIcon: { path?: string; url?: string } | null = null;
        const iconUrl = resolveAvatarUrl(manifest, artifactName, 'skill');
        if (iconUrl) {
          if (iconUrl.startsWith('http://') || iconUrl.startsWith('https://')) {
            skillIcon = { url: iconUrl };
          } else {
            const localFile = iconUrl.split('/').pop();
            skillIcon = { path: localFile ? `images/${localFile}` : undefined, url: iconUrl };
          }
        }

        this.skillRegistry.register({
          manifest: {
            name: manifest.name,
            version: manifest.version,
            description: manifest.description,
            author: manifest.author ?? '',
            category: (manifest.category ?? 'custom') as SkillCategory,
            tags: manifest.tags,
            instructions,
            requiredPermissions: manifest.skill?.requiredPermissions,
            mcpServers: resolveMcpServerPaths(manifest.skill?.mcpServers, skillDir),
            sourcePath: skillDir,
            source: 'builder',
            icon: skillIcon,
          },
        });
      } catch (regErr) {
        log.warn('Failed to register skill into runtime registry', { error: String(regErr) });
      }
    }

    return {
      type: 'skill',
      installed: { name: artifactName, path: skillDir, status: 'registered' },
    };
  }
}
