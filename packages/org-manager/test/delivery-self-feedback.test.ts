/**
 * 自反馈环的两道闸 + 类型名对齐（2026-12-11 事故回归）。
 *
 * 事故现场（真库实测）：
 *   · 06:16:49Z→06:23:46Z，7 分钟内某卡被写入 71 条评论，间隔约 3 秒，内容几乎一致；
 *   · 06:26:17.637 / .638 / .639 —— 同一毫秒三条同源投递；
 *   · 邮箱里 56 条 `a2a_message` 的 summary 写着 `@mention from X`，类型名与内容不符。
 *
 * 三个不变量：
 *   ① 链深度超过上限即停止投递（自反馈的唯一终止点）；
 *   ② 同 (目标, 发送者, 频道, 正文) 在窗口内只入队一次；
 *   ③ 带 @提及 的投递类型是 `mention`，不是 `a2a_message`。
 *
 * 同时锁住「不误伤」：不同正文、不同目标、深度内的投递照旧入队。
 */

import { describe, it, expect } from 'vitest';
import {
  AgentDelivery, newChainId, NULL_WORK_UNITS,
  type DeliveryDeps, type DeliveryRequest,
} from '../src/agent-delivery.js';

type Enqueued = { agentId: string; sourceType: string; payload: Record<string, unknown> };

function makeDeps() {
  const enqueued: Enqueued[] = [];
  const agents = new Map<string, { config: { name: string }; enqueueToMailbox: (t: string, p: Record<string, unknown>) => void }>();
  const ensure = (id: string) => {
    if (!agents.has(id)) {
      agents.set(id, {
        config: { name: `Agent ${id}` },
        enqueueToMailbox: (sourceType: string, payload: Record<string, unknown>) => {
          enqueued.push({ agentId: id, sourceType, payload });
        },
      });
    }
    return agents.get(id)!;
  };
  const deps: DeliveryDeps = {
    getAgent: (id: string) => (id === 'missing' ? undefined : ensure(id)),
    persistReply: async () => 'cm_reply_1',
    broadcastReply: () => {},
    workUnits: NULL_WORK_UNITS,
  };
  return { deps, enqueued };
}

function req(overrides: Partial<DeliveryRequest> = {}): DeliveryRequest {
  return {
    orgId: 'org-1',
    channelKey: 'group:team_1',
    fromAgentId: 'agt_a',
    fromAgentName: 'Agent A',
    content: 'hello',
    targetAgentIds: ['agt_b'],
    chainId: newChainId(),
    depth: 1,
    ...overrides,
  };
}

beforeEach(() => { /* 去重窗口是实例级的，每个用例新建 AgentDelivery 即隔离 */ });

describe('闸一：链深度上限', () => {
  it('深度 7（超过上限 6）不再投递', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    const out = delivery.deliver(req({ depth: 7 }));
    expect(enqueued).toHaveLength(0);
    expect(out.deliveredTo).toEqual([]);
  });

  it('深度 6 仍在允许范围内 —— 上限不是「一有链就拦」', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    delivery.deliver(req({ depth: 6 }));
    expect(enqueued).toHaveLength(1);
  });

  it('深链在窗口里逐跳都能走完前 6 跳，第 7 跳停住', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    const chainId = newChainId();
    for (let d = 1; d <= 10; d++) {
      delivery.deliver(req({ depth: d, chainId, content: `hop ${d}` }));
    }
    expect(enqueued).toHaveLength(6);
  });
});

describe('闸二：同源同内容短窗去重', () => {
  it('同一毫秒三条同源投递只入队首条（事故现场原样）', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    for (let i = 0; i < 3; i++) delivery.deliver(req({ content: '同一段正文' }));
    expect(enqueued).toHaveLength(1);
  });

  it('不同正文不误伤', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    delivery.deliver(req({ content: '第一条' }));
    delivery.deliver(req({ content: '第二条' }));
    expect(enqueued).toHaveLength(2);
  });

  it('不同目标不误伤（同一句话发给三个人是合法广播）', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    delivery.deliver(req({ targetAgentIds: ['agt_b', 'agt_c', 'agt_d'], content: '同一段正文' }));
    expect(enqueued).toHaveLength(3);
  });
});

describe('类型名与内容对齐', () => {
  it('带 @提及 的投递类型是 mention，不再是 a2a_message', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    delivery.deliver(req({ mentions: ['Agent B'], addressedTargetIds: ['agt_b'] }));
    expect(enqueued.map(e => e.sourceType)).toEqual(['mention']);
    expect(String(enqueued[0]!.payload.summary)).toContain('@mention from');
  });

  it('没有 @提及 的群广播仍是 a2a_message（不谎报成 mention）', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    delivery.deliver(req({ mentions: undefined }));
    expect(enqueued.map(e => e.sourceType)).toEqual(['a2a_message']);
  });

  it('点名自己不会入队（自投递守卫）', () => {
    const { deps, enqueued } = makeDeps();
    const delivery = new AgentDelivery(deps);
    delivery.deliver(req({ targetAgentIds: ['agt_a'], mentions: ['Agent A'], addressedTargetIds: ['agt_a'] }));
    expect(enqueued).toHaveLength(0);
  });
});
