/**
 * 待办列表移动端「密度」与 blocked 展示的判据守卫（Owner 2026-12-28）。
 *
 * 三件事各自钉一个不变量：
 *  ① 组头已说明主状态 → 行内不再重复主状态 chip（isGroupPrimaryStatus）；
 *  ② blocked 行 / 卡 / 需求同一个 chip 写者（blockedChipFor → taskStatusChip）；
 *  ③ 看板 / 依赖图这类「另一张视图」不得绕过判别位直接渲染「已阻塞」（源码形状守卫）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TFunction } from 'i18next';
import { isGroupPrimaryStatus, blockedChipFor } from './backlogRow.ts';

const here = dirname(fileURLToPath(import.meta.url));
const common = JSON.parse(readFileSync(join(here, '..', 'locales', 'zh-CN', 'common.json'), 'utf8')) as Record<string, unknown>;
const tr = ((key: string) => {
  const path = key.includes(':') ? key.split(':')[1]! : key;
  const val = path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), common);
  return typeof val === 'string' ? val : key;
}) as unknown as TFunction;

describe('移动端待办行：组头已说明的状态不重复', () => {
  it('todo 组里的 pending = 主状态（隐藏 chip）；in_progress 组里的 blocked 不是（显示缘由 chip）', () => {
    expect(isGroupPrimaryStatus('todo', 'pending')).toBe(true);
    expect(isGroupPrimaryStatus('in_progress', 'in_progress')).toBe(true);
    expect(isGroupPrimaryStatus('in_progress', 'blocked')).toBe(false);
    expect(isGroupPrimaryStatus('done', 'completed')).toBe(true);
    expect(isGroupPrimaryStatus('review', 'review')).toBe(true);
  });

  it('closed 组没有主状态：rejected / cancelled / archived 都要显示具体状态', () => {
    for (const s of ['rejected', 'cancelled', 'archived']) {
      expect(isGroupPrimaryStatus('closed', s)).toBe(false);
    }
  });
});

describe('blockedChipFor：任务 / 需求同一条 blocked 词表（带缘由）', () => {
  it('blocked + deps → 等待依赖项完成（中性）', () => {
    const chip = blockedChipFor(tr, { status: 'blocked', blockedReason: 'deps' });
    expect(chip?.label).toBe('等待依赖项完成');
  });

  it('blocked + hold → 被暂停，等待恢复（与 deps 不同字、不同色）', () => {
    const deps = blockedChipFor(tr, { status: 'blocked', blockedReason: 'deps' });
    const hold = blockedChipFor(tr, { status: 'blocked', blockedReason: 'hold' });
    expect(hold?.label).toBe('被暂停，等待恢复');
    expect(hold?.cls).not.toBe(deps?.cls);
  });

  it('旧数据（blockedReason = null）：有依赖按 deps，无依赖按 hold', () => {
    expect(blockedChipFor(tr, { status: 'blocked', blockedReason: null, blockedBy: ['t1'] })?.label).toBe('等待依赖项完成');
    expect(blockedChipFor(tr, { status: 'blocked', blockedReason: null, blockedBy: [] })?.label).toBe('被暂停，等待恢复');
    // 需求没有 blockedBy 边，只有 blockedReason
    expect(blockedChipFor(tr, { status: 'blocked', blockedReason: 'hold' })?.label).toBe('被暂停，等待恢复');
  });

  it('非 blocked → null（调用方退回各自静态徽章）', () => {
    expect(blockedChipFor(tr, { status: 'in_progress' })).toBeNull();
    expect(blockedChipFor(tr, { status: 'pending' })).toBeNull();
  });
});

describe('源码形状守卫：另一张视图不得绕过 blocked 判别位', () => {
  const dagSrc = readFileSync(join(here, '..', 'components', 'TaskDAG.tsx'), 'utf8');
  const workSrc = readFileSync(join(here, '..', 'pages', 'Work.tsx'), 'utf8');

  it('TaskDAG 节点按缘由渲染（blockedReasonOf + taskStatusLabel(…, blockedReason)）', () => {
    expect(dagSrc).toContain("import { blockedReasonOf } from '../lib/blockedReason.ts';");
    expect(dagSrc).toMatch(/blockedReasonOf\(task\)/);
    expect(dagSrc).toMatch(/taskStatusLabel\('blocked', t, blockedReason\)/);
    expect(dagSrc).toMatch(/blockedReasonOf\(req\)/);
    // blocked 节点走缘由 chip（BLOCKED_TONE），不再一律「已阻塞」。
    expect(dagSrc).toMatch(/blockedReason && blockedTone \?/);
  });

  it('移动端待办行：主状态不重复 chip（走 isGroupPrimaryStatus），并隐藏普通任务的类型徽章', () => {
    expect(workSrc).toMatch(/const showStatus = !!statusDisplay && !isGroupPrimaryStatus\(row\.group, status\);/);
    expect(workSrc).toMatch(/const showTypeBadge = row\.kind === 'req' \|\| row\.data\.taskType === 'scheduled';/);
  });

  it('看板需求卡 / 需求详情头 / 需求列表行都走 blockedChipFor（需求 blocked 也带缘由）', () => {
    expect((workSrc.match(/blockedChipFor\(t, req\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(workSrc).toMatch(/blockedChipFor\(t, row\.data\)/);
  });

  it('工作页三处空态都走统一扁平版式（WorkEmptyState + EmptyActionButton），无卡片/阴影套娃', () => {
    expect((workSrc.match(/<WorkEmptyState/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(workSrc).toMatch(/<EmptyActionButton tone="primary"/);
    expect(workSrc).toMatch(/<EmptyActionButton tone="secondary"/);
    // 扁平纪律（Owner 2026-12-28）：空态组件里不出现阴影 / 外框卡片 / amber 次按钮。
    const emptyStateSrc = readFileSync(join(here, '..', 'components', 'WorkEmptyState.tsx'), 'utf8');
    expect(emptyStateSrc).toMatch(/tone === 'primary'/);
    expect(emptyStateSrc).not.toContain('amber-500');
    expect(emptyStateSrc).not.toMatch(/className="[^"]*\bshadow-/);
    expect(emptyStateSrc).not.toMatch(/rounded-2xl.*border border-border-default bg-surface-secondary/);
  });
});
