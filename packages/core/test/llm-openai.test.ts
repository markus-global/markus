import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIProvider } from '../src/llm/openai.js';

function createSSEStream(lines: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < lines.length) {
        controller.enqueue(encoder.encode(lines[i++]));
      } else {
        controller.close();
      }
    },
  });
}

describe('OpenAIProvider', () => {
  let provider: OpenAIProvider;

  beforeEach(() => {
    provider = new OpenAIProvider({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('constructs with defaults', () => {
    expect(provider.name).toBe('openai');
    expect(provider.model).toBe('gpt-4o');
  });

  it('defaults generative-media timeouts to 10 minutes', () => {
    const p = new OpenAIProvider({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
    });
    const media = p as unknown as {
      imageGenerationTimeoutMs: number;
      ttsTimeoutMs: number;
      sttTimeoutMs: number;
      videoGenerationTimeoutMs: number;
    };
    expect(media.imageGenerationTimeoutMs).toBe(600_000);
    expect(media.ttsTimeoutMs).toBe(600_000);
    expect(media.sttTimeoutMs).toBe(600_000);
    expect(media.videoGenerationTimeoutMs).toBe(600_000);
  });

  it('configure updates settings', () => {
    provider.configure({
      provider: 'openai',
      model: 'gpt-5.4',
      apiKey: 'sk-new',
      baseUrl: 'https://custom.example/v1',
      maxTokens: 8192,
      timeoutMs: 30_000,
    });
    expect(provider.model).toBe('gpt-5.4');
  });

  it('honors per-modality media timeouts from config', async () => {
    const p = new OpenAIProvider({
      provider: 'openai',
      model: 'gpt-4o',
      apiKey: 'sk-test',
      baseUrl: 'https://api.openai.com',
      imageGenerationTimeoutMs: 240_000,
      ttsTimeoutMs: 300_000,
      sttTimeoutMs: 200_000,
    });
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ url: 'https://cdn.example/img.png' }] }),
    }));
    await p.generateImage('a cat');
    expect(timeoutSpy).toHaveBeenCalledWith(240_000);

    timeoutSpy.mockClear();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
    }));
    await p.generateSpeech('hello');
    expect(timeoutSpy).toHaveBeenCalledWith(300_000);

    timeoutSpy.mockClear();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('transcribed'),
    }));
    await p.transcribeSpeech(new Uint8Array([1, 2, 3]));
    expect(timeoutSpy).toHaveBeenCalledWith(200_000);
  });

  it('chat returns success response', async () => {
    let capturedUrl = '';
    const mockFetch = vi.fn().mockImplementation((url: string) => {
      capturedUrl = url;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          choices: [{
            message: { role: 'assistant', content: 'Hello!' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    const response = await provider.chat({
      messages: [{ role: 'user', content: 'Hi' }],
      temperature: 0.7,
    });

    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(response.content).toBe('Hello!');
    expect(response.usage.inputTokens).toBe(10);
    expect(response.finishReason).toBe('end_turn');
  });

  it('throws on API error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: () => Promise.resolve('rate limit exceeded'),
    }));

    await expect(provider.chat({
      messages: [{ role: 'user', content: 'Hi' }],
    })).rejects.toThrow('OpenAI API error 429');
  });

  it('handles tool calls in chat response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 15, completion_tokens: 10 },
      }),
    }));

    const response = await provider.chat({
      messages: [{ role: 'user', content: 'weather in Paris' }],
      tools: [{ name: 'get_weather', description: 'Get weather', inputSchema: { type: 'object', properties: { city: { type: 'string' } } } }],
    });

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls![0].name).toBe('get_weather');
    expect(response.toolCalls![0].arguments).toEqual({ city: 'Paris' });
    expect(response.finishReason).toBe('tool_use');
  });

  it('chatStream emits text deltas and message_end', async () => {
    const events: Array<{ type: string; text?: string }> = [];
    const sseBody = createSSEStream([
      'data: {"choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2}}\n',
      'data: [DONE]\n',
    ]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      body: sseBody,
    }));

    const response = await provider.chatStream(
      { messages: [{ role: 'user', content: 'Hi' }] },
      (event) => { events.push(event); },
    );

    expect(response.content).toBe('Hello');
    expect(events.filter(e => e.type === 'text_delta')).toHaveLength(2);
    expect(events.some(e => e.type === 'message_end')).toBe(true);
  });

  it('chatStream handles streaming tool calls', async () => {
    const events: string[] = [];
    const sseBody = createSSEStream([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"search","arguments":""}}]},"finish_reason":null}]}\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":\\"test\\"}"}}]},"finish_reason":"tool_calls"}]}\n',
    ]);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body: sseBody }));

    const response = await provider.chatStream(
      { messages: [{ role: 'user', content: 'search' }] },
      (event) => { if (event.type.startsWith('tool_call')) events.push(event.type); },
    );

    expect(response.toolCalls).toHaveLength(1);
    expect(response.toolCalls![0].arguments).toEqual({ q: 'test' });
    expect(events).toContain('tool_call_start');
    expect(events).toContain('tool_call_end');
  });

  it('generateImage parses data array format', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        data: [{ url: 'https://cdn.example/img.png', b64_json: 'abc', revised_prompt: 'revised' }],
      }),
    }));

    const results = await provider.generateImage('a cat');
    expect(results[0].url).toBe('https://cdn.example/img.png');
    expect(results[0].base64).toBe('abc');
    expect(results[0].revisedPrompt).toBe('revised');
  });

  it('generateImage parses images array format', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        images: [{ url: 'https://cdn.example/alt.png' }],
      }),
    }));

    const results = await provider.generateImage('a dog');
    expect(results[0].url).toBe('https://cdn.example/alt.png');
  });

  it('generateSpeech returns audio buffer', async () => {
    const audioData = Buffer.from('mp3-bytes');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(new Uint8Array(audioData).buffer),
    }));

    const result = await provider.generateSpeech('Hello world', { voice: 'alloy', responseFormat: 'mp3' });
    expect(Buffer.from(result.audio)).toEqual(audioData);
    expect(result.format).toBe('mp3');
  });

  it('getCapabilities for native OpenAI vs non-OpenAI', () => {
    const native = new OpenAIProvider({
      provider: 'openai', model: 'gpt-4o', apiKey: 'k', baseUrl: 'https://api.openai.com',
    });
    expect(native.getCapabilities().imageGeneration).toBe(true);
    expect(native.getCapabilities().tts).toBe(true);

    const proxy = new OpenAIProvider({
      provider: 'deepseek' as any, model: 'deepseek-v4', apiKey: 'k', baseUrl: 'https://api.deepseek.com',
    });
    expect(proxy.getCapabilities().imageGeneration).toBe(false);
    expect(proxy.getCapabilities().tts).toBe(false);
  });

  it('uses tokenResolver for auth header', async () => {
    provider.setTokenResolver(async () => 'oauth-token-xyz');
    let authHeader = '';
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      authHeader = (init.headers as Record<string, string>).Authorization;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      });
    }));

    await provider.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(authHeader).toBe('Bearer oauth-token-xyz');
  });
});

describe('OpenAIProvider (trustedrouter)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function captureRequests() {
    const requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string, init: RequestInit) => {
      requests.push({
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
      });
      return Promise.resolve({
        ok: true,
        body: new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n').body,
        json: () => Promise.resolve({
          choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      });
    }));
    return requests;
  }

  function provider(name: string, baseUrl: string): OpenAIProvider {
    return new OpenAIProvider({ provider: name as never, model: 'deepseek/deepseek-v4-flash', apiKey: 'tr-key', baseUrl });
  }

  it('sends app attribution to TrustedRouter only, and no OpenRouter-only fields', async () => {
    const requests = captureRequests();
    const p = provider('trustedrouter', 'https://api.trustedrouter.com/v1');
    const messages = [{ role: 'user' as const, content: 'hi' }];

    await p.chat({ messages, reasoningEffort: 'low' });
    await p.chatStream({ messages, reasoningEffort: 'low' }, () => {});

    expect(requests).toHaveLength(2);
    for (const { url, headers, body } of requests) {
      expect(url).toBe('https://api.trustedrouter.com/v1/chat/completions');
      expect(headers).toMatchObject({
        Authorization: 'Bearer tr-key',
        'X-Title': 'Markus',
        'HTTP-Referer': 'https://markus.global',
      });
      expect(body['reasoning_effort']).toBe('low');
      expect(body).not.toHaveProperty('usage');
      expect(body).not.toHaveProperty('reasoning');
    }

    // Other providers still get no attribution headers.
    await provider('deepseek', 'https://api.deepseek.com').chat({ messages });
    expect(requests[2]!.headers).not.toHaveProperty('X-Title');
    expect(requests[2]!.headers).not.toHaveProperty('HTTP-Referer');
  });
});

describe('OpenAIProvider (openrouter mode)', () => {
  function openRouterProvider(): OpenAIProvider {
    return new OpenAIProvider({
      provider: 'openrouter',
      model: 'openai/gpt-4o',
      apiKey: 'sk-or-test-key',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
  }

  function captureBody() {
    const captured = { body: {} as Record<string, unknown> };
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      captured.body = JSON.parse(init.body as string) as Record<string, unknown>;
      const encoder = new TextEncoder();
      const sseBody = new ReadableStream({
        pull(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n'));
          controller.close();
        },
      });
      return Promise.resolve({
        ok: true,
        body: sseBody,
        json: () => Promise.resolve({
          choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      });
    }));
    return captured;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hits the openrouter base URL with /v1 already present', async () => {
    const provider = openRouterProvider();
    let url = '';
    vi.stubGlobal('fetch', vi.fn().mockImplementation((u: string) => {
      url = u;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      });
    }));
    await provider.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  it('adds usage include + stream_options to non-streaming body', async () => {
    const provider = openRouterProvider();
    const caught = captureBody();
    await provider.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(caught.body['usage']).toEqual({ include: true });
    expect(caught.body['stream_options']).toBeUndefined();
  });

  it('adds stream_options include_usage to streaming body', async () => {
    const provider = openRouterProvider();
    const caught = captureBody();
    await provider.chatStream({ messages: [{ role: 'user', content: 'hi' }] }, () => {});
    expect(caught.body['usage']).toEqual({ include: true });
    expect(caught.body['stream_options']).toEqual({ include_usage: true });
  });

  it('adds reasoning enabled for reasoning-capable models', async () => {
    const provider = openRouterProvider();
    const caught = captureBody();
    await provider.chat({
      messages: [{ role: 'user', content: 'think' }],
      model: 'deepseek/deepseek-r1',
    });
    expect(caught.body['reasoning']).toEqual({ enabled: true, effort: 'high' });
  });

  it('does NOT add reasoning for non-reasoning models', async () => {
    const provider = openRouterProvider();
    const caught = captureBody();
    await provider.chat({
      messages: [{ role: 'user', content: 'hi' }],
      model: 'openai/gpt-4o',
    });
    expect(caught.body['reasoning']).toBeUndefined();
  });

  it('parses reasoning_details arrays from non-streaming responses', async () => {
    const provider = openRouterProvider();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        choices: [{ message: { role: 'assistant', content: 'hi', reasoning_details: [{ type: 'text', text: 'thinking...' }, { summary: 'more' }] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    }));
    const res = await provider.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.reasoningContent).toBe('thinking...more');
  });

  it('emits thinking_delta for streamed reasoning_content', async () => {
    const provider = openRouterProvider();
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"r1"},"finish_reason":null}]}\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n'));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, body }));
    const thoughts: string[] = [];
    const res = await provider.chatStream(
      { messages: [{ role: 'user', content: 'hi' }] },
      (e) => { if (e.type === 'thinking_delta') thoughts.push(e.thinking); },
    );
    expect(thoughts).toEqual(['r1']);
    expect(res.content).toBe('done');
    expect(res.reasoningContent).toBe('r1');
  });

  it('records usage.cost into the response when present', async () => {
    const provider = openRouterProvider();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, cost: 0.00042 },
      }),
    }));
    const res = await provider.chat({ messages: [{ role: 'user', content: 'hi' }] });
    expect((res as unknown as { usage?: { cost?: number } }).usage?.cost).toBe(0.00042);
  });

  it('getCapabilities enables media modalities for openrouter', () => {
    const p = openRouterProvider();
    const caps = p.getCapabilities();
    expect(caps.imageGeneration).toBe(true);
    expect(caps.tts).toBe(true);
    expect(caps.stt).toBe(true);
  });
});

describe('OpenAIProvider (OpenAI-compatible local usage)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function localProvider() {
    return new OpenAIProvider({
      provider: 'qwen4-local' as never,
      model: 'qwen4-35b-a3b-uncensored',
      baseUrl: 'http://127.0.0.1:8080/v1',
    });
  }

  it('requests stream usage for local OpenAI-compatible servers and reads its final usage chunk', async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string) as Record<string, unknown>;
      const sse = createSSEStream([
        'data: {"choices":[{"delta":{"reasoning_content":"plan"},"finish_reason":null}]}\n',
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n',
        'data: {"choices":[],"usage":{"prompt_tokens":25,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":20},"time_to_first_token":0.13,"generation_duration":0.63}}\n',
        'data: [DONE]\n',
      ]);
      return Promise.resolve({ ok: true, body: sse });
    }));

    const res = await localProvider().chatStream(
      { messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'medium' },
      () => {},
    );

    expect(body['stream_options']).toEqual({ include_usage: true });
    expect(body['reasoning_effort']).toBe('medium');
    expect(res.content).toBe('hi');
    expect(res.reasoningContent).toBe('plan');
    expect(res.usage.inputTokens).toBe(25);
    expect(res.usage.outputTokens).toBe(1);
    expect(res.usage.cacheReadTokens).toBe(20);
    expect(res.usage.timeToFirstTokenMs).toBe(130);
    expect(res.usage.generationDurationMs).toBe(630);
  });

  it('retries once without stream_options when an old gateway rejects the option', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve({
          ok: false,
          status: 400,
          text: () => Promise.resolve('Unknown field stream_options'),
        });
      }
      return Promise.resolve({
        ok: true,
        body: createSSEStream([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n',
          'data: [DONE]\n',
        ]),
      });
    }));

    const res = await localProvider().chatStream(
      { messages: [{ role: 'user', content: 'hi' }] },
      () => {},
    );

    expect(attempt).toBe(2);
    expect(bodies[0]!['stream_options']).toEqual({ include_usage: true });
    expect(bodies[1]!['stream_options']).toBeUndefined();
    expect(res.content).toBe('ok');
  });

  it('sends reasoning_effort on non-streaming local chat and parses reasoning_content', async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string) as Record<string, unknown>;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          choices: [{
            message: { role: 'assistant', content: '91', reasoning_content: '17 times 23 is 391' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }),
      });
    }));

    const res = await localProvider().chat({
      messages: [{ role: 'user', content: '17*23' }],
      reasoningEffort: 'high',
    });

    expect(body['reasoning_effort']).toBe('high');
    expect(res.reasoningContent).toBe('17 times 23 is 391');
  });
});
