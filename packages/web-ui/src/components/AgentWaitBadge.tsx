import { useTranslation } from 'react-i18next';
import type { AgentWaitSummary } from '../api.ts';
import { waitLabel, waitPresentation } from '../lib/agentWait.ts';

/**
 * R9-3 eye layer — the default status surface answer to
 * "在等什么、最迟什么时候回来".
 *
 * A bounded wait is a calm amber chip with the backend's absolute deadline; an
 * unbounded wait is a red chip that says "无限期等待" — never the ordinary
 * green "空闲". The subscription id is not rendered because the summary type
 * does not carry one (structural, see `AgentWaitSummary`).
 */
export function AgentWaitBadge({
  wait,
  className,
}: {
  wait?: AgentWaitSummary | null;
  className?: string;
}) {
  const { t } = useTranslation(['common']);
  const p = waitPresentation(wait);
  if (!p) return null;
  const label = waitLabel(p, t as unknown as (key: string, opts?: Record<string, unknown>) => string);
  const unbounded = p.kind === 'unbounded';
  return (
    <span
      data-agent-wait={p.kind}
      data-wait-expires-at={p.expiresAt ?? ''}
      data-wait-has-note={p.note ? 'true' : 'false'}
      title={label}
      aria-label={label}
      className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
        unbounded
          ? 'border-red-500/40 bg-red-500/10 text-red-600'
          : 'border-amber-500/30 bg-amber-500/10 text-amber-700'
      } ${className ?? ''}`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          unbounded ? 'animate-pulse bg-red-500' : 'bg-amber-500'
        }`}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}
