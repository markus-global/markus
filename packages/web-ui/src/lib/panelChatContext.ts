import type { RightPanelPayload, RightPanelMode } from '../contexts/LayoutContext.tsx';
import type { ChatChip } from './chatChips.ts';
import { isBlankBrowserUrl } from './browserUrl.ts';

/**
 * 右栏 / Agent 查看窗 → 对话的「显式引用」chip。
 *
 * P3（2026-12-29 设计）：上下文只来自**用户显式动作**（「加入对话 / 带入对话」
 * 按钮、选中文本），不再从「用户当前屏幕上的右栏状态」自动派生。
 *
 * 旧实现（2026-12-14 口径）会把 `layout.rightPanel` 的当前 tab 自动追加到下一条
 * 消息里。它的后果：别的 agent 改了右栏、或用户切了 tab，发给**另一个** agent 的
 * 消息会莫名带上不相关的 URL/路径（跨主体串话 + prompt 噪音）；「不附带」状态还
 * 会随面板开关丢失。
 *
 * 现在的用法：点击右栏/查看窗里的「加入对话」→ 这里构造出普通 `ChatChip` →
 * 进入当前视图的草稿（`chatContext`，按会话/视图隔离存储，可删除）。因此
 * 「引用什么」始终是这段对话自己的事实，而不是屏幕的事实。
 */

export interface PanelChatContext {
  /** 稳定的「哪个 tab / 哪份内容」标识（供调用方去重/标识）。 */
  key: string;
  chip: ChatChip;
}

function shortName(name: string): string {
  return name.length > 40 ? `${name.slice(0, 24)}…${name.slice(-12)}` : name;
}

function baseName(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() || path;
}

const CHIP_ID = 'panel-context';

/** 当前右栏 tab 的 payload → 一枚可显式加入对话的上下文 chip；没有可引用内容时返回 null。 */
export function buildPanelChatContext(
  payload: RightPanelPayload | null,
  mode: RightPanelMode,
): PanelChatContext | null {
  if (!payload) return null;

  if (payload.kind === 'file') {
    const path = payload.path;
    if (!path) return null;
    const name = shortName(payload.title || baseName(path));
    return {
      key: `file:${path}`,
      chip: {
        id: CHIP_ID,
        kind: 'file',
        label: name,
        content: [
          '[right-panel]',
          `Kind: file`,
          `Path: ${path}`,
          payload.title ? `Title: ${payload.title}` : '',
        ].filter(Boolean).join('\n'),
      },
    };
  }

  if (payload.kind === 'deliverable') {
    const d = payload.deliverable;
    const name = shortName(d.title || d.reference || d.id || 'deliverable');
    const idPart = d.reference || d.id || name;
    return {
      key: `deliverable:${idPart}:${mode}`,
      chip: {
        id: CHIP_ID,
        kind: 'deliverable',
        label: name,
        content: [
          '[right-panel]',
          'Kind: deliverable',
          d.id ? `ID: ${d.id}` : '',
          d.title ? `Title: ${d.title}` : '',
          d.reference ? `Reference: ${d.reference}` : '',
          d.taskId ? `Task: ${d.taskId}` : '',
          d.projectId ? `Project: ${d.projectId}` : '',
        ].filter(Boolean).join('\n'),
      },
    };
  }

  if (payload.kind === 'url') {
    const url = payload.url;
    // New Tab / about:blank：没有实质位置，不生成上下文（Owner 2026-12-14 口径）。
    if (isBlankBrowserUrl(url)) return null;
    const name = shortName(payload.title || url);
    return {
      key: `url:${url}`,
      chip: {
        id: CHIP_ID,
        kind: 'web',
        label: name,
        content: [
          '[right-panel]',
          'Kind: web page',
          `URL: ${url}`,
          payload.title ? `Title: ${payload.title}` : '',
        ].filter(Boolean).join('\n'),
      },
    };
  }

  if (payload.kind === 'terminal') {
    // 刚开的「New Tab」终端（无 cwd、标题还是默认值）也没内容可描述。
    const hasContent = !!payload.cwd || (!!payload.title && payload.title !== 'Terminal');
    if (!hasContent) return null;
    const name = shortName(payload.title || 'Terminal');
    return {
      key: `terminal:${payload.terminalId}`,
      chip: {
        id: CHIP_ID,
        kind: 'terminal',
        label: name,
        content: [
          '[right-panel]',
          'Kind: terminal',
          `Terminal: ${payload.title || 'Terminal'} (${payload.terminalId})`,
          payload.cwd ? `Cwd: ${payload.cwd}` : '',
        ].filter(Boolean).join('\n'),
      },
    };
  }

  return null;
}
