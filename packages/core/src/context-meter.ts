/**
 * Context measurement used by the request packer.
 *
 * Ported from the shape of DSH's `dsh-token-meter`: a measurement describes
 * ONE prompt envelope, so a provider-reported prompt-token reading can only be
 * reused while that envelope is unchanged. This matters because Markus used to
 * validate a remembered provider reading with `messageCount` alone — after a
 * model or tool-definition change the count stayed the same while the prompt
 * did not, and the water level was wrong.
 *
 * The local tokenizer stays `SmartTokenCounter` (tiktoken where available,
 * CJK-aware heuristic otherwise); DSH's fixed `chars / 4` heuristic is
 * deliberately not ported.
 */

import { createHash } from 'node:crypto';
import { getTextContent, type LLMMessage, type LLMTool } from '@markus/shared';
import type { TokenCounter } from './token-counter.js';

/** Token volume by role / source. All fields are estimates; the provider's
 *  report (when the envelope matches) stays the authoritative water level. */
export interface ContextTokenBreakdown {
  system: number;
  tools: number;
  user: number;
  assistant: number;
  toolCalls: number;
  toolResults: number;
  reasoning: number;
  total: number;
}

export interface ContextEnvelopeInput {
  provider?: string;
  model?: string;
  contextWindow: number;
  systemPrompt: string;
  systemCacheSegments?: ReadonlyArray<{ content: string }>;
  toolDefinitions?: ReadonlyArray<LLMTool>;
}

/**
 * Fingerprint of everything about a request EXCEPT its history length.
 *
 * The append-only history is validated separately by `messageCount`: a new
 * tool result may extend a valid envelope (the previous reading still
 * describes its prefix), while a model/tool/system change invalidates it.
 */
export function fingerprintEnvelope(input: ContextEnvelopeInput): string {
  const hash = createHash('sha1');
  hash.update(JSON.stringify({
    provider: input.provider ?? '',
    model: input.model ?? '',
    contextWindow: input.contextWindow,
    systemPrompt: input.systemPrompt,
    systemCacheSegments: (input.systemCacheSegments ?? []).map((s) => s.content),
    tools: (input.toolDefinitions ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));
  return hash.digest('hex');
}

/**
 * Estimate one message with the same token counter the packer uses.
 * Includes hidden reasoning + tool-call arguments (the two fields the old
 * `[CONTEXT … chars]` accounting silently missed).
 */
export function estimateMessageTokens(msg: LLMMessage, counter: TokenCounter): number {
  const text = getTextContent(msg.content);
  let tokens = counter.countMessageTokens(text, msg.role);
  if (Array.isArray(msg.content)) {
    const images = msg.content.filter((p) => p.type === 'image_url').length;
    tokens += images * 1000;
  }
  if (msg.toolCalls) tokens += counter.countTokens(JSON.stringify(msg.toolCalls));
  if (msg.reasoningContent) tokens += counter.countTokens(msg.reasoningContent);
  return tokens;
}

export function estimateMessagesTokens(messages: readonly LLMMessage[], counter: TokenCounter): number {
  return messages.reduce((n, m) => n + estimateMessageTokens(m, counter), 0);
}

/** Token breakdown for one outgoing request (system + tool defs + history). */
export function estimateContextBreakdown(input: {
  messages: readonly LLMMessage[];
  systemPrompt: string;
  toolDefinitions?: readonly LLMTool[];
  systemCacheSegments?: ReadonlyArray<{ content: string }>;
  counter: TokenCounter;
}): ContextTokenBreakdown {
  const { messages, counter } = input;
  const out: ContextTokenBreakdown = {
    system: counter.countTokens(input.systemPrompt),
    // Tool schemas are part of the prompt; include the JSON envelope we send.
    tools: (input.toolDefinitions ?? []).reduce(
      (n, t) => n + counter.countTokens(JSON.stringify(t)),
      0,
    ),
    user: 0,
    assistant: 0,
    toolCalls: 0,
    toolResults: 0,
    reasoning: 0,
    total: 0,
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      out.toolResults += counter.countMessageTokens(getTextContent(m.content), 'tool');
      continue;
    }
    const imageTokens = Array.isArray(m.content)
      ? m.content.filter((p) => p.type === 'image_url').length * 1000
      : 0;
    if (m.role === 'assistant') {
      const text = getTextContent(m.content);
      if (text) out.assistant += counter.countMessageTokens(text, 'assistant');
      out.assistant += imageTokens;
      if (m.toolCalls?.length) out.toolCalls += counter.countTokens(JSON.stringify(m.toolCalls));
      if (m.reasoningContent) out.reasoning += counter.countTokens(m.reasoningContent);
    } else if (m.role === 'user') {
      out.user += counter.countMessageTokens(getTextContent(m.content), 'user');
      out.user += imageTokens;
    }
  }
  out.total =
    out.system + out.tools + out.user + out.assistant + out.toolCalls + out.toolResults + out.reasoning;
  return out;
}

/** One-line composition for the `[CONTEXT]` banner (percent of estimated prompt). */
export function formatContextBreakdown(b: ContextTokenBreakdown): string {
  if (b.total <= 0) return 'empty';
  const pct = (n: number) => Math.round((n / b.total) * 100);
  const parts: Array<[string, number]> = [
    ['system', b.system],
    ['tools', b.tools],
    ['tool-results', b.toolResults],
    ['reasoning', b.reasoning],
    ['assistant', b.assistant],
    ['tool-calls', b.toolCalls],
    ['user', b.user],
  ];
  return parts
    .filter(([, n]) => n > 0)
    .sort((a, b2) => b2[1] - a[1])
    .map(([k, n]) => `${k} ${pct(n)}%`)
    .join(' · ');
}
