import { type LLMProviderConfig, type LLMRequest, type LLMResponse, type LLMStreamEvent, type LLMMessage, type LLMTool, type LLMContentPart, getTextContent, sanitizeForLLM, sanitizeLLMMessages, createLogger } from '@markus/shared';
import { DEFAULT_REQUEST_MAX_TOKENS, type LLMProviderInterface } from './provider.js';
import { anthropicThinkingBudget, safeParseJson } from './provider-helpers.js';

const log = createLogger('llm-anthropic');

interface AnthropicAPIMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

interface AnthropicContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'image' | 'compaction';
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
  source?: { type: 'base64'; media_type: string; data: string };
  summary?: string;
  cache_control?: { type: string };
}

interface AnthropicToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: { type: string };
}

interface AnthropicResponse {
  content: AnthropicContentBlock[];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  stop_reason: string;
}

/**
 * Anthropic requires all `tool_result` blocks answering one assistant turn to
 * live in a SINGLE following user message:
 *
 *   assistant(tool_use, tool_use) → user(tool_result, tool_result)
 *
 * Our history stores one message per tool result, which converts into two
 * consecutive user messages. The API rejects that, so any parallel tool call
 * would fail the very next turn. Merge adjacent tool_result-only user messages
 * here (and never merge a tool_result message with a real user text turn).
 */
/**
 * 悬空 tool_use 收口（2026-12-11 事故后加）。
 *
 * 平台重启 / 回合被杀时，历史里会留下「assistant 声明了 tool_use、却永远没有
 * tool_result」的悬空块：界面上表现为那张工具卡永久「运行中」（Owner 18:45 实测：
 * `poll` 卡了 80 分钟），而协议上更糟 —— Anthropic 要求每个 tool_use 都必须被
 * 下一条 user 消息里的 tool_result 回答，否则下一轮直接报错。
 *
 * 修法不是删历史（删了模型会以为自己没调用过），而是紧跟着补一条**明确标注**的
 * 合成结果，让回合收口、也让模型知道「那次调用没有回来」。
 */
export function repairDanglingToolUses(messages: AnthropicAPIMessage[]): AnthropicAPIMessage[] {
  const answered = new Set<string>();
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as AnthropicContentBlock[]) {
      if (b.type === 'tool_result' && typeof b.tool_use_id === 'string' && b.tool_use_id) {
        answered.add(b.tool_use_id);
      }
    }
  }

  const out: AnthropicAPIMessage[] = [];
  let repaired = 0;
  for (const m of messages) {
    out.push(m);
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const dangling = (m.content as AnthropicContentBlock[])
      .filter(b => b.type === 'tool_use' && typeof b.id === 'string' && b.id && !answered.has(b.id))
      .map(b => b.id as string);
    if (dangling.length === 0) continue;
    repaired += dangling.length;
    out.push({
      role: 'user',
      content: dangling.map(id => ({
        type: 'tool_result' as const,
        tool_use_id: id,
        content: '[interrupted] the turn ended before this tool returned (agent restart); this call produced no result.',
        is_error: true,
      })),
    });
  }
  if (repaired > 0) {
    // 只留痕不抛错：修复是「让回合能收口」，不该改变调用方的控制流。
    log.warn(`repaired ${repaired} dangling tool_use block(s) so the turn could close`);
  }
  return out;
}

function mergeConsecutiveToolResults(messages: AnthropicAPIMessage[]): AnthropicAPIMessage[] {
  const isToolResultOnly = (m: AnthropicAPIMessage): boolean =>
    m.role === 'user'
    && Array.isArray(m.content)
    && m.content.length > 0
    && m.content.every((b) => b.type === 'tool_result');

  const out: AnthropicAPIMessage[] = [];
  for (const msg of messages) {
    const prev = out[out.length - 1];
    if (prev && isToolResultOnly(prev) && isToolResultOnly(msg)) {
      out[out.length - 1] = {
        role: 'user',
        content: [
          ...(prev.content as AnthropicContentBlock[]),
          ...(msg.content as AnthropicContentBlock[]),
        ],
      };
      continue;
    }
    out.push(msg);
  }
  return out;
}

export class AnthropicProvider implements LLMProviderInterface {
  name = 'anthropic';
  model: string;
  private apiKey: string;
  private baseUrl: string;
  private maxTokens: number;
  /** Hard overall timeout for a single non-streaming chat call (protects against a hung provider). */
  private chatTimeoutMs: number;
  /** Idle timeout between stream chunks (reset on each chunk, also covers first-byte TTFB). */
  private streamTimeoutMs: number;
  private static readonly STREAM_HARD_TIMEOUT_MS = 15 * 60_000;

  constructor(config?: LLMProviderConfig) {
    this.model = config?.model ?? 'claude-sonnet-4-20250514';
    this.apiKey = config?.apiKey ?? process.env['ANTHROPIC_API_KEY'] ?? '';
    this.baseUrl = config?.baseUrl ?? 'https://api.anthropic.com';
    this.maxTokens = config?.maxTokens ?? DEFAULT_REQUEST_MAX_TOKENS;
    this.chatTimeoutMs = config?.timeoutMs ?? 90_000;
    this.streamTimeoutMs = config?.streamTimeoutMs ?? 180_000;
  }

  configure(config: LLMProviderConfig): void {
    if (config.model) this.model = config.model;
    if (config.apiKey) this.apiKey = config.apiKey;
    if (config.baseUrl) this.baseUrl = config.baseUrl;
    if (config.maxTokens) this.maxTokens = config.maxTokens;
    if (config.timeoutMs) this.chatTimeoutMs = config.timeoutMs;
    if (config.streamTimeoutMs) this.streamTimeoutMs = config.streamTimeoutMs;
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    const systemText = collectSystemText(request.messages);
    const messages = this.convertMessages(request.messages.filter((m) => m.role !== 'system'));
    const useCompaction = request.compaction && this.isCompactionSupported();

    const maxTokens = request.maxTokens ?? this.maxTokens;
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: maxTokens,
      messages,
    };

    if (systemText) {
      body['system'] = this.buildSystemContent(sanitizeForLLM(systemText), request.systemCacheSegments);
    }
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    if (request.stopSequences?.length) body['stop_sequences'] = request.stopSequences;
    if (request.tools?.length) body['tools'] = this.convertTools(request.tools);
    if (useCompaction) {
      body['context_management'] = { edits: [{ type: 'compact_20260112' }] };
    }
    // Reasoning effort → extended thinking. budget_tokens is the Anthropic
    // spelling of "how much thinking"; undefined = leave thinking off.
    const thinkingBudget = anthropicThinkingBudget(request.reasoningEffort, maxTokens);
    if (thinkingBudget) {
      body['thinking'] = { type: 'enabled', budget_tokens: thinkingBudget };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      'anthropic-version': '2023-06-01',
    };
    if (useCompaction) {
      headers['anthropic-beta'] = 'compact-2026-01-12';
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.chatTimeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeout);
      const msg = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted) {
        throw new Error(`Anthropic chat timeout after ${this.chatTimeoutMs}ms: ${msg}`);
      }
      throw new Error(`Anthropic chat request failed: ${msg}`);
    }
    clearTimeout(timeout);

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Anthropic API error ${res.status}: ${errText}`);
    }

    const data = (await res.json()) as AnthropicResponse;
    return this.convertResponse(data);
  }

  async chatStream(request: LLMRequest, onEvent: (event: LLMStreamEvent) => void, signal?: AbortSignal): Promise<LLMResponse> {
    const systemText = collectSystemText(request.messages);
    const messages = this.convertMessages(request.messages.filter((m) => m.role !== 'system'));
    const useCompaction = request.compaction && this.isCompactionSupported();

    const thinkingBudget = anthropicThinkingBudget(request.reasoningEffort, request.maxTokens ?? this.maxTokens);
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: request.maxTokens ?? this.maxTokens,
      messages,
      stream: true,
    };
    if (thinkingBudget) {
      body['thinking'] = { type: 'enabled', budget_tokens: thinkingBudget };
    }
    if (systemText) {
      body['system'] = this.buildSystemContent(sanitizeForLLM(systemText), request.systemCacheSegments);
    }
    if (request.temperature !== undefined) body['temperature'] = request.temperature;
    if (request.stopSequences?.length) body['stop_sequences'] = request.stopSequences;
    if (request.tools?.length) body['tools'] = this.convertTools(request.tools);
    if (useCompaction) {
      body['context_management'] = { edits: [{ type: 'compact_20260112' }] };
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      'anthropic-version': '2023-06-01',
    };
    if (useCompaction) {
      headers['anthropic-beta'] = 'compact-2026-01-12';
    }

    const controller = new AbortController();
    let idleTimedOut = false;
    let hardTimedOut = false;
    let idleTimeout = setTimeout(() => {
      idleTimedOut = true;
      controller.abort();
    }, this.streamTimeoutMs);
    const hardTimeout = setTimeout(() => {
      hardTimedOut = true;
      controller.abort();
    }, AnthropicProvider.STREAM_HARD_TIMEOUT_MS);
    const bumpIdleTimeout = () => {
      clearTimeout(idleTimeout);
      idleTimeout = setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
      }, this.streamTimeoutMs);
    };
    const clearStreamTimeouts = () => {
      clearTimeout(idleTimeout);
      clearTimeout(hardTimeout);
    };
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearStreamTimeouts();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Anthropic stream request failed: ${msg}`);
    }

    if (!res.ok) {
      clearStreamTimeouts();
      const errText = await res.text();
      throw new Error(`Anthropic API error ${res.status}: ${errText}`);
    }

    bumpIdleTimeout();

    let content = '';
    const toolCalls: Array<{ id: string; name: string; args: string }> = [];
    let currentToolIdx = -1;
    let finishReason: LLMResponse['finishReason'] = 'end_turn';
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens: number | undefined;
    let cacheWriteTokens: number | undefined;
    let streamError: string | null = null;

    const reader = res.body?.getReader();
    if (!reader) throw new Error('No response body reader');

    const decoder = new TextDecoder();
    let buffer = '';

    try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bumpIdleTimeout();
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data: ')) continue;

        try {
          const event = JSON.parse(trimmed.slice(6)) as {
            type: string;
            delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
            content_block?: { type?: string; id?: string; name?: string };
            index?: number;
            usage?: { input_tokens?: number; output_tokens?: number };
            error?: { type?: string; message?: string };
            message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } };
          };

          switch (event.type) {
            case 'message_start':
              inputTokens = event.message?.usage?.input_tokens ?? 0;
              if (event.message?.usage?.cache_read_input_tokens) cacheReadTokens = event.message.usage.cache_read_input_tokens;
              if (event.message?.usage?.cache_creation_input_tokens) cacheWriteTokens = event.message.usage.cache_creation_input_tokens;
              break;
            case 'content_block_start':
              if (event.content_block?.type === 'tool_use') {
                currentToolIdx = toolCalls.length;
                toolCalls.push({ id: event.content_block.id ?? '', name: event.content_block.name ?? '', args: '' });
                onEvent({ type: 'tool_call_start', toolCall: { id: event.content_block.id, name: event.content_block.name } });
              }
              break;
            case 'content_block_delta':
              if (event.delta?.type === 'text_delta' && event.delta.text) {
                content += event.delta.text;
                onEvent({ type: 'text_delta', text: event.delta.text });
              } else if (event.delta?.type === 'input_json_delta' && event.delta.partial_json && currentToolIdx >= 0) {
                toolCalls[currentToolIdx].args += event.delta.partial_json;
                onEvent({ type: 'tool_call_delta', text: event.delta.partial_json });
              }
              break;
            case 'content_block_stop':
              if (currentToolIdx >= 0) {
                const tc = toolCalls[currentToolIdx];
                onEvent({ type: 'tool_call_end', toolCall: { id: tc.id, name: tc.name } });
                currentToolIdx = -1;
              }
              break;
            case 'message_delta':
              if (event.delta?.stop_reason) {
                const finishMap: Record<string, LLMResponse['finishReason']> = {
                  end_turn: 'end_turn', tool_use: 'tool_use', max_tokens: 'max_tokens', stop_sequence: 'stop_sequence', refusal: 'content_filter',
                };
                finishReason = finishMap[event.delta.stop_reason] ?? 'end_turn';
              }
              if (event.usage?.output_tokens) outputTokens = event.usage.output_tokens;
              break;
            case 'error':
              // Mid-stream failures (overloaded_error, rate_limit_error, …) arrive
              // as an `error` event. Ignoring it silently truncated the response:
              // the caller saw a short, apparently successful answer.
              streamError = `Anthropic stream error (${event.error?.type ?? 'unknown'}): ${event.error?.message ?? 'no message'}`;
              break;
          }
        } catch { /* skip unparseable */ }
      }

      if (streamError) break;
    }

    if (streamError) throw new Error(streamError);
    } catch (err) {
      if (idleTimedOut || hardTimedOut) {
        // Graceful termination on stream stall: if we already emitted partial
        // content/tools, finalize as max_tokens instead of throwing; otherwise
        // fail loud with a descriptive timeout error so the caller can retry.
        if (content.length > 0 || toolCalls.length > 0) {
          toolCalls.length = 0;
          finishReason = 'max_tokens';
        } else {
          const kind = hardTimedOut ? 'hard' : 'idle';
          const errMsg = err instanceof Error ? err.message : String(err);
          throw new Error(`Anthropic stream ${kind} timeout after ${hardTimedOut ? AnthropicProvider.STREAM_HARD_TIMEOUT_MS : this.streamTimeoutMs}ms: ${errMsg}`);
        }
      } else {
        const errMsg = err instanceof Error ? err.message : String(err);
        clearStreamTimeouts();
        throw new Error(`Anthropic stream interrupted: ${errMsg}`);
      }
    } finally {
      clearStreamTimeouts();
    }

    const usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
    onEvent({ type: 'message_end', usage, finishReason });

    const parsedToolCalls = toolCalls
      .filter((tc) => tc.name)
      .map((tc) => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.args ? safeParseJson(tc.args) : {},
      }));

    return {
      content,
      toolCalls: parsedToolCalls.length ? parsedToolCalls : undefined,
      usage,
      finishReason,
    };
  }

  private convertContentParts(parts: LLMContentPart[]): AnthropicContentBlock[] {
    const blocks: AnthropicContentBlock[] = [];
    for (const p of parts) {
      if (p.type === 'text') {
        blocks.push({ type: 'text', text: p.text });
      } else if (p.type === 'image_url') {
        const url = p.image_url.url;
        const match = url.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (match) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: match[1]!, data: match[2]! },
          });
        }
      }
    }
    return blocks;
  }

  private convertMessages(rawMessages: LLMMessage[]): AnthropicAPIMessage[] {
    const messages = sanitizeLLMMessages(rawMessages);
    const mapped = messages.map((m) => {
      const wantCache = !!(m as LLMMessage).cacheBreakpoint;

      if (m.role === 'tool') {
        const block: AnthropicContentBlock = {
          type: 'tool_result' as const,
          tool_use_id: m.toolCallId ?? '',
          content: sanitizeForLLM(getTextContent(m.content)),
        };
        if (wantCache) block.cache_control = { type: 'ephemeral' };
        return { role: 'user' as const, content: [block] };
      }

      if (m.toolCalls?.length) {
        const blocks: AnthropicContentBlock[] = [];
        const text = getTextContent(m.content);
        if (text) blocks.push({ type: 'text', text });
        for (const tc of m.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          });
        }
        if (wantCache && blocks.length > 0) {
          blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
        }
        return { role: 'assistant' as const, content: blocks };
      }

      if (Array.isArray(m.content)) {
        const parts = this.convertContentParts(m.content);
        if (wantCache && parts.length > 0) {
          (parts[parts.length - 1] as AnthropicContentBlock).cache_control = { type: 'ephemeral' };
        }
        return {
          role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
          content: parts,
        };
      }

      if (wantCache) {
        return {
          role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
          content: [{ type: 'text' as const, text: m.content as string, cache_control: { type: 'ephemeral' } }],
        };
      }

      return {
        role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
        content: m.content,
      };
    });

    return mergeConsecutiveToolResults(repairDanglingToolUses(mapped));
  }

  private convertTools(tools: LLMTool[]): AnthropicToolDef[] {
    const converted: AnthropicToolDef[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
    if (converted.length > 0) {
      converted[converted.length - 1]!.cache_control = { type: 'ephemeral' };
    }
    return converted;
  }

  private isCompactionSupported(): boolean {
    return this.model.startsWith('claude-opus-4') || this.model.startsWith('claude-sonnet-4');
  }

  /**
   * Build the `system` field for the Anthropic API. When structured cache
   * segments are provided, returns an array of content blocks with
   * `cache_control` breakpoints so the API can cache stable prefixes.
   * Falls back to a plain string when no segments are available.
   */
  private buildSystemContent(
    plainText: string,
    segments?: Array<{ content: string; cacheBreakpoint?: boolean }>,
  ): string | Array<{ type: 'text'; text: string; cache_control?: { type: string } }> {
    if (!segments || segments.length === 0) return plainText;
    const hasAnyCacheBreakpoint = segments.some(s => s.cacheBreakpoint);
    if (!hasAnyCacheBreakpoint) return plainText;
    return segments
      .filter(s => s.content.length > 0)
      .map(s => ({
        type: 'text' as const,
        text: s.content,
        ...(s.cacheBreakpoint ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
  }

  private convertResponse(data: AnthropicResponse): LLMResponse {
    let content = '';
    let compactionContent: string | undefined;
    const toolCalls: LLMResponse['toolCalls'] = [];

    for (const block of data.content) {
      if (block.type === 'text' && block.text) {
        content += block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id!,
          name: block.name!,
          arguments: (block.input as Record<string, unknown>) ?? {},
        });
      } else if (block.type === 'compaction' && block.summary) {
        compactionContent = block.summary;
      }
    }

    const finishMap: Record<string, LLMResponse['finishReason']> = {
      end_turn: 'end_turn',
      tool_use: 'tool_use',
      max_tokens: 'max_tokens',
      stop_sequence: 'stop_sequence',
      // Claude declined to answer (safety / policy).
      refusal: 'content_filter',
    };

    return {
      content,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: {
        inputTokens: data.usage.input_tokens,
        outputTokens: data.usage.output_tokens,
        cacheReadTokens: data.usage.cache_read_input_tokens,
        cacheWriteTokens: data.usage.cache_creation_input_tokens,
      },
      finishReason: finishMap[data.stop_reason] ?? 'end_turn',
      compactionContent,
    };
  }
}

/**
 * Anthropic carries the system prompt as ONE top-level field, so every system
 * message has to be folded into it, in order. Picking only the first one (the
 * previous `.find()`) silently dropped the rest — same defect class as the
 * duplicate-injection bug in convertMessagesOpenAI, different symptom.
 *
 * Consequence to keep in mind: folding moves any later system message to the
 * head, so a layout that interleaves system messages with conversation content
 * cannot be represented faithfully on this provider.
 */
export function collectSystemText(messages: LLMMessage[]): string {
  return messages
    .filter((m) => m.role === 'system')
    .map((m) => getTextContent(m.content))
    .filter((text) => text.length > 0)
    .join('\n\n');
}
