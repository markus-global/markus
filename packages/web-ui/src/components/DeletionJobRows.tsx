/**
 * Rows for in-flight / failed deletion jobs.
 *
 * Presentation only — every piece of state comes from `useDeletionJobs` (single store
 * + single poller, see lib/deletionJobStore.ts). The row exposes its phase through
 * `data-deletion-phase` so tests and operators can assert on the rendered state
 * without reaching into component internals.
 */
import { useTranslation } from 'react-i18next';
import { type DeletionJob, extraLabelCount, jobTitle, rowPhase } from '../lib/deletionJobs.ts';

export interface DeletionJobRowsProps {
  jobs: DeletionJob[];
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
  className?: string;
  /** Injectable clock for deterministic tests. */
  nowMs?: number;
}

const PHASE_TEXT: Record<string, { key: string; className: string }> = {
  queued: { key: 'deletionJobs.cleaning', className: 'text-fg-tertiary' },
  running: { key: 'deletionJobs.cleaning', className: 'text-fg-tertiary' },
  recovering: { key: 'deletionJobs.recovering', className: 'text-amber-500' },
  failed: { key: 'deletionJobs.partialFailed', className: 'text-red-500' },
};

export function DeletionJobRows({ jobs, onRetry, onDismiss, className, nowMs }: DeletionJobRowsProps) {
  const { t } = useTranslation(['common']);
  if (jobs.length === 0) return null;
  const now = nowMs ?? Date.now();

  return (
    <div data-testid="deletion-jobs" className={className ?? 'space-y-1'}>
      {jobs.map(job => {
        const phase = rowPhase(job, now);
        const meta = PHASE_TEXT[phase];
        const extra = extraLabelCount(job);
        const isFailed = phase === 'failed';
        return (
          <div
            key={job.id}
            data-deletion-job={job.id}
            data-deletion-kind={job.kind}
            data-deletion-phase={phase}
            className={`flex items-start gap-2 rounded-lg px-2.5 py-1.5 ${
              isFailed ? 'bg-red-500/10 border border-red-500/30' : 'bg-surface-secondary/60'
            }`}
          >
            <span
              aria-hidden
              className={`mt-0.5 w-3 h-3 shrink-0 rounded-full border-2 ${
                isFailed
                  ? 'border-red-500 bg-red-500/40'
                  : 'border-brand-500 border-t-transparent animate-spin'
              }`}
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs text-fg-primary">
                {jobTitle(job)}
                {extra > 0 && (
                  <span className="ml-1 text-[10px] text-fg-tertiary" data-deletion-extra>
                    {t('common:deletionJobs.moreItems', { count: extra })}
                  </span>
                )}
              </div>
              <div className={`text-[10px] ${meta.className}`} data-deletion-status>
                {t(`common:${meta.key}`)}
              </div>
              {isFailed && job.error && (
                <div
                  data-deletion-error
                  className="mt-0.5 text-[10px] text-red-400 break-words line-clamp-2"
                  title={job.error}
                >
                  {job.error}
                </div>
              )}
            </div>
            {isFailed && (
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-deletion-retry
                  onClick={() => onRetry(job.id)}
                  className="px-2 py-0.5 text-[10px] rounded border border-red-500/40 text-red-500 hover:bg-red-500/20 transition-colors"
                >
                  {t('common:deletionJobs.retry')}
                </button>
                <button
                  type="button"
                  data-deletion-dismiss
                  onClick={() => onDismiss(job.id)}
                  className="px-2 py-0.5 text-[10px] rounded border border-border-default text-fg-tertiary hover:text-fg-secondary transition-colors"
                >
                  {t('common:deletionJobs.dismiss')}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
