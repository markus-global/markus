import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  LLMRouter,
  estimateQualityScore,
  tierFromQualityScore,
  costTierFromPrice,
} from '../src/llm/router.js';
import type { LLMProviderInterface, MultiModalProviderInterface } from '../src/llm/provider.js';
import type { LLMRequest, LLMResponse, LLMProviderConfig, ProviderCapabilities } from '@markus/shared';

function successResponse(content = 'ok'): LLMResponse {
  return {
    content,
    usage: { inputTokens: 10, outputTokens: 5 },
    finishReason: 'end_turn',
  };
}

function mockProvider(
  name: string,
  model: string,
  chatImpl?: (request: LLMRequest) => Promise<LLMResponse>,
  caps?: Partial<ProviderCapabilities>,
): LLMProviderInterface & { getCapabilities?: () => ProviderCapabilities } {
  let currentModel = model;
  return {
    name,
    get model() { return currentModel; },
    configure: vi.fn((cfg: LLMProviderConfig) => {
      if (cfg.model) currentModel = cfg.model;
    }),
    chat: vi.fn(chatImpl ?? (async () => successResponse(`from ${name}`))),
    getCapabilities: caps ? () => ({
      chat: true,
      vision: false,
      imageGeneration: false,
      tts: false,
      stt: false,
      videoGeneration: false,
      embedding: false,
      reasoning: false,
      promptCaching: false,
      ...caps,
    }) : undefined,
  };
}

describe('tier classification helpers', () => {
  it('estimateQualityScore uses pricing tiers', () => {
    expect(estimateQualityScore('model', false, 5)).toBe(80);
    expect(estimateQualityScore('model', false, 1)).toBe(55);
    expect(estimateQualityScore('model', false, 0.1)).toBe(38);
  });

  it('estimateQualityScore boosts reasoning models', () => {
    expect(estimateQualityScore('small-model', true, 0.1)).toBe(48);
  });

  it('estimateQualityScore parses parameter count from model id', () => {
    expect(estimateQualityScore('llama-70b', false)).toBeGreaterThanOrEqual(75);
    expect(estimateQualityScore('qwen-7b', false)).toBeLessThanOrEqual(40);
  });

  it('tierFromQualityScore maps score to tier', () => {
    expect(tierFromQualityScore(80)).toBe('max');
    expect(tierFromQualityScore(55)).toBe('pro');
    expect(tierFromQualityScore(30)).toBe('base');
  });

  it('costTierFromPrice maps input cost to badge', () => {
    expect(costTierFromPrice(0)).toBe('$');
    expect(costTierFromPrice(0.3)).toBe('$');
    expect(costTierFromPrice(1)).toBe('$$');
    expect(costTierFromPrice(3)).toBe('$$$');
    expect(costTierFromPrice(10)).toBe('$$$$');
  });
});

describe('LLMRouter.createDefault', () => {
  it('registers providers with apiKey from configs', () => {
    const router = LLMRouter.createDefault({
      anthropic: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: 'ant' },
      openai: { provider: 'openai', model: 'gpt-4o', apiKey: 'oai' },
      deepseek: { provider: 'deepseek' as any, model: 'deepseek-v4-flash', apiKey: 'ds' },
    });

    expect(router.listProviders()).toEqual(expect.arrayContaining(['anthropic', 'openai', 'deepseek']));
  });

  it('enables auto-select when multiple providers registered', () => {
    const router = LLMRouter.createDefault({
      anthropic: { provider: 'anthropic', model: 'claude-sonnet-4-20250514', apiKey: 'ant' },
      openai: { provider: 'openai', model: 'gpt-4o', apiKey: 'oai' },
    }, 'anthropic');

    expect(router.isAutoSelectEnabled()).toBe(true);
    expect(router.getDefaultProvider()).toBe('anthropic');
  });

  it('registers ollama without apiKey', () => {
    const router = LLMRouter.createDefault({
      ollama: { provider: 'ollama', model: 'llama3.1', baseUrl: 'http://localhost:11434' },
    });
    expect(router.listProviders()).toContain('ollama');
  });
});

describe('LLMRouter.previewRoute — the budget must see the model that receives the prompt', () => {
  function visionRouter() {
    const router = new LLMRouter('deepseek');
    const deepseek = mockProvider('deepseek', 'deepseek-v4-flash');
    const markus = mockProvider('markus', 'deepseek/flash-vision');
    router.registerProvider('deepseek', deepseek);
    router.registerProvider('markus', markus);
    router.setCapabilityRouting({
      assignments: { image_recognition: { provider: 'markus', model: 'z-ai/glm-5v-turbo' } },
    });
    return { router, deepseek, markus };
  }
  const imageTurn = [{ role: 'user' as const, content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] as any }];

  it('follows content-based routing: text turn stays, image turn switches model', () => {
    const { router } = visionRouter();
    expect(router.previewRoute({ messages: [{ role: 'user', content: 'hi' }] }).provider).toBe('deepseek');
    // Regression (2026-11-09): the budget resolved the agent's configured model
    // (1M window) while routing sent this turn to a 202k vision model, so
    // compaction never fired and the upstream rejected with
    // `Prompt exceeds max length` (Z.AI 1261).
    expect(router.previewRoute({ messages: imageTurn })).toEqual({ provider: 'markus', model: 'z-ai/glm-5v-turbo' });
  });

  it('does not let an OLD screenshot hijack a later text turn', () => {
    const { router } = visionRouter();
    // Measured 2026-11-09: one screenshot at 04:15 routed two hours of later
    // pure-text work to the vision model (and to its 202k budget).
    const history = [
      { role: 'user' as const, content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] as any },
      { role: 'assistant' as const, content: '编译通过' },
      { role: 'user' as const, content: '接着把设置页改完' },
    ];
    expect(router.previewRoute({ messages: history }).provider).toBe('deepseek');
  });

  it('agrees with the call that actually sends the prompt', async () => {
    const { router, deepseek, markus } = visionRouter();
    const preview = router.previewRoute({ messages: imageTurn });
    await router.chat({ messages: imageTurn });
    expect(preview.provider).toBe('markus');
    expect(markus.chat).toHaveBeenCalled();
    expect(deepseek.chat).not.toHaveBeenCalled();
  });
});

describe('LLMRouter.setCapabilityRouting', () => {
  let router: LLMRouter;

  beforeEach(() => {
    router = new LLMRouter('anthropic');
  });

  it('accepts valid capability type assignments', () => {
    router.setCapabilityRouting({
      assignments: {
        text: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
        image_generation: { provider: 'openai', model: 'dall-e-3' },
      },
    });

    expect(router.getCapabilityAssignment('text')).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
    });
    expect(router.getCapabilityAssignment('image_generation')?.provider).toBe('openai');
  });

  it('filters invalid capability type keys', () => {
    router.setCapabilityRouting({
      assignments: {
        invalid_capability: { provider: 'openai', model: 'gpt-4o' },
        text: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
      } as any,
    });

    expect(router.capabilityRouting.assignments).not.toHaveProperty('invalid_capability');
    expect(router.getCapabilityAssignment('text')).toBeDefined();
  });
});

describe('LLMRouter.resolveModalityCandidates', () => {
  it('includes only capable providers for image_generation', () => {
    const router = new LLMRouter('deepseek');
    router.registerProvider('deepseek', mockProvider('deepseek', 'deepseek-v4-flash', undefined, { imageGeneration: false }));
    router.registerProvider('minimax', mockProvider('minimax', 'MiniMax-M3', undefined, { imageGeneration: true }));
    router.setCapabilityRouting({ assignments: { image_generation: { provider: 'minimax', model: 'image-01' } } });

    const names = router.resolveModalityCandidates('image_generation').map(c => c.name);
    expect(names).toContain('minimax');
    expect(names).not.toContain('deepseek');
  });

  it('includes assignment even when provider lacks capability declaration', () => {
    const router = new LLMRouter('deepseek');
    router.registerProvider('deepseek', mockProvider('deepseek', 'deepseek-v4-flash'));
    router.setCapabilityRouting({ assignments: { image_generation: { provider: 'deepseek', model: 'some-model' } } });

    const names = router.resolveModalityCandidates('image_generation').map(c => c.name);
    expect(names).toContain('deepseek');
  });

  it('includes fallback assignment provider', () => {
    const router = new LLMRouter('deepseek');
    router.registerProvider('minimax', mockProvider('minimax', 'MiniMax-M3', undefined, { imageGeneration: true }));
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o', undefined, { imageGeneration: true }));
    router.setCapabilityRouting({
      assignments: {
        image_generation: {
          provider: 'minimax',
          model: 'image-01',
          fallback: { provider: 'openai', model: 'dall-e-3' },
        },
      },
    });

    const names = router.resolveModalityCandidates('image_generation').map(c => c.name);
    expect(names).toEqual(expect.arrayContaining(['minimax', 'openai']));
  });

  it('includes text providers without capability filter for text capability', () => {
    const router = new LLMRouter('deepseek');
    router.registerProvider('deepseek', mockProvider('deepseek', 'deepseek-v4-flash'));
    router.registerProvider('minimax', mockProvider('minimax', 'MiniMax-M3', undefined, { imageGeneration: true }));
    router.setRoutingDefaultModel({ provider: 'minimax', model: 'MiniMax-M3' });

    const names = router.resolveModalityCandidates('text').map(c => c.name);
    expect(names).toContain('deepseek');
    expect(names).toContain('minimax');
  });
});

describe('LLMRouter.chat routing', () => {
  it('routes to capability assignment provider', async () => {
    const router = new LLMRouter('anthropic');
    const anthropic = mockProvider('anthropic', 'claude-sonnet-4-20250514');
    const openai = mockProvider('openai', 'gpt-4o');
    router.registerProvider('anthropic', anthropic);
    router.registerProvider('openai', openai);
    router.setCapabilityRouting({ assignments: { text: { provider: 'openai', model: 'gpt-4o' } } });

    const response = await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(response.content).toBe('from openai');
    expect(openai.chat).toHaveBeenCalled();
    expect(anthropic.chat).not.toHaveBeenCalled();
  });

  it('routes to explicit provider when specified', async () => {
    const router = new LLMRouter('anthropic');
    const anthropic = mockProvider('anthropic', 'claude-sonnet-4-20250514');
    const openai = mockProvider('openai', 'gpt-4o');
    router.registerProvider('anthropic', anthropic);
    router.registerProvider('openai', openai);

    await router.chat({ messages: [{ role: 'user', content: 'Hi' }] }, 'openai');
    expect(openai.chat).toHaveBeenCalled();
  });

  it('throws when provider not found', async () => {
    const router = new LLMRouter('anthropic');
    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toThrow('LLM provider not found');
  });
});

describe('LLMRouter fallback logic', () => {
  it('falls back to secondary provider when primary fails', async () => {
    const router = LLMRouter.createDefault({}, 'primary');
    const primary = mockProvider('primary', 'model-a', async () => {
      throw new Error('primary failed');
    });
    const secondary = mockProvider('secondary', 'model-b', async () => successResponse('fallback ok'));
    router.registerProvider('primary', primary);
    router.registerProvider('secondary', secondary);
    router.setDefaultProvider('primary');
    router.setFallbackOrder(['primary', 'secondary']);
    router.setAutoFallback(true);

    const response = await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(response.content).toBe('fallback ok');
    expect(secondary.chat).toHaveBeenCalled();
  });

  it('does not fallback when autoFallback is disabled', async () => {
    const router = new LLMRouter('primary');
    const primary = mockProvider('primary', 'model-a', async () => {
      throw new Error('primary failed');
    });
    const secondary = mockProvider('secondary', 'model-b');
    router.registerProvider('primary', primary);
    router.registerProvider('secondary', secondary);
    router.setAutoFallback(false);

    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toThrow('primary failed');
    expect(secondary.chat).not.toHaveBeenCalled();
  });

  it('still falls back to other providers on non-retryable auth errors', async () => {
    const router = new LLMRouter('primary');
    const primary = mockProvider('primary', 'model-a', async () => {
      throw new Error('OpenAI API error 401: invalid api key');
    });
    const secondary = mockProvider('secondary', 'model-b');
    router.registerProvider('primary', primary);
    router.registerProvider('secondary', secondary);
    router.setAutoFallback(true);

    const response = await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(response.content).toBe('from secondary');
    expect(primary.chat).toHaveBeenCalledTimes(1);
    expect(secondary.chat).toHaveBeenCalledTimes(1);
  });
});

describe('LLMRouter circuit breaker', () => {
  it('marks model degraded after consecutive retryable failures', async () => {
    const router = new LLMRouter('primary');
    const primary = mockProvider('primary', 'model-a', async () => {
      throw new Error('OpenAI API error 429: rate limit');
    });
    router.registerProvider('primary', primary);
    router.setAutoFallback(false);

    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] })).rejects.toThrow('429');
    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] })).rejects.toThrow('429');

    router.registerProvider('secondary', mockProvider('secondary', 'model-b'));
    router.setFallbackOrder(['primary', 'secondary']);
    router.setAutoFallback(true);

    const response = await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(response.content).toBe('from secondary');
  });

  it('immediately degrades provider on non-retryable billing error', async () => {
    const router = new LLMRouter('primary');
    const primary = mockProvider('primary', 'model-a', async () => {
      throw new Error('OpenAI API error 402: insufficient balance');
    });
    const secondary = mockProvider('secondary', 'model-b');
    router.registerProvider('primary', primary);
    router.registerProvider('secondary', secondary);
    router.setAutoFallback(true);

    const response = await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(response.content).toBe('from secondary');

    const response2 = await router.chat({ messages: [{ role: 'user', content: 'Hi again' }] });
    expect(response2.content).toBe('from secondary');
    expect(primary.chat).toHaveBeenCalledTimes(1);
  });
});

describe('LLMRouter utilities', () => {
  it('assessComplexity classifies requests', () => {
    expect(LLMRouter.assessComplexity({ messages: [{ role: 'user', content: 'hi' }] })).toBe('simple');
    expect(LLMRouter.assessComplexity({
      messages: [{ role: 'user', content: 'x'.repeat(3000) }],
      tools: [{ name: 't1', description: 'd', inputSchema: {} }],
    })).toBe('moderate');
    expect(LLMRouter.assessComplexity({
      messages: Array.from({ length: 20 }, () => ({ role: 'user' as const, content: 'msg' })),
    })).toBe('complex');
  });

  it('inferCapability detects image recognition', () => {
    const capabilityType = LLMRouter.inferCapability({
      messages: [{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'https://example.com/img.png' } }],
      }],
    });
    expect(capabilityType).toBe('image_recognition');
  });

  it('selectForCapability uses assignment fallback when primary unavailable', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('primary', mockProvider('primary', 'm1'));
    router.registerProvider('fallback', mockProvider('fallback', 'm2'));
    router.setProviderEnabled('primary', false);
    router.setAutoFallback(true);
    router.setCapabilityRouting({
      assignments: {
        text: {
          provider: 'primary',
          model: 'm1',
          fallback: { provider: 'fallback', model: 'm2' },
        },
      },
    });

    const selected = router.selectForCapability('text', { messages: [{ role: 'user', content: 'Hi' }] });
    expect(selected.provider).toBe('fallback');
  });

  it('does not use assignment fallback when autoFallback is off', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('primary', mockProvider('primary', 'm1'));
    router.registerProvider('fallback', mockProvider('fallback', 'm2'));
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude'));
    router.setProviderEnabled('primary', false);
    router.setAutoFallback(false);
    router.setCapabilityRouting({
      assignments: {
        text: {
          provider: 'primary',
          model: 'm1',
          fallback: { provider: 'fallback', model: 'm2' },
        },
      },
    });

    const selected = router.selectForCapability('text', { messages: [{ role: 'user', content: 'Hi' }] });
    expect(selected.provider).not.toBe('fallback');
  });

  it('honours explicit provider pin even when circuit-degraded', async () => {
    const router = new LLMRouter('markus');
    const markus = mockProvider('markus', 'deepseek/deepseek-v4-flash', async () => {
      throw new Error('Markus proxy error 403: {"error":{"message":"This model is not available in your region.","code":403}}');
    });
    const ollama = mockProvider('ollama', 'qwen3.6');
    router.registerProvider('markus', markus);
    router.registerProvider('ollama', ollama);
    router.setAutoFallback(false);
    router.setFallbackOrder(['markus', 'ollama']);

    // First call degrades markus
    await expect(router.chat(
      { messages: [{ role: 'user', content: 'Hi' }], model: 'anthropic/claude-opus-5' },
      'markus',
    )).rejects.toThrow(/not available in your region/);

    // Second call must still hit markus (not silently switch to ollama with foreign model id)
    await expect(router.chat(
      { messages: [{ role: 'user', content: 'Hi again' }], model: 'anthropic/claude-opus-5' },
      'markus',
    )).rejects.toThrow(/not available in your region/);
    expect(ollama.chat).not.toHaveBeenCalled();
    expect(markus.chat).toHaveBeenCalledTimes(2);
  });

  it('resolveModalityProvider returns assigned provider', () => {
    const router = new LLMRouter('anthropic');
    const minimax = mockProvider('minimax', 'MiniMax-M3', undefined, { imageGeneration: true }) as MultiModalProviderInterface;
    router.registerProvider('minimax', minimax);
    router.setCapabilityRouting({ assignments: { image_generation: { provider: 'minimax', model: 'image-01' } } });

    const resolved = router.resolveModalityProvider('image_generation');
    expect(resolved?.provider).toBe(minimax);
    expect(resolved?.model).toBe('image-01');
  });
});

describe('LLMRouter provider management', () => {
  it('getSettings and getEnhancedSettings expose provider info', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    const settings = router.getSettings();
    expect(settings.defaultProvider).toBe('openai');
    expect(settings.providers.openai.configured).toBe(true);

    const enhanced = router.getEnhancedSettings();
    expect(enhanced.providers.openai.displayName).toBe('OpenAI');
    expect(enhanced.providers.openai.enabled).toBe(true);
    expect(enhanced.providers.anthropic.configured).toBe(false);
  });

  it('offers TrustedRouter before it is configured and passes its vendor/model ids through', async () => {
    const empty = new LLMRouter('openai');
    expect(empty.getSettings().providers.trustedrouter).toEqual({ model: '', configured: false });
    expect(empty.getEnhancedSettings().providers.trustedrouter.displayName).toBe('TrustedRouter');

    let seen: LLMRequest | undefined;
    const router = new LLMRouter('trustedrouter');
    router.registerProvider('trustedrouter', mockProvider('trustedrouter', 'google/gemini-3.8-flash', async (req) => {
      seen = req;
      return successResponse();
    }));
    // The live list has not been fetched yet, so this id is not in any catalog.
    await router.chat({ messages: [{ role: 'user', content: 'hi' }], model: 'z-ai/glm-5.3' });
    expect(seen?.model).toBe('z-ai/glm-5.3');
  });

  it('setDefaultProvider updates default and tiers', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.setDefaultProvider('anthropic');
    expect(router.getDefaultProvider()).toBe('anthropic');
  });

  it('throws when setting default to unknown provider', () => {
    const router = new LLMRouter('openai');
    expect(() => router.setDefaultProvider('missing')).toThrow('unknown provider');
  });

  it('setProviderModel switches active model', () => {
    const router = new LLMRouter('anthropic');
    const provider = mockProvider('anthropic', 'claude-sonnet-4-20250514');
    router.registerProvider('anthropic', provider);
    router.setProviderModel('anthropic', 'claude-opus-4-20250514');
    expect(router.getActiveModelName('anthropic')).toBe('claude-opus-4-20250514');
    expect(provider.configure).toHaveBeenCalled();
  });

  it('setProviderEnabled disables provider and switches default', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.setProviderEnabled('openai', false);
    expect(router.isProviderEnabled('openai')).toBe(false);
    expect(router.getDefaultProvider()).toBe('anthropic');
  });

  it('unregisterProvider cleans up and reassigns default', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.unregisterProvider('openai');
    expect(router.listProviders()).not.toContain('openai');
    expect(router.getDefaultProvider()).toBe('anthropic');
  });

  it('addCustomModel and removeCustomModel update catalog', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.addCustomModel('openai', {
      id: 'custom-model',
      name: 'Custom',
      provider: 'openai',
      contextWindow: 32000,
      maxOutputTokens: 4096,
      cost: { input: 1, output: 2 },
    });
    expect(router.getModelCatalog().some(m => m.id === 'custom-model')).toBe(true);
    router.removeCustomModel('openai', 'custom-model');
    expect(router.getModelCatalog().some(m => m.id === 'custom-model')).toBe(false);
  });

  it('updateProviderModelConfig overrides context window', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.updateProviderModelConfig('anthropic', { contextWindow: 200000, maxOutputTokens: 8192 });
    expect(router.getModelContextWindow('anthropic')).toBe(200000);
    expect(router.getModelMaxOutput('anthropic')).toBe(8192);
  });

  it('registerProviderFromConfig registers anthropic provider', () => {
    const router = new LLMRouter('anthropic');
    router.registerProviderFromConfig('anthropic', {
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'test-key',
    });
    expect(router.listProviders()).toContain('anthropic');
    expect(router.getProvider('anthropic')).toBeDefined();
  });

  it('modelSupportsVision and isCompactionSupported', () => {
    const router = new LLMRouter('anthropic');
    // Capability metadata is resolved from the model catalog / provider listing
    // now that conversational models are no longer hard-coded, so seed the entry
    // the way discovery does.
    router.addCustomModel('anthropic', {
      id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', provider: 'anthropic',
      contextWindow: 200000, maxOutputTokens: 64000, cost: { input: 3, output: 15 },
      inputTypes: ['text', 'image'],
    });
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    expect(router.modelSupportsVision('anthropic')).toBe(true);
    expect(router.isCompactionSupported('anthropic')).toBe(true);
    router.setProviderModel('anthropic', 'claude-3-5-haiku-20241022');
    expect(router.isCompactionSupported('anthropic')).toBe(false);
  });

  it('getModelCost returns catalog pricing', () => {
    const router = new LLMRouter('anthropic');
    router.addCustomModel('anthropic', {
      id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', provider: 'anthropic',
      contextWindow: 200000, maxOutputTokens: 64000, cost: { input: 3, output: 15 },
    });
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    const cost = router.getModelCost('anthropic');
    expect(cost?.input).toBeGreaterThan(0);
  });
});

describe('LLMRouter.chatDirect', () => {
  it('calls a single provider without fallback', async () => {
    const router = new LLMRouter('openai');
    const openai = mockProvider('openai', 'gpt-4o');
    (openai as any).baseUrl = 'https://api.openai.com';
    router.registerProvider('openai', openai);
    const response = await router.chatDirect({ messages: [{ role: 'user', content: 'ping' }] }, 'openai');
    expect(response.content).toBe('from openai');
    expect(response._providerBaseUrl).toBe('https://api.openai.com');
  });

  it('throws for disabled provider', async () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.setProviderEnabled('openai', false);
    await expect(router.chatDirect({ messages: [{ role: 'user', content: 'ping' }] }, 'openai'))
      .rejects.toThrow('disabled');
  });

  it('switches provider model for the call and restores afterward', async () => {
    const router = new LLMRouter('openai');
    const openai = mockProvider('openai', 'gpt-4o');
    (openai as any).baseUrl = 'https://api.openai.com';
    router.registerProvider('openai', openai);

    const response = await router.chatDirect(
      { messages: [{ role: 'user', content: 'ping' }] },
      'openai',
      'gpt-4.5',
    );

    expect(response._model).toBe('gpt-4.5');
    // configure was called to switch to the requested model…
    expect(openai.configure).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-4.5' }));
    // …and restored to the original model afterward.
    expect(openai.configure).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt-4o' }));
    expect(openai.model).toBe('gpt-4o');
  });
});

describe('LLMRouter.chatStream', () => {
  it('streams via provider.chatStream when available', async () => {
    const router = new LLMRouter('openai');
    const events: string[] = [];
    const openai = mockProvider('openai', 'gpt-4o');
    openai.chatStream = vi.fn(async (_req, onEvent) => {
      onEvent({ type: 'text_delta', text: 'hello' });
      onEvent({ type: 'message_end', usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'end_turn' });
      return successResponse('hello');
    });
    router.registerProvider('openai', openai);
    const response = await router.chatStream(
      { messages: [{ role: 'user', content: 'Hi' }] },
      (e) => { if (e.type === 'text_delta') events.push(e.text); },
      'openai',
    );
    expect(response.content).toBe('hello');
    expect(events).toEqual(['hello']);
  });

  it('falls back to chat when chatStream is unavailable', async () => {
    const router = new LLMRouter('openai');
    const events: string[] = [];
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    const response = await router.chatStream(
      { messages: [{ role: 'user', content: 'Hi' }] },
      (e) => { if (e.type === 'text_delta') events.push(e.text); },
      'openai',
    );
    expect(response.content).toBe('from openai');
    expect(events).toEqual(['from openai']);
  });
});

describe('LLMRouter alternate model fallback', () => {
  it('tries alternate model on same provider after primary is degraded', async () => {
    const router = new LLMRouter('openai');
    let callCount = 0;
    const openai = mockProvider('openai', 'gpt-4o', async () => {
      callCount++;
      if (callCount <= 2) throw new Error('OpenAI API error 429: rate limit');
      return successResponse('alt model ok');
    });
    router.registerProvider('openai', openai);
    router.addCustomModel('openai', {
      id: 'gpt-4o-mini',
      name: 'Mini',
      provider: 'openai',
      contextWindow: 128000,
      maxOutputTokens: 4096,
      cost: { input: 0.1, output: 0.2 },
    });
    router.setAutoFallback(true);

    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] })).rejects.toThrow('429');

    const response = await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(response.content).toBe('alt model ok');
    expect(callCount).toBeGreaterThan(2);
  });
});

describe('LLMRouter logging', () => {
  it('invokes log callback after successful chat', async () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    const logCb = vi.fn();
    router.setLogCallback(logCb);
    await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });
    expect(logCb).toHaveBeenCalledOnce();
    expect(logCb.mock.calls[0][0].provider).toBe('openai');
  });
});

describe('LLMRouter auto-select', () => {
  it('selects provider by complexity tier', async () => {
    const router = new LLMRouter('deepseek');
    const deepseek = mockProvider('deepseek', 'deepseek-v4-flash');
    const anthropic = mockProvider('anthropic', 'claude-sonnet-4-20250514');
    router.registerProvider('deepseek', deepseek);
    router.registerProvider('anthropic', anthropic);
    router.enableAutoSelect([
      { name: 'anthropic', complexity: ['complex'] },
      { name: 'deepseek', complexity: ['simple', 'moderate'] },
    ]);

    const complexReq = {
      messages: Array.from({ length: 20 }, () => ({ role: 'user' as const, content: 'x'.repeat(200) })),
    };
    await router.chat(complexReq);
    expect(anthropic.chat).toHaveBeenCalled();
    expect(deepseek.chat).not.toHaveBeenCalled();
  });

  it('falls through when explicit provider is disabled', async () => {
    const router = new LLMRouter('openai');
    const openai = mockProvider('openai', 'gpt-4o');
    const anthropic = mockProvider('anthropic', 'claude-sonnet-4-20250514');
    router.registerProvider('openai', openai);
    router.registerProvider('anthropic', anthropic);
    router.setProviderEnabled('openai', false);
    router.setFallbackOrder(['openai', 'anthropic']);

    await router.chat({ messages: [{ role: 'user', content: 'Hi' }] }, 'openai');
    expect(anthropic.chat).toHaveBeenCalled();
    expect(openai.chat).not.toHaveBeenCalled();
  });
});

describe('LLMRouter registerProviderFromConfig variants', () => {
  it('registers google and ollama providers', () => {
    const router = new LLMRouter('google');
    router.registerProviderFromConfig('google', {
      provider: 'google',
      model: 'gemini-2.0-flash',
      apiKey: 'g-key',
    });
    router.registerProviderFromConfig('ollama', {
      provider: 'ollama',
      model: 'llama3.1',
      baseUrl: 'http://localhost:11434',
    });
    expect(router.listProviders()).toEqual(expect.arrayContaining(['google', 'ollama']));
  });
});

describe('LLMRouter model metadata', () => {
  it('returns text-only input types for unknown provider', () => {
    const router = new LLMRouter('missing');
    expect(router.getModelInputTypes('missing')).toEqual(['text']);
  });

  it('unknown model on a registered provider is conservatively text-only (no false vision)', () => {
    const router = new LLMRouter('markus');
    router.registerProvider('markus', mockProvider('markus', 'deepseek/deepseek-v4-flash-0731'));
    // No catalog entry for this exact id → must NOT assume vision (upstream 404 bug).
    expect(router.modelSupportsVision('markus')).toBe(false);
    expect(router.getModelInputTypes('markus')).toEqual(['text']);
  });

  it('known vision model still reports vision support', () => {
    const router = new LLMRouter('anthropic');
    router.addCustomModel('anthropic', {
      id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', provider: 'anthropic',
      contextWindow: 200000, maxOutputTokens: 64000, cost: { input: 3, output: 15 },
      inputTypes: ['text', 'image'],
    });
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    expect(router.modelSupportsVision('anthropic')).toBe(true);
    expect(router.getModelInputTypes('anthropic')).toEqual(['text', 'image']);
  });

  it('chat strips image parts when the target model is text-only (never 404 upstream)', async () => {
    const router = new LLMRouter('markus');
    const chatMock = vi.fn(async (req: LLMRequest) => {
      // Assert the provider never receives image_url parts.
      const hasImage = req.messages.some(m =>
        Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'),
      );
      expect(hasImage).toBe(false);
      // And the strip note is present so the agent knows images were dropped.
      const text = req.messages.map(m => Array.isArray(m.content)
        ? m.content.filter(p => p.type === 'text').map(p => (p as any).text).join(' ')
        : String(m.content)).join(' ');
      expect(text).toContain('does NOT support image input');
      return successResponse('ok');
    });
    router.registerProvider('markus', mockProvider('markus', 'deepseek/deepseek-v4-flash-0731', chatMock));
    const resp = await router.chat({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      }],
    });
    expect(resp.content).toBe('ok');
  });

  it('strips when provider DEFAULT is vision but request.model is text-only (the real 404 bug)', async () => {
    const router = new LLMRouter('markus');
    const chatMock = vi.fn(async (req: LLMRequest) => {
      const hasImage = req.messages.some(m =>
        Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'),
      );
      expect(hasImage).toBe(false);
      return successResponse('ok');
    });
    // Provider default model IS vision-capable…
    router.registerProvider('markus', mockProvider('markus', 'google/gemini-3-1-pro', chatMock));
    // …but the actual request targets a text-only model via request.model.
    const resp = await router.chat({
      model: 'deepseek/deepseek-v4-flash-0731',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is in this image?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      }],
    });
    expect(resp.content).toBe('ok');
  });

  it('does NOT strip when request.model is vision-capable even if provider default differs', async () => {
    const router = new LLMRouter('markus');
    const chatMock = vi.fn(async (req: LLMRequest) => {
      const hasImage = req.messages.some(m =>
        Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'),
      );
      // Vision model must receive the image parts — stripping here would break vision.
      expect(hasImage).toBe(true);
      return successResponse('ok');
    });
    // Provider default is a text-only model…
    router.registerProvider('markus', mockProvider('markus', 'deepseek/deepseek-v4-flash-0731', chatMock));
    // …but the request explicitly targets a vision-capable model registered in the hub catalog.
    router.addCustomModel('markus', {
      id: 'google/gemini-3-1-pro',
      name: 'Gemini 3.1 Pro',
      provider: 'markus',
      inputTypes: ['text', 'image'],
    } as any);
    const resp = await router.chat({
      model: 'google/gemini-3-1-pro',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is in this image?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      }],
    });
    expect(resp.content).toBe('ok');
  });

  it('setRoutingDefaultModel is used by selectForCapability fallback', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.setRoutingDefaultModel({ provider: 'anthropic', model: 'claude-sonnet-4-20250514' });
    const selected = router.selectForCapability('text', { messages: [{ role: 'user', content: 'Hi' }] });
    expect(selected.provider).toBe('anthropic');
    expect(selected.model).toBe('claude-sonnet-4-20250514');
  });

  it('throws only when the provider itself is not registered', () => {
    const router = new LLMRouter('missing');
    expect(() => router.getActiveModelContextWindow()).toThrow(/not registered/);
    expect(() => router.getActiveModelMaxOutput()).toThrow(/not registered/);
    expect(router.getActiveModelName()).toBe('');
  });

  it('falls back to usable defaults (no throw) for models unknown to the catalog', () => {
    const router = new LLMRouter('my-local');
    router.registerProviderFromConfig('my-local', {
      provider: 'my-local' as any,
      model: 'private/unknown-model:42',
      baseUrl: 'http://127.0.0.1:9999',
    });
    // Unknown/private models must resolve to positive fallback values...
    expect(router.getModelContextWindow('my-local')).toBeGreaterThan(0);
    expect(router.getModelMaxOutput('my-local')).toBeGreaterThan(0);
    // ...including through the active-default paths, without throwing.
    expect(router.getActiveModelContextWindow()).toBe(router.getModelContextWindow('my-local'));
    expect(() => router.getActiveModelMaxOutput()).not.toThrow();
    // Fallback window stays comfortably larger than fallback output so the
    // derived message budget never goes negative.
    expect(router.getModelContextWindow('my-local')).toBeGreaterThan(router.getModelMaxOutput('my-local'));
    // Cost stays unknown rather than fabricating a price.
    expect(router.getModelCost('my-local')).toBeUndefined();
  });
});

describe('LLMRouter resolveModalityProvider fallbacks', () => {
  it('uses assignment fallback when primary is unavailable', () => {
    const router = new LLMRouter('openai');
    const openai = mockProvider('openai', 'dall-e-3', undefined, { imageGeneration: true }) as MultiModalProviderInterface;
    const minimax = mockProvider('minimax', 'image-01', undefined, { imageGeneration: true }) as MultiModalProviderInterface;
    router.registerProvider('openai', openai);
    router.registerProvider('minimax', minimax);
    router.setProviderEnabled('openai', false);
    router.setCapabilityRouting({
      assignments: {
        image_generation: {
          provider: 'openai',
          model: 'dall-e-3',
          fallback: { provider: 'minimax', model: 'image-01' },
        },
      },
    });

    const resolved = router.resolveModalityProvider('image_generation');
    expect(resolved?.provider).toBe(minimax);
    expect(resolved?.model).toBe('image-01');
  });

  it('falls back to routingDefaultModel when no assignment exists', () => {
    const router = new LLMRouter('minimax');
    const minimax = mockProvider('minimax', 'image-01', undefined, { imageGeneration: true }) as MultiModalProviderInterface;
    router.registerProvider('minimax', minimax);
    router.setRoutingDefaultModel({ provider: 'minimax', model: 'image-01' });

    const resolved = router.resolveModalityProvider('image_generation');
    expect(resolved?.provider).toBe(minimax);
    expect(resolved?.model).toBe('image-01');
  });

  it('does NOT carry a text routing-default model id into a non-text fallback', () => {
    // Regression for P1-3: when the global routing default is a chat model
    // (gpt-4o), a media capability that has no assignment must resolve to the
    // provider WITHOUT that text id — POSTing "gpt-4o" to an images endpoint
    // yields a confusing upstream 404 ("model not found for this capability").
    const router = new LLMRouter('openai');
    const openai = mockProvider('openai', 'gpt-4o') as MultiModalProviderInterface;
    router.registerProvider('openai', openai);
    router.setRoutingDefaultModel({ provider: 'openai', model: 'gpt-4o' });

    const resolved = router.resolveModalityProvider('image_generation');
    expect(resolved?.provider).toBe(openai);
    expect(resolved?.model).toBeUndefined();
  });

  it('returns undefined when no providers are available', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.setProviderEnabled('openai', false);
    expect(router.resolveModalityProvider('image_generation')).toBeUndefined();
  });
});

describe('LLMRouter selectForCapability fallthrough', () => {
  it('falls through to selectProvider when assignment and default are unavailable', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.setCapabilityRouting({
      assignments: { text: { provider: 'missing', model: 'x' } },
    });
    router.setProviderEnabled('anthropic', false);

    const selected = router.selectForCapability('text', { messages: [{ role: 'user', content: 'Hi' }] });
    expect(selected.provider).toBe('openai');
  });
});

describe('LLMRouter text chat honors routingDefaultModel', () => {
  it('routes via request.model for Markus (no shared configure) when routingDefaultModel is set', async () => {
    const markus = mockProvider('markus', 'deepseek/deepseek-v4-flash');
    const router = new LLMRouter('deepseek');
    router.registerProvider('deepseek', mockProvider('deepseek', 'deepseek-v4-flash'));
    router.registerProvider('markus', markus);
    router.setRoutingDefaultModel({ provider: 'markus', model: 'z-ai/glm-5.1' });

    await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });

    // Markus Provider resolves model per request — avoid mutating provider.model.
    expect(markus.configure).not.toHaveBeenCalled();
    expect(markus.chat).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'z-ai/glm-5.1' }),
    );
  });
});

describe('LLMRouter.healMarkusRoutingAgainstCatalog', () => {
  it('rewrites sticky RDM when CN catalog drops Claude Opus', () => {
    const markus = mockProvider('markus', 'anthropic/claude-opus-5');
    const router = new LLMRouter('markus');
    router.registerProvider('markus', markus);
    router.setRoutingDefaultModel({ provider: 'markus', model: 'anthropic/claude-opus-5' });

    const cnIds = new Set([
      'qwen/qwen3.7-flash',
      'moonshotai/kimi-k3',
      'z-ai/glm-5.2',
    ]);
    const healed = router.healMarkusRoutingAgainstCatalog(cnIds, 'qwen/qwen3.7-flash');
    expect(healed).toBe(true);
    expect(router.routingDefaultModel).toEqual({
      provider: 'markus',
      model: 'qwen/qwen3.7-flash',
    });
    expect(markus.configure).toHaveBeenCalledWith({
      provider: 'markus',
      model: 'qwen/qwen3.7-flash',
    });
  });

  it('leaves RDM alone when still in catalog', () => {
    const markus = mockProvider('markus', 'qwen/qwen3.7-flash');
    const router = new LLMRouter('markus');
    router.registerProvider('markus', markus);
    router.setRoutingDefaultModel({ provider: 'markus', model: 'qwen/qwen3.7-flash' });

    const healed = router.healMarkusRoutingAgainstCatalog(
      new Set(['qwen/qwen3.7-flash', 'z-ai/glm-5.2']),
      'z-ai/glm-5.2',
    );
    expect(healed).toBe(false);
    expect(router.routingDefaultModel?.model).toBe('qwen/qwen3.7-flash');
  });
});

describe('LLMRouter resolveMaxTokens', () => {
  it('does not inject catalog max_output onto the wire (OpenRouter reserves against max_tokens)', async () => {
    const markus = mockProvider('markus', 'deepseek/deepseek-v4-flash');
    const router = new LLMRouter('markus');
    router.registerProvider('markus', markus);
    router.updateProviderModelConfig('markus', { maxOutputTokens: 393_216 });

    await router.chat({ messages: [{ role: 'user', content: 'Hi' }] });

    const sent = (markus.chat as ReturnType<typeof vi.fn>).mock.calls[0]![0] as LLMRequest;
    expect(sent.maxTokens).toBeUndefined();
    // Catalog ceiling remains available for context budgeting.
    expect(router.getModelMaxOutput('markus')).toBe(393_216);
  });

  it('still honors an explicit request.maxTokens from the caller', async () => {
    const markus = mockProvider('markus', 'deepseek/deepseek-v4-flash');
    const router = new LLMRouter('markus');
    router.registerProvider('markus', markus);
    router.updateProviderModelConfig('markus', { maxOutputTokens: 393_216 });

    await router.chat({
      messages: [{ role: 'user', content: 'Hi' }],
      maxTokens: 4096,
    });

    expect(markus.chat).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 4096 }),
    );
  });
});

describe('LLMRouter.createDefault extended', () => {
  it('registers deepseek via openai-compatible factory', () => {
    const router = LLMRouter.createDefault({
      deepseek: { provider: 'deepseek' as any, model: 'deepseek-chat', apiKey: 'ds' },
    });
    expect(router.listProviders()).toContain('deepseek');
  });
});

describe('LLMRouter.setProviderModel errors', () => {
  it('throws when provider is not registered', () => {
    const router = new LLMRouter('openai');
    expect(() => router.setProviderModel('missing', 'gpt-4o')).toThrow('Provider not found');
  });
});

describe('LLMRouter settings and metadata', () => {
  it('getSettings includes configured and unconfigured providers', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    const settings = router.getSettings();
    expect(settings.defaultProvider).toBe('openai');
    expect(settings.providers.openai.configured).toBe(true);
    expect(settings.providers.anthropic.configured).toBe(false);
  });

  it('getEnhancedSettings returns enriched provider info', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    const settings = router.getEnhancedSettings();
    expect(settings.providers.anthropic.configured).toBe(true);
    expect(settings.providers.anthropic.models.length).toBeGreaterThan(0);
    expect(settings.autoFallback).toBeDefined();
  });

  it('updateProviderModelConfig overrides context window and cost', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.updateProviderModelConfig('openai', {
      contextWindow: 128000,
      maxOutputTokens: 8192,
      cost: { inputPer1M: 2, outputPer1M: 8 },
    });
    expect(router.getModelContextWindow('openai')).toBe(128000);
    expect(router.getModelMaxOutput('openai')).toBe(8192);
    expect(router.getModelCost('openai')).toEqual({ inputPer1M: 2, outputPer1M: 8 });
  });

  it('isCompactionSupported detects Claude 4 models', () => {
    const router = new LLMRouter('anthropic');
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    expect(router.isCompactionSupported('anthropic')).toBe(true);
    expect(router.isCompactionSupported('openai')).toBe(false);
  });

  it('modelSupportsVision uses catalog input types', () => {
    const router = new LLMRouter('openai');
    router.addCustomModel('openai', {
      id: 'gpt-4o', name: 'GPT-4o', provider: 'openai',
      contextWindow: 128000, maxOutputTokens: 16384, cost: { input: 2.5, output: 10 },
      inputTypes: ['text', 'image'],
    });
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    expect(router.modelSupportsVision('openai')).toBe(true);
  });

  it('unregisterProvider removes provider from registry', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.unregisterProvider('openai');
    expect(router.listProviders()).not.toContain('openai');
  });

  it('addCustomModel and removeCustomModel manage catalog', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.addCustomModel('openai', {
      id: 'custom-model',
      name: 'Custom',
      provider: 'openai',
      contextWindow: 32000,
      maxOutputTokens: 4096,
      cost: { inputPer1M: 1, outputPer1M: 2 },
    });
    expect(router.getModelCatalog().some(m => m.id === 'custom-model')).toBe(true);
    router.removeCustomModel('openai', 'custom-model');
    expect(router.getModelCatalog().some(m => m.id === 'custom-model')).toBe(false);
  });

  it('setProviderEnabled switches default when disabling current default', () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.registerProvider('anthropic', mockProvider('anthropic', 'claude-sonnet-4-20250514'));
    router.setProviderEnabled('openai', false);
    expect(router.getDefaultProvider()).toBe('anthropic');
  });
});

describe('LLMRouter.chatStream', () => {
  it('streams events and returns final response', async () => {
    const router = new LLMRouter('openai');
    const streamProvider = mockProvider('openai', 'gpt-4o');
    streamProvider.chatStream = vi.fn(async (_req, onEvent) => {
      onEvent({ type: 'content_delta', delta: 'Hello' });
      onEvent({ type: 'message_end', usage: { inputTokens: 5, outputTokens: 2 }, finishReason: 'end_turn' });
      return successResponse('Hello');
    });
    router.registerProvider('openai', streamProvider);

    const events: string[] = [];
    const response = await router.chatStream(
      { messages: [{ role: 'user', content: 'Hi' }] },
      (ev) => events.push(ev.type),
    );

    expect(response.content).toBe('Hello');
    expect(events).toContain('content_delta');
    expect(streamProvider.chatStream).toHaveBeenCalled();
  });

  it('log callback errors do not break chat', async () => {
    const router = new LLMRouter('openai');
    router.registerProvider('openai', mockProvider('openai', 'gpt-4o'));
    router.setLogCallback(() => { throw new Error('log failed'); });
    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] })).resolves.toBeDefined();
  });
});

describe('LLMRouter CU_EXCEEDED does not fall back to BYOK', () => {
  it('rethrows CU_EXCEEDED without trying openai/other providers', async () => {
    const router = new LLMRouter('markus');
    const markus = mockProvider('markus', 'deepseek/deepseek-v4-flash', async () => {
      throw new Error('CU_EXCEEDED: Credits exhausted. Please top up or upgrade your plan.');
    });
    const openai = mockProvider('openai', 'gpt-4o', async () => successResponse('from openai'));
    router.registerProvider('markus', markus);
    router.registerProvider('openai', openai);
    router.setFallbackOrder(['markus', 'openai']);
    router.setAutoFallback(true);

    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toThrow(/CU_EXCEEDED:/);
    expect(openai.chat).not.toHaveBeenCalled();
  });

  it('rethrows MARKUS_RATE_LIMITED without BYOK fallback', async () => {
    const router = new LLMRouter('markus');
    const markus = mockProvider('markus', 'deepseek/deepseek-v4-flash', async () => {
      throw new Error('MARKUS_RATE_LIMITED: temporary');
    });
    const openai = mockProvider('openai', 'gpt-4o');
    router.registerProvider('markus', markus);
    router.registerProvider('openai', openai);
    router.setFallbackOrder(['markus', 'openai']);
    router.setAutoFallback(true);

    await expect(router.chat({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toThrow(/MARKUS_RATE_LIMITED:/);
    expect(openai.chat).not.toHaveBeenCalled();
  });
});

describe('LLMRouter OAuth integration', () => {
  it('initOAuth creates profile store and oauth manager once', () => {
    const router = new LLMRouter('openai');
    const first = router.initOAuth('/tmp/markus-oauth-test');
    const second = router.initOAuth('/tmp/markus-oauth-test-other');
    expect(first.profileStore).toBe(second.profileStore);
    expect(first.oauthManager).toBe(second.oauthManager);
    expect(router.profileStore).toBe(first.profileStore);
    expect(router.oauthManager).toBe(first.oauthManager);
  });

  it('registerOAuthProvider registers openai-codex backed provider', () => {
    const router = new LLMRouter('openai-codex');
    const { oauthManager } = router.initOAuth('/tmp/markus-oauth-codex');
    vi.spyOn(oauthManager, 'getValidToken').mockResolvedValue('codex-token');

    router.registerOAuthProvider('openai-codex', {
      id: 'codex-profile',
      provider: 'openai-codex',
      authType: 'oauth',
      label: 'Codex OAuth',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      oauth: {
        accessToken: 'token',
        expiresAt: Date.now() + 3600_000,
        accountId: 'acct-1',
      },
    }, { model: 'gpt-5.5' });

    expect(router.listProviders()).toContain('openai-codex');
    expect(router.getProvider('openai-codex')?.model).toBe('gpt-5.5');
  });

  it('registerOAuthProvider throws when OAuth not initialized', () => {
    const router = new LLMRouter('openai');
    expect(() => router.registerOAuthProvider('openai-codex', {
      id: 'p1',
      provider: 'openai-codex',
      authType: 'oauth',
      label: 'x',
      createdAt: 0,
      updatedAt: 0,
      oauth: { accessToken: 't', expiresAt: Date.now() + 1000 },
    })).toThrow('OAuth not initialized');
  });
});

describe('LLMRouter local/live model sync', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function mockFetchOnce(json: unknown, ok = true, status = 200) {
    globalThis.fetch = vi.fn(async () => ({
      ok,
      status,
      json: async () => json,
    } as Response)) as unknown as typeof fetch;
  }

  it('refreshOllamaLocalModels populates getProviderModels and enhanced settings', async () => {
    const router = LLMRouter.createDefault({
      ollama: { provider: 'ollama', model: 'llama3.1', baseUrl: 'http://localhost:11434' },
    });
    mockFetchOnce({
      models: [
        { name: 'qwen3.8:27b-mlx', details: { parameter_size: '27B', quantization_level: 'nvfp4' } },
        { name: 'qwen3.6:latest', details: { parameter_size: '8B' } },
      ],
    });

    const count = await router.refreshOllamaLocalModels();
    expect(count).toBe(2);

    const providerModels = router.getProviderModels('ollama');
    expect(providerModels.map(m => m.id)).toEqual(['qwen3.8:27b-mlx', 'qwen3.6:latest']);
    expect(providerModels[0]?.description).toContain('27B');

    const enhanced = router.getEnhancedSettings().providers['ollama'];
    expect(enhanced.models.map(m => m.id)).toEqual(['qwen3.8:27b-mlx', 'qwen3.6:latest']);
    // Local list REPLACES static catalog — no builtin cloud-only ids.
    expect(enhanced.models.some(m => m.id === 'llama3.1')).toBe(false);
  });

  it('records a failed reachability probe without emptying the last-good model list', async () => {
    const router = LLMRouter.createDefault({
      ollama: { provider: 'ollama', model: 'qwen3.8:27b-mlx', baseUrl: 'http://localhost:11434' },
    });
    mockFetchOnce({
      models: [{ name: 'qwen3.8:27b-mlx', details: { parameter_size: '27B' } }],
    });
    await router.refreshOllamaLocalModels();
    expect(router.getEnhancedSettings().providers['ollama'].probe?.ok).toBe(true);

    // The daemon is stopped: every probe now fails.
    globalThis.fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    }) as unknown as typeof fetch;

    await router.refreshOllamaLocalModels();

    const ollama = router.getEnhancedSettings().providers['ollama'];
    // `configured` means "there is a config row", reachability is a SEPARATE fact.
    expect(ollama.configured).toBe(true);
    expect(ollama.probe?.ok).toBe(false);
    expect(typeof ollama.probe?.at).toBe('number');
    expect(ollama.probe?.error).toContain('ECONNREFUSED');
    // Last-known-good models survive: an offline daemon must not empty the picker.
    expect(ollama.models?.map(m => m.id)).toEqual(['qwen3.8:27b-mlx']);
  });

  it('maps ollama /api/show capabilities into vision/reasoning on local models', async () => {
    const router = LLMRouter.createDefault({
      ollama: { provider: 'ollama', model: 'qwen3.8:27b-mlx', baseUrl: 'http://localhost:11434' },
    });
    // Distinguish /api/tags (list) from /api/show (per-model capabilities probe).
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = String(typeof input === 'string' ? input : (input as Request)?.url ?? '');
      if (url.includes('/api/tags')) {
        return {
          ok: true, status: 200,
          json: async () => ({ models: [{ name: 'qwen3.8:27b-mlx', details: { parameter_size: '27B' } }] }),
        } as unknown as Response;
      }
      if (url.includes('/api/show')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            capabilities: ['completion', 'vision', 'tools', 'thinking'], // reported by ollama for this model
            model_info: { 'qwen3_5.context_length': 262144 },
          }),
        } as unknown as Response;
      }
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;

    const count = await router.refreshOllamaLocalModels();
    expect(count).toBe(1);

    const [m] = router.getProviderModels('ollama');
    expect(m?.id).toBe('qwen3.8:27b-mlx');
    // The core fix: a vision-capable local model gains 'image' input + vision capability,
    // so the image_recognition picker (which reads inputTypes.includes('image')) can offer it.
    expect(m?.inputTypes).toContain('image');
    expect(m?.capabilities).toContain('vision');
    expect(m?.reasoning).toBe(true);
  });

  it('seeds the bootstrap model before any local sync (never an empty picker)', () => {
    const router = LLMRouter.createDefault({
      ollama: { provider: 'ollama', model: 'llama3.1', baseUrl: 'http://localhost:11434' },
    });
    // Regression guard: the builtin catalog has no ollama entries and the local
    // probe has not run yet. An empty list made the chat selector drop the
    // provider entirely (the "only markus" symptom), so the registry's bootstrap
    // model is seeded instead — labelled 'builtin' — and replaced by the real
    // local listing once the probe succeeds.
    const models = router.getProviderModels('ollama');
    expect(models).toHaveLength(1);
    expect(models[0]?.source).toBe('builtin');
  });

  it('keeps last-good local models when Ollama probe fails', async () => {
    const router = LLMRouter.createDefault({
      ollama: { provider: 'ollama', model: 'qwen3.8:27b-mlx', baseUrl: 'http://localhost:11434' },
    });
    mockFetchOnce({ models: [{ name: 'qwen3.8:27b-mlx' }] });
    expect(await router.refreshOllamaLocalModels()).toBe(1);
    expect(router.getProviderModels('ollama').map(m => m.id)).toEqual(['qwen3.8:27b-mlx']);

    // Probe now fails — previously synced catalog is preserved.
    mockFetchOnce({ models: [] }, false, 500);
    expect(await router.refreshOllamaLocalModels()).toBe(1);
    expect(router.getProviderModels('ollama').map(m => m.id)).toEqual(['qwen3.8:27b-mlx']);
  });

  it('refreshProviderLiveModels fills models for providers with no builtin catalog', async () => {
    const router = new LLMRouter('my-custom');
    router.registerProviderFromConfig('my-custom', {
      provider: 'my-custom' as any,
      model: 'my-model',
      apiKey: 'abc',
      baseUrl: 'http://127.0.0.1:8080',
    });
    mockFetchOnce({ data: [{ id: 'my-model' }, { id: 'my-model-2' }] });

    const count = await router.refreshProviderLiveModels('my-custom');
    expect(count).toBe(2);
    const models = router.getProviderModels('my-custom');
    expect(models.map(m => m.id)).toEqual(['my-model', 'my-model-2']);
  });

  it('getEnhancedSettings exposes newly registered provider models for chat picker', async () => {
    const router = new LLMRouter('my-custom');
    router.registerProviderFromConfig('my-custom', {
      provider: 'my-custom' as any,
      model: 'my-model',
      apiKey: 'abc',
      baseUrl: 'http://127.0.0.1:8080',
    });
    mockFetchOnce({ data: [{ id: 'my-model' }, { id: 'my-model-2' }] });
    await router.refreshProviderLiveModels('my-custom');

    const enhanced = router.getEnhancedSettings();
    const p = enhanced.providers['my-custom'];
    expect(p.configured).toBe(true);
    expect(p.enabled).toBe(true);
    expect(p.models.map(m => m.id)).toEqual(['my-model', 'my-model-2']);
  });
});

describe('custom reasoning-model defaults', () => {
  it('gives a custom reasoning model the standard effort ladder and sends its default on the wire', async () => {
    let seen: LLMRequest | undefined;
    const router = new LLMRouter('qwen4-local');
    const provider = mockProvider('qwen4-local', 'qwen4-35b-a3b-uncensored', async (req) => {
      seen = req;
      return successResponse();
    });
    router.registerProvider('qwen4-local', provider);
    const model = {
      id: 'qwen4-35b-a3b-uncensored',
      name: 'Qwen4 local',
      provider: 'qwen4-local',
      contextWindow: 262144,
      maxOutputTokens: 32768,
      cost: { input: 0, output: 0 },
      reasoning: true,
    };
    router.addCustomModel('qwen4-local', model);

    await router.chat({ messages: [{ role: 'user', content: 'hi' }] });

    expect(seen?.reasoningEffort).toBe('medium');
    const exposed = router.getEnhancedSettings().providers['qwen4-local'].models
      .find(m => m.id === 'qwen4-35b-a3b-uncensored');
    expect(exposed?.reasoningEffortLevels).toEqual(['low', 'medium', 'high']);
    expect(exposed?.defaultReasoningEffort).toBe('medium');
  });

  it('keeps an explicit custom-model reasoning effort instead of the default', async () => {
    let seen: LLMRequest | undefined;
    const router = new LLMRouter('qwen4-local');
    router.registerProvider('qwen4-local', mockProvider('qwen4-local', 'qwen4-35b-a3b-uncensored', async (req) => {
      seen = req;
      return successResponse();
    }));
    router.addCustomModel('qwen4-local', {
      id: 'qwen4-35b-a3b-uncensored', name: 'Qwen4 local', provider: 'qwen4-local',
      contextWindow: 262144, maxOutputTokens: 32768, cost: { input: 0, output: 0 }, reasoning: true,
    });

    await router.chat({ messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'high' });
    expect(seen?.reasoningEffort).toBe('high');
  });
});
