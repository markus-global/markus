import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startVisibilityInterval } from './visibilityPoll.ts';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf8');

let hidden = false;
const protoDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');

function setHidden(next: boolean) {
  hidden = next;
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('startVisibilityInterval —— 「可见才跑」的唯一调度点（W14/SM-5）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (document as unknown as { hidden?: boolean }).hidden;
    if (protoDescriptor) Object.defineProperty(Document.prototype, 'hidden', protoDescriptor);
  });

  it('可见时按周期执行', () => {
    const run = vi.fn();
    const stop = startVisibilityInterval(run, 30_000);
    expect(run).toHaveBeenCalledTimes(0); // 启动不额外执行（调用方自己决定首次）
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it('隐藏时停、重新可见先立刻跑一次再续', () => {
    const run = vi.fn();
    const stop = startVisibilityInterval(run, 60_000);
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(1);

    setHidden(true);
    vi.advanceTimersByTime(300_000); // 后台 5 分钟
    expect(run).toHaveBeenCalledTimes(1); // 后台不再请求

    setHidden(false);
    expect(run).toHaveBeenCalledTimes(2); // 恢复可见先收敛
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    stop();
  });

  it('挂载即隐藏：不注册定时器，直到可见', () => {
    hidden = true;
    const run = vi.fn();
    const stop = startVisibilityInterval(run, 30_000);
    vi.advanceTimersByTime(120_000);
    expect(run).toHaveBeenCalledTimes(0);
    setHidden(false);
    expect(run).toHaveBeenCalledTimes(1);
    stop();
  });

  it('cleanup 同时清定时器与监听', () => {
    const run = vi.fn();
    const stop = startVisibilityInterval(run, 30_000);
    stop();
    vi.advanceTimersByTime(120_000);
    setHidden(true);
    setHidden(false);
    expect(run).toHaveBeenCalledTimes(0);
  });
});

describe('源码守卫：轮询策略只有一个实现点', () => {
  const team = read('../pages/Team.tsx');

  it('Team.tsx 三条轮询全部消费 startVisibilityInterval（=3）', () => {
    expect(team.match(/startVisibilityInterval\(/g)?.length ?? 0).toBe(3);
  });

  it('旧的裸 setInterval 轮询残留为 0', () => {
    expect(team.includes('setInterval(reconcile')).toBe(false);
    expect(team.includes('setInterval(refreshAgents')).toBe(false);
    expect(team.includes('setInterval(refreshTeams')).toBe(false);
  });

  it('hidden 门控不再由调用方各自实现（Team 内只剩流恢复一处监听）', () => {
    // 唯一保留的 visibilitychange 监听是流恢复（不同关注点）；轮询的三条全部走调度器。
    expect(team.match(/document\.addEventListener\('visibilitychange'/g)?.length ?? 0).toBe(1);
  });
});
