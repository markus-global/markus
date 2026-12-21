import { describe, it, expect } from 'vitest';
import type { LLMMessage } from '@markus/shared';
import {
  buildOpenAICompatEndpoint,
  FINISH_REASON_MAP,
  extractReasoningText,
  extractDeltaReasoning,
  convertMessagesOpenAI,
  convertToolsOpenAI,
  parseOpenAICompatResponse,
  normalizeOpenAIUsage,
  createSSEAccumulator,
  recoverTextToolCalls,
  stripTextToolMarkup,
  createSafeTextEmitter,
  stripToolNoise,
} from '../src/llm/provider-helpers.js';

describe('buildOpenAICompatEndpoint', () => {
  it('appends /v1 when base has no version segment', () => {
    expect(buildOpenAICompatEndpoint('https://api.openai.com', '/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('does not duplicate /v1 when base already ends with it', () => {
    expect(buildOpenAICompatEndpoint('https://api.openai.com/v1', '/chat/completions')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
  });

  it('does not add /v1 when base ends with another version segment (/v2)', () => {
    expect(buildOpenAICompatEndpoint('https://custom.example/v2', '/chat/completions')).toBe(
      'https://custom.example/v2/chat/completions',
    );
  });

  it('strips trailing slashes from base', () => {
    expect(buildOpenAICompatEndpoint('https://openrouter.ai/api/v1/', '/chat/completions')).toBe(
      'https://openrouter.ai/api/v1/chat/completions',
    );
  });
});

describe('FINISH_REASON_MAP', () => {
  it('maps OpenAI finish reasons to LLMResponse reasons', () => {
    expect(FINISH_REASON_MAP['stop']).toBe('end_turn');
    expect(FINISH_REASON_MAP['tool_calls']).toBe('tool_use');
    expect(FINISH_REASON_MAP['length']).toBe('max_tokens');
  });

  it('does not contain unknown keys (callers fall back to end_turn)', () => {
    expect(FINISH_REASON_MAP['something_else']).toBeUndefined();
  });
});

describe('extractReasoningText', () => {
  it('extracts plain string reasoning', () => {
    expect(extractReasoningText('thinking hard')).toBe('thinking hard');
  });

  it('extracts from array of strings', () => {
    expect(extractReasoningText(['a', 'b'])).toBe('ab');
  });

  it('extracts from array of objects (text/summary/content)', () => {
    expect(extractReasoningText([{ type: 'text', text: 'aa' }, { summary: 'bb' }, { content: 'cc' }])).toBe('aabbcc');
  });

  it('handles mixed arrays and ignores empties', () => {
    expect(extractReasoningText(['x', { text: 'y' }, '', null])).toBe('xy');
  });

  it('returns empty string for falsy / unsupported values', () => {
    expect(extractReasoningText(undefined)).toBe('');
    expect(extractReasoningText('')).toBe('');
    expect(extractReasoningText(123)).toBe('');
    expect(extractReasoningText({ text: '' })).toBe('');
  });
});

describe('extractDeltaReasoning', () => {
  it('prefers reasoning_content over other shapes', () => {
    expect(extractDeltaReasoning({ reasoning_content: 'a', thinking: 'b' })).toBe('a');
  });

  it('falls back to reasoning / thinking / reasoning_details', () => {
    expect(extractDeltaReasoning({ reasoning: 'r' })).toBe('r');
    expect(extractDeltaReasoning({ thinking: 't' })).toBe('t');
    expect(extractDeltaReasoning({ reasoning_details: [{ text: 'd' }] })).toBe('d');
  });

  it('returns empty for undefined delta', () => {
    expect(extractDeltaReasoning(undefined)).toBe('');
    expect(extractDeltaReasoning({})).toBe('');
  });
});

describe('convertMessagesOpenAI', () => {
  it('passes through plain messages', () => {
    const out = convertMessagesOpenAI([{ role: 'user', content: 'hi' }]);
    expect(out).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('converts tool messages with tool_call_id', () => {
    const out = convertMessagesOpenAI([
      { role: 'tool', content: 'result', toolCallId: 'tc_1' },
    ]);
    expect(out).toEqual([
      { role: 'tool', content: 'result', tool_call_id: 'tc_1' },
    ]);
  });

  it('serializes assistant tool_calls with stringified arguments', () => {
    const out = convertMessagesOpenAI([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc_2', name: 'get_weather', arguments: { city: 'SF' } }],
      },
    ]);
    expect(out[0]).toMatchObject({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'tc_2',
          type: 'function',
          function: { name: 'get_weather', arguments: JSON.stringify({ city: 'SF' }) },
        },
      ],
    });
  });

  it('backfills reasoning_content on assistant messages when backfillReasoning is set', () => {
    const out = convertMessagesOpenAI(
      [{ role: 'assistant', content: 'ok' }],
      { backfillReasoning: true },
    );
    expect(out[0]).toMatchObject({ role: 'assistant', content: 'ok', reasoning_content: '' });
  });

  it('keeps existing reasoningContent on assistant messages', () => {
    const out = convertMessagesOpenAI([
      { role: 'assistant', content: 'ok', reasoningContent: 'trace' },
    ]);
    expect(out[0]).toMatchObject({ reasoning_content: 'trace' });
  });

  it('maps multimodal content arrays to image_url/text parts', () => {
    const out = convertMessagesOpenAI([
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          { type: 'text', text: 'describe' },
        ],
      } as unknown as LLMMessage,
    ]);
    expect(out[0]).toEqual({
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        { type: 'text', text: 'describe' },
      ],
    });
  });

  it('splits system messages by cache segments when provided', () => {
    const out = convertMessagesOpenAI(
      [{ role: 'system', content: 'T1' }, { role: 'user', content: 'hi' }],
      {
        systemCacheSegments: [
          { content: 'seg1', cacheBreakpoint: true },
          { content: 'seg2' },
        ],
      },
    );
    expect(out[0]).toEqual({ role: 'system', content: 'seg1' });
    expect(out[1]).toEqual({ role: 'system', content: 'seg2' });
  });
});

describe('convertToolsOpenAI', () => {
  it('deduplicates by name and builds function defs', () => {
    const out = convertToolsOpenAI([
      { name: 'a', description: 'A', inputSchema: { type: 'object' } },
      { name: 'b', description: 'B', inputSchema: { type: 'object' } },
      { name: 'a', description: 'A dup', inputSchema: { type: 'object' } },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].function.name).toBe('a');
    expect(out[0].function.parameters).toEqual({ type: 'object' });
  });

  it('returns empty for empty input', () => {
    expect(convertToolsOpenAI([])).toEqual([]);
  });
});

describe('normalizeOpenAIUsage', () => {
  it('maps prompt/completion tokens and cached tokens', () => {
    expect(normalizeOpenAIUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 30 },
    })).toEqual({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 });
  });

  it('omits cacheReadTokens when zero/absent', () => {
    expect(normalizeOpenAIUsage({ prompt_tokens: 1, completion_tokens: 1 }))
      .toEqual({ inputTokens: 1, outputTokens: 1 });
  });

  it('reads DeepSeek top-level prompt_cache_hit_tokens', () => {
    // DeepSeek reports cache hits as a top-level sibling (not prompt_tokens_details).
    expect(normalizeOpenAIUsage({
      prompt_tokens: 500,
      completion_tokens: 60,
      prompt_cache_hit_tokens: 300,
    })).toEqual({ inputTokens: 500, outputTokens: 60, cacheReadTokens: 300 });
  });

  it('prefers the larger cache figure when both DeepSeek + OpenAI shapes present', () => {
    expect(normalizeOpenAIUsage({
      prompt_tokens: 500,
      completion_tokens: 60,
      prompt_cache_hit_tokens: 300,
      prompt_tokens_details: { cached_tokens: 120 },
    })).toEqual({ inputTokens: 500, outputTokens: 60, cacheReadTokens: 300 });
  });

  it('returns zero usage for undefined input', () => {
    expect(normalizeOpenAIUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it('passes through optional generation timing fields from a local server usage object', () => {
    expect(normalizeOpenAIUsage({
      prompt_tokens: 30,
      completion_tokens: 80,
      time_to_first_token: 0.13,
      generation_duration: 0.63,
    } as never)).toMatchObject({
      inputTokens: 30,
      outputTokens: 80,
      timeToFirstTokenMs: 130,
      generationDurationMs: 630,
    });
  });
});

describe('parseOpenAICompatResponse', () => {
  it('parses basic response with content and usage', () => {
    const res = parseOpenAICompatResponse({
      choices: [{ message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    expect(res.content).toBe('Hello!');
    expect(res.finishReason).toBe('end_turn');
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it('parses tool_calls from message', () => {
    const res = parseOpenAICompatResponse({
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    expect(res.finishReason).toBe('tool_use');
    expect(res.toolCalls).toEqual([{ id: 'tc_1', name: 'f', arguments: { x: 1 } }]);
  });

  it('extracts reasoning from any shape', () => {
    for (const [field, value] of [
      ['reasoning_content', 'r1'],
      ['reasoning', 'r2'],
      ['thinking', 'r3'],
    ] as const) {
      const res = parseOpenAICompatResponse({
        choices: [{ message: { role: 'assistant', content: 'x', [field]: value }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
      expect(res.reasoningContent).toBe(value);
    }
    const details = parseOpenAICompatResponse({
      choices: [{ message: { role: 'assistant', content: 'x', reasoning_details: [{ text: 'rd' }] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    expect(details.reasoningContent).toBe('rd');
  });

  it('throws when no choices are present', () => {
    expect(() => parseOpenAICompatResponse({ choices: [] })).toThrow(/choices/i);
  });

  it('invokes recoverTextToolCalls hook when no structured tool calls', () => {
    const res = parseOpenAICompatResponse(
      {
        choices: [{ message: { role: 'assistant', content: '<invoke name="f"></invoke>' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
      {
        recoverTextToolCalls: (content) => ({
          toolCalls: [{ id: 'tc_text', name: 'f', arguments: {} }],
          cleanedContent: content.replace(/<[^>]*>/g, ''),
        }),
      },
    );
    expect(res.toolCalls).toEqual([{ id: 'tc_text', name: 'f', arguments: {} }]);
    expect(res.finishReason).toBe('tool_use');
  });
});

describe('createSSEAccumulator', () => {
  const noop = () => {};

  it('accumulates text deltas and emits text_delta events', () => {
    const acc = createSSEAccumulator();
    const events: Array<{ type: string; text?: string }> = [];
    acc.feed({ choices: [{ delta: { content: 'hel' } }] }, {
      onText: (t) => events.push({ type: 'text_delta', text: t }),
    });
    acc.feed({ choices: [{ delta: { content: 'lo' } }] }, {
      onText: (t) => events.push({ type: 'text_delta', text: t }),
    });
    expect(acc.state.content).toBe('hello');
    expect(events.map(e => e.text)).toEqual(['hel', 'lo']);
  });

  it('accumulates reasoning deltas via extractDeltaReasoning shapes', () => {
    const acc = createSSEAccumulator();
    const thoughts: string[] = [];
    acc.feed({ choices: [{ delta: { reasoning_content: 'think1' } }] }, {
      onThinking: (t) => thoughts.push(t),
    });
    acc.feed({ choices: [{ delta: { reasoning_details: [{ text: 'think2' }] } }] }, {
      onThinking: (t) => thoughts.push(t),
    });
    expect(acc.state.reasoningContent).toBe('think1think2');
    expect(thoughts).toEqual(['think1', 'think2']);
  });

  it('accumulates tool_calls by index across chunks', () => {
    const acc = createSSEAccumulator();
    const starts: Array<{ id: string; name: string }> = [];
    const deltas: string[] = [];
    acc.feed({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc_1', function: { name: 'get_weather' } }] } }] }, {
      onToolStart: (t) => starts.push(t),
      onToolDelta: (t, text) => deltas.push(text),
    });
    acc.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city"' } }] } }] }, {
      onToolStart: noop,
      onToolDelta: (t, text) => deltas.push(text),
    });
    acc.feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ': "SF"}' } }] } }] }, {
      onToolStart: noop,
      onToolDelta: (t, text) => deltas.push(text),
    });
    expect(starts).toEqual([{ id: 'tc_1', name: 'get_weather' }]);
    expect(deltas).toEqual(['{"city"', ': "SF"}']);
    const calls = acc.finalizeToolCalls();
    expect(calls).toEqual([{ id: 'tc_1', name: 'get_weather', arguments: { city: 'SF' } }]);
  });

  it('tracks finish_reason via FINISH_REASON_MAP', () => {
    const acc = createSSEAccumulator();
    acc.feed({ choices: [{ delta: { content: 'x' }, finish_reason: 'tool_calls' }] }, {});
    expect(acc.state.finishReason).toBe('tool_use');
    acc.feed({ choices: [{ delta: { content: 'y' }, finish_reason: 'stop' }] }, {});
    expect(acc.state.finishReason).toBe('end_turn');
  });

  it('tracks usage chunks and keeps last raw usage', () => {
    const acc = createSSEAccumulator();
    acc.feed({ usage: { prompt_tokens: 100, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 40 }, cost: 0.001 } }, {});
    expect(acc.state.promptTokens).toBe(100);
    expect(acc.state.completionTokens).toBe(7);
    expect(acc.state.cachedTokens).toBe(40);
    expect(acc.state.lastRawUsage).toMatchObject({ cost: 0.001 });
  });

  it('ignores empty / non-choice chunks without crashing', () => {
    const acc = createSSEAccumulator();
    acc.feed({}, {});
    acc.feed({ choices: [] }, {});
    acc.feed({ choices: [{ delta: {} }] }, {});
    expect(acc.state.content).toBe('');
  });

  it('finalizeToolCalls filters calls without a name', () => {
    const acc = createSSEAccumulator();
    acc.feed({
      choices: [{ delta: { tool_calls: [
        { index: 0, id: 'a', function: { name: 'real', arguments: '{}' } },
        { index: 1, id: 'b', function: { arguments: '{}' } },
      ] } }],
    }, {});
    const calls = acc.finalizeToolCalls();
    expect(calls).toEqual([{ id: 'a', name: 'real', arguments: {} }]);
  });
});

describe('recoverTextToolCalls edge shapes', () => {
  it('cleans MiniMax fence noise around leaked markup', () => {
    const clean = recoverTextToolCalls('ok\n<]minimax[><invoke name="list_projects"></invoke>');
    expect(clean.toolCalls).toHaveLength(1);
    expect(clean.toolCalls[0].name).toBe('list_projects');
    expect(clean.cleanedContent).not.toContain('invoke');
    expect(clean.cleanedContent).toContain('ok');
  });

  it('leaves plain content untouched', () => {
    const { toolCalls, cleanedContent } = recoverTextToolCalls('Just a normal reply.');
    expect(toolCalls).toHaveLength(0);
    expect(cleanedContent).toBe('Just a normal reply.');
  });
});

describe('stripTextToolMarkup', () => {
  it('strips leaked invoke markup from historical content, keeping prose', () => {
    const dirty = 'Polymarket 标签页已选中。\n\n<invoke name="chrome-devtools__evaluate_script"><parameter name="expression">document.body.innerText</parameter></invoke>\n\n首页已捕获。';
    const clean = stripTextToolMarkup(dirty);
    expect(clean).not.toContain('invoke');
    expect(clean).not.toContain('chrome-devtools__evaluate_script');
    expect(clean).toContain('Polymarket 标签页已选中');
    expect(clean).toContain('首页已捕获。');
  });

  it('returns input unchanged when no markup', () => {
    expect(stripTextToolMarkup('hello world')).toBe('hello world');
    expect(stripTextToolMarkup(null)).toBe('');
  });
});

describe('convertMessagesOpenAI de-infection of history', () => {
  it('strips leaked invoke markup from historical user/assistant/tool messages', () => {
    const dirty = '之前残留: <invoke name="memory_save"><parameter name="content">x</parameter></invoke>';
    const out = convertMessagesOpenAI([
      { role: 'user', content: dirty },
      { role: 'assistant', content: dirty },
      { role: 'tool', content: dirty, toolCallId: 'tc_1' },
    ]);
    for (const msg of out) {
      expect(String(msg.content)).not.toContain('invoke');
    }
    expect(String(out[0].content)).toContain('之前残留');
  });

  it('leaves system messages untouched', () => {
    const sys = 'System instructions w/o markup';
    const out = convertMessagesOpenAI([{ role: 'system', content: sys }]);
    expect(String(out[0].content)).toBe(sys);
  });
});

describe('createSafeTextEmitter 流式泄漏防护', () => {
  it('普通正文逐 chunk 实时发射，无延迟', () => {
    const emitted: string[] = [];
    const em = createSafeTextEmitter((t) => emitted.push(t));
    em.emit('你好');
    em.emit('，这是一个');
    em.emit('普通句子。');
    em.flush();
    expect(emitted.join('')).toBe('你好，这是一个普通句子。');
    expect(emitted.length).toBeGreaterThan(1);
  });

  it('整块工具调用标签被吞掉，不泄漏给 UI', () => {
    const emitted: string[] = [];
    const em = createSafeTextEmitter((t) => emitted.push(t));
    em.emit('先输出普通文本');
    em.emit('<invoke name="memory_save"><parameter name="content">x</parameter></invoke>');
    em.emit('后置文本');
    em.flush();
    const all = emitted.join('');
    expect(all).toContain('先输出普通文本');
    expect(all).toContain('后置文本');
    expect(all).not.toContain('invoke');
    expect(all).not.toContain('parameter');
    expect(all).not.toContain('memory_save');
  });

  it('跨 chunk 半截标签也能识别并吞掉', () => {
    const emitted: string[] = [];
    const em = createSafeTextEmitter((t) => emitted.push(t));
    em.emit('正文');
    em.emit('<invo');          // 半截标签
    em.emit('ke name="tool_x"><parameter name="a">1</parameter></invoke>');
    em.emit('结尾');
    em.flush();
    const all = emitted.join('');
    expect(all).toContain('正文');
    expect(all).toContain('结尾');
    expect(all).not.toContain('invoke');
  });

  it('未闭合标签残渣在 flush 时被剥离', () => {
    const emitted: string[] = [];
    const em = createSafeTextEmitter((t) => emitted.push(t));
    em.emit('安全文本');
    em.emit('<invoke name="never_closed">');
    em.flush();
    const all = emitted.join('');
    expect(all).not.toContain('invoke');
    expect(all).toContain('安全文本');
  });

  it('DSML / MiniMax 围栏噪声被剥离', () => {
    const emitted: string[] = [];
    const em = createSafeTextEmitter((t) => emitted.push(t));
    // DSL: 用 charCode 拼接避免字面量被误转写
    const dsmlFence = `${String.fromCharCode(0xFF5C)}${String.fromCharCode(68, 83, 77, 76)}${String.fromCharCode(0xFF5C)}`;
    em.emit(`${dsmlFence} 前面`);
    em.emit('<]minimax[> 后面');
    em.flush();
    const all = emitted.join('');
    expect(all).not.toContain(String.fromCharCode(68, 83, 77, 76));
    expect(all).not.toContain('minimax');
    expect(all).toContain('前面');
    expect(all).toContain('后面');
  });
});

describe('stripToolNoise 无条件噪声剥离', () => {
  it('剥离孤立标签片段与围栏', () => {
    const dsmlFence = `${String.fromCharCode(0xFF5C)}${String.fromCharCode(68, 83, 77, 76)}${String.fromCharCode(0xFF5C)}`;
    const input = `前 <invoke name="x"> 中 </invoke> 后 ${dsmlFence} 尾 <]minimax[>`;
    const out = stripToolNoise(input);
    expect(out).not.toContain('invoke');
    expect(out).not.toContain(String.fromCharCode(68, 83, 77, 76));
    expect(out).not.toContain('minimax');
  });

  it('无噪声时原样返回', () => {
    const text = '普通文本没有噪声';
    expect(stripToolNoise(text)).toBe(text);
  });

  it('空值返回空串', () => {
    expect(stripToolNoise(null)).toBe('');
    expect(stripToolNoise(undefined)).toBe('');
  });
});

describe('parseOpenAICompatResponse 混合输出清理', () => {
  it('结构化 tool_calls + 正文明文同时存在时，剥离正文标签但仍保留结构化调用', () => {
    const res = parseOpenAICompatResponse(
      {
        choices: [{
          message: {
            role: 'assistant',
            content: '我先说一句正文 <invoke name="tool_a"><parameter name="q">1</parameter></invoke> 这是正文结尾',
            tool_calls: [
              { id: 'tc_1', type: 'function', function: { name: 'tool_a', arguments: '{"q":"1"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
      { recoverTextToolCalls: (c) => recoverTextToolCalls(c) },
    );
    expect(res.content).not.toContain('invoke');
    expect(res.content).not.toContain('tool_a');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls![0].name).toBe('tool_a');
    expect(res.finishReason).toBe('tool_use');
  });

  it('结构化工具调用 + 明文混合时 finishReason 保持 tool_use（不因明文剥离丢失）', () => {
    const res = parseOpenAICompatResponse(
      {
        choices: [{
          message: {
            role: 'assistant',
            content: '<invoke name="run"><parameter name="cmd">ls</parameter></invoke>',
            tool_calls: [
              { id: 'tc_2', type: 'function', function: { name: 'run', arguments: '{"cmd":"ls"}' } },
            ],
          },
          finish_reason: 'stop', // 上游误报 stop
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
      { recoverTextToolCalls: (c) => recoverTextToolCalls(c) },
    );
    expect(res.toolCalls).toHaveLength(1);
    expect(res.content).toBe(''); // 只剩标签标签被剥离，正文为空
    expect(res.finishReason).toBe('tool_use');
  });
});

describe('convertMessagesOpenAI — system 段展开', () => {
  it('segment 列表只展开一次，不随 system 消息条数重复', () => {
    // 两条 system 消息：第一条被拆成缓存段，第二条必须原样保留（不被替换、不重复）
    const messages: LLMMessage[] = [
      { role: 'system', content: 'A' },
      { role: 'user', content: 'X' },
      { role: 'system', content: 'B' },
    ];
    const out = convertMessagesOpenAI(messages, {
      systemCacheSegments: [{ content: 'seg1' }, { content: 'seg2' }],
    });
    // 期望 seg1, seg2, X, B
    // 缺陷形态会是 seg1, seg2, X, seg1, seg2（段重复注入，且 B 丢失）
    expect(out).toHaveLength(4);
    expect(out[0]).toMatchObject({ role: 'system', content: 'seg1' });
    expect(out[1]).toMatchObject({ role: 'system', content: 'seg2' });
    expect(out[2]).toMatchObject({ role: 'user', content: 'X' });
    expect(out[3]).toMatchObject({ role: 'system', content: 'B' });
  });

  it('单条 system 时行为不变（回归护栏）', () => {
    const out = convertMessagesOpenAI(
      [{ role: 'system', content: 'A' }, { role: 'user', content: 'X' }],
      { systemCacheSegments: [{ content: 'seg1' }, { content: 'seg2' }] },
    );
    expect(out).toHaveLength(3);
    expect(out.map((m) => m.content)).toEqual(['seg1', 'seg2', 'X']);
  });
});
