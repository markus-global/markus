import { describe, expect, it } from 'vitest';
import type { AgentInfo, HumanUserInfo } from '../api.ts';
import { resolveActorName } from './actorName.ts';

const agents = [{ id: 'agt_1', name: '界面与客户端工程师' }] as unknown as AgentInfo[];
const users = [{ id: 'usr_1', name: 'Jason Carter' }] as unknown as HumanUserInfo[];

describe('resolveActorName', () => {
  it('agent / human / anonymous 三种来源都解析成展示名', () => {
    expect(resolveActorName('agt_1', agents, users)).toBe('界面与客户端工程师');
    expect(resolveActorName('usr_1', agents, users)).toBe('Jason Carter');
    expect(resolveActorName('anonymous', agents, users)).toBe('Admin');
    expect(resolveActorName('anonymous', agents, users, '所有者')).toBe('所有者');
  });

  it('空 id 与未知 id 返回 null —— 兜底文案由调用方决定', () => {
    expect(resolveActorName(undefined, agents, users)).toBeNull();
    expect(resolveActorName('', agents, users)).toBeNull();
    expect(resolveActorName('agt_unknown', agents, users)).toBeNull();
  });

  it('agent 先于 human 解析（顺序固定 ⇒ 同一 id 在任何界面得到同一个名字）', () => {
    const clashAgents = [{ id: 'x', name: 'A' }] as unknown as AgentInfo[];
    const clashUsers = [{ id: 'x', name: 'B' }] as unknown as HumanUserInfo[];
    expect(resolveActorName('x', clashAgents, clashUsers)).toBe('A');
  });
});