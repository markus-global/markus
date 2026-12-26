/**
 * 回归：tsk_133c17e14181541c0898fc98（2026-12-26）
 *
 * Bug ②（次生）：no-submit 重试有两个调度器抢同一事实，退避形同虚设。
 *
 * 事故形态（tsk_02cc4bef round1，runtime 日志实测）：
 *   11:47:09.091 task-service：「auto-retrying in 30.61s (strike 1/8)」→ 已排退避定时器
 *   11:47:09.136 attention：「Abnormal completion detected, requeueing for retry」
 *               （type=task_status_update, retryCount=1, reason=empty reply）
 *   11:47:09.139 下一个 run 立刻开始（**49ms 后**，不是 30.6s 后）
 *   ⇒ 8 个 strikes 全落在 2.5 分钟内（11:46:50 → 11:49:31），退避本应拉开 ~25 分钟。
 *
 * 根因：任务执行项（`intent='trigger_execution'`）的 handler 按契约 resolve('')
 * 并返回 undefined（执行本身是产物，没有「回复文本」）。`detectAbnormalCompletion`
 * 只看 `invokesLLM`（trigger_execution 会把它上调为 true）→ 把**每一次**正常的
 * 任务执行判成 「empty reply from LLM-invoking item」→ mailbox.requeue →
 * 同一条 item 带着原闭包立刻重跑（MAILBOX_ITEM_MAX_RETRIES=2 次），再叠上
 * task-service 的退避定时器。
 *
 * 修法（单写者）：任务执行项的「算不算失败 / 要不要重试 / 等多久」由
 * TaskService 的 no-submit 守卫（strike 预算 + TASK_RETRY_DELAYS_MS 退避）
 * 唯一判定；attention 的通用「空 reply = 异常」判定不适用于它。
 *
 * 修复前本文件两条用例必红（detectAbnormalCompletion 返回 abnormal；
 * controller 把 item 重新排回队列、retryCount=1）。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  AttentionController,
  detectAbnormalCompletion,
  type AttentionDelegate,
} from '../src/attention.js';
import { AgentMailbox } from '../src/mailbox.js';
import { EventBus } from '../src/events.js';
import type { MailboxPriority } from '@markus/shared';

const AGENT_ID = 'task-exec-item-agent';

function makeController(delegateOverrides?: Partial<AttentionDelegate>) {
  const eventBus = new EventBus();
  const mailbox = new AgentMailbox(AGENT_ID, eventBus);
  const delegate: AttentionDelegate = {
    processMailboxItem: vi.fn().mockResolvedValue(undefined),
    onDecisionMade: vi.fn(),
    onFocusChanged: vi.fn(),
    evaluateInterrupt: vi.fn().mockResolvedValue('continue'),
    onTriageCompleted: vi.fn(),
    onDeliberationCompleted: vi.fn(),
    ...delegateOverrides,
  };
  const controller = new AttentionController(AGENT_ID, mailbox, eventBus);
  controller.setDelegate(delegate);
  return { controller, mailbox, delegate };
}

describe('task execution items are never requeued by the abnormal-completion path', () => {
  it('detectAbnormalCompletion: 任务执行项（intent=trigger_execution）的空 reply 不是异常', () => {
    const { mailbox } = makeController();
    const item = mailbox.enqueue('task_status_update', {
      summary: 'Task: do the work',
      content: 'do the work',
      taskId: 'tsk_exec_item',
    }, { priority: 1 as MailboxPriority, intent: 'trigger_execution' });

    expect(item.envelope?.intent).toBe('trigger_execution');
    // 任务执行项按契约 resolve('') / 返回 undefined —— 重试由 TaskService 判定。
    expect(detectAbnormalCompletion('', item)).toBeUndefined();
    expect(detectAbnormalCompletion(undefined, item)).toBeUndefined();
  });

  it('controller completes the task execution item instead of requeueing it (no immediate re-dispatch)', async () => {
    const { controller, mailbox, delegate } = makeController({
      // 与真实 handler 同口径：任务执行项返回 undefined（resolve('')）。
      processMailboxItem: vi.fn().mockResolvedValue(undefined),
    });
    const item = mailbox.enqueue('task_status_update', {
      summary: 'Task: do the work',
      content: 'do the work',
      taskId: 'tsk_exec_item',
    }, { priority: 1 as MailboxPriority, intent: 'trigger_execution' });
    controller['running'] = true;
    const requeueSpy = vi.spyOn(mailbox, 'requeue');

    await controller['processFocusedItem'](item);

    expect(delegate.processMailboxItem).toHaveBeenCalledTimes(1);
    expect(requeueSpy, 'attention 不得把任务执行项重新排回队列（第二调度器）').not.toHaveBeenCalled();
    expect(item.status).toBe('completed');
    expect(item.retryCount ?? 0).toBe(0);
  });

  it('keeps the abnormal judgement for non-task LLM items (contract not relaxed)', async () => {
    const { controller, mailbox } = makeController({
      processMailboxItem: vi.fn().mockResolvedValue(''),
    });
    const item = mailbox.enqueue('heartbeat', { summary: 'hb', content: 'check' });
    controller['running'] = true;

    await controller['processFocusedItem'](item);

    // 非任务项的「空 reply = 异常 → 重排」语义保持不变。
    expect(item.status).toBe('queued');
    expect(item.retryCount).toBe(1);
  });
});
