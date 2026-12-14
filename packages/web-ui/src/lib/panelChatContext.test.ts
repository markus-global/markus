/**
 * 右侧栏「自动附带上下文」的纯逻辑守卫（见 lib/panelChatContext.ts）。
 *
 * 为什么需要这些用例：
 *   ① 上下文从 layout 的 payload **派生**，如果 key 不能区分 tab/路径，
 *      「本次不附带」就会一路免打扰到别的 tab（用户以为关了，其实新 tab 也没带上）；
 *   ② 追加块发生在 `serializeDraftForSend` 之后，offset/length 必须精确指向追加块，
 *      且**不能移动用户自己写的 chip** —— 否则气泡高亮错位、把正文当 chip 渲染；
 *   ③ 追加块不得进入 `titleSource` —— 否则会话标题变成 `[right-panel] Kind: file …`。
 */
import { describe, expect, it } from 'vitest';
import { appendContextToOutgoing, buildPanelChatContext } from './panelChatContext.ts';
import type { ChatChip } from './chatChips.ts';

const CHIP: ChatChip = {
  id: 'panel-context',
  kind: 'file',
  label: 'report.md',
  content: '[right-panel]\nKind: file\nPath: /tmp/report.md',
};

describe('buildPanelChatContext — 从右栏 payload 派生上下文', () => {
  it('file：带 Path，key 随路径变', () => {
    const a = buildPanelChatContext({ kind: 'file', path: '/tmp/a.md' }, 'browser');
    expect(a!.chip.kind).toBe('file');
    expect(a!.chip.content).toContain('Path: /tmp/a.md');
    expect(a!.chip.label).toBe('a.md');
    expect(a!.key).toContain('/tmp/a.md');

    const b = buildPanelChatContext({ kind: 'file', path: '/tmp/b.md' }, 'browser');
    expect(b!.key).not.toBe(a!.key);
  });

  it('file：同一路径稳定 key（切 tab 才变，不是每渲染变一次）', () => {
    const a = buildPanelChatContext({ kind: 'file', path: '/tmp/a.md' }, 'browser');
    const b = buildPanelChatContext({ kind: 'file', path: '/tmp/a.md' }, 'browser');
    expect(a!.key).toBe(b!.key);
  });

  it('deliverable：带 ID / Reference / Task / Project', () => {
    const ctx = buildPanelChatContext({
      kind: 'deliverable',
      deliverable: {
        id: 'dlv_1', type: 'file', title: '报告', summary: '', reference: '/tmp/r.md',
        tags: [], status: 'active', taskId: 'tsk_1', projectId: 'proj_1',
        accessCount: 0, createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z',
      },
    }, 'browser');
    expect(ctx!.chip.kind).toBe('deliverable');
    expect(ctx!.chip.content).toContain('ID: dlv_1');
    expect(ctx!.chip.content).toContain('Reference: /tmp/r.md');
    expect(ctx!.chip.content).toContain('Task: tsk_1');
  });

  it('url：kind=web，带 URL', () => {
    const ctx = buildPanelChatContext({ kind: 'url', url: 'https://example.com', title: 'Example' }, 'browser');
    expect(ctx!.chip.kind).toBe('web');
    expect(ctx!.chip.content).toContain('URL: https://example.com');
  });

  it('terminal：带 terminalId 与 cwd', () => {
    const ctx = buildPanelChatContext({ kind: 'terminal', terminalId: 'term_1', cwd: '/tmp', title: 'Term' }, 'terminal');
    expect(ctx!.chip.kind).toBe('terminal');
    expect(ctx!.chip.content).toContain('term_1');
    expect(ctx!.chip.content).toContain('Cwd: /tmp');
  });

  it('无 payload → null（不发空洞上下文）', () => {
    expect(buildPanelChatContext(null, 'browser')).toBeNull();
  });

  it('New Tab（about:blank / 空地址）→ null：空内容不附带', () => {
    expect(buildPanelChatContext({ kind: 'url', url: 'about:blank', title: 'New Tab' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: '' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: '  ' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: 'about:newtab' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: 'chrome://newtab' }, 'browser')).toBeNull();
    // 真地址仍有上下文
    expect(buildPanelChatContext({ kind: 'url', url: 'https://example.com' }, 'browser')).not.toBeNull();
  });

  it('刚开的 New Tab 终端（无 cwd、默认标题）→ null；有 cwd 的终端照常带', () => {
    expect(buildPanelChatContext({ kind: 'terminal', terminalId: 'term_new', title: 'Terminal' }, 'terminal')).toBeNull();
    expect(buildPanelChatContext({ kind: 'terminal', terminalId: 'term_new' }, 'terminal')).toBeNull();
    expect(buildPanelChatContext({ kind: 'terminal', terminalId: 'term_1', cwd: '/tmp', title: 'Terminal' }, 'terminal')).not.toBeNull();
  });
});

describe('appendContextToOutgoing — 发送前追加，不碰已有 chip 与标题', () => {
  it('追加在用户文本之后，offset/length 精确指向该块', () => {
    const out = appendContextToOutgoing({ text: '看看这个', titleSource: '看看这个', chips: [] }, [CHIP]);
    expect(out.text.startsWith('看看这个\n\n')).toBe(true);
    expect(out.chips).toHaveLength(1);
    const seg = out.chips[0];
    expect(out.text.slice(seg.offset, seg.offset + seg.length)).toBe(CHIP.content);
    // 标题源不含结构化块
    expect(out.titleSource).toBe('看看这个');
    expect(out.titleSource).not.toContain('[right-panel]');
  });

  it('用户自己写的 chip 偏移不被移动', () => {
    const mine = { kind: 'file' as const, label: 'x', offset: 2, length: 3 };
    const out = appendContextToOutgoing({ text: 'A [x] B', titleSource: 'A  B', chips: [mine] }, [CHIP]);
    expect(out.chips[0]).toEqual(mine);
    expect(out.chips[1].offset).toBeGreaterThanOrEqual('A [x] B'.length);
  });

  it('空文本不制造前导空行', () => {
    const out = appendContextToOutgoing({ text: '', titleSource: '', chips: [] }, [CHIP]);
    expect(out.text).toBe(CHIP.content);
    expect(out.chips[0].offset).toBe(0);
  });

  it('没有要追加的 chip 时原样返回（引用相同，零副作用）', () => {
    const draft = { text: 'hi', titleSource: 'hi', chips: [] };
    expect(appendContextToOutgoing(draft, [])).toBe(draft);
  });
});
