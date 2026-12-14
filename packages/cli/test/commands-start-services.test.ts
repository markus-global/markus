import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, type MarkusConfig } from '@markus/shared';
import { createServices } from '../src/commands/start.js';

describe('createServices', () => {
  let tmpHome: string;
  let configPath: string;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'markus-start-services-'));
    process.env.HOME = tmpHome;
    mkdirSync(join(tmpHome, '.markus'), { recursive: true });
    configPath = join(tmpHome, '.markus', 'markus.json');
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    rmSync(tmpHome, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeConfig(cfg: Partial<MarkusConfig> & Record<string, unknown>): void {
    writeFileSync(
      configPath,
      JSON.stringify({
        org: { id: 'default', name: 'Test Org' },
        llm: { defaultProvider: 'anthropic', providers: {} },
        server: { apiPort: 8056, webPort: 8057 },
        ...cfg,
      }),
    );
  }

  it('builds services with multiple LLM providers from config and env', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-anthropic1234567890';
    process.env.OPENAI_API_KEY = 'sk-openai12345678901';
    process.env.SILICONFLOW_API_KEY = 'sf-key1234567890123456';
    process.env.DEEPSEEK_API_KEY = 'ds-key1234567890123456';
    process.env.OPENROUTER_API_KEY = 'or-key1234567890123456';
    process.env.ZAI_API_KEY = 'zai-key1234567890123';
    process.env.MINIMAX_API_KEY = 'mm-key1234567890123456';
    process.env.MINIMAX_CN_API_KEY = 'mm-cn-key123456789012';

    writeConfig({
      llm: {
        defaultProvider: 'openrouter',
        autoFallback: false,
        capabilityRouting: { coding: 'deepseek' },
        routingDefaultModel: 'deepseek-v4-flash',
        customModels: {
          openrouter: [{ id: 'custom/router-model', name: 'Router Custom' }],
        },
        providers: {
          anthropic: { model: 'claude-sonnet-4-20250514', enabled: true },
          openai: { enabled: true },
          siliconflow: { enabled: true },
          'siliconflow-intl': { apiKey: 'sf-intl-key1234567890', enabled: true },
          minimax: { enabled: true },
          'minimax-cn': { enabled: true },
          openrouter: { enabled: true },
          zai: { enabled: true },
          deepseek: { enabled: true },
        },
      },
      agent: {
        maxToolIterations: 30,
      },
      browser: {
        bringToFront: false,
        autoCloseTabs: true,
        remoteDebuggingPort: 9333,
        autoClickAllowDialog: true,
        extensionBridgePort: 9334,
      },
      mcpServers: { echo: { command: 'echo', args: ['hello'] } },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    expect(services.llmRouter).toBeDefined();
    expect(services.agentManager).toBeDefined();
    expect(services.taskService).toBeDefined();
    expect(services.orgService).toBeDefined();
    expect(services.agentManager.maxToolIterations).toBe(30);

    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.SILICONFLOW_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.ZAI_API_KEY;
    delete process.env.MINIMAX_API_KEY;
    delete process.env.MINIMAX_CN_API_KEY;
  }, 60000);

  it('keeps the configured default provider — an env key never hijacks it', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-openai12345678901';

    writeConfig({
      llm: {
        defaultProvider: 'anthropic',
        providers: {
          openai: { enabled: true },
        },
      },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);
    expect(services.llmRouter).toBeDefined();
    // openai becomes *usable* (env key) but must NOT silently become the default.
    expect(services.llmRouter.defaultProviderName).toBe('anthropic');
    expect(services.llmRouter.listProviders()).toContain('openai');

    delete process.env.OPENAI_API_KEY;
  }, 60000);

  it('defaults to markus (not an env-detected provider) on a fresh install', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai12345678901';
    // No markus OpenRouter key → markus is not registered, but it is still the
    // configured default; the router falls back to openai at call time.
    writeConfig({ llm: { defaultProvider: 'markus', providers: {} } });

    const config = loadConfig(configPath);
    const services = await createServices(config);
    expect(services.llmRouter.defaultProviderName).toBe('markus');
    expect(services.llmRouter.listProviders()).toContain('openai');

    delete process.env.OPENAI_API_KEY;
  }, 60000);

  it('reloads google, ollama, dashscope, and custom providers from markus.json (#244)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.DASHSCOPE_API_KEY;

    writeConfig({
      llm: {
        defaultProvider: 'google',
        providers: {
          google: { apiKey: 'google-key1234567890', model: 'gemini-2.5-flash', enabled: true },
          ollama: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2', enabled: true },
          dashscope: {
            apiKey: 'dash-key1234567890123',
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            model: 'qwen-max',
            enabled: true,
          },
          'my-custom-proxy': {
            apiKey: 'custom-key123456789012',
            baseUrl: 'https://proxy.example.com/v1',
            model: 'proxy-model',
            enabled: true,
          },
        },
      },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);
    const registered = services.llmRouter.listProviders();

    expect(registered).toEqual(expect.arrayContaining([
      'google',
      'ollama',
      'dashscope',
      'my-custom-proxy',
    ]));
    expect(services.llmRouter.getSettings().providers.google.configured).toBe(true);
    expect(services.llmRouter.getSettings().providers.ollama.configured).toBe(true);
  }, 60000);

  it('does not wire ollama on a fresh install — a registry default baseUrl is not evidence of configuration', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_MODEL;

    writeConfig({ llm: { defaultProvider: 'anthropic', providers: {} } });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    // Nothing in markus.json, no OLLAMA_* env, and (in CI) no ollama on
    // localhost:11434. PROVIDERS[].baseUrl is a fallback address, not user
    // intent — it must never be read as "ollama is configured".
    expect(services.llmRouter.listProviders()).not.toContain('ollama');
    expect(services.llmRouter.getEnhancedSettings().providers.ollama.configured).toBe(false);
  }, 60000);

  it('wires ollama when OLLAMA_BASE_URL is set in the environment', async () => {
    process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

    writeConfig({ llm: { defaultProvider: 'anthropic', providers: {} } });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    expect(services.llmRouter.listProviders()).toContain('ollama');
    expect(services.llmRouter.getEnhancedSettings().providers.ollama.configured).toBe(true);

    delete process.env.OLLAMA_BASE_URL;
  }, 60000);

  it('loads agent.concurrent from markus.json into AgentManager on boot (问题3：重启不丢)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    writeConfig({
      llm: { defaultProvider: 'anthropic', providers: {} },
      agent: {
        maxToolIterations: 30,
        concurrent: { enabled: true, maxWorkers: 7, conflictPolicy: 'report' },
      },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    // 启动加载：持久化值必须原样进入 AgentManager 单一事实源。
    expect(services.agentManager.concurrentConfig).toEqual({
      enabled: true,
      maxWorkers: 7,
      conflictPolicy: 'report',
    });
  }, 60000);

  it('boots with concurrency disabled when persistence says enabled:false', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    writeConfig({
      llm: { defaultProvider: 'anthropic', providers: {} },
      agent: { concurrent: { enabled: false, conflictPolicy: 'auto' } },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    expect(services.agentManager.concurrentConfig?.enabled).toBe(false);
  }, 60000);

  it('loads agent.maxPendingTasksPerAgent from markus.json into AgentManager on boot (问题2：重启不丢)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    writeConfig({
      llm: { defaultProvider: 'anthropic', providers: {} },
      agent: { maxToolIterations: 30, maxPendingTasksPerAgent: 7 },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    // 启动加载：持久化值必须原样进入 AgentManager 单一事实源。
    expect(services.agentManager.maxPendingTasksPerAgent).toBe(7);
  }, 60000);

  it('leaves the task cap unset when markus.json has no maxPendingTasksPerAgent', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    writeConfig({
      llm: { defaultProvider: 'anthropic', providers: {} },
      agent: { maxToolIterations: 30 },
    });

    const config = loadConfig(configPath);
    const services = await createServices(config);

    // 未配置 → undefined，由 TaskService.checkTaskLimits 回退治理策略默认值（20）。
    expect(services.agentManager.maxPendingTasksPerAgent).toBeUndefined();
  }, 60000);
});
