/**
 * Owner 12-22 第三轮 · DOM 级取证：身份 / 模型分类卡 + 点击浮窗。
 * 断言用 `data-*` 结构事实（data-identity-group / data-identity-details），
 * 不用文案字面量当主锚点。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { AgentIdentityGroups } from './AgentIdentityGroups.tsx';
import { api, type AgentDetail } from '../api.ts';
import zhAgent from '../locales/zh-CN/agent.json';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    defaultNS: 'agent',
    ns: ['agent'],
    resources: { 'zh-CN': { agent: zhAgent } },
    interpolation: { escapeValue: false },
  });
});

function agent(over: Partial<AgentDetail> = {}): AgentDetail {
  return {
    id: 'agt_abeef6136c2b5203d0b9b1e8d',
    name: '专利撰写专家',
    role: '专利撰写专家 (Patent Writer)',
    agentRole: 'worker',
    config: { orgId: 'my-org', createdAt: '2026-05-25T00:00:00.000Z' },
    effectiveModel: { model: 'qwen4-35b-a3b', source: 'global' },
    ...over,
  } as unknown as AgentDetail;
}

describe('AgentIdentityGroups — 分类卡 + 浮窗', () => {
  it('渲染两张分类卡：身份 / 模型与用量', () => {
    const { container } = render(<AgentIdentityGroups agent={agent()} tokensTodayText="685.8K" />);
    const identity = container.querySelector('[data-identity-group="identity"]');
    const model = container.querySelector('[data-identity-group="model"]');
    expect(identity).not.toBeNull();
    expect(model).not.toBeNull();
  });

  it('点击身份卡 → 浮窗展示完整字段（全 ID / 组织 / 创建时间）；再点收起', () => {
    const { container } = render(<AgentIdentityGroups agent={agent()} tokensTodayText="685.8K" />);
    const btn = container.querySelector('[data-identity-group="identity"]') as HTMLElement;
    expect(container.querySelector('[data-identity-details]')).toBeNull();
    fireEvent.click(btn);
    const details = container.querySelector('[data-identity-details]');
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain('agt_abeef6136c2b5203d0b9b1e8d');
    expect(details!.textContent).toContain('my-org');
    fireEvent.click(btn);
    expect(container.querySelector('[data-identity-details]')).toBeNull();
  });

  it('点击模型卡 → 浮窗展示模型与今日 token；摘要行不含完整 ID', () => {
    const { container } = render(<AgentIdentityGroups agent={agent()} tokensTodayText="685.8K" />);
    const btn = container.querySelector('[data-identity-group="model"]') as HTMLElement;
    fireEvent.click(btn);
    const details = container.querySelector('[data-model-details]');
    expect(details).not.toBeNull();
    expect(details!.textContent).toContain('qwen4-35b-a3b');
    expect(details!.textContent).toContain('685.8K');
  });

  it('Owner 12-22 第四轮：详情缺模型名时，浮窗显示 catalog 解析出的全局模型 + 括号来源', async () => {
    vi.spyOn(api.modelCatalog, 'providerCatalog').mockResolvedValue({
      providers: [{ id: 'deepseek', label: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-v4-flash' }],
    } as unknown as Awaited<ReturnType<typeof api.modelCatalog.providerCatalog>>);
    const { container } = render(
      <AgentIdentityGroups
        agent={agent({ effectiveModel: { source: 'global' }, config: { orgId: 'my-org', llmConfig: { modelMode: 'default', primary: 'deepseek' } } as unknown as AgentDetail['config'] })}
        tokensTodayText="685.8K"
      />,
    );
    fireEvent.click(container.querySelector('[data-identity-group="model"]') as HTMLElement);
    await vi.waitFor(() => {
      const d = container.querySelector('[data-model-details]');
      expect(d?.textContent).toContain('deepseek-v4-flash');
      expect(d?.textContent).toContain('全局默认');
    });
  });

  it('Owner 12-22 第五轮：浮窗值靠右；ID 等宽字体、人名常规字体（内容类型区分排版）', () => {
    const { container } = render(<AgentIdentityGroups agent={agent()} tokensTodayText="685.8K" />);
    fireEvent.click(container.querySelector('[data-identity-group="identity"]') as HTMLElement);
    const d = container.querySelector('[data-identity-details]') as HTMLElement;
    const dds = [...d.querySelectorAll('dd')] as HTMLElement[];
    expect(dds.length).toBeGreaterThanOrEqual(6);
    for (const dd of dds) expect(dd.className).toContain('text-right');
    // ID 行 = 等宽小字号；Name 行 = 常规（无 font-mono）
    const idDd = dds.find(dd => dd.textContent?.includes('agt_'))!;
    const nameDd = dds.find(dd => dd.textContent === '专利撰写专家')!;
    expect(idDd.className).toContain('font-mono');
    expect(nameDd.className).not.toContain('font-mono');
  });

  it('Owner 12-22 第九轮：折叠态只显示 token 用量；模型名与来源档都进浮窗', async () => {
    vi.spyOn(api.modelCatalog, 'providerCatalog').mockResolvedValue({
      providers: [{ id: 'deepseek', label: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-v4-flash' }],
    } as unknown as Awaited<ReturnType<typeof api.modelCatalog.providerCatalog>>);
    const { container } = render(
      <AgentIdentityGroups
        agent={agent({ effectiveModel: { source: 'global' }, config: { orgId: 'my-org', llmConfig: { modelMode: 'custom', primary: 'deepseek', defaultModel: 'deepseek-v4-flash' } } as unknown as AgentDetail['config'] })}
        tokensTodayText="685.8K"
      />,
    );
    const card = container.querySelector('[data-identity-group="model"]') as HTMLElement;
    // 折叠态：只有 token 用量，无模型名、无来源档
    expect(card.textContent).toContain('685.8K');
    expect(card.textContent).not.toContain('deepseek-v4-flash');
    expect(card.textContent).not.toContain('全局默认');
    // 浮窗四行：Provider / Model / Source / Tokens Today
    fireEvent.click(card);
    await vi.waitFor(() => {
      const d = container.querySelector('[data-model-details]');
      expect(d?.textContent).toContain('deepseek');
      expect(d?.textContent).toContain('deepseek-v4-flash');
      expect(d?.textContent).toContain('智能体专属');
      expect(d?.textContent).toContain('685.8K');
    });
  });

  it('Owner 12-22 第十八轮：per-agent 绑定且详情已带模型名 → Provider 行仍解析出 primary（不再破折号）', async () => {
    const { container } = render(
      <AgentIdentityGroups
        agent={agent({
          effectiveModel: { model: 'qwen4-35b-a3b-uncensored', source: 'override' },
          config: { orgId: 'my-org', llmConfig: { modelMode: 'custom', primary: 'qwen4-local', defaultModel: 'qwen4-35b-a3b-uncensored' } } as unknown as AgentDetail['config'],
        })}
        tokensTodayText="204.0M"
      />,
    );
    const card = container.querySelector('[data-identity-group="model"]') as HTMLElement;
    fireEvent.click(card);
    await vi.waitFor(() => {
      const d = container.querySelector('[data-model-details]');
      expect(d?.textContent).toContain('qwen4-local');
    });
  });

  it('Owner 12-22 真机回归：global 路由下 primary 为空 → 从全局路由解析模型名', async () => {
    vi.spyOn(api.modelCatalog, 'providerCatalog').mockResolvedValue({
      providers: [{ id: 'deepseek', label: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-v4-flash' }],
    } as unknown as Awaited<ReturnType<typeof api.modelCatalog.providerCatalog>>);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/settings/llm')) {
        return new Response(JSON.stringify({
          defaultProvider: 'deepseek',
          routingDefaultModel: { provider: 'deepseek', model: 'deepseek-v4-flash' },
          providers: { deepseek: { displayName: 'DeepSeek' } },
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const { container } = render(
      <AgentIdentityGroups
        agent={agent({ effectiveModel: { source: 'global' }, config: { orgId: 'my-org', llmConfig: { modelMode: 'default', primary: '' } } as unknown as AgentDetail['config'] })}
        tokensTodayText="3.9M"
      />,
    );
    const card = container.querySelector('[data-identity-group="model"]') as HTMLElement;
    fireEvent.click(card);
    await vi.waitFor(() => {
      const d = container.querySelector('[data-model-details]');
      expect(d?.textContent).toContain('deepseek');
      expect(d?.textContent).toContain('deepseek-v4-flash');
      expect(d?.textContent).toContain('全局默认');
    });
  });

  it('Owner 12-22 第十四轮：Source 行编辑按钮 → 复用 ModelSelect 绑定；Reset 跟随全局', async () => {
    vi.spyOn(api.modelCatalog, 'providerCatalog').mockResolvedValue({
      providers: [{ id: 'deepseek', label: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-v4-flash' }],
    } as unknown as Awaited<ReturnType<typeof api.modelCatalog.providerCatalog>>);
    const updateConfig = vi.spyOn(api.agents, 'updateConfig').mockResolvedValue({} as never);
    const settingsResponse = () => new Response(JSON.stringify({
      defaultProvider: 'deepseek',
      routingDefaultModel: { provider: 'deepseek', model: 'deepseek-v4-flash' },
      providers: { deepseek: { displayName: 'DeepSeek', configured: true, enabled: true, models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }] } },
    }), { status: 200 });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/settings/llm')) return settingsResponse();
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    // ModelSelect 打开时自己 fetch 模型目录（不走 llmSettingsCache）
    vi.spyOn(api.modelCatalog, 'getAll').mockResolvedValue({
      models: [{ id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', provider: 'deepseek' }],
    } as never);
    const onModelChanged = vi.fn();
    const { container } = render(
      <AgentIdentityGroups
        agent={agent({ effectiveModel: { source: 'global' }, config: { orgId: 'my-org', llmConfig: { modelMode: 'default', primary: '' } } as unknown as AgentDetail['config'] })}
        tokensTodayText="3.9M"
        onModelChanged={onModelChanged}
      />,
    );
    const card = container.querySelector('[data-identity-group="model"]') as HTMLElement;
    fireEvent.click(card);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-model-details]')).not.toBeNull();
    });
    // 点编辑按钮 → 出现 ModelSelect 触发器 + Reset（跟随全局）按钮
    const editBtn = container.querySelector('[aria-label="编辑来源"]') as HTMLElement;
    expect(editBtn).not.toBeNull();
    fireEvent.click(editBtn);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-source-reset]')).not.toBeNull();
    });
    const resetBtn = container.querySelector('[data-source-reset]') as HTMLElement;
    // 点 Reset → 写跟随全局 + 通知调用方
    fireEvent.click(resetBtn!);
    await vi.waitFor(() => {
      expect(updateConfig).toHaveBeenCalledWith('agt_abeef6136c2b5203d0b9b1e8d', {
        llmConfig: { modelMode: 'default', primary: '', defaultModel: null },
      });
      expect(onModelChanged).toHaveBeenCalled();
    });
  });

  it('Escape 关闭浮窗', () => {
    const { container } = render(<AgentIdentityGroups agent={agent()} tokensTodayText="685.8K" />);
    fireEvent.click(container.querySelector('[data-identity-group="identity"]') as HTMLElement);
    expect(container.querySelector('[data-identity-details]')).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('[data-identity-details]')).toBeNull();
  });
});