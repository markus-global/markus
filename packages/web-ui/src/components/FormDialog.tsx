import { useEffect, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon.tsx';
import { DIALOG_ERROR_CLS } from '../lib/dialogStyles.ts';

/**
 * 创建类弹窗的统一底座（项目 / 需求 / 任务，Owner 2026-12-28）。
 *
 * 三个弹窗原先各写各的：宽度 26rem vs 28rem、有的带副标题有的不带、有的带
 * `shadow-2xl` 有的不带、必填星号有的灰有的红、有的有关闭 X 有的只有「取消」。
 * 产品设计语言是「简单、扁平，不要复杂阴影或层次」，所以这里只有一个壳：
 *
 *   · 扁平：无阴影、无分隔线，`rounded-xl` + 1px 边框 + surface 底；
 *   · 头部：标题 + 一句副标题 + 右上角 X（与「取消」同一条关闭路径）；
 *   · 正文：调用方传 children（统一用 ROW_GRID_CLS 的 label/control 两列）；
 *   · 错误条：`error` 非空时贴在底部按钮上方；
 *   · 底部：右对齐的取消 / 主按钮（DIALOG_GHOST_BTN_CLS / DIALOG_PRIMARY_BTN_CLS）；
 *   · Esc 关闭（由壳统一处理，弹窗实现不再各自挂监听）。
 */
export function FormDialog({
  title,
  subtitle,
  onClose,
  onSubmit,
  error,
  footer,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  /** 有表单提交语义时传（项目弹窗）。不传时只是普通容器。 */
  onSubmit?: (e?: FormEvent) => void;
  error?: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation(['common']);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[10050] flex items-center justify-center bg-black/50 p-3"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit?.(e);
        }}
        className="w-full max-w-[30rem] max-h-[90dvh] overflow-y-auto rounded-xl border border-border-default bg-surface-secondary p-5 sm:p-6"
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h3 className="text-[15px] font-semibold leading-snug text-fg-primary">{title}</h3>
            {subtitle && <p className="mt-1 text-xs leading-relaxed text-fg-tertiary">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('close')}
            className="shrink-0 -mr-1 -mt-1 p-1 text-fg-tertiary hover:text-fg-primary transition-colors"
          >
            <Icon name="x" size={16} />
          </button>
        </div>
        <div className="space-y-3.5">{children}</div>
        {error && <div className={`mt-3.5 ${DIALOG_ERROR_CLS}`}>{error}</div>}
        {footer && <div className="flex justify-end gap-2 pt-5">{footer}</div>}
      </form>
    </div>,
    document.body,
  );
}

/** 必填星号：三处弹窗同一写法（红点，不写进文案里，免得各语言漏掉/漂移）。 */
export function RequiredMark() {
  return <span className="text-red-500"> *</span>;
}
