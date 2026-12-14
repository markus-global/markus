import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

interface Props {
  /** 当前绝对路径（文件或目录）。 */
  path: string;
  /** 回车提交新路径：面板切到该路径（文件则打开预览，目录则进目录）。 */
  onNavigate: (path: string) => void;
  /** 地址栏右侧的文件级按钮（分享 / 外部打开 / 复制路径 / 在文件夹中打开）。 */
  actions?: ReactNode;
  className?: string;
}

/**
 * 文件地址栏 —— 和网页地址栏同一个心智模型，只是位置换成磁盘路径。
 *
 * Owner 2026-12-14 口径：「现在只有网页才有地址栏，那么是不是本地文件也应该有地址栏，
 * 然后必要的那些按钮都在地址栏右侧，并且地址栏可以复制或者编辑。这样就简单些了。」
 *
 * 三条约束：
 * 1. **一处位置事实**：地址栏是本地文件位置显示的唯一入口（目录列表、二进制、
 *    不可预览视图不再各自重复显示一份路径 + Copy/Reveal 按钮）。
 * 2. **可复制**：路径是普通输入框文本，可直接选中复制；右侧另有「复制路径」按钮。
 * 3. **可编辑**：Enter 提交后由调用方决定怎么打开；Escape / 失焦还原原路径，
 *    不把半截输入当成位置。
 */
export function FilePathBar({ path, onNavigate, actions, className = '' }: Props) {
  const { t } = useTranslation('common');
  const [draft, setDraft] = useState(path);
  const inputRef = useRef<HTMLInputElement>(null);

  // 外部路径变化（切换 tab、进子目录、自动刷新）时同步，草稿不保留上一次输入。
  useEffect(() => { setDraft(path); }, [path]);

  const commit = () => {
    const next = draft.trim();
    if (!next || next === path) {
      setDraft(path);
      return;
    }
    onNavigate(next);
  };

  return (
    <div
      data-file-address-bar
      className={`shrink-0 flex items-center gap-1 px-2 pt-2 ${className}`}
    >
      <input
        ref={inputRef}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commit();
            return;
          }
          if (e.key === 'Escape') {
            // 吞掉这次 Escape：否则面板会当成「关闭面板」。
            e.preventDefault();
            e.stopPropagation();
            setDraft(path);
            inputRef.current?.blur();
          }
        }}
        onBlur={() => setDraft(path)}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        title={path}
        aria-label={t('filePathLabel', { defaultValue: 'File path' })}
        placeholder={t('filePathPlaceholder', { defaultValue: 'Path to a file or folder' })}
        className="flex-1 min-w-0 px-2 py-1 text-xs font-mono bg-surface-primary border border-border-default rounded-md text-fg-primary outline-none focus:border-brand-500"
      />
      {actions && (
        <div className="shrink-0 flex items-center gap-0.5" data-file-address-actions>
          {actions}
        </div>
      )}
    </div>
  );
}
