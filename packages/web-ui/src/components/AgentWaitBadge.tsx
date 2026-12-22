import { useTranslation } from 'react-i18next';
import type { AgentWaitSummary } from '../api.ts';
import { isConcreteWait, waitLabel, waitPresentation } from '../lib/agentWait.ts';

/**
 * R9-3 eye layer — the default status surface answer to "在等什么、最迟什么时候回来".
 *
 * It is an info button, not a chip: the header is one line and the full sentence
 * ("等待「…」· 最迟 …") is far too long to sit next to the agent name. The sentence lives
 * in `title` / `aria-label` (hover + assistive tech), the button itself is one glyph, and
 * a click opens the 概览 tab where the expand + raw layers live. A bounded wait is amber;
 * an unbounded one is red and pulses — it must never read as the ordinary green 空闲.
 * The subscription id is not rendered because the summary type does not carry one.
 */
export function AgentWaitBadge({
  wait,
  onClick,
  className,
}: {
  wait?: AgentWaitSummary | null;
  /** Opens the detail (概览) tab — the button is a shortcut, not a dead end. */
  onClick?: () => void;
  className?: string;
}) {
  const { t } = useTranslation(['common']);
  const p = waitPresentation(wait);
  if (!p || !isConcreteWait(p)) return null;
  const label = waitLabel(p, t as unknown as (key: string, opts?: Record<string, unknown>) => string);
  const unbounded = p.kind === 'unbounded';
  return (
    <button
      type="button"
      onClick={onClick}
      data-agent-wait={p.kind}
      data-wait-expires-at={p.expiresAt ?? ''}
      data-wait-has-note={p.note ? 'true' : 'false'}
      title={label}
      aria-label={label}
      className={`inline-flex shrink-0 items-center justify-center gap-1 rounded-full border p-1 transition-colors ${
        unbounded
          ? 'border-red-500/40 bg-red-500/10 text-red-600 hover:bg-red-500/20'
          : 'border-amber-500/30 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20'
      } ${className ?? ''}`}
    >
      <span
        aria-hidden="true"
        className={`h-1.5 w-1.5 rounded-full ${unbounded ? 'animate-pulse bg-red-500' : 'bg-amber-500'}`}
      />
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path strokeLinecap="round" d="M12 11v5M12 7.5h.01" />
      </svg>
    </button>
  );
}
