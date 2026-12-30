/**
 * 右栏 / Agent 查看窗「加入对话」chip 的纯逻辑守卫（见 lib/panelChatContext.ts）。
 *
 * P3：上下文只来自用户显式动作 —— 这里守的是「payload → chip」的构造：
 *   · blank / 空终端不生成 chip（没有可引用内容）；
 *   · file / URL / terminal 的 chip 带上足以让 agent 定位目标的字段；
 *   · 同一目标 key 稳定、不同目标 key 不同。
 * （「自动从右栏派生并追加进消息」的路径已删除，对应 appendContextToOutgoing 用例一并移除。）
 */
import { describe, expect, it } from 'vitest';
import { buildPanelChatContext } from './panelChatContext.ts';

describe('buildPanelChatContext — 从右栏 payload 构造显式引用 chip', () => {
  it('file：带 Path，key 随路径变', () => {
    const a = buildPanelChatContext({ kind: 'file', path: '/tmp/a.md' }, 'browser');
    expect(a!.chip.kind).toBe('file');
    expect(a!.chip.content).toContain('Path: /tmp/a.md');
    expect(a!.chip.label).toBe('a.md');
    expect(a!.key).toContain('/tmp/a.md');

    const b = buildPanelChatContext({ kind: 'file', path: '/tmp/b.md' }, 'browser');
    expect(b!.key).not.toBe(a!.key);
  });

  it('file：同一路径稳定 key', () => {
    const a = buildPanelChatContext({ kind: 'file', path: '/tmp/a.md' }, 'browser');
    const b = buildPanelChatContext({ kind: 'file', path: '/tmp/a.md' }, 'browser');
    expect(a!.key).toBe(b!.key);
  });

  it('deliverable：带 ID / Reference / Task / Project', () => {
    const ctx = buildPanelChatContext({
      kind: 'deliverable',
      deliverable: {
        id: 'dlv_1',
        title: '报告',
        reference: '/tmp/report.md',
        taskId: 'tsk_1',
        projectId: 'proj_1',
      } as never,
    }, 'browser');
    expect(ctx!.chip.kind).toBe('deliverable');
    expect(ctx!.chip.content).toContain('ID: dlv_1');
    expect(ctx!.chip.content).toContain('Reference: /tmp/report.md');
    expect(ctx!.chip.content).toContain('Task: tsk_1');
    expect(ctx!.chip.content).toContain('Project: proj_1');
  });

  it('url：带 URL + Title；空白页（about:blank / newtab）不生成 chip', () => {
    const ctx = buildPanelChatContext({ kind: 'url', url: 'https://example.com', title: 'Example' }, 'browser');
    expect(ctx!.chip.kind).toBe('web');
    expect(ctx!.chip.content).toContain('URL: https://example.com');
    expect(ctx!.chip.content).toContain('Title: Example');

    expect(buildPanelChatContext({ kind: 'url', url: 'about:blank', title: 'New Tab' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: '' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: '  ' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: 'about:newtab' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: 'chrome://newtab' }, 'browser')).toBeNull();
    expect(buildPanelChatContext({ kind: 'url', url: 'https://example.com' }, 'browser')).not.toBeNull();
  });

  it('terminal：带 Terminal + Cwd；刚开的空终端不生成 chip', () => {
    const ctx = buildPanelChatContext({ kind: 'terminal', terminalId: 'term_1', cwd: '/tmp', title: 'Term' }, 'terminal');
    expect(ctx!.chip.kind).toBe('terminal');
    expect(ctx!.chip.content).toContain('Cwd: /tmp');

    expect(buildPanelChatContext({ kind: 'terminal', terminalId: 'term_new', title: 'Terminal' }, 'terminal')).toBeNull();
    expect(buildPanelChatContext({ kind: 'terminal', terminalId: 'term_new' }, 'terminal')).toBeNull();
  });

  it('没有 payload 返回 null', () => {
    expect(buildPanelChatContext(null, 'browser')).toBeNull();
  });
});
