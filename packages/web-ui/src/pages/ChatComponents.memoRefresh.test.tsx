// @vitest-environment happy-dom
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { MsgSegment } from './ChatHelpers.ts';
import i18n from '../i18n/index.ts';

// api.ts / MarkdownMessage 在模块加载时读 window 属性。就地补属性而不是整体覆盖
// （同 ChatComponents.test.ts 先例）；RTL 客户端渲染才能跑 matchMedia / innerWidth。
const _stub = vi.hoisted(() => {
  const win = ((globalThis as unknown as { window?: Record<string, unknown> }).window
    ?? {}) as Record<string, unknown>;
  win['__MARKUS_HUB_BASE_URL__'] = '';
  win['location'] = { origin: 'http://localhost' };
  if (typeof win['innerWidth'] !== 'number') win['innerWidth'] = 1024;
  if (typeof win['matchMedia'] !== 'function') {
    win['matchMedia'] = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  }
  (globalThis as unknown as { window: unknown }).window = win;
  return true;
});
void _stub;

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
afterAll(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(async () => {
  const { cleanup } = await import('@testing-library/react');
  cleanup();
});

const textSeg = (content: string, thinking?: string): MsgSegment =>
  thinking === undefined ? { type: 'text', content } : { type: 'text', content, thinking };
const toolSeg = (over: Partial<Extract<MsgSegment, { type: 'tool' }>> = {}): MsgSegment =>
  ({ type: 'tool', key: 't1', tool: 'shell_execute', status: 'running', ...over });

// 旧「段数 + 末段长度」key 的等价复刻 —— 用来证明它对「中段变化」失明，
// 从而说明新签名不是换皮而是真的覆盖了旧实现漏掉的那部分。
const oldSegKey = (segs: MsgSegment[]): string => {
  const last = segs[segs.length - 1];
  const len = !last
    ? 0
    : last.type === 'text'
      ? last.content.length + (last.thinking?.length ?? 0)
      : (last.result?.length ?? 0) + (last.subagentLogs?.length ?? 0) * 1000 + (last.liveOutput?.length ?? 0);
  return segs.length + ':' + len;
};

describe('segmentsSignature — 任意段变化都进签名（W42-B 根因）', () => {
  it('中段工具 running→done：旧 key 不变（失明），新签名必须变', async () => {
    const { segmentsSignature } = await import('./ChatHelpers.ts');
    const running: MsgSegment[] = [textSeg('答案'), toolSeg({ status: 'running' }), textSeg('结尾')];
    const done: MsgSegment[] = [textSeg('答案'), toolSeg({ status: 'done', result: 'ok' }), textSeg('结尾')];
    // 旧实现的 key 对这两者完全相同 → 不会触发 memo 重算（卡片卡在「正在执行」）。
    expect(oldSegKey(running)).toBe(oldSegKey(done));
    // 新签名必须能区分。
    expect(segmentsSignature(running)).not.toBe(segmentsSignature(done));
  });

  it('中段工具 liveOutput 增长（末段不变）：旧 key 不变，新签名必须变', async () => {
    const { segmentsSignature } = await import('./ChatHelpers.ts');
    const a: MsgSegment[] = [toolSeg({ liveOutput: '12' }), textSeg('z')];
    const b: MsgSegment[] = [toolSeg({ liveOutput: '1234' }), textSeg('z')];
    expect(oldSegKey(a)).toBe(oldSegKey(b));
    expect(segmentsSignature(a)).not.toBe(segmentsSignature(b));
  });

  it('中段思考增长（thinking_delta 不改 content 长度）也进签名', async () => {
    const { segmentsSignature } = await import('./ChatHelpers.ts');
    const a: MsgSegment[] = [textSeg('', '想'), textSeg('结尾')];
    const b: MsgSegment[] = [textSeg('', '想了很多'), textSeg('结尾')];
    expect(segmentsSignature(a)).not.toBe(segmentsSignature(b));
  });

  it('内容完全不变 → 签名稳定（memo 仍生效，不退化成每次重算）', async () => {
    const { segmentsSignature } = await import('./ChatHelpers.ts');
    const mk = (): MsgSegment[] => [textSeg('答案'), toolSeg({ status: 'done', result: 'ok' }), textSeg('结尾')];
    expect(segmentsSignature(mk())).toBe(segmentsSignature(mk()));
    expect(segmentsSignature(undefined)).toBe('');
    expect(segmentsSignature([])).toBe('');
  });
});

describe('AgentMessageBody — 中段 tool_end 触发卡片落定（memo 依赖收口）', () => {
  it('中段工具 done 后卡片从 running 翻到 done（旧 key 不变会卡在 running）', async () => {
    const React = await import('react');
    const { render } = await import('@testing-library/react');
    const { AgentMessageBody } = await import('./ChatComponents.tsx');

    const base = { id: 'm', sender: 'agent', time: '', rawCreatedAt: '2026-09-11T00:00:00.000Z', isStreaming: true };
    // 两段正文之间隔一个空行（paragraphAfter）—— 否则 healSentenceSplits 会把
    // 被过程行切成两半的连续句子合并，过程块会变成末块（那样旧/新都无法翻 done）。
    // 两次渲染「段数」都是 3，末段都是同一段正文（长度不变）→ 旧 segKey 完全相同。
    const runningMsg = { ...base, text: '', segments: [textSeg('第一段内容。\n\n'), toolSeg({ status: 'running' }), textSeg('第二段内容。')] };
    const doneMsg = { ...base, text: '', segments: [textSeg('第一段内容。\n\n'), toolSeg({ status: 'done', result: 'ok' }), textSeg('第二段内容。')] };

    const { container, rerender } = render(
      React.createElement(AgentMessageBody, { msg: runningMsg, isStreaming: true, liveActivities: [] } as never),
    );
    expect(container.querySelector('[data-process-state="running"]')).not.toBeNull();

    rerender(React.createElement(AgentMessageBody, { msg: doneMsg, isStreaming: true, liveActivities: [] } as never));
    // 旧实现：segKey 不变 → memo 命中旧 entries → 仍是 running（这里是红点）。
    const html = container.innerHTML;
    expect(html).toContain('data-process-state="done"');
    expect(html).not.toContain('data-process-state="running"');
  });
});

describe('ProcessTimeline — 流式末块判据单一化（key-based，非 index）', () => {
  it('lastTimelineBlockKey 只认末块 key（空 → undefined）', async () => {
    const { lastTimelineBlockKey, groupProcessRuns, segmentsToStreamEntries } =
      await import('./ChatComponents.tsx');
    const entries = segmentsToStreamEntries([textSeg('前'), toolSeg({ status: 'running' })] as never);
    const blocks = groupProcessRuns(entries);
    expect(blocks.length).toBeGreaterThan(0);
    expect(lastTimelineBlockKey(blocks)).toBe(blocks[blocks.length - 1]!.key);
    expect(lastTimelineBlockKey([])).toBeUndefined();
  });

  it('源码守卫：ProcessTimeline 不再残留 index 判据 `i === blocks.length - 1`', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { dirname, join } = await import('node:path');
    const selfPath = fileURLToPath(import.meta.url);
    // 去除注释后再查：判据只允许在代码里清零，注释里可以引用旧写法作说明。
    const src = readFileSync(join(dirname(selfPath), 'ChatComponents.tsx'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(src.includes('i === blocks.length - 1')).toBe(false);
  });
});

// 引用 `_stub` 的副作用：确保 vi.hoisted 桩在类型层面被消费（避免 unused 告警）。
void _stub;
