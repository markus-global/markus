/**
 * Activity label 的行为级冻结测试（T2，2026-12-10）。
 *
 * 为什么存在：`agent_activities` 是 append-only，历史行改不掉；
 * 而且 label 是**消费方可见**字段（Home.tsx 的 i18n 映射未命中回退 raw、
 * AgentProfile 原样渲染、reviewActivities 用 `/^(Reviewing task from\b|Task Review$)/` 判定）。
 * 所以这里按**变体冻结期望串**，而不是只断言「函数能跑」。
 *
 * 三条纪律（缺一条这条测试就会变成永不红的同义反复）：
 *   1. 期望串是**测试里的字面量**，禁止由实现或共享 helper 计算产生。
 *   2. 覆盖 peerName 有/无 × heartbeat 消息三态 —— 变体来自数据，不是来自 scenario。
 *   3. 反向不变量：凡 type='internal' 的场景，label 不得是人类对话串。
 *      这条不变量就是 2026-12-10 事故（internal + 'Human Chat' 1978 行）的拦截器。
 *
 * 冻结类期望 vs 不变量类断言 —— 两者的名单来源**必须相反**，别搞反：
 *   - **冻结类**（"这 13 条各产出什么串"）：名单与期望串都写成**字面量**。名单一旦从
 *     `AGENT_SCENARIOS` 派生，新增 scenario 就会被静默纳入（新场景没有期望串 ⇒ 要么
 *     报错、要么被兜底吞掉），冻结就失效了。
 *   - **不变量类**（"凡 internal 不得是人类对话串"）：名单**必须派生**（`filter(TYPE[s]==='internal')`），
 *     否则将来新增的 internal 场景不在保护范围内；配 `expect(internal.length).toBeGreaterThan(0)`
 *     防空转。
 * 简言之：**冻结必须字面量，不变量必须派生**。
 */
import { describe, it, expect } from 'vitest';
import {
  AGENT_SCENARIOS,
  SCENARIO_ACTIVITY_LABEL,
  SCENARIO_ACTIVITY_TYPE,
  type AgentScenario,
} from '../src/session-workspace.js';

const PEER = 'Bob';
const PLAIN = 'just do the thing';

function label(s: AgentScenario, o?: { peerName?: string; userMessage?: string }): string {
  return SCENARIO_ACTIVITY_LABEL[s]({ peerName: o?.peerName, userMessage: o?.userMessage ?? PLAIN });
}

describe('SCENARIO_ACTIVITY_LABEL — 变体冻结（字面量期望）', () => {
  it('a2a：有 peer / 无 peer 两态', () => {
    expect(label('a2a', { peerName: PEER })).toBe('Chat from Bob');
    expect(label('a2a')).toBe('Agent Message');
  });

  it('heartbeat：消息三态（DAILY REPORT / MEMORY FLUSH / 兜底）', () => {
    expect(label('heartbeat', { userMessage: 'it is time for the DAILY REPORT please' })).toBe('Daily Report');
    expect(label('heartbeat', { userMessage: 'MEMORY FLUSH now' })).toBe('Memory Flush');
    expect(label('heartbeat', { userMessage: PLAIN })).toBe('Internal Operation');
  });

  it('comment_response：有 peer / 无 peer', () => {
    expect(label('comment_response', { peerName: PEER })).toBe('Comment reply to Bob');
    expect(label('comment_response')).toBe('Comment Reply');
  });

  it('review：有 peer / 无 peer —— 且与 reviewActivities 的前缀正则相容', () => {
    const withPeer = label('review', { peerName: PEER });
    const noPeer = label('review');
    expect(withPeer).toBe('Reviewing task from Bob');
    expect(noPeer).toBe('Task Review');
    // 消费方 reviewActivities.ts 用 /^(Reviewing task from\b|Task Review$)/ 判定
    expect(/^(Reviewing task from\b|Task Review$)/.test(withPeer)).toBe(true);
    expect(/^(Reviewing task from\b|Task Review$)/.test(noPeer)).toBe(true);
  });

  it('memory_consolidation / distillation / workflow_action：固定串', () => {
    expect(label('memory_consolidation')).toBe('Memory Consolidation');
    expect(label('distillation')).toBe('Post-Task Distillation');
    expect(label('workflow_action')).toBe('Workflow Action');
  });

  it('requirement_action：有 peer / 无 peer', () => {
    expect(label('requirement_action', { peerName: PEER })).toBe('Requirement action from Bob');
    expect(label('requirement_action')).toBe('Requirement Action');
  });

  it("loop：恒为 'Autonomous Loop'（有 peer 也不许混入人类对话串）", () => {
    expect(label('loop')).toBe('Autonomous Loop');
    expect(label('loop', { peerName: PEER })).toBe('Autonomous Loop');
  });

  it('chat / group_chat / peer_query / task_execution：逐字保持人类 DM 标签（本次不改）', () => {
    for (const s of ['chat', 'group_chat', 'peer_query', 'task_execution'] as const) {
      expect(label(s, { peerName: PEER })).toBe('Chat with Bob');
      expect(label(s)).toBe('Human Chat');
    }
  });
});

describe('SCENARIO_ACTIVITY_LABEL — 结构不变量', () => {
  it('表的键与 AGENT_SCENARIOS 完全一致（缺/多都红）', () => {
    expect(Object.keys(SCENARIO_ACTIVITY_LABEL).sort()).toEqual([...AGENT_SCENARIOS].sort());
  });

  /**
   * 反向不变量（事故拦截器）：type='internal' 的场景不得产出人类对话串。
   * 2026-12-10 之前 loop 落 default ⇒ 'Human Chat'，这条会立刻红。
   */
  it("凡 type='internal' 的场景，label 不得是 'Human Chat'，也不得以 'Chat with ' 开头", () => {
    const internal = AGENT_SCENARIOS.filter(s => SCENARIO_ACTIVITY_TYPE[s] === 'internal');
    expect(internal.length).toBeGreaterThan(0);
    for (const s of internal) {
      for (const o of [undefined, { peerName: PEER }]) {
        const l = label(s, o);
        expect(l, `scenario=${s} produced a human-chat label`).not.toBe('Human Chat');
        expect(l.startsWith('Chat with '), `scenario=${s} produced 'Chat with …'`).toBe(false);
      }
    }
  });

  it('每个场景都产出非空 label（空串会让 UI 显示空白行）', () => {
    for (const s of AGENT_SCENARIOS) {
      expect(label(s).length).toBeGreaterThan(0);
      expect(label(s, { peerName: PEER }).length).toBeGreaterThan(0);
    }
  });
});
