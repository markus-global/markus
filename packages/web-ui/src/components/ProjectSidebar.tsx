import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProjectInfo } from '../api.ts';

export interface ProjectSidebarProps {
  projects: ProjectInfo[];
  selectedProjectId: string | null;
  /** When true, the "All" row is selected (no single project). */
  allSelected?: boolean;
  taskCounts: Record<string, number>;
  totalTaskCount?: number;
  onSelectAll?: () => void;
  onSelectProject: (projectId: string) => void;
  /** When provided, each project row shows an inline ⚙ gear button (opens the project detail modal). */
  onEditProject?: (projectId: string) => void;
  onCreateProject: () => void;
  onCollapse?: () => void;
  width?: number;
  onResizeStart?: (e: React.PointerEvent) => void;
  hidden?: boolean;
  focused?: boolean;
  /** Called when the user pointer-activates this L1 rail (in addition to data-keyboard-pane). */
  onActivate?: () => void;
}

export function ProjectSidebar({
  projects,
  selectedProjectId,
  allSelected,
  taskCounts,
  totalTaskCount,
  onSelectAll,
  onSelectProject,
  onEditProject,
  onCreateProject,
  onCollapse,
  width,
  onResizeStart,
  hidden,
  focused,
  onActivate,
}: ProjectSidebarProps) {
  const { t } = useTranslation(['work', 'common']);
  const allIsSelected = allSelected ?? selectedProjectId == null;
  // P1-8（review 2026-12-21）：归档项目沉底后视觉权重极低（实测 2183 个归档
  // 项目找不到入口）。给归档一个显式的折叠区：默认收起，一行「N 个已归档」
  // 按钮展开。展开状态是纯 UI 态，不进事实源。
  const [showArchived, setShowArchived] = useState(false);
  const activeProjects = projects.filter(p => p.status !== 'archived');
  const archivedProjects = projects.filter(p => p.status === 'archived');

  return (
    <>
      <div
        data-keyboard-pane="l1"
        onPointerDown={() => onActivate?.()}
        className="bg-surface-primary flex flex-col shrink-0 border-r border-border-default/60"
        style={hidden ? { display: 'none' } : width != null ? { width } : undefined}
      >
        <div data-electron-drag className="electron-mac-top-safe flex items-center px-3 pt-3 pb-3 shrink-0 gap-2">
          {onCollapse && (
            <button
              type="button"
              data-no-drag
              onClick={onCollapse}
              /* Owner 2026-12-22 rule (rail visible ⇒ quiet gray; brand belongs
                 to the restore button while the rail is hidden) — same L1
                 pattern as ChatTeamSidebar, kept in sync on purpose. */
              className="w-8 h-8 flex items-center justify-center rounded-lg transition-colors shrink-0 text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
              title={t('common:shortcuts.toggleLeft')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            </button>
          )}
          <h2 className="text-sm font-semibold text-fg-primary truncate">
            {t('work:task.projects', { defaultValue: 'Projects' })}
          </h2>
          <button
            type="button"
            data-no-drag
            onClick={onCreateProject}
            className="ml-auto w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated transition-colors"
            title={t('work:project.newProject')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-2 pb-3 space-y-0.5">
          {projects.length === 0 ? (
            <div className="px-2 py-8 text-center space-y-3">
              <div className="w-10 h-10 mx-auto rounded-xl bg-brand-500/10 flex items-center justify-center">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-brand-500">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <p className="text-[11px] text-fg-tertiary leading-relaxed px-1">
                {t('work:task.emptyNoProjectsHint')}
              </p>
              <button
                type="button"
                onClick={onCreateProject}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-[11px] bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium transition-colors"
              >
                {t('work:project.newProject')}
              </button>
            </div>
          ) : (
            <>
              {onSelectAll && (
                <button
                  type="button"
                  data-project-id="__all__"
                  onClick={onSelectAll}
                  className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors ${
                    allIsSelected
                      ? focused
                        ? 'bg-brand-500/20 ring-1 ring-brand-500/40 text-brand-500'
                        : 'bg-brand-500/15 text-brand-600'
                      : 'text-fg-secondary hover:bg-surface-elevated hover:text-fg-primary'
                  }`}
                >
                  <span className={`w-7 h-7 rounded-md flex items-center justify-center shrink-0 ${
                    allIsSelected ? 'bg-brand-600 text-on-brand' : 'bg-surface-overlay text-fg-secondary'
                  }`}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" />
                      <rect x="14" y="14" width="7" height="7" /><rect x="3" y="14" width="7" height="7" />
                    </svg>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12px] font-medium truncate">{t('work:task.all')}</span>
                  </span>
                  {(totalTaskCount ?? 0) > 0 && (
                    <span className="text-[10px] text-fg-tertiary tabular-nums shrink-0">{totalTaskCount}</span>
                  )}
                </button>
              )}
              {[...activeProjects]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map(p => {
                const selected = !allIsSelected && p.id === selectedProjectId;
                const count = taskCounts[p.id] ?? 0;
                const paused = p.status === 'paused';
                const archived = p.status === 'archived';
                return (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    data-project-id={p.id}
                    onClick={() => onSelectProject(p.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectProject(p.id); } }}
                    className={`group w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left cursor-pointer transition-colors ${
                      selected
                        ? focused
                          ? 'bg-brand-500/20 ring-1 ring-brand-500/40 text-brand-500'
                          : 'bg-brand-500/15 text-brand-600'
                        : 'text-fg-secondary hover:bg-surface-elevated hover:text-fg-primary'
                    }`}
                  >
                    <span className={`w-7 h-7 rounded-md flex items-center justify-center text-[11px] font-bold shrink-0 ${
                      selected ? 'bg-brand-600 text-on-brand' : 'bg-surface-overlay text-fg-secondary'
                    }`}>
                      {p.name[0]?.toUpperCase() ?? '?'}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[12px] font-medium truncate">{p.name}</span>
                      {archived && (
                        <span className="block text-[10px] text-fg-tertiary italic">{t('work:project.statusArchived')}</span>
                      )}
                      {paused && (
                        <span className="block text-[10px] text-amber-500/80">{t('work:project.statusPaused')}</span>
                      )}
                    </span>
                    {onEditProject && (
                      <button
                        type="button"
                        data-no-drag
                        title={t('work:project.editProject')}
                        aria-label={t('work:project.editProject')}
                        onClick={(e) => { e.stopPropagation(); onEditProject(p.id); }}
                        className="w-6 h-6 flex items-center justify-center rounded-md text-fg-tertiary hover:text-brand-500 hover:bg-surface-elevated transition-opacity opacity-0 group-hover:opacity-100 focus:opacity-100 shrink-0"
                      >
                        {/* Gear = open the project detail modal (Owner 2026-12-22: the pencil
                            read as "rename"; a gear reads as "settings/details"). */}
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="12" cy="12" r="3" />
                          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                        </svg>
                      </button>
                    )}
                    {count > 0 && (
                      <span className="text-[10px] text-fg-tertiary tabular-nums shrink-0">{count}</span>
                    )}
                  </div>
                );
              })}
              {archivedProjects.length > 0 && (
                <div className="pt-1.5 mt-1.5 border-t border-border-default/40">
                  <button
                    type="button"
                    data-no-drag
                    aria-expanded={showArchived}
                    onClick={() => setShowArchived(v => !v)}
                    className="w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated transition-colors"
                  >
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 transition-transform ${showArchived ? 'rotate-90' : ''}`}>
                      <polyline points="9 18 15 12 9 6" />
                    </svg>
                    <span className="flex-1 text-left">{t('work:project.archivedSection', { count: archivedProjects.length })}</span>
                  </button>
                  {showArchived && archivedProjects.map(p => {
                    const selected = !allIsSelected && p.id === selectedProjectId;
                    const count = taskCounts[p.id] ?? 0;
                    return (
                      <div
                        key={p.id}
                        role="button"
                        tabIndex={0}
                        data-project-id={p.id}
                        onClick={() => onSelectProject(p.id)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectProject(p.id); } }}
                        className={`group w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left cursor-pointer transition-colors ${
                          selected
                            ? focused
                              ? 'bg-brand-500/20 ring-1 ring-brand-500/40 text-brand-500'
                              : 'bg-brand-500/15 text-brand-600'
                            : 'text-fg-secondary hover:bg-surface-elevated hover:text-fg-primary'
                        }`}
                      >
                        <span className={`w-7 h-7 rounded-md flex items-center justify-center text-[11px] font-bold shrink-0 ${
                          selected ? 'bg-brand-600 text-on-brand' : 'bg-surface-overlay text-fg-secondary'
                        }`}>
                          {p.name[0]?.toUpperCase() ?? '?'}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[12px] font-medium truncate">{p.name}</span>
                          <span className="block text-[10px] text-fg-tertiary italic">{t('work:project.statusArchived')}</span>
                        </span>
                        {count > 0 && (
                          <span className="text-[10px] text-fg-tertiary tabular-nums shrink-0">{count}</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {!hidden && onResizeStart && (
        <div
          className="w-1.5 shrink-0 cursor-col-resize touch-none group relative flex items-center justify-center"
          onPointerDown={onResizeStart}
        >
          <div className="w-px h-2/3 border-l border-dashed border-transparent group-hover:border-border-default group-active:border-fg-tertiary transition-colors" />
        </div>
      )}
    </>
  );
}
