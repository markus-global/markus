import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type DeliverableInfo, type ProjectInfo } from '../api.ts';
import { navBus } from '../navBus.ts';
import { PAGE } from '../routes.ts';
import { ListLoading } from './AsyncState.tsx';
import { FolderPickerModal } from './FolderPickerModal.tsx';

/**
 * 项目详情「知识库」区块（需求 A / V2 架构）。
 * - 绑定/移除知识库根目录（knowledgeBasePaths）
 * - 「重新同步」→ POST /projects/:id/knowledge/sync → upsert source='knowledge' 交付物
 * - 列出项目知识库文件（复用交付物列表），点击 → 产出物页面筛选预览
 * - 「在产出物中查看」→ 导航 Deliverables（project + source=knowledge）
 */
export function ProjectKnowledgePanel({ project, onUpdateProject }: {
  project: ProjectInfo;
  onUpdateProject: (data: Partial<ProjectInfo>) => Promise<void>;
}) {
  const { t } = useTranslation(['work', 'common']);
  const paths = project.knowledgeBasePaths ?? [];
  const [draftPath, setDraftPath] = useState('');
  const [syncing, setSyncing] = useState(false);
  // `true` from the start: the panel must not claim "no documents" before the
  // first fetch settles (premature-empty bug).
  const [loadingDocs, setLoadingDocs] = useState(true);
  const [docs, setDocs] = useState<DeliverableInfo[]>([]);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [confirmRemovePath, setConfirmRemovePath] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const loadDocs = useCallback(async () => {
    if (!project.id) return;
    setLoadingDocs(true);
    try {
      const { results } = await api.deliverables.search({ projectId: project.id, source: 'knowledge', limit: 200 });
      setDocs(results);
    } catch (err) {
      setNotice({ type: 'error', text: `${t('work:project.kbLoadFailed')}: ${String(err)}` });
    } finally {
      setLoadingDocs(false);
    }
  }, [project.id, t]);

  useEffect(() => { void loadDocs(); }, [loadDocs]);

  const handleAddPath = async () => {
    const p = draftPath.trim();
    if (!p || syncing) return;
    try {
      const next = [...new Set([...paths, p])];
      await onUpdateProject({ knowledgeBasePaths: next });
      setDraftPath('');
      // 绑定后同步所有已绑路径（而非仅新路径），避免覆盖旧目录的文件
      await runSync();
    } catch (err) {
      setNotice({ type: 'error', text: `${t('work:project.kbPathsSaveFailed')}: ${String(err)}` });
    }
  };

  const handleConfirmRemovePath = async () => {
    const target = confirmRemovePath;
    if (!target || syncing) return;
    setConfirmRemovePath(null);
    const next = paths.filter(x => x !== target);
    await onUpdateProject({ knowledgeBasePaths: next });
    // 删除路径后重新同步：移除的路径对应的文件应被清理
    // 如果已无绑定路径，传空数组同步 → 后端会标记所有知识库文件为 outdated
    await runSync(next);
  };

  // Directory picker: desktop uses the native dialog; web opens the in-app
  // folder browser (FolderPickerModal). Either way it fills the path field;
  // binding still happens on「绑定」.
  const canPickDir = typeof window !== 'undefined' && !!window.markusDesktop?.selectDirectory;

  const handleBrowse = async () => {
    if (!canPickDir) { setPickerOpen(true); return; }
    try {
      const dir = await window.markusDesktop?.selectDirectory?.(t('work:project.kbBrowseTitle'));
      if (dir) setDraftPath(dir);
    } catch (err) {
      setNotice({ type: 'error', text: `${t('work:project.kbBrowseFailed')}: ${String(err)}` });
    }
  };

  const runSync = async (roots?: string[]) => {
    if (syncing) return;
    setSyncing(true);
    setNotice(null);
    try {
      // roots === [] 表示「清空所有知识库文件」，必须传 [] 而非 undefined
      const res = await api.projects.syncKnowledge(project.id, roots);
      setNotice({
        type: res.errors.length > 0 ? 'error' : 'success',
        text: t('work:project.kbSyncResult', {
          scanned: res.scanned,
          registered: res.registered,
          updated: res.updated,
          outdated: res.outdated,
          errors: res.errors.length,
        }),
      });
      await loadDocs();
    } catch (err) {
      setNotice({ type: 'error', text: `${t('work:project.kbSyncFailed')}: ${String(err)}` });
    } finally {
      setSyncing(false);
    }
  };

  const handleSync = async () => {
    await runSync(paths.length ? paths : undefined);
  };

  const openInDeliverables = (deliverableId?: string) => {
    navBus.navigate(PAGE.DELIVERABLES, {
      projectId: project.id,
      source: 'knowledge',
      ...(deliverableId ? { openDeliverable: deliverableId } : {}),
    });
  };

  return (
    <div className="bg-surface-elevated rounded-xl p-4">
      <div className="flex items-center justify-between gap-2 mb-3">
        <h4 className="text-xs font-semibold text-fg-secondary">{t('work:project.kbHeading')}</h4>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => openInDeliverables()}
            className="text-[10px] px-2 py-1 rounded-md text-fg-tertiary hover:text-brand-500 hover:bg-surface-overlay transition-colors"
          >
            {t('work:project.kbOpenInDeliverables')}
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={syncing || paths.length === 0}
            className="text-[10px] px-2 py-1 rounded-md bg-brand-600 text-on-brand hover:bg-brand-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {syncing ? t('work:project.kbSyncing') : t('work:project.kbSync')}
          </button>
        </div>
      </div>

      {/* Confirm remove dialog */}
      {confirmRemovePath && (
        <div className="mb-3 px-3 py-2 bg-surface-overlay border border-border-default rounded-lg">
          <p className="text-xs text-fg-secondary mb-2">{t('work:project.kbRemoveConfirm', { path: confirmRemovePath })}</p>
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => setConfirmRemovePath(null)}
              className="px-2.5 py-1 text-xs rounded-md bg-surface-secondary text-fg-secondary hover:text-fg-primary border border-border-default transition-colors"
            >{t('common:cancel')}</button>
            <button
              type="button"
              onClick={() => void handleConfirmRemovePath()}
              disabled={syncing}
              className="px-2.5 py-1 text-xs rounded-md bg-red-600 text-white hover:bg-red-500 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >{syncing ? t('work:project.kbSyncing') : t('common:confirm')}</button>
          </div>
        </div>
      )}

      {/* Bound paths */}
      <div className="space-y-1.5 mb-3">
        {paths.length === 0 && (
          <p className="text-[11px] text-fg-tertiary">{t('work:project.kbNoPaths')}</p>
        )}
        {paths.map((p, i) => (
          <div key={`${p}-${i}`} className="flex items-center gap-2 group">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-fg-tertiary shrink-0">
              <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z" />
            </svg>
            <span className="text-xs text-fg-secondary flex-1 min-w-0 truncate font-mono" title={p}>{p}</span>
            <button
              type="button"
              onClick={() => setConfirmRemovePath(p)}
              className="text-fg-tertiary hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
              title={t('work:project.removeRepo')}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
            </button>
          </div>
        ))}
        <div className="flex gap-2">
          <input
            value={draftPath}
            onChange={e => setDraftPath(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void handleAddPath(); }}
            placeholder={t('work:project.kbPathPlaceholder')}
            className="flex-1 min-w-0 px-2.5 py-1.5 text-xs bg-surface-primary border border-border-default rounded-md text-fg-primary placeholder:text-fg-tertiary font-mono"
          />
          <button
            type="button"
            onClick={() => void handleBrowse()}
            disabled={syncing}
            title={t('work:project.kbBrowse')}
            className="shrink-0 px-2.5 py-1.5 text-xs bg-surface-overlay text-fg-secondary hover:text-fg-primary rounded-md disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {t('work:project.kbBrowse')}
          </button>
          <button
            type="button"
            onClick={handleAddPath}
            disabled={!draftPath.trim() || syncing}
            className="px-2.5 py-1.5 text-xs bg-surface-overlay text-fg-secondary hover:text-fg-primary rounded-md disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {syncing ? t('work:project.kbSyncing') : t('work:project.kbAdd')}
          </button>
        </div>
      </div>

      {notice && (
        <div className={`mb-2 px-2.5 py-1.5 text-[11px] rounded-md ${notice.type === 'success' ? 'bg-green-500/15 text-green-600' : 'bg-red-500/15 text-red-500'}`}>
          {notice.text}
        </div>
      )}

      {/* Knowledge documents (source='knowledge' deliverables) */}
      <div className="border-t border-border-default/60 pt-3">
        <h5 className="text-[11px] font-medium text-fg-tertiary mb-2">
          {t('work:project.kbDocsHeading')}{docs.length > 0 && <span className="ml-1 text-fg-muted">({docs.length})</span>}
        </h5>
        {loadingDocs ? (
          <ListLoading variant="text" label={t('work:project.kbLoadingDocs')} className="px-0" />
        ) : docs.length === 0 ? (
          <p className="text-[11px] text-fg-tertiary">{t('work:project.kbNoDocs')}</p>
        ) : (
          <div className="max-h-64 overflow-y-auto space-y-0.5">
            {docs.map(d => (
              <button
                key={d.id}
                type="button"
                onClick={() => openInDeliverables(d.id)}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-surface-overlay transition-colors group"
                title={d.reference ?? d.title}
              >
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface-overlay text-fg-tertiary shrink-0 uppercase">{d.format ?? 'file'}</span>
                <span className="text-xs text-fg-secondary truncate flex-1 min-w-0 group-hover:text-brand-500">{d.title}</span>
                <span className="text-[10px] text-fg-muted shrink-0">→</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {pickerOpen && (
        <FolderPickerModal
          initialPath={draftPath.trim() || undefined}
          title={t('work:project.kbBrowseTitle')}
          onSelect={dir => { setDraftPath(dir); setPickerOpen(false); }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}