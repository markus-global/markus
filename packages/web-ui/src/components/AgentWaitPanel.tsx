import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentWaitRecord, AgentWaitSummary } from '../api.ts';
import { waitPresentation } from '../lib/agentWait.ts';

/**
 * R9-3 — the compact wait strip.
 *
 * 设计口径（Owner 2026-12-22：「等待框根本没意义，信息凌乱」）：等待是**稳态**，
 * 不是警报——旧版把 agent 独白原文 + 5 行 dl + 原始订阅全摊成一张橙色大卡，
 * 同一句话出现四次。新版一行回答「在等什么 / 最迟何时回来 / 会不会自己醒」：
 *
 *  · 第一行 = 状态 chip + 结构化条件 + 截止时间 + 唤醒方式 + （右侧）等待起点。
 *    条件与截止时间**同源取自后端**（`waitPresentation`），不做第二套推导。
 *  · 第二行 = agent 的备注独白：唯一的人类语言解释，保留但钳到 2 行，可展开。
 *  · 第三行 = 原始订阅记录：默认折叠的 disclosure，订阅 id 不进 DOM。
 *
 * 无限期等待仍标红（`unbounded` 直接来自记录）：「说在等然后静默死亡」是这条
 * 需求要杀死的失败模式，红色语义不降级。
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
  const [noteExpanded, setNoteExpanded] = useState(false);
  const p = waitPresentation(wait);
  if (!p) return null;
  const tt = t as unknown as (key: string, opts?: Record<string, unknown>) => string;
  const unbounded = p.kind === 'unbounded';
  const raw = Array.isArray(records) ? records : [];
  const note = p.note ?? '';
  const noteClamped = note.length > 140;

  function conditionText(r: { condition: AgentWaitRecord['condition'] }): string {
    const sourceType = r.condition?.sourceType;
    return sourceType
      ? tt('common:agentWait.conditionMailboxType', { sourceType })
      : tt('common:agentWait.conditionDeadlineOnly');
  }

  return (
    <section
      data-agent-wait-panel={p.kind}
      className={`rounded-lg border px-3 py-2.5 text-xs ${
        unbounded ? 'border-red-500/25 bg-red-500/5' : 'border-border-subtle bg-surface-elevated/60'
      } ${className ?? ''}`}
    >
      {/* 第一行：状态 chip + 条件 + 截止 + 唤醒方式；等待起点靠右。 */}
      <div className="flex items-center gap-x-2 gap-y-1 flex-wrap">
        <span
          className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${
            unbounded ? 'bg-red-500/15 text-red-600' : 'bg-amber-500/15 text-amber-700'
          }`}
        >
          {unbounded ? tt('common:agentWait.chipUnbounded') : tt('common:agentWait.chipWaiting')}
        </span>
        <span data-wait-field="condition" className="text-xs font-medium text-fg-primary">
          {tt(p.conditionKey, p.conditionParams)}
        </span>
        <span
          data-wait-field="deadline"
          className={`text-[11px] ${unbounded ? 'text-red-600 font-medium' : 'text-fg-secondary'}`}
        >
          {unbounded
            ? tt('common:agentWait.panelNoDeadline')
            : tt('common:agentWait.deadlineMeta', { time: p.deadlineLabel ?? '' })}
        </span>
        <span data-wait-field="escalation" className="text-[11px] text-fg-tertiary">
          {unbounded
            ? tt('common:agentWait.unboundedOnly')
            : tt('common:agentWait.deadlineAuto')}
        </span>
        {wait?.since && (
          <span className="ml-auto text-[10px] text-fg-tertiary shrink-0">
            {tt('common:agentWait.sinceMeta', { time: new Date(wait.since).toLocaleString() })}
          </span>
        )}
      </div>

      {/* 第二行：agent 备注独白——保留（唯一人类语言解释）但钳制 + 可展开。 */}
      {note && (
        <div className="mt-1.5">
          <p
            data-wait-field="what"
            className={`text-[11px] text-fg-secondary leading-relaxed whitespace-pre-wrap break-words ${
              noteClamped && !noteExpanded ? 'line-clamp-2' : ''
            }`}
          >
            {note}
          </p>
          {noteClamped && (
            <button
              type="button"
              onClick={() => setNoteExpanded(v => !v)}
              className="mt-0.5 text-[10px] text-brand-500 hover:text-brand-400 cursor-pointer"
            >
              {noteExpanded ? tt('common:agentWait.collapseNote') : tt('common:agentWait.expandNote')}
            </button>
          )}
        </div>
      )}

      {/* 第三行：原始订阅记录——默认折叠；id 只活在 payload 里。 */}
      {raw.length > 0 && (
        <details data-wait-raw="true" className="mt-1.5">
          <summary className="cursor-pointer text-[10px] text-fg-tertiary hover:text-fg-secondary">
            {tt('common:agentWait.rawTitle')} · {raw.length}
          </summary>
          <ul className="mt-1 space-y-1">
            {raw.map((r, i) => (
              <li key={`${r.since}-${i}`} data-wait-record={i} className="text-[10px] text-fg-tertiary">
                <span className="text-fg-secondary">
                  {tt('common:agentWait.rawRecord', { n: i + 1 })}
                </span>
                {' · '}
                {conditionText(r)}
                {' · '}
                {r.unbounded
                  ? tt('common:agentWait.panelNoDeadline')
                  : new Date(r.expiresAt as string).toLocaleString()}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}