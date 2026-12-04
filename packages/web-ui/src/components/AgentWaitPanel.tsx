import { useTranslation } from 'react-i18next';
import type { AgentWaitRecord, AgentWaitSummary } from '../api.ts';
import { waitLabel, waitPresentation } from '../lib/agentWait.ts';

/**
 * R9-3 — expand layer + raw layer for one agent's wait.
 *
 * Expand layer answers the follow-up questions behind "在等什么、最迟什么时候回来":
 * the reason, the structured condition, the absolute deadline, when it started,
 * and the escalation path (bounded waits are woken by the expiry sweep; an
 * unbounded wait is the silent-death case and says so in red).
 *
 * Raw layer is an explicit disclosure of the subscription records. The record id
 * is deliberately NOT rendered — the card's contract is "默认不露出订阅 id", and
 * a collapsed-by-default disclosure is still the default surface. The id exists in
 * the payload only so a developer can correlate with the backend when debugging.
 */
export function AgentWaitPanel({
  wait,
  records,
  className,
}: {
  wait?: AgentWaitSummary | null;
  records?: AgentWaitRecord[] | null;
  className?: string;
}) {
  const { t } = useTranslation(['common']);
  const p = waitPresentation(wait);
  if (!p) return null;
  const tt = t as unknown as (key: string, opts?: Record<string, unknown>) => string;
  const unbounded = p.kind === 'unbounded';
  const headline = waitLabel(p, tt);
  const raw = Array.isArray(records) ? records : [];

  function conditionText(r: { condition: AgentWaitRecord['condition'] }): string {
    switch (r.condition.kind) {
      case 'mailbox-any':
        return tt('common:agentWait.conditionMailboxAny');
      case 'mailbox-type':
        return tt('common:agentWait.conditionMailboxType', { sourceType: r.condition.sourceType });
      default:
        return tt('common:agentWait.conditionDeadlineOnly');
    }
  }

  return (
    <section
      data-agent-wait-panel={p.kind}
      className={`rounded-lg border p-3 text-xs ${
        unbounded ? 'border-red-500/40 bg-red-500/5' : 'border-amber-500/30 bg-amber-500/5'
      } ${className ?? ''}`}
    >
      <div className={`font-medium ${unbounded ? 'text-red-600' : 'text-amber-700'}`}>{headline}</div>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-fg-tertiary">{tt('common:agentWait.panelWhat')}</dt>
        <dd data-wait-field="what" className="text-fg-secondary break-words">
          {p.note ?? tt(p.conditionKey, p.conditionParams)}
        </dd>
        <dt className="text-fg-tertiary">{tt('common:agentWait.panelCondition')}</dt>
        <dd data-wait-field="condition" className="text-fg-secondary">
          {tt(p.conditionKey, p.conditionParams)}
        </dd>
        <dt className="text-fg-tertiary">{tt('common:agentWait.panelDeadline')}</dt>
        <dd data-wait-field="deadline" className={unbounded ? 'text-red-600 font-medium' : 'text-fg-secondary'}>
          {unbounded ? tt('common:agentWait.panelNoDeadline') : (p.deadlineLabel ?? '')}
        </dd>
        <dt className="text-fg-tertiary">{tt('common:agentWait.panelSince')}</dt>
        <dd data-wait-field="since" className="text-fg-secondary">
          {wait?.since ? new Date(wait.since).toLocaleString() : ''}
        </dd>
        <dt className="text-fg-tertiary">{tt('common:agentWait.panelEscalation')}</dt>
        <dd data-wait-field="escalation" className="text-fg-secondary">
          {unbounded
            ? tt('common:agentWait.escalationUnbounded')
            : tt('common:agentWait.escalationBounded')}
        </dd>
      </dl>
      {(wait?.supersededCount ?? 0) > 0 && (
        <p data-wait-superseded={wait!.supersededCount} className="mt-2 text-fg-tertiary">
          {tt('common:agentWait.superseded', { n: wait!.supersededCount })}
        </p>
      )}
      {raw.length > 0 && (
        <details data-wait-raw="true" className="mt-2">
          <summary className="cursor-pointer text-fg-tertiary">
            {tt('common:agentWait.rawTitle')}
          </summary>
          <ul className="mt-1 space-y-1">
            {raw.map((r, i) => (
              <li key={`${r.since}-${i}`} data-wait-record={i} className="text-fg-tertiary">
                <span className="text-fg-secondary">
                  {tt('common:agentWait.rawRecord', { n: i + 1 })}
                </span>
                {' · '}
                {conditionText(r)}
                {' · '}
                {r.unbounded
                  ? tt('common:agentWait.panelNoDeadline')
                  : new Date(r.expiresAt as string).toLocaleString()}
                {' · '}
                {/* 原始层也不渲染订阅 id（默认不露出的契约） */}
                {tt('common:agentWait.rawIdHidden')}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
