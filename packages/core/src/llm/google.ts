import { type LLMProviderConfig, type LLMRequest, type LLMResponse, type LLMStreamEvent, type LLMMessage, type LLMTool, type LLMContentPart, type ProviderCapabilities, getTextContent, sanitizeForLLM, sanitizeLLMMessages } from '@markus/shared';
import { DEFAULT_REQUEST_MAX_TOKENS, type MultiModalProviderInterface, type MultiModalToolSchemas, type ImageGenOptions, type ImageResult } from './provider.js';
import { googleThinkingBudget } from './provider-helpers.js';

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: { result: string } } };

/**
 * Response-side part. Kept as a single object type (not the `GeminiPart`
 * union) so the streaming loop can read `.text` / `.functionCall` without
 * manual narrowing. `thought: true` marks a Gemini 2.5 chain-of-thought part.
 */
interface GeminiResponsePart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args: Record<string, unknown> };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface GeminiResponse {
  candidates?: Array<{
    /** Absent when the prompt was blocked by safety filters. */
    content?: { parts: GeminiResponsePart[] };
    finishReason?: string;
  }>;
  /** Set when the prompt itself was blocked (e.g. SAFETY, RECITATION). */
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    /** Thinking tokens — billed as output but reported separately. */
    thoughtsTokenCount?: number;
  };
}

/**
 * Google Gemini LLM provider using the REST API.
 * Supports chat, tool use, and streaming.
 */
export class GoogleProvider implements MultiModalProviderInterface {
  name = 'google';
  model: string;
  private apiKey: string;
  private baseUrl: string;
  private maxTokens: number;

  constructor(config?: LLMProviderConfig) {
    this.model = config?.model ?? 'gemini-2.0-flash';
    this.apiKey = config?.apiKey ?? process.env['GOOGLE_API_KEY'] ?? '';
    this.baseUrl = config?.baseUrl ?? 'https://generativelanguage.googleapis.com';
    this.maxTokens = config?.maxTokens ?? DEFAULT_REQUEST_MAX_TOKENS;
  }

  configure(config: LLMProviderConfig): void {
    if (config.model) this.model = config.model;
    if (config.apiKey) this.apiKey = config.apiKey;
    if (config.baseUrl) this.baseUrl = config.baseUrl;
    if (config.maxTokens) this.maxTokens = config.maxTokens;
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    const { contents, systemInstruction } = this.convertMessages(request.messages);

    const thinkingBudget = googleThinkingBudget(request.reasoningEffort);
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        maxOutputTokens: request.maxTokens ?? this.maxTokens,
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(request.stopSequences?.length && { stopSequences: request.stopSequences }),
        ...(thinkingBudget !== undefined && { thinkingConfig: { thinkingBudget, includeThoughts: thinkingBudget > 0 } }),
      },
    };

    if (systemInstruction) {
      body['systemInstruction'] = { parts: [{ text: systemInstruction }] };
    }

    if (request.tools?.length) {
      body['tools'] = [{ functionDeclarations: this.convertTools(request.tools) }];
    }

    const endpoint = `${this.baseUrl}/v1beta/models/${this.model}:generateContent?key=${this.apiKey}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Gemini API error ${res.status}: ${errText}`);
      }

      const data = (await res.json()) as GeminiResponse;
      return this.convertResponse(data);
    } finally {
      clearTimeout(timeout);
    }
  }

  async chatStream(request: LLMRequest, onEvent: (event: LLMStreamEvent) => void, signal?: AbortSignal): Promise<LLMResponse> {
    const { contents, systemInstruction } = this.convertMessages(request.messages);

    const thinkingBudget = googleThinkingBudget(request.reasoningEffort);
    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        maxOutputTokens: request.maxTokens ?? this.maxTokens,
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(thinkingBudget !== undefined && { thinkingConfig: { thinkingBudget, includeThoughts: thinkingBudget > 0 } }),
      },
    };

    if (systemInstruction) {
      body['systemInstruction'] = { parts: [{ text: systemInstruction }] };
    }

    if (request.tools?.length) {
      body['tools'] = [{ functionDeclarations: this.convertTools(request.tools) }];
    }

    const endpoint = `${this.baseUrl}/v1beta/models/${this.model}:streamGenerateContent?alt=sse&key=${this.apiKey}`;
    const controller = new AbortController();
    // Idle watchdog: reset on every chunk (SS-2). An LLM stream that stalls
    // mid-way (provider hang / lost connection) must not block the agent
    // forever. The hard cap remains as the absolute wall-clock bound.
    const STREAM_IDLE_TIMEOUT_MS = 120_000;
    const STREAM_HARD_TIMEOUT_MS = 15 * 60_000;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), STREAM_IDLE_TIMEOUT_MS);
    };
    const hardTimer = setTimeout(() => controller.abort(), STREAM_HARD_TIMEOUT_MS);
    resetIdle();
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });

    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      throw err;
    }

    if (!res.ok) {
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      const errText = await res.text();
      throw new Error(`Gemini API error ${res.status}: ${errText}`);
    }

    let content = '';
    let reasoningContent = '';
    const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    let finishReason: LLMResponse['finishReason'] = 'end_turn';
    let promptTokens = 0;
    let completionTokens = 0;

    const reader = res.body?.getReader();
    if (!reader) throw new Error('No response body reader');

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      resetIdle();

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data: ')) continue;

        try {
          const chunk = JSON.parse(trimmed.slice(6)) as GeminiResponse;
          const candidate = chunk.candidates?.[0];

          if (candidate?.content?.parts) {
            for (const part of candidate.content.parts) {
              if (!part.text) {
                if (part.functionCall) {
                  const id = `call_${Date.now()}_${toolCalls.length}`;
                  toolCalls.push({ id, name: part.functionCall.name, arguments: part.functionCall.args });
                  onEvent({ type: 'tool_call_start', toolCall: { id, name: part.functionCall.name } });
                  onEvent({ type: 'tool_call_end', toolCall: { id, name: part.functionCall.name } });
                }
                continue;
              }
              // Gemini 2.5 thinking models stream their chain-of-thought as regular
              // text parts flagged `thought: true`. Emitting those as text_delta
              // dumped raw reasoning into the visible reply; route them to the
              // reasoning channel instead.
              if (part.thought === true) {
                reasoningContent += part.text;
                onEvent({ type: 'thinking_delta', thinking: part.text });
              } else {
                content += part.text;
                onEvent({ type: 'text_delta', text: part.text });
              }
            }
          }

          if (candidate?.finishReason) {
            finishReason = this.mapFinishReason(candidate.finishReason);
          }

          if (chunk.usageMetadata) {
            promptTokens = chunk.usageMetadata.promptTokenCount ?? 0;
            // Thinking tokens are billed as output but reported separately, so a
            // reasoning turn would otherwise be recorded far below its real cost.
            completionTokens = (chunk.usageMetadata.candidatesTokenCount ?? 0)
              + (chunk.usageMetadata.thoughtsTokenCount ?? 0);
          }
        } catch { /* skip unparseable */ }
      }
    }

    clearTimeout(hardTimer);
    if (idleTimer) clearTimeout(idleTimer);

    const usage = { inputTokens: promptTokens, outputTokens: completionTokens };
    onEvent({ type: 'message_end', usage, finishReason });

    const result: LLMResponse = { content, toolCalls: toolCalls.length ? toolCalls : undefined, usage, finishReason };
    if (reasoningContent) result.reasoningContent = reasoningContent;
    return result;
  }

  private convertContentParts(parts: LLMContentPart[]): GeminiPart[] {
    const result: GeminiPart[] = [];
    for (const p of parts) {
      if (p.type === 'text') {
        result.push({ text: p.text });
      } else if (p.type === 'image_url') {
        const url = p.image_url.url;
        const match = url.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (match) {
          result.push({ inlineData: { mimeType: match[1]!, data: match[2]! } });
        }
      }
    }
    return result;
  }

  private convertMessages(rawMessages: LLMMessage[]): { contents: GeminiContent[]; systemInstruction?: string } {
    const messages = sanitizeLLMMessages(rawMessages);
    let systemInstruction: string | undefined;
    const contents: GeminiContent[] = [];

    // Gemini's functionResponse carries the FUNCTION NAME, not the tool call id.
    // Build the id → name map from the assistant turns that issued the calls;
    // sending the id made upstream reject the follow-up turn.
    const toolNameByCallId = new Map<string, string>();
    for (const msg of messages) {
      for (const tc of msg.toolCalls ?? []) {
        if (tc.id && tc.name) toolNameByCallId.set(tc.id, tc.name);
      }
    }

    for (const msg of messages) {
      if (msg.role === 'system') {
        systemInstruction = (systemInstruction ? systemInstruction + '\n' : '') + getTextContent(msg.content);
        continue;
      }

      if (msg.role === 'tool') {
        contents.push({
          role: 'user',
          parts: [{
            functionResponse: {
              name: toolNameByCallId.get(msg.toolCallId ?? '') ?? msg.toolCallId ?? 'unknown',
              response: { result: sanitizeForLLM(getTextContent(msg.content)) },
            },
          }],
        });
        continue;
      }

      if (msg.role === 'assistant') {
        const parts: GeminiPart[] = [];
        const text = getTextContent(msg.content);
        if (text) parts.push({ text });
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
          }
        }
        if (parts.length > 0) contents.push({ role: 'model', parts });
        continue;
      }

      if (Array.isArray(msg.content)) {
        const parts = this.convertContentParts(msg.content);
        if (parts.length > 0) contents.push({ role: 'user', parts });
      } else {
        contents.push({ role: 'user', parts: [{ text: msg.content }] });
      }
    }

    return { contents, systemInstruction };
  }

  private convertTools(tools: LLMTool[]): GeminiFunctionDeclaration[] {
    return tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    }));
  }

  private mapFinishReason(reason: string): LLMResponse['finishReason'] {
    const map: Record<string, LLMResponse['finishReason']> = {
      STOP: 'end_turn',
      MAX_TOKENS: 'max_tokens',
      // Everything Gemini reports when it refused to answer. These used to be
      // mapped to 'end_turn', which made a blocked turn look like a normal one.
      SAFETY: 'content_filter',
      PROHIBITED_CONTENT: 'content_filter',
      BLOCKLIST: 'content_filter',
      SPII: 'content_filter',
      RECITATION: 'content_filter',
    };
    return map[reason] ?? 'end_turn';
  }

  private convertResponse(data: GeminiResponse): LLMResponse {
    const candidate = data.candidates?.[0];
    if (!candidate) throw new Error('No response candidate from Gemini');
    // A safety-blocked prompt comes back with a candidate that carries no
    // `content` at all, only `finishReason` + a top-level `promptFeedback`.
    // Reaching into `.parts` threw a TypeError that hid the real reason.
    if (!candidate.content?.parts) {
      const reason = data.promptFeedback?.blockReason ?? candidate.finishReason;
      throw new Error(
        reason
          ? `Gemini returned no content (finishReason=${candidate.finishReason ?? 'n/a'}, blockReason=${reason})`
          : 'Gemini returned no content (candidate has no parts)',
      );
    }

    let content = '';
    let reasoningContent = '';
    const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];

    for (const part of candidate.content.parts) {
      if (part.text) {
        // `thought: true` parts are the chain-of-thought, not the answer.
        if (part.thought === true) reasoningContent += part.text;
        else content += part.text;
      }
      if (part.functionCall) {
        toolCalls.push({
          id: `call_${Date.now()}_${toolCalls.length}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args,
        });
      }
    }

    return {
      content,
      // Streaming already surfaces this (`chatStream` assigns `result.reasoningContent`);
      // the non-streaming path used to accumulate it and then silently drop it, so
      // Gemini 2.5 thinking was billed as output but never reached the caller.
      ...(reasoningContent ? { reasoningContent } : {}),
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        // Thinking tokens are billed as output but reported separately.
        outputTokens: (data.usageMetadata?.candidatesTokenCount ?? 0)
          + (data.usageMetadata?.thoughtsTokenCount ?? 0),
      },
      finishReason: this.mapFinishReason(candidate.finishReason ?? ''),
    };
  }

  // ---------------------------------------------------------------------------
  // Multi-modal capabilities
  // ---------------------------------------------------------------------------

  getCapabilities(): ProviderCapabilities {
    return {
      chat: true,
      vision: true,
      imageGeneration: true,
      tts: false,
      stt: false,
      videoGeneration: false,
      embedding: false,
      reasoning: true,
      promptCaching: false,
      decision: false,
    };
  }

  getToolSchemas(): MultiModalToolSchemas {
    return {
      generate_image: {
        description: 'Generate images using Google Gemini. The model determines the image size automatically.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Detailed text description of the image to generate' },
            model: { type: 'string', description: 'Model to use (default from routing config). e.g. "gemini-2.0-flash-preview-image-generation"' },
            n: { type: 'number', description: 'Number of images to generate (default: 1)' },
            output_dir: { type: 'string', description: 'Directory to save images' },
          },
          required: ['prompt'],
        },
      },
    };
  }

  /**
   * Generate images using Gemini's Imagen integration.
   * Uses the generateContent endpoint with responseModalities: ["IMAGE", "TEXT"].
   */
  async generateImage(prompt: string, options?: ImageGenOptions): Promise<ImageResult[]> {
    const model = options?.model ?? 'gemini-2.0-flash-preview-image-generation';
    const base = this.baseUrl.replace(/\/+$/, '');
    const endpoint = `${base}/v1beta/models/${model}:generateContent?key=${this.apiKey}`;

    const body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
        ...(options?.n && options.n > 1 ? { candidateCount: Math.min(options.n, 4) } : {}),
      },
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gemini image generation error ${res.status}: ${errText}`);
    }

    const data = await res.json() as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }> };
      }>;
    };

    const results: ImageResult[] = [];
    for (const candidate of data.candidates ?? []) {
      for (const part of candidate.content?.parts ?? []) {
        if (part.inlineData) {
          results.push({ base64: part.inlineData.data });
        }
      }
    }
    return results;
  }
}
