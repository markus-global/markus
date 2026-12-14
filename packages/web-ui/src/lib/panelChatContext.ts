import type { RightPanelPayload, RightPanelMode } from '../contexts/LayoutContext.tsx';
import type { ChatChip, SentChip } from './chatChips.ts';
import type { SerializedDraft } from './chatChipDraft.ts';
import { isBlankBrowserUrl } from './browserUrl.ts';

/**
 * 右侧栏 → 对话的「自动上下文」。
 *
 * Owner 2026-12-14 口径：「在右侧栏打开时，输入框里面即将发给 agent 的上下文中，
 * 是不是应该自动包含当前右侧栏已打开、并且打开的是什么 tab、路径之类的信息？」
 *
 * 设计要点（为什么不是「再存一份 chip」）：
 * 1. **单一事实源**：上下文从 `useLayout()` 的 `rightPanel`（当前 tab 的 payload）**派生**，
 *    不复制进 composer 的 `chatContext` state。右栏切 tab / 关面板后，下一条消息自然跟着变，
 *    不会残留上一条的旧路径。手动「加入对话」仍走原来的 chip（用户可编辑、可删）。
 * 2. **发送时才拼接**：派生 chip 不写进 textarea（那里是用户自己的字），
 *    由 `appendContextToOutgoing` 在序列化之后追加成结构化区块 + sidecar 偏移，
 *    气泡里照常渲染成一枚 chip，且 `titleSource` 不含它（不污染会话标题）。
 * 3. **可关**：`key` 标识「哪个 tab 的哪份内容」，用户点掉后只对这份 key 生效。
 */

export interface PanelChatContext {
  /** 稳定的「哪个 tab / 哪份内容」标识，用于「本次不附带」的免打扰判断。 */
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

/** 当前右栏 tab 的 payload → 一枚可发送的上下文 chip；没有可引用内容时返回 null。 */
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

/**
 * 把「自动附带」的 chip 追加到即将发出的序列化草稿里。
 *
 * 必须发生在 `serializeDraftForSend` **之后**：草稿里的 offset 只描述用户自己写下的文本，
 * 追加块的 offset 与 length 由这里按最终文本计算，两者互不干扰。
 * `titleSource` 原样保留 —— 自动上下文不该出现在会话标题里。
 */
export function appendContextToOutgoing(draft: SerializedDraft, chips: ChatChip[]): SerializedDraft {
  if (chips.length === 0) return draft;
  let text = draft.text;
  const extra: SentChip[] = [];
  for (const chip of chips) {
    const prefix = text.length === 0 ? '' : (text.endsWith('\n') ? '\n' : '\n\n');
    const offset = text.length + prefix.length;
    text += prefix + chip.content;
    extra.push({ kind: chip.kind, label: chip.label, offset, length: chip.content.length });
  }
  return { text, titleSource: draft.titleSource, chips: [...draft.chips, ...extra] };
}
