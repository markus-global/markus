import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

interface Props {
  /** 当前绝对路径（文件或目录）。 */
  path: string;
  /** 回车提交新路径：面板切到该路径（文件则打开预览，目录则进目录）。 */
  onNavigate: (path: string) => void;
  /**
   * 地址栏**里面**的按键（贴着输入框右侧、有分隔线）——与「这条路径 / 这份内容」相关：
   * 分享 / 用系统应用打开 / 复制路径 / 打开目录。
   */
  inlineActions?: ReactNode;
  /**
   * 地址栏**外面**右侧的按键——与路径无关的动作（目前只有「加入对话」）。
   * Owner 2026-12-14 口径：「复制路径、打开目录应该在地址栏里面，只有 add to chat 在地址栏右侧，这样好区分。」
   */
  actions?: ReactNode;
  className?: string;
}

/**
 * 文件地址栏 —— 和网页地址栏同一个心智模型，只是位置换成磁盘路径。
 *
 * 三层结构，视觉上分组（不靠猜）：
 *   [ 路径输入框 ……………… │ ⧉ 📂 ]   [加入对话]
 *   └──────── 地址栏本体 ────────┘   └ 栏外动作 ┘
 *
 * 其余约束：
 * 1. **一处位置事实**：地址栏是本地文件位置显示的唯一入口（目录列表、二进制、
 *    不可预览视图不再各自重复显示一份路径）。
 * 2. **可复制**：路径是普通输入框文本，可直接选中复制；里面另有「复制路径」按钮。
 * 3. **可编辑**：Enter 提交后由调用方决定怎么打开；Escape / 失焦还原原路径。
 */
export function FilePathBar({ path, onNavigate, inlineActions, actions, className = '' }: Props) {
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
      className={`shrink-0 flex items-center gap-1.5 px-2 pt-2 ${className}`}
    >
      <div
        data-file-address-field
        className="flex-1 min-w-0 flex items-center gap-1 pl-2 pr-1 h-7 bg-surface-primary border border-border-default rounded-md focus-within:border-brand-500 transition-colors"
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
          className="flex-1 min-w-0 h-full bg-transparent text-xs font-mono text-fg-primary outline-none"
        />
        {inlineActions && (
          <div
            data-file-address-inline
            className="shrink-0 flex items-center gap-0.5 pl-1 border-l border-border-default"
          >
            {inlineActions}
          </div>
        )}
      </div>
      {actions && (
        <div className="shrink-0 flex items-center gap-0.5" data-file-address-actions>
          {actions}
        </div>
      )}
    </div>
  );
}
