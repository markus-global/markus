/**
 * human-wait — a turn blocked waiting for a human answer must never be killed
 * by the inactivity backstop, however long the answer takes.
 *
 * Invariant (first principles): "waiting for a person" is a working state, not
 * a hang. The backstop measures whether the *machine* is still moving; a human's
 * response time is not machine silence. The state is per-worker (per-turn):
 * one worker waiting must not exempt another worker's silence.
 *
 * Exit paths: human answer (normal continue) · explicit Stop / stop() (cancel)
 * · process restart. There is no deadline of our own.
 */

import { describe, it, expect, vi } from 'vitest';
import { AttentionController, type AttentionDelegate } from '../src/attention.js';
import { AgentMailbox } from '../src/mailbox.js';
import { EventBus } from '../src/events.js';
import type { MailboxItemType, MailboxPriority } from '@markus/shared';

const AGENT_ID = 'human-wait-agent';

function makeController(delegateOverrides?: Partial<AttentionDelegate>) {
  const eventBus = new EventBus();
  const mailbox = new AgentMailbox(AGENT_ID, eventBus);
  const delegate: AttentionDelegate = {
    processMailboxItem: vi.fn().mockResolvedValue('done'),
    onDecisionMade: vi.fn(),
    onFocusChanged: vi.fn(),
    evaluateInterrupt: vi.fn().mockResolvedValue('continue'),
    ...delegateOverrides,
  };
  const controller = new AttentionController(AGENT_ID, mailbox, eventBus);
  controller.setDelegate(delegate);
  return { controller, mailbox, eventBus, delegate };
}

function enqueueSimple(mailbox: AgentMailbox, sourceType: MailboxItemType, summary: string) {
  return mailbox.enqueue(sourceType, { summary, content: 'body' }, { priority: 2 as MailboxPriority });
}

describe('human-wait: waiting for a human is never backstop-killed', () => {
  it('W1: a worker blocked on a human answer survives many backstop windows (no deadline)', async () => {
    const ref: { c?: AttentionController } = {};
    let finished = false;
    const processMailboxItem = vi.fn().mockImplementation(async () => {
      const wid = ref.c!.getCurrentWorkerId();
      ref.c!.beginHumanWait(wid, () => { /* not cancelled in this test */ });
      // ~8× the 40ms window, with ZERO progress reports (a human is thinking).
      await new Promise(r => setTimeout(r, 320));
      ref.c!.endHumanWait(wid);
      finished = true;
      return 'answered and continued';
    });
    const cancelProcessing = vi.fn();
    const { controller, mailbox, delegate } = makeController({ processMailboxItem, cancelProcessing });
    ref.c = controller;
    controller.setProcessingTimeoutMs(40);
    controller.setBackstopCancelGraceMs(30);

    enqueueSimple(mailbox, 'a2a_message', 'asks the boss');
    controller.start();

    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 5000 });
    // Give the poller room to (wrongly) fire if the exemption were missing.
    await new Promise(r => setTimeout(r, 80));
    controller.stop();

    expect(delegate.cancelProcessing).not.toHaveBeenCalled();
    expect(mailbox.depth).toBe(0); // completed normally, never requeued/dropped
  });

  it('W2: after the wait ends, silence is still caught (window restarts from the answer)', async () => {
    const ref: { c?: AttentionController } = {};
    const processMailboxItem = vi.fn().mockImplementation(async () => {
      const wid = ref.c!.getCurrentWorkerId();
      ref.c!.beginHumanWait(wid, () => {});
      await new Promise(r => setTimeout(r, 200)); // > window, exempt while waiting
      ref.c!.endHumanWait(wid);
      return new Promise<string>(() => { /* now silent forever */ });
    });
    const cancelProcessing = vi.fn();
    const { controller, mailbox, delegate } = makeController({ processMailboxItem, cancelProcessing });
    ref.c = controller;
    controller.setProcessingTimeoutMs(60);
    controller.setBackstopCancelGraceMs(30);

    enqueueSimple(mailbox, 'a2a_message', 'waits then goes silent');
    controller.start();

    await vi.waitFor(() => expect(delegate.cancelProcessing).toHaveBeenCalledTimes(1), { timeout: 5000 });
    controller.stop();
  });

  it('W3: per-worker state — cancelHumanWait unblocks one waiter and leaves the other alone', () => {
    const { controller } = makeController();
    const cancelled: string[] = [];
    controller.beginHumanWait(1, (r) => cancelled.push(`w1:${r ?? ''}`));
    controller.beginHumanWait(2, (r) => cancelled.push(`w2:${r ?? ''}`));

    expect(controller.isAwaitingHuman(1)).toBe(true);
    expect(controller.isAwaitingHuman(3)).toBe(false); // per-worker, not one global flag

    expect(controller.cancelHumanWait(1, 'user_stop')).toBe(true);
    expect(cancelled).toEqual(['w1:user_stop']);
    expect(controller.isAwaitingHuman(1)).toBe(false);
    expect(controller.isAwaitingHuman(2)).toBe(true); // sibling worker untouched
    expect(controller.cancelHumanWait(1, 'user_stop')).toBe(false); // idempotent

    expect(controller.cancelAllHumanWaits('agent_stopped')).toBe(1);
    expect(cancelled).toEqual(['w1:user_stop', 'w2:agent_stopped']);
    expect(controller.hasAnyHumanWait()).toBe(false);
  });

  it('W4: stop() unblocks every waiter so a stopped agent leaves no turn parked forever', () => {
    const { controller } = makeController();
    const cancelled = vi.fn();
    controller.beginHumanWait(1, cancelled);
    controller.stop();
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(controller.isAwaitingHuman(1)).toBe(false);
  });

  it('W5: isAwaitingHumanByItem answers for the mailbox item of the turn (SSE force-stop reader)', () => {
    const { controller } = makeController();
    controller.beginHumanWait(1, () => {});
    expect(controller.isAwaitingHumanByItem('mbx_x')).toBe(true);
    expect(controller.isAwaitingHumanByItem(null)).toBe(true);
    controller.endHumanWait(1);
    expect(controller.isAwaitingHumanByItem('mbx_x')).toBe(false);
    expect(controller.isAwaitingHumanByItem(null)).toBe(false);
  });
});
