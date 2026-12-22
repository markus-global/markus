import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { api, type DirectoryEntry } from '../api.ts';
import { useNativeBrowserOverlay } from '../hooks/useNativeBrowserOverlay.ts';

/**
 * Web 文件夹浏览器弹窗（桌面端原生 `selectDirectory` 对话框不可用时的兜底）。
 * - 数据源：GET /files/preview?path=<dir> → `{ type:'directory', path, entries }`
 *   （后端已展开 `~`、过滤点文件、目录在前）。
 * - 只展示子目录；面包屑 + 上级目录导航；「选择此文件夹」回传当前目录绝对路径。
 * - `initialPath` 不是目录（文件或不存在）时回退到 `~`，不报错打断用户。
 */
export function FolderPickerModal({ initialPath, title, onSelect, onClose }: {
  initialPath?: string;
  title: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('common');
  useNativeBrowserOverlay(true);

  const [currentPath, setCurrentPath] = useState(initialPath?.trim() || '~');
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (path: string): Promise<boolean> => {
    setLoading(true);
    setError('');
    try {
      const res = await api.files.preview(path);
      if (res.type === 'directory' && res.path) {
        setCurrentPath(res.path);
        setEntries((res.entries ?? []).filter(e => e.isDirectory));
        setLoading(false);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }, []);

  // 首次加载：initialPath 不是目录（404 / 文件 / 请求失败）→ 回退 `~`。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const ok = await load(currentPath);
      if (cancelled) return;
      if (!ok && currentPath !== '~') {
        const okHome = await load('~');
        if (cancelled) return;
        if (!okHome) setError(t('folderPicker.loadFailed'));
      } else if (!ok) {
        setError(t('folderPicker.loadFailed'));
      }
      if (!cancelled) setLoading(false);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const navigate = async (path: string) => {
    const ok = await load(path);
    if (!ok) setError(t('folderPicker.loadFailed'));
  };

  const segments = currentPath.split('/').filter(Boolean);
  const crumbs: { label: string; path: string }[] = [];
  let acc = '';
  for (const seg of segments) {
    acc += `/${seg}`;
    crumbs.push({ label: seg, path: acc });
  }
  const parentPath = segments.length > 1 ? crumbs[crumbs.length - 2].path : null;

  return createPortal(
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="bg-surface-secondary border border-border-default rounded-xl shadow-2xl w-full max-w-md max-h-[80dvh] flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-4 pt-4 pb-2 flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-fg-primary truncate">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="shrink-0 text-fg-tertiary hover:text-fg-primary transition-colors"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
          </button>
        </div>

        {/* 面包屑 + 上级目录 */}
        <div className="px-4 pb-2 flex items-center gap-1 flex-wrap text-[11px]">
          {parentPath && (
            <button
              type="button"
              onClick={() => void navigate(parentPath)}
              title={t('folderPicker.up')}
              className="shrink-0 px-1.5 py-0.5 rounded bg-surface-overlay text-fg-secondary hover:text-fg-primary transition-colors"
            >
              ↑ {t('folderPicker.up')}
            </button>
          )}
          {crumbs.map((c, i) => (
            <span key={c.path} className="flex items-center gap-1 min-w-0">
              {i > 0 && <span className="text-fg-tertiary">/</span>}
              <button
                type="button"
                onClick={() => void navigate(c.path)}
                className={`px-1 py-0.5 rounded transition-colors truncate max-w-[9rem] ${i === crumbs.length - 1 ? 'text-fg-primary font-medium' : 'text-fg-secondary hover:text-fg-primary'}`}
                title={c.path}
              >
                {c.label}
              </button>
            </span>
          ))}
        </div>

        {/* 目录列表 */}
        <div className="flex-1 overflow-y-auto mx-4 mb-2 border border-border-default rounded-lg bg-surface-primary min-h-[12rem]">
          {loading && <div className="px-3 py-6 text-center text-[11px] text-fg-tertiary">{t('loading')}</div>}
          {!loading && error && <div className="px-3 py-6 text-center text-[11px] text-red-500">{error}</div>}
          {!loading && !error && entries.length === 0 && (
            <div className="px-3 py-6 text-center text-[11px] text-fg-tertiary">{t('folderPicker.empty')}</div>
          )}
          {!loading && !error && entries.map(e => (
            <button
              key={e.path}
              type="button"
              onClick={() => void navigate(e.path)}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-secondary hover:bg-surface-overlay hover:text-fg-primary transition-colors"
              title={e.path}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-fg-tertiary shrink-0"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>
              <span className="truncate">{e.name}</span>
            </button>
          ))}
        </div>

        {/* 当前路径 + 选择按钮 */}
        <div className="px-4 pb-4 flex items-center gap-2">
          <div className="flex-1 min-w-0 px-2.5 py-1.5 text-[11px] font-mono bg-surface-primary border border-border-default rounded-md text-fg-secondary truncate" title={currentPath}>
            {currentPath}
          </div>
          <button
            type="button"
            onClick={() => onSelect(currentPath)}
            disabled={loading || !!error}
            className="shrink-0 px-3 py-1.5 text-xs bg-brand-600 text-on-brand rounded-md hover:bg-brand-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          >
            {t('folderPicker.select')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}