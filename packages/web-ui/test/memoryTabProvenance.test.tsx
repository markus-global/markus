/**
 * 记忆 tab · entries 渲染守卫（T10b 契约：`{ provenance, state, timestamp|null, content }`）。
 *
 * 旧实现读 `e.type`（wire 已删除该字段）⇒ 徽标渲染空白、明细行 `type: undefined`；
 * 而 `importance` 是后端从未生产的死键，web-ui 却仍有两条活消费（P 徽标 + 明细行）。
 *
 * 为什么有反向断言：`new Date(null)` 得到 **1970-01-01**，它「看起来合法」——
 * 只断言「不是 Invalid Date」在 `timestamp: null` 上必假绿。所以这里同时断言
 * 渲染文本**不得**出现 `undefined` / `Invalid Date` / `1970`。
 *
 * 闭集外的值（`state: 'superseded'`、未知 provenance）也进夹具：JSON 运行时不认
 * TS 闭集，UI 必须「不崩、不猜语义」——未知 provenance 显示服务端原文，未知 state
 * 不加任何标注。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from '../src/i18n/index.ts';
import type { AgentMemorySummary } from '../src/api.ts';

const h = vi.hoisted(() => ({ getMemory: vi.fn() }));

vi.mock('../src/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.ts')>();
  return { ...actual, api: { ...actual.api, agents: { ...actual.api.agents, getMemory: h.getMemory } } };
});

import { MemoryTab } from '../src/pages/AgentProfile.tsx';

/**
 * 四条条目一次覆盖四种情况：
 *   curated  = timestamp null（概念不适用）+ state null；
 *   observation + draft  = 唯一该加「未判断」标注的一行；
 *   claims + active      = 当前结论，不加标注；
 *   未知 provenance + 闭集外 state（`superseded`）= 值域外的真实可能性。
 * `type` / `importance` 是**旧 wire 的死字段**，故意塞进夹具：若 UI 还读它们，
 * 就会渲染出 `fact` 徽标与 `P9`，反向断言随即变红。四键之外的字段一律不属于契约，
 * 因此夹具按 unknown 断言而不是按 AgentMemorySummary 逐键校验（同上：JSON 不认闭集）。
 */
const ENTRIES = [
  { content: 'CURATED_CONTENT', provenance: 'curated', state: null, timestamp: null },
  { content: 'DRAFT_CONTENT', provenance: 'observation', state: 'draft', timestamp: '2026-12-10T10:00:00.000Z', type: 'fact', importance: 9 },
  { content: 'CLAIMS_CONTENT', provenance: 'claims', state: 'active', timestamp: '2026-12-10T11:00:00.000Z' },
  { content: 'UNKNOWN_CONTENT', provenance: 'mystery_source', state: 'superseded', timestamp: '2026-12-10T12:00:00.000Z' },
] as unknown as AgentMemorySummary['entries'];

const MEMORY = {
  entries: ENTRIES,
  sessions: [],
  dailyLog: null,
  recentDailyLogs: null,
  longTermMemory: null,
} as unknown as AgentMemorySummary;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  h.getMemory.mockReset();
  h.getMemory.mockResolvedValue(MEMORY);
});

/** 进 entries 段（默认停在 knowledge.md 段）。 */
async function renderEntries() {
  render(<MemoryTab agentId="agent-1" />);
  await userEvent.click(await screen.findByRole('button', { name: /^Observations \(4\)$/ }));
}

/** 一行条目 = 含该正文的紧凑行按钮。 */
function row(content: string): HTMLElement {
  const node = screen.getByText(content);
  const btn = node.closest('button');
  expect(btn, `no row button around ${content}`).not.toBeNull();
  return btn as HTMLElement;
}

describe('memory tab entries → provenance / state / timestamp 契约', () => {
  it('三条 provenance 各渲染自己的文案，未知值显示服务端原文', async () => {
    await renderEntries();
    expect(row('CURATED_CONTENT').textContent).toContain('Curated');
    expect(row('DRAFT_CONTENT').textContent).toContain('Observation');
    expect(row('CLAIMS_CONTENT').textContent).toContain('Claims');
    expect(row('UNKNOWN_CONTENT').textContent).toContain('mystery_source');
  });

  it('只有字面量 state === "draft" 加「未判断」标注；active / null / 闭集外值都不加', async () => {
    await renderEntries();
    expect(row('DRAFT_CONTENT').textContent).toContain('Unjudged');
    expect(row('CLAIMS_CONTENT').textContent).not.toContain('Unjudged');
    expect(row('CURATED_CONTENT').textContent).not.toContain('Unjudged');
    expect(row('UNKNOWN_CONTENT').textContent).not.toContain('Unjudged');
  });

  it('timestamp: null 在紧凑行与展开明细行两处都渲染 —，绝不喂给 Date', async () => {
    await renderEntries();
    const compact = row('CURATED_CONTENT');
    expect(compact.textContent).toContain('—');

    await userEvent.click(compact);
    const detail = compact.parentElement as HTMLElement;
    expect(detail.textContent).toContain('Provenance');
    expect(detail.textContent).toContain('Curated');
    // 紧凑行 + 明细行 = 两处缺席时间
    expect((detail.textContent ?? '').match(/—/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('渲染文本不含 undefined / Invalid Date / 1970，且不再有 P 徽标与 type 徽标', async () => {
    await renderEntries();
    // 展开那条同时带 legacy type/importance 的条目，让旧实现的两个死消费都进 DOM。
    await userEvent.click(row('DRAFT_CONTENT'));

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('Invalid Date');
    // 反向断言的核心：null 被喂给 Date 时渲染的是 1970-01-01（看起来合法）。
    expect(text).not.toContain('1970');
    expect(screen.queryByText('P9')).toBeNull();
    expect(text).not.toContain('Importance');
    expect(screen.queryByText('fact')).toBeNull();
  });
});
