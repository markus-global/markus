/**
 * 右栏「本地文件也有地址栏」的布局契约 + 行为契约（Owner 2026-12-14 口径）。
 *
 * 分组是这次的重点——「复制路径、打开目录应该在地址栏**里面**，只有 add to chat 在地址栏**右侧**，
 * 这样好区分」。所以断言必须区分**两个槽**：
 *
 *   [ 路径输入框 …………… │ ⧉ 📂 ]   [加入对话]
 *   └─ data-file-address-inline ─┘   └ data-file-address-actions ┘
 *
 * 钉住五件事：
 *   ① 位置只有一个事实源：一个 `[data-file-address-bar]`，里面一个输入框；
 *   ② 路径类按钮（复制路径 / 打开目录）在**输入框内部**的 inline 槽，不在栏外；
 *   ③ 栏外右侧只有「加入对话」，且面板操作区 `[data-panel-actions]` 里零文件级按钮；
 *   ④ 地址栏可编辑：改路径 + 回车 → 面板真的去预览新路径；
 *   ⑤ 面板渲不了的格式（binary）才多一枚「用系统应用打开」，仍在框内。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor, act, fireEvent } from '@testing-library/react';

const FILE = '/tmp/right-panel-address-bar/report.md';
const OTHER = '/tmp/right-panel-address-bar/other.txt';
const BIN = '/tmp/right-panel-address-bar/archive.zip';
const DIR = '/tmp/right-panel-address-bar/dir';

const filePreview = vi.fn(async (path: string) => {
  if (path === BIN) return { type: 'binary', name: 'archive.zip', path: BIN, size: 2048 };
  if (path === DIR) return { type: 'directory', path: DIR, name: 'dir', entries: [] };
  return { type: 'markdown', name: 'report.md', path, content: '# 标题', mtimeMs: 1, size: 10 };
});

vi.mock('../api.ts', () => ({
  api: {
    files: {
      preview: (...args: unknown[]) => filePreview(...(args as [string])),
      stat: async (path: string) => ({ exists: true, path, mtimeMs: 1, size: 10 }),
      check: async () => ({ results: {} }),
      reveal: async () => ({}),
      streamUrl: (p: string) => `/api/files/stream?path=${encodeURIComponent(p)}`,
    },
    browser: { tabOwnership: async () => ({ ownership: [] }) },
    terminal: { sessionOwnership: async () => ({ ownership: [] }) },
    deliverables: { update: async () => ({}) },
  },
  wsClient: { on: () => () => {} },
  getHubToken: async () => null,
  hubApi: { getUrl: () => 'http://127.0.0.1:1/hub' },
}));

import { RightPanel } from './RightPanel.tsx';

/** 路径类按钮（应落在框内）。 */
const PATH_ACTION_LABEL = /copy path|复制路径|Copiar ruta|open folder|打开目录|Abrir carpeta/i;
/** 对话动作（应落在栏外）。 */
const CHAT_ACTION_LABEL = /add file path|add deliverable|加入对话|Add to chat|Añadir al chat/i;
/** 任何文件级按钮（用于断言 header 里一个都没有）。 */
const ANY_FILE_ACTION_LABEL = new RegExp(`${PATH_ACTION_LABEL.source}|${CHAT_ACTION_LABEL.source}`, 'i');

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderPanel(path: string, title: string) {
  return render(
    <RightPanel
      payload={{ kind: 'file', path, title }}
      onClose={() => {}}
      width={480}
      onResizeStart={() => {}}
      onAddToChat={() => {}}
    />,
  );
}

function barInput(container: HTMLElement): HTMLInputElement {
  const el = container.querySelector('[data-file-address-bar] input');
  expect(el).not.toBeNull();
  return el as HTMLInputElement;
}

function labelsIn(root: Element | null): string[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll('button')).map(
    (b) => `${b.getAttribute('aria-label') ?? ''} ${b.getAttribute('title') ?? ''}`,
  );
}

describe('右栏文件地址栏', () => {
  beforeEach(() => {
    filePreview.mockClear();
  });

  it('markdown：路径类按钮在地址栏框内，栏外只有「加入对话」，header 零文件级按钮', async () => {
    const { container } = renderPanel(FILE, 'report.md');
    await waitFor(() => expect(container.textContent).toContain('标题'));
    await settle();

    // ① 位置只有一个事实源
    expect(container.querySelectorAll('[data-file-address-bar]')).toHaveLength(1);
    expect(barInput(container).value).toBe(FILE);

    // ② 路径类按钮在输入框内部
    const field = container.querySelector('[data-file-address-field]');
    const inline = container.querySelector('[data-file-address-inline]');
    expect(field).not.toBeNull();
    expect(inline).not.toBeNull();
    expect(field!.contains(inline!)).toBe(true);
    const inlineLabels = labelsIn(inline);
    expect(inlineLabels.some((l) => /copy path|复制路径|Copiar ruta/i.test(l))).toBe(true);
    expect(inlineLabels.some((l) => /open folder|打开目录|Abrir carpeta/i.test(l))).toBe(true);
    // 对话动作不在框内
    expect(inlineLabels.some((l) => CHAT_ACTION_LABEL.test(l))).toBe(false);

    // ③ 栏外右侧只有「加入对话」
    const outer = container.querySelector('[data-file-address-actions]');
    expect(outer).not.toBeNull();
    const outerLabels = labelsIn(outer);
    expect(outerLabels.some((l) => CHAT_ACTION_LABEL.test(l))).toBe(true);
    expect(outerLabels.some((l) => PATH_ACTION_LABEL.test(l))).toBe(false);
    expect(labelsIn(outer)).toHaveLength(1);

    // header 里没有任何文件级按钮
    const header = container.querySelector('[data-panel-actions]');
    expect(header).not.toBeNull();
    expect(labelsIn(header).filter((l) => ANY_FILE_ACTION_LABEL.test(l))).toHaveLength(0);

    // 面板能渲染 → 不给「用系统应用打开」
    expect(labelsIn(container).some((l) => /open with system|用系统应用打开|Abrir con la app/i.test(l))).toBe(false);
    // 渲染框里不再另起一行放同一批按钮
    expect(container.querySelectorAll('[data-file-actions-row]')).toHaveLength(0);
  });

  it('地址栏可编辑：改路径 + 回车 → 真的切到新路径预览', async () => {
    const { container } = renderPanel(FILE, 'report.md');
    await waitFor(() => expect(filePreview).toHaveBeenCalledWith(FILE));
    await settle();

    const input = barInput(container);
    fireEvent.change(input, { target: { value: OTHER } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(filePreview).toHaveBeenCalledWith(OTHER));
    await settle();
    expect(barInput(container).value).toBe(OTHER);
  });

  it('binary：框内多一枚「用系统应用打开」（面板渲不出来），复制/打开目录仍只在框内各一份', async () => {
    const { container } = renderPanel(BIN, 'archive.zip');
    await waitFor(() => expect(filePreview).toHaveBeenCalledWith(BIN));
    await settle();

    const inline = container.querySelector('[data-file-address-inline]');
    expect(inline).not.toBeNull();
    const inlineLabels = labelsIn(inline);
    expect(inlineLabels.some((l) => /open with system app|用系统应用打开|Abrir con la app del sistema/i.test(l))).toBe(true);
    expect(inlineLabels.some((l) => /copy path|复制路径|Copiar ruta/i.test(l))).toBe(true);
    expect(inlineLabels.some((l) => /open folder|打开目录|Abrir carpeta/i.test(l))).toBe(true);

    // 整页「复制路径 / 打开目录」各只有一份（不是框内一份 + 渲染框一份）
    expect(labelsIn(container).filter((l) => /copy path|复制路径|Copiar ruta/i.test(l))).toHaveLength(1);
    expect(labelsIn(container).filter((l) => /open folder|打开目录|Abrir carpeta/i.test(l))).toHaveLength(1);
  });

  it('目录：地址栏显示当前目录，目录视图不再自带一份路径行', async () => {
    const { container } = renderPanel(DIR, 'dir');
    await waitFor(() => expect(filePreview).toHaveBeenCalledWith(DIR));
    await settle();

    expect(barInput(container).value).toBe(DIR);
    expect(container.querySelector('[data-testid="dir-top-actions"]')).toBeNull();
  });
});
