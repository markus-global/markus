import { describe, it, expect } from 'vitest';
import {
  ATTENTION_TABS,
  attentionTabCounts,
  attentionTabOf,
  filterAttention,
  type AttentionTab,
} from './attentionGroups.ts';
import type { AttentionItem, AttentionKind } from './attentionQueue.ts';

const item = (id: string, kind: AttentionKind, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  kind,
  title: id,
  priority: 'none',
  waitingSince: '2026-12-01T00:00:00.000Z',
  waitingBasis: 'requested',
  target: { page: 'WORK', params: {} },
  isNew: false,
  ...over,
});

const ALL_KINDS: AttentionKind[] = [
  'agent_question',
  'approval_request',
  'requirement_approval',
  'task_review',
  'blocked_hold',
  'task_failed',
  'unread_message',
];

describe('attentionGroups', () => {
  it('maps every kind into exactly one presentation tab', () => {
    expect(attentionTabOf('agent_question')).toBe('actionable');
    expect(attentionTabOf('approval_request')).toBe('actionable');
    expect(attentionTabOf('requirement_approval')).toBe('actionable');
    expect(attentionTabOf('task_review')).toBe('actionable');
    expect(attentionTabOf('blocked_hold')).toBe('issues');
    expect(attentionTabOf('task_failed')).toBe('issues');
    expect(attentionTabOf('unread_message')).toBe('messages');
    // 闭集自检：新增 kind 而没有归类时，这里会直接炸。
    for (const k of ALL_KINDS) expect(ATTENTION_TABS).toContain(attentionTabOf(k));
  });

  it('counts tabs without changing the incoming order', () => {
    const items = ALL_KINDS.map(k => item(`i-${k}`, k));
    expect(attentionTabCounts(items)).toEqual({ all: 7, actionable: 4, issues: 2, messages: 1 });
  });

  it('filters by tab while preserving deriveInbox order', () => {
    const items = [item('m1', 'unread_message'), item('a1', 'approval_request'), item('b1', 'blocked_hold'), item('a2', 'task_review')];
    expect(filterAttention(items, 'all').map(i => i.id)).toEqual(['m1', 'a1', 'b1', 'a2']);
    expect(filterAttention(items, 'actionable').map(i => i.id)).toEqual(['a1', 'a2']);
    expect(filterAttention(items, 'issues').map(i => i.id)).toEqual(['b1']);
    expect(filterAttention(items, 'messages').map(i => i.id)).toEqual(['m1']);
  });

  it('all returns a copy so callers cannot mutate the queue', () => {
    const items = [item('a1', 'approval_request')];
    const out = filterAttention(items, 'all');
    expect(out).not.toBe(items);
    expect(out).toEqual(items);
  });

  it('every tab has a label key', () => {
    const tabs: AttentionTab[] = ['all', 'actionable', 'issues', 'messages'];
    expect([...ATTENTION_TABS].sort()).toEqual([...tabs].sort());
  });
});
