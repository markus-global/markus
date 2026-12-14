/**
 * 右栏「本地文件也有地址栏」的布局契约 + 行为契约（Owner 2026-12-14 口径）。
 *
 * 钉住四件事：
 *   ① 文件 / 产出物面板里，位置只有一个事实源：`[data-file-address-bar]` 的那一个输入框；
 *   ② 文件级按钮（分享 / 外部打开 / 复制路径 / 在文件夹中打开）挂在地址栏右侧，
 *      面板操作区 `[data-panel-actions]` 里查不到任何一个；
 *   ③ 地址栏可编辑：改路径 + 回车 → 面板真的去预览新路径（不是只改文本）；
 *   ④ 目录 / 不可预览视图不再自带一份「路径 + Copy + Reveal」行（去重）。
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

/** 文件级按钮的特征标签（中 / 英 / 西任意语言都命中）。 */
const FILE_ACTION_LABEL = /copy path|复制路径|Copiar ruta|open folder|打开目录|Abrir carpeta|file browser|explorador|add file path|add deliverable|加入对话|Add to chat|Añadir al chat/i;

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

  it('markdown：位置只有地址栏一个事实源，文件级按钮在地址栏右侧、不在面板操作区', async () => {
    const { container } = renderPanel(FILE, 'report.md');
    await waitFor(() => expect(container.textContent).toContain('标题'));
    await settle();

    const bars = container.querySelectorAll('[data-file-address-bar]');
    expect(bars).toHaveLength(1);
    expect(barInput(container).value).toBe(FILE);

    // 面板操作区不再承载文件级按钮
    const header = container.querySelector('[data-panel-actions]');
    expect(header).not.toBeNull();
    const headerFileButtons = labelsIn(header).filter((l) => FILE_ACTION_LABEL.test(l));
    expect(headerFileButtons).toHaveLength(0);

    // 地址栏右侧：复制路径 + 在文件夹中打开（kind=file 还有外部打开）
    const barActions = container.querySelector('[data-file-address-actions]');
    expect(barActions).not.toBeNull();
    expect(bars[0].contains(barActions!)).toBe(true);
    const actionLabels = labelsIn(barActions);
    // 文字按钮：复制路径 / 打开目录（图标 + 文字，比纯图标更易认）
    expect(actionLabels.some((l) => /copy path|复制路径|Copiar ruta/i.test(l))).toBe(true);
    expect(actionLabels.some((l) => /open folder|打开目录|Abrir carpeta/i.test(l))).toBe(true);
    // 「加入对话」也升为文字按钮，且在地址栏右侧（不在 header）
    expect(actionLabels.some((l) => /add file path|add deliverable|加入对话|Add to chat|Añadir al chat/i.test(l))).toBe(true);
    expect(headerFileButtons).toHaveLength(0);

    // 面板能渲染的格式不给「外部打开 / 产出物页面」：那是重复入口（Owner 2026-12-14 口径）
    expect(actionLabels.some((l) => /open with system|open in output|openInPage|openInSystemBrowser|Open in system/i.test(l))).toBe(false);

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
    // 地址栏跟着新位置走（不是只改了输入框文本）
    expect(barInput(container).value).toBe(OTHER);
  });

  it('binary：同样只有地址栏这一处位置，渲染框不重复给路径/复制按钮', async () => {
    const { container } = renderPanel(BIN, 'archive.zip');
    await waitFor(() => expect(filePreview).toHaveBeenCalledWith(BIN));
    await settle();

    expect(container.querySelectorAll('[data-file-address-bar]')).toHaveLength(1);
    expect(barInput(container).value).toBe(BIN);
    // 内容区只剩文件信息：整页只有地址栏那组文件级按钮，没有第二份 Reveal/Copy
    const bar = container.querySelector('[data-file-address-bar]')!;
    const copyReveal = labelsIn(container).filter((l) => /copy path|复制路径|open folder|打开目录|Abrir carpeta|Copiar ruta/i.test(l));
    expect(copyReveal).toHaveLength(2); // 复制路径 + 打开目录，整页只一份
    expect(labelsIn(bar).some((l) => /open folder|打开目录|Abrir carpeta/i.test(l))).toBe(true);
    // 面板渲不出来（binary）才保留「用系统应用打开」——唯一能看到内容的出口
    expect(labelsIn(bar).some((l) => /open with system app|用系统应用打开|Abrir con la app del sistema/i.test(l))).toBe(true);
  });

  it('目录：地址栏显示当前目录，目录视图不再自带一份路径行', async () => {
    const { container } = renderPanel(DIR, 'dir');
    await waitFor(() => expect(filePreview).toHaveBeenCalledWith(DIR));
    await settle();

    expect(barInput(container).value).toBe(DIR);
    // DirectoryPreview 自带 top 行在右栏里被地址栏取代
    expect(container.querySelector('[data-testid="dir-top-actions"]')).toBeNull();
  });
});
