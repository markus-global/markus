import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConversationBufferManager } from './ConversationBufferManager.ts';
import type { ChatMsg } from '../pages/ChatHelpers.ts';

/**
 * 生命周期（W42-4）：占位提升 + live 判定按 `sessionId`。
 *
 * 两条用户可见症状：
 *  ① 新会话首条消息在「发消息 → 切走 → 切回」后消失（占位行遗留在
 *     `__new_chat__` 下：切走时指针已不在占位，session_start 落定真 id 时
 *     `setActiveSession` 因指针不匹配而提前返回，提升被跳过）。
 *  ② 一个会话在流，同 agent 的另一个会话加载 DB 时被当成「在流」→ 缓存里
 *     陈旧的 `isStreaming` 行被保成 live 尾巴 → 只有按钮没有正文的空气泡
 *     （旧判据：phase 是 agent 级，`streamingSessions` 集合为空时对**任意**
 *     sessionId 返回 true）。
 */

const NEW = ConversationBufferManager.NEW_CHAT_ID;

function msg(id: string, sender: 'user' | 'agent', text: string, rawCreatedAt?: string): ChatMsg {
  return { id, sender, text, time: '12:00', ...(rawCreatedAt ? { rawCreatedAt } : {}) } as ChatMsg;
}

const T = (n: number) => `2026-12-07T10:0${n}:00.000Z`;

describe('占位提升 — 视图单写点与「切走再切回不丢」', () => {
  it('session_start 落定真 id 时，即使视图已切走，占位行也必须折进真会话', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    // 用户停在老会话上；新会话的乐观行落在占位缓冲里（还没拿到真 id）
    mgr.setActiveSession('agt', 'sess_old');
    mgr.updateMessages('agt', () => [msg('u_new', 'user', 'hi', T(0))], NEW);
    // session_start 落定真 id —— 指针仍在 sess_old（用户已经切走了）
    mgr.setActiveSession('agt', 'sess_new', { claimPlaceholder: true });
    // ① 占位行必须折进真会话（旧实现：早退 → sess_new 无 buffer → 切回空白）
    expect(mgr.buffers.get('sess_new')!.map(m => m.id)).toEqual(['u_new']);
    // ② 不得抢走用户正在看的会话
    expect(mgr.activeSessions.get('agt')).toBe('sess_old');
    // ③ 切回 sess_new 必须看到那条消息（不刷新）
    expect(mgr.restoreFromCache('agt', 'sess_new')!.map(m => m.id)).toEqual(['u_new']);
  });

  it('restoreFromCache 从占位切到真会话时走占位提升（首条消息不消失）', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    mgr.resetConv('agt', NEW);
    mgr.updateMessages('agt', () => [msg('u1', 'user', 'hi', T(0))], NEW);
    // switchSession 走 restoreFromCache —— 旧实现裸 view.set，提升被跳过
    const restored = mgr.restoreFromCache('agt', 'sess_a');
    expect(restored!.map(m => m.id)).toEqual(['u1']);
    expect(mgr.getMessages('agt')!.map(m => m.id)).toEqual(['u1']);
  });

  it('显式切换（restoreFromCache）可以移指针；被动公告（setActiveSession）仍不抢视图', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    mgr.setActiveSession('agt', 'sess_a');
    mgr.updateMessages('agt', () => [msg('a1', 'user', 'a', T(0))], 'sess_a');
    // 后台会话 announcement 不得抢视图
    mgr.setActiveSession('agt', 'sess_b');
    expect(mgr.activeSessions.get('agt')).toBe('sess_a');
    // 用户显式点 tab → 移指针
    mgr.restoreFromCache('agt', 'sess_b');
    expect(mgr.activeSessions.get('agt')).toBe('sess_b');
  });

  it('视图指针只有一个写点（源码不变量：this.view.set 只出现 1 次，且在 moveView 内）', () => {
    const src = readFileSync(join(__dirname, 'ConversationBufferManager.ts'), 'utf8');
    const writes = src.match(/this\.view\.set\(/g) ?? [];
    expect(writes.length).toBe(1);
    // restoreFromCache 不得绕过单一写点：它必须走 setActiveSession
    const start = src.indexOf('restoreFromCache(');
    const body = src.slice(start, start + 700);
    expect(body).not.toContain('this.view.set(');
    expect(body).toContain('this.setActiveSession(');
  });

  it('非会话态视图（ch:/dm:）仍然不许钉到某个 session id 上', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'ch:group:1';
    mgr.restoreFromCache('ch:group:1', 'sess_x');
    expect(mgr.activeSessions.get('ch:group:1')).toBeUndefined();
  });
});

describe('时钟域：DB 合并不按本机时钟全序插入', () => {
  it('本机时钟落后 1 小时时，乐观行也不得插到服务端行之间（乱序回归）', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'conv';
    mgr.setActiveSession('conv', 'sess_1');
    mgr.loadingSession = 'sess_1';
    // 乐观行（本机时钟铸造，慢 1 小时）
    mgr.updateMessages(
      'conv',
      () => [{ ...msg('u2', 'user', 'hi', '2026-12-07T09:00:00.000Z'), optimistic: true }],
      'sess_1',
    );
    // DB 行（服务端时钟）
    const r = mgr.applyLoadResult('conv', 'sess_1', [
      msg('u1', 'user', 'q', '2026-12-07T10:00:00.000Z'),
      msg('a1', 'agent', 'answer', '2026-12-07T10:01:00.000Z'),
    ]);
    // 旧实现：按 rawCreatedAt 全序插入 → ['u2','u1','a1']
    expect(r.newMessages!.map(m => m.id)).toEqual(['u1', 'a1', 'u2']);
  });
});

describe('live 判定按 sessionId — 预登记窗口不得通配同 agent 的其他会话', () => {
  it('预登记窗口内，另一个会话的 DB 加载不得保留陈旧流式行（空气泡回归）', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    mgr.setActiveSession('agt', 'sess_b');
    mgr.loadingSession = 'sess_b';
    // 预登记：phase 已是 streaming，但 stream 的会话标记还没落
    mgr.beginStream('agt');
    mgr.updateMessages(
      'agt',
      () => [msg('u_b', 'user', 'q', T(0)), { ...msg('a_stale', 'agent', 'half', T(0)), isStreaming: true }],
      'sess_b',
    );
    mgr.applyLoadResult('agt', 'sess_b', [msg('u_b', 'user', 'q', T(0))]);
    // 旧实现：streamLive 对任意 sessionId 为 true → 陈旧流式行被当 live 尾巴保留
    expect(mgr.getMessages('agt')!.map(m => m.id)).toEqual(['u_b']);
  });

  it('预登记归属者就是本会话时仍算活（不误杀自己的在途气泡）', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    mgr.setActiveSession('agt', 'sess_b');
    mgr.loadingSession = 'sess_b';
    mgr.beginStream('agt', 'sess_b');
    mgr.updateMessages(
      'agt',
      () => [msg('u_b', 'user', 'q', T(0)), { ...msg('a_live', 'agent', 'partial', T(1)), isStreaming: true }],
      'sess_b',
    );
    mgr.applyLoadResult('agt', 'sess_b', [msg('u_b', 'user', 'q', T(0))]);
    // 本会话确实在流 → 在途尾巴必须活下来
    expect(mgr.getMessages('agt')!.map(m => m.id)).toEqual(['u_b', 'a_live']);
  });

  it('多会话并行：A 在流不得点亮 B；B 自己登记后才算活（sessionId 级，不是 agent 级）', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    mgr.setActiveSession('agt', 'sess_b');
    mgr.loadingSession = 'sess_b';
    mgr.beginStream('agt');
    mgr.addStreamSession('agt', 'sess_a');
    mgr.updateMessages(
      'agt',
      () => [msg('u_b', 'user', 'q', T(0)), { ...msg('a_ghost', 'agent', 'ghost', T(0)), isStreaming: true }],
      'sess_b',
    );
    // A 在流 → B 的陈旧流式行必须被丢掉
    mgr.applyLoadResult('agt', 'sess_b', [msg('u_b', 'user', 'q', T(0))]);
    expect(mgr.getMessages('agt')!.map(m => m.id)).toEqual(['u_b']);

    // B 自己也登记了真流 → 之后 B 自己的在途尾巴保留
    mgr.addStreamSession('agt', 'sess_b');
    mgr.updateMessages(
      'agt',
      () => [msg('u_b', 'user', 'q', T(0)), { ...msg('a_b_live', 'agent', 'partial', T(1)), isStreaming: true }],
      'sess_b',
    );
    mgr.applyLoadResult('agt', 'sess_b', [msg('u_b', 'user', 'q', T(0))]);
    expect(mgr.getMessages('agt')!.map(m => m.id)).toEqual(['u_b', 'a_b_live']);
  });

  it('占位回合（真 id 未落）仍然保护占位缓冲的在途草稿', () => {
    const mgr = new ConversationBufferManager();
    mgr.currentConvKey = 'agt';
    mgr.resetConv('agt', NEW);
    mgr.beginStream('agt');
    mgr.updateMessages('agt', () => [msg('u_new', 'user', 'sending', T(0))], NEW);
    // resetConv 的在途保护判据用的是同一个 isStreamLiveForSession
    mgr.resetConv('agt', NEW);
    expect(mgr.buffers.get(NEW)!.map(m => m.id)).toEqual(['u_new']);
  });
});
