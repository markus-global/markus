/**
 * 悬空 tool_use 收口（2026-12-11 事故回归）。
 *
 * 事故：Owner 在界面上看到一张 `poll` 工具卡，从 12-11 17:04 一直显示「运行中」80 分钟。
 * 实测：`poll` 的实现是同步快照（process-manager.ts:349-366），不可能耗时；`ps` 里
 * 也没有对应进程 —— 承载那一轮的进程在重启时被杀，**结果永远没写回**，历史里留下
 * 「assistant 声明了 tool_use、却没有 tool_result」的悬空块。
 *
 * 危害不止界面：Anthropic 要求每个 tool_use 都必须被下一条 user 消息里的 tool_result
 * 回答，悬空块会让**下一轮直接报错**。所以修复点是请求装配处，不是 UI。
 *
 * 不变量：
 *   ① 悬空 tool_use 会被补一条明确标注的合成结果（is_error，说明是回合中断）；
 *   ② 已经有结果的 tool_use 不会被再补（不重复、不篡改真实结果）；
 *   ③ 补丁紧跟声明它的 assistant 消息（保持 assistant → user(tool_result) 的先后）。
 */

import { describe, it, expect } from 'vitest';
import { repairDanglingToolUses } from '../src/llm/anthropic.js';

type Block = { type: string; id?: string; tool_use_id?: string; is_error?: boolean; text?: string; content?: string };
type Msg = { role: 'user' | 'assistant'; content: string | Block[] };

const call = (id: string): Block => ({ type: 'tool_use', id });

describe('repairDanglingToolUses', () => {
  it('悬空的 tool_use 补一条 is_error 的合成结果', () => {
    const input = [
      { role: 'user', content: '跑个后台任务' },
      { role: 'assistant', content: [call('tu_1')] },
    ] as Msg[];

    const out = repairDanglingToolUses(input as never);

    expect(out).toHaveLength(3);
    expect(out[2]!.role).toBe('user');
    const blocks = out[2]!.content as Block[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe('tool_result');
    expect(blocks[0]!.tool_use_id).toBe('tu_1');
    expect(blocks[0]!.is_error).toBe(true);
    expect(String(blocks[0]!.content)).toContain('interrupted');
  });

  it('已经回答过的 tool_use 不再补，也不修改真实结果', () => {
    const input = [
      { role: 'user', content: '跑个后台任务' },
      { role: 'assistant', content: [call('tu_ok')] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_ok', content: 'exit 0' }] },
    ] as Msg[];

    const out = repairDanglingToolUses(input as never);

    expect(out).toHaveLength(3);
    expect(out).toEqual(input);
  });

  it('同一条 assistant 里的多个悬空调用合成一条 user 消息（协议要求单条）', () => {
    const input = [
      { role: 'assistant', content: [call('tu_a'), call('tu_b')] },
    ] as Msg[];

    const out = repairDanglingToolUses(input as never);

    expect(out).toHaveLength(2);
    const blocks = out[1]!.content as Block[];
    expect(blocks.map(b => b.tool_use_id)).toEqual(['tu_a', 'tu_b']);
  });

  it('没有 tool_use 的历史原样返回（不动纯文本对话）', () => {
    const input = [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，有什么可以帮你' },
    ] as Msg[];
    expect(repairDanglingToolUses(input as never)).toEqual(input);
  });
});
