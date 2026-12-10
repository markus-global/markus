import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStreamState } from './sessionStreamState.ts';

/**
 * 状态时钟（W42-4）：**本机时钟绝不可与服务端信封时间戳做全序比较**。
 *
 * 旧实现 `applyLocalOptimistic` 用 `Date.now()` 直接与上一帧服务端事件的
 * `at`（服务端时钟）比大小：本机时钟只要慢一点（时钟漂移 / NTP 未同步 /
 * 用户手改时间），发送后的乐观提示就被判成「旧」而丢弃 —— 新气泡既不是
 * 在途也不是终态，渲染成「只有按钮没正文的空气泡」，且整段 TTL 内每次
 * 发送都复现。
 *
 * 修法：条目同时携带**服务端时间线标记**（`serverAt`，只与服务端时间比）
 * 与**本地写入序号**（`localSeq`，本地写入之间用到达顺序）；本地写从不
 * 读本机时钟与服务端时钟比大小。回收（TTL）只在本机时钟域内比较。
 */

afterEach(() => {
  vi.restoreAllMocks();
});

/** 把「本机时钟」冻到某个值（不改服务端时间）。 */
function clockAt(ms: number): void {
  vi.spyOn(Date, 'now').mockReturnValue(ms);
}

describe('SessionStreamState — 双时钟域（本机 vs 服务端）', () => {
  it('本机时钟落后服务端 2 分钟：发送后的乐观提示仍然生效（空气泡回归）', () => {
    const s = new SessionStreamState();
    const serverNow = 1_700_000_000_000;
    // 上一回合的服务端终态（服务端时钟）
    s.applyServerState('a1', 'sess1', false, serverNow);
    // 本机时钟慢 2 分钟 —— 旧实现：prev.at(server) >= Date.now()(local) → 丢弃
    clockAt(serverNow - 120_000);
    s.applyLocalOptimistic('a1', 'sess1', true);
    expect(s.isStreaming('sess1')).toBe(true);
  });

  it('本机时钟领先服务端 2 分钟：乐观提示同样生效', () => {
    const s = new SessionStreamState();
    const serverNow = 1_700_000_000_000;
    s.applyServerState('a1', 'sess1', false, serverNow);
    clockAt(serverNow + 120_000);
    s.applyLocalOptimistic('a1', 'sess1', true);
    expect(s.isStreaming('sess1')).toBe(true);
  });

  it('同刻（本机时间戳恰好等于服务端时间戳）：乐观提示不被丢弃', () => {
    const s = new SessionStreamState();
    const t = 1_700_000_000_000;
    s.applyServerState('a1', 'sess1', false, t);
    clockAt(t);
    s.applyLocalOptimistic('a1', 'sess1', true);
    expect(s.isStreaming('sess1')).toBe(true);
  });

  it('乱序到达：比已知服务端时间更旧的事件不得覆盖本地乐观状态', () => {
    const s = new SessionStreamState();
    s.applyServerState('a1', 'sess1', true, 2000);
    s.applyLocalOptimistic('a1', 'sess1', true);
    // 迟到的旧服务端事件（1500 < 已知服务端时间线 2000）—— 旧实现因为
    // prev 已是 local、server 比较被跳过，于是把在途状态抹成 false。
    s.applyServerState('a1', 'sess1', false, 1500);
    expect(s.isStreaming('sess1')).toBe(true);
    // 真正更晚的服务端事件依旧压过本地提示（权威可否决派生）。
    s.applyServerState('a1', 'sess1', false, 3000);
    expect(s.isStreaming('sess1')).toBe(false);
  });

  it('服务端时间线标记跨本地写入保留：陈旧推送在乐观提示之后到达同样被丢弃', () => {
    const s = new SessionStreamState();
    s.applyServerState('a1', 'sess1', true, 5000);
    s.applyLocalOptimistic('a1', 'sess1', false); // 本端停止（本地条目）
    s.applyServerState('a1', 'sess1', true, 4000); // 比已知服务端时间线旧
    expect(s.isStreaming('sess1')).toBe(false);
    s.applyServerState('a1', 'sess1', true, 6000); // 新回合
    expect(s.isStreaming('sess1')).toBe(true);
  });

  it('回收只在本机时钟域内比较：服务端时钟领先也不会让条目永不回收', () => {
    const s = new SessionStreamState();
    const localNow = 1_700_000_000_000;
    clockAt(localNow);
    // 服务端时钟比本机快 1 小时
    s.applyServerState('a1', 'old', false, localNow + 3_600_000);
    // 本机时钟推进 11 分钟（> 10 分钟 TTL）
    s.prune(localNow + 11 * 60_000, 10 * 60_000);
    expect(s.entriesSnapshot().some(e => e.sessionId === 'old')).toBe(false);
  });

  it('回收不看服务端时间：仍在流的条目一律保留', () => {
    const s = new SessionStreamState();
    const localNow = 1_700_000_000_000;
    clockAt(localNow);
    s.applyServerState('a1', 'live', true, localNow - 3_600_000); // 服务端时钟慢 1 小时
    s.prune(localNow + 11 * 60_000, 10 * 60_000);
    expect(s.isStreaming('live')).toBe(true);
  });
});
