import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  initialConversationAgent,
  lastTeamAgentKey,
  readLastTeamAgent,
  writeLastTeamAgent,
} from './teamLastAgent.ts';

afterEach(() => { vi.unstubAllGlobals(); });

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  });
  return store;
}

describe('teamLastAgent · 上次最后显示的 agent', () => {
  it('按用户键隔离：读回该用户写入的 agent', () => {
    stubStorage();
    writeLastTeamAgent('u1', 'agt_a');
    expect(readLastTeamAgent('u1')).toBe('agt_a');
    expect(readLastTeamAgent('u2')).toBeNull();
    expect(lastTeamAgentKey('u1')).toBe('markus_team_last_agent_u1');
  });

  it('空 agent / 存储不可用 → 静默', () => {
    stubStorage();
    writeLastTeamAgent('u1', '');
    expect(readLastTeamAgent('u1')).toBeNull();
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('quota'); },
      setItem: () => { throw new Error('quota'); },
    });
    expect(readLastTeamAgent('u1')).toBeNull();
    expect(() => writeLastTeamAgent('u1', 'agt_a')).not.toThrow();
  });
});

describe('teamLastAgent · 冷启动对话对象', () => {
  it('URL 带 direct 会话 → URL 说了算，不回落上次的 agent', () => {
    expect(initialConversationAgent({
      urlConv: { mode: 'direct', agent: 'agt_url' }, storedAgent: 'agt_last',
    })).toBe('agt_url');
  });

  it('URL 带 channel / dm → 不塞 agent（channel 键不带 agent 语义）', () => {
    expect(initialConversationAgent({
      urlConv: { mode: 'channel', agent: '' }, storedAgent: 'agt_last',
    })).toBe('');
  });

  it('URL 无会话 → 上次最后显示的 agent', () => {
    expect(initialConversationAgent({ urlConv: null, storedAgent: 'agt_last' })).toBe('agt_last');
  });

  it('initialAgentId 优先于上次的 agent；都没有 → 空串（交给 Secretary 兜底）', () => {
    expect(initialConversationAgent({ urlConv: null, initialAgentId: 'agt_prop', storedAgent: 'agt_last' })).toBe('agt_prop');
    expect(initialConversationAgent({ urlConv: null, storedAgent: null })).toBe('');
  });
});
