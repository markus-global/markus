/**
 * 验收测试：执行中图片内联（Mid-turn Image Inline）
 * 设计稿：/Users/liuqian/.markus/shared/docs/design/midturn-image-inline-design-2026-12-17.md
 *
 * 覆盖设计稿 §10 的 8 条：
 *  1. router：有图请求 + 文本路由模型支持视觉 → 不走 image_recognition 分配；否则走分配
 *  2. Agent.modelSeesImages：override / custom model 下用当前生效模型
 *  3. runTool：handler 返回 { content, images } → 结果是 string；图片进队列
 *  4. requestHistory flush：追加一条 user 消息 parts（text + image_url data-url）；无 vision 不注入
 *  5. view_image 两分支
 *  6. retention：N 轮字节不变；compactSession 后摘要含路径、不含 image_url
 *  7. sanitizeMessageSequence：parts 数组 user 消息不被合并拍平
 *  8. describe_image 路径仍在（回归）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent, type AgentToolHandler } from '../src/agent.js';
import type { LLMRouter } from '../src/llm/router.js';
import { LLMRouter as RealLLMRouter } from '../src/llm/router.js';
import type { LLMProviderInterface, MultiModalProviderInterface } from '../src/llm/provider.js';
import type { LLMRequest, LLMResponse, LLMProviderConfig } from '@markus/shared';
import type { RoleTemplate } from '@markus/shared';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createViewImageTool } from '../src/tools/view-image.js';
import { createMultiModalTools } from '../src/tools/multimodal.js';

let tempDir: string;

const MOCK_ROLE: RoleTemplate = {
  id: 'img-inline-role',
  name: 'Image Inline Test Role',
  description: 'Mid-turn image inline tests',
  category: 'engineering',
  systemPrompt: 'You are a test agent.',
  defaultSkills: [],
  heartbeatChecklist: '',
  defaultPolicies: [],
  builtIn: false,
};

/** Minimal 1x1 PNG. */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function writePng(name: string): string {
  const p = join(tempDir, name);
  writeFileSync(p, PNG_1X1);
  return p;
}

/** Mock router where `resolveTextRoute` picks the request's model (effective model). */
function makeRouter(opts: { visionModels?: string[] } = {}): LLMRouter & Record<string, unknown> {
  const visionModels = new Set(opts.visionModels ?? []);
  const chat = vi.fn(async () => ({
    content: 'ok',
    finishReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
  }));
  return {
    chat,
    chatStream: vi.fn(),
    getActiveModelContextWindow: () => 200000,
    getActiveModelName: () => 'default-model',
    getActiveModelMaxOutput: () => 8000,
    getModelContextWindow: () => 200000,
    getModelMaxOutput: () => 8000,
    getModelCost: () => undefined,
    isCompactionSupported: () => false,
    modelSupportsVision: () => false, // provider default is text-only (old bug checked this)
    listProviders: () => ['anthropic'],
    getProvider: () => undefined,
    getDefaultProvider: () => 'anthropic',
    defaultProviderName: 'anthropic',
    resolveModalityCandidates: vi.fn(() => []),
    resolveTextRoute: vi.fn((req: { model?: string }, provider?: string) => ({
      provider: provider ?? 'anthropic',
      model: req.model ?? 'default-model',
    })),
    getModelInputTypes: vi.fn((_p?: string, m?: string) =>
      visionModels.has(m ?? 'default-model') ? ['text', 'image'] : ['text']),
  } as unknown as LLMRouter & Record<string, unknown>;
}

function createAgent(router: LLMRouter, extra?: Record<string, unknown>): Agent {
  return new Agent({
    config: {
      id: 'img-inline-agent',
      name: 'Image Inline Agent',
      roleId: 'worker',
      llmConfig: { modelMode: 'custom', primary: 'anthropic', defaultModel: 'text-only-model' },
      createdAt: new Date().toISOString(),
      ...extra,
    } as never,
    role: MOCK_ROLE,
    llmRouter: router,
    dataDir: tempDir,
  });
}

function mockProvider(name: string, model: string): LLMProviderInterface {
  return {
    name,
    get model() { return model; },
    configure: vi.fn((_cfg: LLMProviderConfig) => {}),
    chat: vi.fn(async (): Promise<LLMResponse> => ({
      content: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'end_turn',
    })),
  } as unknown as LLMProviderInterface;
}

const imageTurn = [{
  role: 'user' as const,
  content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }],
}];

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'markus-img-inline-'));
});
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. router: vision-capable text route wins over image_recognition assignment
// ─────────────────────────────────────────────────────────────────────────────
describe('1. router: image-bearing request prefers a vision-capable text route model', () => {
  function routerWith(opts: { textModel: string; textSeesImages: boolean }) {
    const router = new RealLLMRouter('markus');
    router.registerProvider('markus', mockProvider('markus', opts.textModel));
    router.addCustomModel('markus', {
      id: opts.textModel, name: opts.textModel, provider: 'markus',
      inputTypes: opts.textSeesImages ? ['text', 'image'] : ['text'],
    } as never);
    router.addCustomModel('markus', {
      id: 'z-ai/glm-5v-turbo', name: 'GLM 5V', provider: 'markus', inputTypes: ['text', 'image'],
    } as never);
    router.setRoutingDefaultModel({ provider: 'markus', model: opts.textModel });
    router.setCapabilityRouting({
      assignments: { image_recognition: { provider: 'markus', model: 'z-ai/glm-5v-turbo' } },
    });
    return router;
  }

  it('text route model sees images → stays on text route (no image_recognition switch)', () => {
    const router = routerWith({ textModel: 'deepseek/deepseek-v4-flash', textSeesImages: true });
    expect(router.previewRoute({ messages: imageTurn as never })).toEqual({
      provider: 'markus', model: 'deepseek/deepseek-v4-flash',
    });
  });

  it('text route model is text-only → falls back to image_recognition assignment (current behaviour)', () => {
    const router = routerWith({ textModel: 'deepseek/deepseek-v4-text', textSeesImages: false });
    expect(router.previewRoute({ messages: imageTurn as never })).toEqual({
      provider: 'markus', model: 'z-ai/glm-5v-turbo',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Agent.modelSeesImages uses the EFFECTIVE model (override / custom), not provider default
// ─────────────────────────────────────────────────────────────────────────────
describe('2. Agent.modelSeesImages follows the effective model', () => {
  it('custom defaultModel is used (provider default vision does not leak in)', () => {
    const router = makeRouter({ visionModels: ['vision-model'] });
    const agent = createAgent(router);
    // custom defaultModel = 'text-only-model' → false even though modelSupportsVision() returns false anyway
    expect(agent.modelSeesImages()).toBe(false);
    expect(agent.getModelSupportsVision()).toBe(false);

    // turn override to a vision model → true (uses the effective model, not provider default)
    agent.setTurnModelOverride({ provider: 'anthropic', model: 'vision-model' });
    expect(agent.modelSeesImages()).toBe(true);
    expect(agent.getModelSupportsVision()).toBe(true);
    // it asked the router for the effective model, not the provider default
    expect((router.getModelInputTypes as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'anthropic', 'vision-model',
    );
  });

  it('turn override back to text-only → false again', () => {
    const router = makeRouter({ visionModels: ['vision-model'] });
    const agent = createAgent(router);
    agent.setTurnModelOverride({ provider: 'anthropic', model: 'vision-model' });
    expect(agent.modelSeesImages()).toBe(true);
    agent.setTurnModelOverride({ provider: 'anthropic', model: 'text-only-model' });
    expect(agent.modelSeesImages()).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. runTool: structured handler result → string result + queued image
// ─────────────────────────────────────────────────────────────────────────────
describe('3. runTool normalizes { content, images } into a string + pending queue', () => {
  it('returns content string and queues the image attachment', async () => {
    const png = writePng('shot.png');
    const shotTool: AgentToolHandler = {
      name: 'shot',
      description: 'returns structured result',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ content: '{"status":"success"}', images: [{ path: png, label: 'screenshot' }] }),
    };
    const agent = new Agent({
      config: {
        id: 'img-inline-agent',
        name: 'Image Inline Agent',
        roleId: 'worker',
        llmConfig: { modelMode: 'custom', primary: 'anthropic', defaultModel: 'vision-model' },
        createdAt: new Date().toISOString(),
      } as never,
      role: MOCK_ROLE,
      llmRouter: makeRouter({ visionModels: ['vision-model'] }),
      dataDir: tempDir,
      tools: [shotTool],
    });

    const result = await (agent as any).runTool(
      { id: 'tc1', name: 'shot', arguments: {} }, undefined, 'sess-run-tool',
    );
    expect(typeof result).toBe('string');
    expect(result).toBe('{"status":"success"}');
    const q = (agent as any).pendingImageAttachments.get('sess-run-tool');
    expect(q).toHaveLength(1);
    expect(q[0].path).toBe(png);
    expect(q[0].toolName).toBe('shot');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. requestHistory flush: appends ONE user message with parts; no vision → no image part
// ─────────────────────────────────────────────────────────────────────────────
describe('4. requestHistory flushes pending image attachments into a user message', () => {
  it('vision model → user message parts [text, image_url(data-url)] after tool messages', () => {
    const png = writePng('flush.png');
    const agent = createAgent(makeRouter({ visionModels: ['text-only-model'] }));
    const sessionId = 'sess-flush-vision';
    agent.getMemory().getOrCreateSession(agent.id, sessionId);
    agent.getMemory().appendMessage(sessionId, { role: 'user', content: 'take a screenshot' });
    agent.getMemory().appendMessage(sessionId, {
      role: 'assistant', content: '',
      toolCalls: [{ id: 'tc1', name: 'take_screenshot', arguments: {} }],
    });
    agent.getMemory().appendMessage(sessionId, { role: 'tool', content: '{"path":"x"}', toolCallId: 'tc1' });

    agent.enqueueImageAttachments(sessionId, [{ path: png }], 'take_screenshot');
    const history = (agent as any).requestHistory(sessionId) as Array<{ role: string; content: unknown }>;
    const last = history[history.length - 1]!;
    expect(last.role).toBe('user');
    expect(Array.isArray(last.content)).toBe(true);
    const parts = last.content as Array<{ type: string; text?: string; image_url?: { url: string } }>;
    expect(parts[0]!.type).toBe('text');
    expect(parts[0]!.text).toContain(png);
    expect(parts[0]!.text).toContain('do NOT call describe_image');
    expect(parts[1]!.type).toBe('image_url');
    expect(parts[1]!.image_url!.url.startsWith('data:image/png;base64,')).toBe(true);
    // the tool message before it stayed a plain string
    const prev = history[history.length - 2]!;
    expect(prev.role).toBe('tool');
    expect(typeof prev.content).toBe('string');
    // queue is drained
    expect((agent as any).pendingImageAttachments.get(sessionId)).toBeUndefined();
  });

  it('text-only model → text note only, never an image_url part', () => {
    const png = writePng('flush-novision.png');
    const agent = createAgent(makeRouter({ visionModels: [] }));
    const sessionId = 'sess-flush-novision';
    agent.getMemory().getOrCreateSession(agent.id, sessionId);
    agent.enqueueImageAttachments(sessionId, [{ path: png }], 'take_screenshot');
    const history = (agent as any).requestHistory(sessionId) as Array<{ role: string; content: unknown }>;
    const last = history[history.length - 1]!;
    expect(last.role).toBe('user');
    expect(typeof last.content).toBe('string');
    expect(last.content as string).toContain(png);
    expect(last.content as string).toContain('describe_image');
    expect(history.some(m =>
      Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some(p => p.type === 'image_url'),
    )).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. view_image — vision vs non-vision branch
// ─────────────────────────────────────────────────────────────────────────────
describe('5. view_image tool', () => {
  it('vision model → enqueues attachment and returns attached:true', async () => {
    const png = writePng('view.png');
    const enqueue = vi.fn();
    const tool = createViewImageTool({
      modelSeesImages: () => true,
      getCurrentSessionId: () => 'sess-view',
      enqueueImageAttachment: enqueue,
      getRouteLabel: () => 'markus/vision-model',
    });
    const res = JSON.parse(await tool.execute({ path: png }));
    expect(res.status).toBe('success');
    expect(res.attached).toBe(true);
    expect(res.path).toBe(png);
    expect(enqueue).toHaveBeenCalledWith('sess-view', { path: png }, 'view_image');
  });

  it('non-vision model → error telling the agent to use describe_image', async () => {
    const png = writePng('view-novision.png');
    const enqueue = vi.fn();
    const tool = createViewImageTool({
      modelSeesImages: () => false,
      getCurrentSessionId: () => 'sess-view',
      enqueueImageAttachment: enqueue,
      getRouteLabel: () => 'markus/text-only-model',
    });
    const res = JSON.parse(await tool.execute({ path: png }));
    expect(res.status).toBe('error');
    expect(res.error).toContain('describe_image');
    expect(res.error).toContain('markus/text-only-model');
    expect(enqueue).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. retention: N turns bytes stable; compaction keeps path, drops image_url
// ─────────────────────────────────────────────────────────────────────────────
describe('6. retention — no rewrite until compaction; compaction summary keeps the path', () => {
  it('image message bytes are unchanged across N turns; compactSession summary has path, no image_url', () => {
    const png = writePng('retain.png');
    const agent = createAgent(makeRouter({ visionModels: ['text-only-model'] }));
    const sessionId = 'sess-retain';
    agent.getMemory().getOrCreateSession(agent.id, sessionId);
    agent.getMemory().appendMessage(sessionId, { role: 'user', content: 'take a screenshot' });
    agent.getMemory().appendMessage(sessionId, { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'take_screenshot', arguments: {} }] });
    agent.getMemory().appendMessage(sessionId, { role: 'tool', content: '{"path":"x"}', toolCallId: 'tc1' });

    agent.enqueueImageAttachments(sessionId, [{ path: png }], 'take_screenshot');
    const h1 = (agent as any).requestHistory(sessionId) as Array<{ role: string; content: unknown }>;
    const injected = h1[h1.length - 1]!;
    const bytes0 = JSON.stringify(injected.content);

    // N more turns: assistant replies + user text; the injected message must stay byte-identical.
    for (let i = 0; i < 4; i++) {
      agent.getMemory().appendMessage(sessionId, { role: 'assistant', content: `reply ${i}` });
      agent.getMemory().appendMessage(sessionId, { role: 'user', content: `turn ${i}` });
      const h = (agent as any).requestHistory(sessionId) as Array<{ role: string; content: unknown }>;
      const still = h.find(m => Array.isArray(m.content));
      expect(still, `turn ${i}: image message must still exist`).toBeTruthy();
      expect(JSON.stringify(still!.content)).toBe(bytes0);
    }

    // Compaction: the summary comes from getTextContent (text only) → path stays, image_url gone.
    const compact = agent.getMemory().compactSession(sessionId, 2);
    expect(compact.summary).toContain(png);
    expect(compact.summary).not.toContain('image_url');
    expect(compact.summary).not.toContain('data:image');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. sanitizeMessageSequence: parts-array user messages are NOT merged/flattened
// ─────────────────────────────────────────────────────────────────────────────
describe('7. sanitizeMessageSequence does not flatten image parts into text', () => {
  it('two consecutive user messages where one has parts → kept separate, parts intact', () => {
    const agent = createAgent(makeRouter({ visionModels: ['text-only-model'] }));
    const engine = agent.getContextEngine();
    const parts = [
      { type: 'text' as const, text: 'look at this' },
      { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AA' } },
    ];
    const messages = [
      { role: 'user' as const, content: 'earlier user text' },
      { role: 'user' as const, content: parts },
    ];
    const out = (engine as any).sanitizeMessageSequence(messages) as Array<{ role: string; content: unknown }>;
    expect(out).toHaveLength(2);
    expect(out[0]!.content).toBe('earlier user text');
    expect(Array.isArray(out[1]!.content)).toBe(true);
    expect((out[1]!.content as Array<{ type: string }>).some(p => p.type === 'image_url')).toBe(true);
  });

  it('two plain-string user messages still merge (existing behaviour preserved)', () => {
    const agent = createAgent(makeRouter({ visionModels: ['text-only-model'] }));
    const engine = agent.getContextEngine();
    const out = (engine as any).sanitizeMessageSequence([
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' },
    ]) as Array<{ content: unknown }>;
    expect(out).toHaveLength(1);
    expect(out[0]!.content).toBe('a\n\nb');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. describe_image path still exists (regression)
// ─────────────────────────────────────────────────────────────────────────────
describe('8. describe_image regression', () => {
  function ctx() {
    return {
      resolveCandidates: vi.fn(() => []),
      resolveProvider: vi.fn(() => undefined),
      listProviderNames: () => [],
      isProviderDisabled: () => false,
      resolveHubCredentials: () => undefined,
    };
  }

  it('describe_image tool is still registered and rejects empty args', async () => {
    const tools = createMultiModalTools(ctx());
    const di = tools.find(t => t.name === 'describe_image');
    expect(di).toBeTruthy();
    const result = JSON.parse(await di!.execute({}));
    expect(result.status).toBe('error');
    expect(result.error).toContain('Missing required argument "images"');
  });

  it('describe_image description is conditional, not "works even when model lacks vision"', () => {
    const tools = createMultiModalTools(ctx());
    const di = tools.find(t => t.name === 'describe_image')!;
    expect(di.description).toContain('ONLY when your active chat model cannot accept image input');
    expect(di.description).not.toContain('works even when your current chat model does not support vision');
    expect(di.description).not.toContain('gemini');
  });
});
