import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon.tsx';

/**
 * 工作页空态（待办为空 / 无项目 / 筛选无结果）的统一版式。
 *
 * Owner 2026-12-28 两次打回后的口径：
 *  ① 「很丑，文字和按钮根本没设计感」—— 原来的居中一坨小字 + 两个异色小按钮说不出下一步；
 *  ② 「整体设计语言是简单、扁平，不要复杂阴影或层次」—— 于是**不要卡片套卡片**：
 *     不做外框、不做阴影、不做分隔线、不做色块图标底。
 *
 * 现在的形态：页面上只有一列文字，没有容器。
 *   icon（裸线条，fg-muted） → 标题（16px semibold） → 一句说明 →
 *   一排扁平按钮（主行动实心品牌色 / 次行动 1px 描边）→ 安静的脚注小字。
 */
export function WorkEmptyState({ icon, title, description, actions, footnote }: {
  icon: IconName;
  title: string;
  description?: string;
  actions?: ReactNode;
  footnote?: ReactNode;
}) {
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="min-h-full flex items-center justify-center px-6 py-10">
        <div className="w-full max-w-[400px] text-center">
          <Icon name={icon} size={22} className="mx-auto text-fg-muted" />
          <h3 className="mt-3 text-base font-semibold text-fg-primary">{title}</h3>
          {description && (
            <p className="mt-1.5 text-[13px] leading-relaxed text-fg-tertiary whitespace-pre-line">{description}</p>
          )}
          {actions && <div className="mt-5 flex items-center justify-center gap-2 flex-wrap">{actions}</div>}
          {footnote && <p className="mt-6 text-[11px] leading-relaxed text-fg-muted">{footnote}</p>}
        </div>
      </div>
    </div>
  );
}

/**
 * 空态里的扁平按钮：实心品牌色 = 主行动；1px 描边 = 次行动（不借用 amber，也不加阴影）。
 */
export function EmptyActionButton({ tone, title, onClick }: {
  tone: 'primary' | 'secondary';
  title: string;
  onClick: () => void;
}) {
  const primary = tone === 'primary';
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-4 py-2 text-[13px] font-medium rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/50 ${
        primary
          ? 'bg-brand-600 hover:bg-brand-500 text-on-brand'
          : 'border border-border-default text-fg-secondary hover:bg-surface-elevated hover:text-fg-primary'
      }`}
    >
      {title}
    </button>
  );
}
