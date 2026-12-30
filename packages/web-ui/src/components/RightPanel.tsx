import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, wsClient, getHubToken, hubApi } from '../api.ts';
import { useEscapeDismiss } from '../hooks/useEscapeStack.ts';
import { openExternal } from '../hooks/useElectron.ts';
import { ContentRenderer, resolveFormat, type HtmlSelectionData } from './ContentRenderer.tsx';
import { CodeFileEditor, confirmDiscardDirty, languageFromPath } from './CodeFileEditor.tsx';
import { FilePreviewEditor } from './FilePreviewEditor.tsx';
import { OfficePreviewer } from './OfficePreviewer.tsx';
import { DirectoryPreview } from './DirectoryPreview.tsx';
import { FilePathBar } from './FilePathBar.tsx';
import type { DirectoryEntry } from '../api.ts';
import { EmbeddedBrowser } from './EmbeddedBrowser.tsx';
import { EmbeddedTerminal, type EmbeddedTerminalApi } from './EmbeddedTerminal.tsx';
import { DeliverableShareModal } from './DeliverableShareModal.tsx';
import { oneLineLabel, type ChipKind } from '../lib/chatChips.ts';
import { buildPanelChatContext } from '../lib/panelChatContext.ts';
import { createDeliverableShareService, canShareDeliverableFormat, type DeliverableShareRecord } from '../lib/deliverableShare.ts';
import TabScrollRail from './TabScrollRail.tsx';
import { activeTabScrollDelta } from '../lib/tabStripScroll.ts';
import { BrowserHistoryMenu } from './BrowserHistoryMenu.tsx';
import {
  clearBrowserHistory,
  historyEntryKey,
  historyVisitForPanel,
  loadBrowserHistory,
  recordHistoryVisit,
  removeHistoryEntry,
  subscribeBrowserHistory,
  type BrowserHistoryEntry,
} from '../lib/browserHistory.ts';
import { reopenHistoryEntry } from '../lib/historyReopen.ts';
import { shouldProbeFileRefresh, hasFileChanged, FILE_AUTO_REFRESH_MS } from '../lib/fileAutoRefresh.ts';
import {
  captureScrollTop,
  decidePreviewLoad,
  restoreScrollTop,
  shouldEnterLoadingState,
  shouldKeepContentOnError,
} from '../lib/previewRefresh.ts';
import { useLayout, type RightPanelMode, type RightPanelPayload, type RightPanelTab } from '../contexts/LayoutContext.tsx';

type TabOwner = { agentId: string; agentName: string };

/**
 * 选中态的统一视觉语言（品牌色 15% 底）。
 *
 * 右侧栏里有两个“被选中”概念 —— 模式按钮（浏览器/命令行）与标签页 —— 它们必须同色，
 * 否则同一行 chrome 里会出现两套“我选中了”的暗示（Owner 2026-11-28：标签选中是中性灰、
 * 模式按钮是品牌色，看着不一致）。
 *
 * 抽成常量而不是两处各写一遍字面量：以后只有“一处可改”，不会再只改一边。
 * 测试 `rightPanelSelection.test.tsx` 守的就是“两边用同一个 token”。
 */
const SELECTED_SURFACE = 'bg-brand-500/15';

function toFileUrl(filePath: string): string {
  if (/^(https?|file):\/\//i.test(filePath)) return filePath;
  // Windows: C:\foo → file:///C:/foo ; POSIX: /foo → file:///foo
  if (/^[a-zA-Z]:[\\/]/.test(filePath)) {
    return `file:///${filePath.replace(/\\/g, '/')}`;
  }
  const normalized = filePath.startsWith('/') ? filePath : `/${filePath}`;
  return `file://${normalized}`;
}

export interface ChatContextChip {
  /**
   * What the chip points at. Structural, not inferred from the label emoji:
   * the pill renders the TYPE WORD from this, so two producers cannot drift.
   */
  kind: ChipKind;
  label: string;
  content: string;
}

function isUrl(s: string): boolean {
  return /^https?:\/\//i.test(s);
}

function payloadReference(payload: RightPanelPayload): string {
  if (payload.kind === 'deliverable') return payload.deliverable.reference ?? '';
  if (payload.kind === 'url') return payload.url;
  if (payload.kind === 'terminal') return payload.terminalId;
  return payload.path;
}

function payloadTitle(payload: RightPanelPayload): string {
  if (payload.kind === 'deliverable') return payload.deliverable.title || payload.deliverable.reference || '';
  if (payload.kind === 'url') return payload.title || payload.url;
  if (payload.kind === 'terminal') return payload.title || 'Terminal';
  return payload.title || payload.path.split(/[/\\]/).pop() || payload.path;
}

/** Stable identity for preview reload when the active tab changes. */
function previewIdentity(payload: RightPanelPayload, tabId?: string | null): string {
  if (payload.kind === 'file') return `file:${payload.path}:${tabId ?? ''}`;
  if (payload.kind === 'url') return `url:${payload.browserId || payload.url}:${tabId ?? ''}`;
  if (payload.kind === 'terminal') return `terminal:${payload.terminalId}:${tabId ?? ''}`;
  const d = payload.deliverable;
  return `deliverable:${d.id || d.reference || d.title || 'unknown'}:${tabId ?? ''}`;
}

type PreviewState =
  | { mode: 'loading' }
  | { mode: 'content'; content: string; format: string }
  | { mode: 'image'; src: string; name: string }
  | { mode: 'audio'; src: string; name: string; mimeType: string; size?: number }
  | { mode: 'video'; src: string; name: string; mimeType: string; size?: number }
  | { mode: 'binary'; name: string; reference: string; size?: number; extension?: string }
  | { mode: 'artifact'; summary: string }
  | { mode: 'office'; format: string; streamUrl: string; name: string; size?: number; reference?: string }
  | { mode: 'directory'; path: string; name?: string; entries: DirectoryEntry[] }
  | { mode: 'url'; url: string; browserId?: string }
  | { mode: 'terminal'; terminalId: string; title?: string; cwd?: string }
  | { mode: 'unpreviewable'; reference: string; isDirectory: boolean };

function formatBytes(n?: number): string {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function parentDir(p: string): string {
  const sep = p.includes('\\') ? '\\' : '/';
  const idx = p.lastIndexOf(sep);
  if (idx <= 0) return sep === '/' ? '/' : p.slice(0, 2);
  return p.slice(0, idx);
}

interface SelectionToolbar {
  x: number;
  y: number;
  text: string;
  htmlMeta?: { xpath: string; cssSelector: string };
}

/**
 * Right-side resource panel: previews an agent-generated deliverable or file and
 * lets the user select content to send back to the chat as context.
 * Supports multiple tabs and a fullscreen mode that hides the chat chrome.
 */
export function RightPanel({
  payload,
  onClose,
  width,
  autoFlex = false,
  autoFlexMinWidth,
  onResizeStart,
  onAddToChat,
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
  emptyStateAction,
  fullscreen,
  onToggleFullscreen,
  onBrowserMeta,
  panelMode = 'browser',
  onPanelModeChange,
  onTerminalMeta,
  onOpenUrlFromTerminal,
  onOpenPathFromTerminal,
}: {
  payload: RightPanelPayload;
  onClose: () => void;
  width: number;
  /**
   * Let the flex row own the width (60% of the shared space, chat takes 40%)
   * instead of a pixel value. Used for the auto split: a ratio enforced by CSS
   * cannot disagree with what is on screen, while a width computed from
   * measured container/rail widths can (Owner 2026-11-27: it did — the panel
   * rendered ~50% while the arithmetic believed 60%).
   */
  autoFlex?: boolean;
  /**
   * Min-width for the auto branch — the SAME formula as the drag clamp
   * (`panelMinWidthFor` in lib/rightPanelLayout). LN-19: the old
   * `min-w-[320px]` class was a second, drifting copy of the floor.
   */
  autoFlexMinWidth?: number;
  onResizeStart: (e: React.PointerEvent) => void;
  onAddToChat?: (chip: ChatContextChip) => void;
  tabs?: RightPanelTab[];
  activeTabId?: string | null;
  onSelectTab?: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
  onNewTab?: () => void;
  /**
   * P2-11（review 2026-12-21）：持久化 mode 的池 tabs=0 时（payload 非空但
   * 没有可见标签）内容区是空白。给一个「打开 Terminal / Browser」的空态引导；
   * 调用方传与 onNewTab 相同的动作，面板不造第二个事实源。
   */
  emptyStateAction?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onBrowserMeta?: (browserId: string, meta: { pageId?: number; url?: string; title?: string }) => void;
  panelMode?: RightPanelMode;
  onPanelModeChange?: (mode: RightPanelMode) => void;
  onTerminalMeta?: (terminalId: string, meta: { title?: string; cwd?: string }) => void;
  onOpenUrlFromTerminal?: (url: string) => void;
  onOpenPathFromTerminal?: (path: string) => void;
}) {
  const { t } = useTranslation(['deliverables', 'agent', 'common']);
  const [preview, setPreview] = useState<PreviewState>({ mode: 'loading' });
  // Cursor for in-panel directory navigation (subdirectory / file opened from a
  // directory listing). null = follow the panel payload's own reference.
  const [dirNavPath, setDirNavPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareRecord, setShareRecord] = useState<DeliverableShareRecord | null>(null);
  const [selectionToolbar, setSelectionToolbar] = useState<SelectionToolbar | null>(null);
  const [tabOwners, setTabOwners] = useState<Record<number, TabOwner>>({});
  const [termOwners, setTermOwners] = useState<Record<string, TabOwner>>({});
  const [editorDirty, setEditorDirty] = useState(false);
  /** Visit-history dropdown opened from the panel chrome (file / deliverable modes). */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyItems, setHistoryItems] = useState<BrowserHistoryEntry[]>(() => loadBrowserHistory());
  const layout = useLayout();
  const contentRef = useRef<HTMLDivElement>(null);
  /** W11/LN-17：上一轮的 contentKey —— 区分「换对象」（允许骨架）与「同对象重读」（就地刷新）。 */
  const prevContentKeyRef = useRef<string | null>(null);
  /** W11/LN-17：就地刷新跨越内容替换时要还原的 scrollTop（null = 无需还原）。 */
  const scrollRestoreRef = useRef<number | null>(null);
  const tabStripRef = useRef<HTMLDivElement>(null);
  /** 新建标签按钮的贴边区：溢出时它盖住滚动视口右缘，算滚动量时要扣它的宽度。 */
  const newTabAnchorRef = useRef<HTMLDivElement>(null);
  const historyWrapRef = useRef<HTMLDivElement>(null);
  const activeTabBtnRef = useRef<HTMLButtonElement>(null);
  // LN-18: one confirm per gesture — pointerdown handles the pointer path and this
  // flag makes the follow-up click a no-op; keyboard activation (click with no
  // preceding pointerdown) still runs the full path.
  const tabPointerHandledRef = useRef(false);
  const terminalApiRef = useRef<EmbeddedTerminalApi | null>(null);
  const editorDirtyRef = useRef(false);
  editorDirtyRef.current = editorDirty;

  /**
   * 本地文件自动刷新（Owner 2026-11-08 要求恢复）。
   *
   * 上一版把整套机制删了，代价是「agent 改了磁盘上的文件，右栏还显示旧内容」。
   * 这里重做的三条纪律，正是原来那个 5 秒轮询没有的：
   *   ① **编辑中不刷新** —— 用户正在输入时重读会把他打的字冲掉（最坏的失败方式）；
   *   ② **面板不可见时不探测** —— 后台标签页不该持续读盘；
   *   ③ **只在 mtime/size 真的变了才重读** —— stat 很便宜（几十字节），
   *      重读内容很贵（整份文件 + 重新渲染 Markdown）。
   * 探测失败一律静默：网络/权限抖动不该在界面上闪错误。
   */
  const [reloadNonce, setReloadNonce] = useState(0);
  const probeBaselineRef = useRef<{ mtimeMs?: number; size?: number } | null>(null);

  const confirmLeaveEditor = useCallback(() => {
    return confirmDiscardDirty(
      editorDirtyRef.current,
      t('common:fileEditor.discardConfirm', { defaultValue: 'Discard unsaved changes?' }),
    );
  }, [t]);

  // Keep the chrome dropdown in step with the shared history (records made by the
  // address bar, removes, clear-all, and other windows' writes).
  useEffect(() => subscribeBrowserHistory(setHistoryItems), []);

  // Click-away closes the chrome dropdown (it sits above the preview body, so an
  // outside click is usually "I am done with the menu").
  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (historyWrapRef.current?.contains(target)) return;
      setHistoryOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [historyOpen]);

  // Directory listings open files / subfolders *inside* the current tab, so no
  // `openRightPanel` call happens and the visit history would otherwise skip
  // them. Recording every in-panel navigation keeps the list equal to what was
  // actually read.
  useEffect(() => {
    if (!dirNavPath) return;
    const visit = historyVisitForPanel({
      kind: 'file',
      path: dirNavPath,
      title: dirNavPath.split(/[/\\]/).pop() || dirNavPath,
    });
    if (visit) recordHistoryVisit(visit);
  }, [dirNavPath]);

  // Hydrate + live-update which agent currently owns each embedded-browser pageId.
  useEffect(() => {
    let cancelled = false;
    void api.browser.tabOwnership().then(res => {
      if (cancelled) return;
      const next: Record<number, TabOwner> = {};
      for (const row of res.ownership ?? []) {
        next[row.pageId] = { agentId: row.agentId, agentName: row.agentName || row.agentId };
      }
      setTabOwners(next);
    }).catch(() => { /* endpoint may be unavailable in preview */ });

    const unsub = wsClient.on('ui:browser_ownership', (event) => {
      const p = event.payload as {
        action?: 'claimed' | 'released';
        pageId?: number;
        agentId?: string | null;
        agentName?: string | null;
      };
      if (typeof p.pageId !== 'number') return;
      setTabOwners(prev => {
        if (p.action === 'released' || !p.agentId) {
          if (!(p.pageId! in prev)) return prev;
          const next = { ...prev };
          delete next[p.pageId!];
          return next;
        }
        return {
          ...prev,
          [p.pageId!]: { agentId: p.agentId, agentName: p.agentName || p.agentId },
        };
      });
    });
    return () => { cancelled = true; unsub(); };
  }, []);

  // Terminal session ownership badges.
  useEffect(() => {
    let cancelled = false;
    void api.terminal?.sessionOwnership?.().then(res => {
      if (cancelled) return;
      const next: Record<string, TabOwner> = {};
      for (const row of res.ownership ?? []) {
        next[row.terminalId] = { agentId: row.agentId, agentName: row.agentName || row.agentId };
      }
      setTermOwners(next);
    }).catch(() => { /* optional */ });

    const unsub = wsClient.on('ui:terminal_ownership', (event) => {
      const p = event.payload as {
        action?: 'claimed' | 'released';
        terminalId?: string;
        agentId?: string | null;
        agentName?: string | null;
      };
      if (typeof p.terminalId !== 'string') return;
      setTermOwners(prev => {
        if (p.action === 'released' || !p.agentId) {
          if (!(p.terminalId! in prev)) return prev;
          const next = { ...prev };
          delete next[p.terminalId!];
          return next;
        }
        return {
          ...prev,
          [p.terminalId!]: { agentId: p.agentId, agentName: p.agentName || p.agentId },
        };
      });
    });
    return () => { cancelled = true; unsub(); };
  }, []);

  const reference = payloadReference(payload);
  const title = payloadTitle(payload);
  // When the user navigates inside a directory listing, `dirNavPath` takes over
  // from the payload reference (subdirectory or file opened from the preview).
  const activePath = dirNavPath ?? reference;
  // Show tabs in the chrome row when present (browser-style). Panel × collapses the panel.
  const showTabs = (tabs?.length ?? 0) >= 1;
  const contentKey = previewIdentity(payload, activeTabId);

  // Keep the active tab in view (new tabs open on the left; selecting an
  // off-screen tab also scrolls it into the strip).
  //
  // 不用 scrollIntoView：新建按钮是 sticky 覆盖层，浏览器不知道它遮住了滚动视口右缘，
  // `inline: 'nearest'` 会把标签停在按钮底下（点开一个新标签却看不见它）。
  // 偏移量由纯函数算（lib/tabStripScroll.ts），几何判断可单独单测。
  useEffect(() => {
    if (!activeTabId) return;
    const btn = activeTabBtnRef.current;
    const strip = tabStripRef.current;
    if (!btn || !strip) return;
    const id = requestAnimationFrame(() => {
      const stripRect = strip.getBoundingClientRect();
      const btnRect = btn.getBoundingClientRect();
      const delta = activeTabScrollDelta({
        stripLeft: stripRect.left,
        stripRight: stripRect.right,
        tabLeft: btnRect.left,
        tabRight: btnRect.right,
        reserved: newTabAnchorRef.current?.offsetWidth ?? 0,
      });
      if (delta !== 0) strip.scrollBy({ left: delta, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(id);
  }, [activeTabId, tabs?.length]);

  // W13/LN-18: Escape goes through the shared stack so a modal/sheet opened ON TOP
  // of the panel dismisses first. The role=dialog guard is belt-and-braces for any
  // overlay not yet migrated to the stack — while a dialog is open above, Escape
  // must not ALSO collapse the panel (the old global window listener did exactly
  // that, closing two layers with one keypress).
  // W50（Owner 2026-12-08）：Esc 不再关闭右侧栏。
  //
  // 面板是**稳定的工作区状态**，不是「进行中的一步操作」。Esc 的语义是取消当前这步
  // （关下拉 / 退出行内编辑 / 退出输入态），不是把用户正在看的东西整个收走。
  //
  // 旧实现 active 恒为 true，于是只要面板开着，任何一次 Esc 都会走 onClose()。
  // 更糟的是这个 hook 跑在 capture 阶段并 stopPropagation —— 它会把 Esc 从
  // 输入框自己的 Escape→blur（W49 的「退出输入模式」）手里抢走，导致那条
  // 快捷键在右侧栏打开时静默失效。
  //
  // 现在只在**全屏**时接管：全屏是一种模式，Esc 退出模式是合理的。
  useEscapeDismiss(!!fullscreen, () => {
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    if (!confirmLeaveEditor()) return;
    if (fullscreen && onToggleFullscreen) onToggleFullscreen();
  });

  useEffect(() => {
    let cancelled = false;
    // W11/LN-17：「刷新」≠「重新打开」。同一 contentKey 下只有 reloadNonce 在变
    // （自动探测到 mtime/size 变化），那是 refresh-in-place：旧内容留在屏幕上，
    // 新内容到达后原子替换；只有切换 tab/文件（identity 变化）才允许进骨架。
    const loadIntent = decidePreviewLoad(prevContentKeyRef.current, contentKey);
    prevContentKeyRef.current = contentKey;
    setSelectionToolbar(null);
    setEditorDirty(false);
    setShareRecord(null);

    // URL / terminal tabs switch instantly — do not flash a shared "loading" skeleton.
    if (payload.kind === 'url') {
      setPreview({ mode: 'url', url: payload.url, browserId: payload.browserId });
      return () => { cancelled = true; };
    }
    if (payload.kind === 'terminal') {
      setPreview({
        mode: 'terminal',
        terminalId: payload.terminalId,
        title: payload.title,
        cwd: payload.cwd,
      });
      return () => { cancelled = true; };
    }
    if (isUrl(reference)) {
      setPreview({ mode: 'url', url: reference });
      return () => { cancelled = true; };
    }

    if (shouldEnterLoadingState(loadIntent)) setPreview({ mode: 'loading' });
    else scrollRestoreRef.current = captureScrollTop(contentRef.current);

    // 媒体 / 文档类预览走 streamUrl：URL 不变时浏览器会直接用缓存，
    // 于是「文件内容变了但右栏还是旧的」。reloadNonce 是打断缓存的那个变量。
    const withNonce = (u: string) =>
      reloadNonce ? `${u}${u.includes('?') ? '&' : '?'}_v=${reloadNonce}` : u;

    // Builder artifacts have no file body — surface the summary + open-in-page.
    if (payload.kind === 'deliverable' && payload.deliverable.artifactType && payload.deliverable.artifactData) {
      setPreview({ mode: 'artifact', summary: payload.deliverable.summary || payload.deliverable.title || '' });
      return () => { cancelled = true; };
    }
    if (!activePath) {
      setPreview({ mode: 'unpreviewable', reference: '', isDirectory: false });
      return () => { cancelled = true; };
    }

    api.files.preview(activePath).then((resp) => {
      if (cancelled) return;
      if (resp.type === 'directory' && Array.isArray(resp.entries)) {
        setPreview({ mode: 'directory', path: resp.path!, name: resp.name, entries: resp.entries });
        return;
      }
      if (resp.type === 'image') {
        // Prefer stream URL (works for large webp/png); fall back to legacy base64 content.
        const src = resp.content
          ? `data:${resp.mimeType || 'image/png'};base64,${resp.content}`
          : withNonce(resp.streamUrl
            || (resp.path ? api.files.streamUrl(resp.path) : api.files.streamUrl(activePath)));
        setPreview({ mode: 'image', src, name: resp.name || title });
        return;
      }
      if (resp.type === 'audio') {
        const src = withNonce(resp.streamUrl
          || (resp.path ? api.files.streamUrl(resp.path) : api.files.streamUrl(activePath)));
        setPreview({ mode: 'audio', src, name: resp.name || title, mimeType: resp.mimeType || 'audio/mpeg', size: resp.size });
        return;
      }
      if (resp.type === 'video') {
        const src = withNonce(resp.streamUrl
          || (resp.path ? api.files.streamUrl(resp.path) : api.files.streamUrl(activePath)));
        setPreview({ mode: 'video', src, name: resp.name || title, mimeType: resp.mimeType || 'video/mp4', size: resp.size });
        return;
      }
      if (resp.type === 'binary') {
        setPreview({
          mode: 'binary',
          name: resp.name || title,
          reference: resp.path || activePath,
          size: resp.size,
          extension: resp.extension,
        });
        return;
      }
      if (resp.type === 'office') {
        const src = withNonce(resp.streamUrl
          || (resp.path ? api.files.streamUrl(resp.path) : api.files.streamUrl(activePath)));
        setPreview({
          mode: 'office',
          format: resp.format || String(resp.extension || '').replace(/^\./, '') || 'pdf',
          streamUrl: src,
          name: resp.name || title,
          size: resp.size,
          reference: resp.path || activePath,
        });
        return;
      }
      if (typeof resp.content !== 'string') {
        setPreview({ mode: 'unpreviewable', reference: activePath, isDirectory: false });
        return;
      }
      const format = resolveFormat({
        format: payload.kind === 'deliverable' ? payload.deliverable.format : undefined,
        reference,
        content: resp.content,
      });
      setPreview({ mode: 'content', content: resp.content, format });
    }).catch(() => {
      if (cancelled) return;
      // 刷新失败 ≠ 不可预览：就地刷新时保留旧内容，不要把用户正在读的东西清掉。
      if (shouldKeepContentOnError(loadIntent)) return;
      setPreview({ mode: 'unpreviewable', reference: activePath, isDirectory: false });
    });

    return () => { cancelled = true; };
  // Reload whenever the active tab / preview identity changes — not just payload
  // object identity (which can be sticky across tab clicks in some open paths).
  // `reloadNonce` 是唯一的「内容变了」信号：只由自动刷新探测（mtime/size 变化）递增。
  }, [contentKey, payload, activePath, reference, title, reloadNonce]);

  // W11/LN-17：就地刷新的新内容落地后还原滚动位置（layout 阶段，不闪一帧到顶部）。
  useLayoutEffect(() => {
    if (restoreScrollTop(contentRef.current, scrollRestoreRef.current)) {
      scrollRestoreRef.current = null;
    }
  }, [preview]);

  // ─── 本地文件自动刷新：探测 mtime/size，变了才重读 ────────────────────────────
  useEffect(() => {
    probeBaselineRef.current = null;   // 换文件/换 tab = 换基线
    // 能不能探测由纯函数回答（编辑中 / 不可见 / URL / 非文件类）。
    // 这里只判断「是否可能有本地路径」，避免无意义的定时器。
    if (!activePath || isUrl(activePath)) return;
    if (payload.kind !== 'file' && payload.kind !== 'deliverable') return;

    let stopped = false;
    const probe = async () => {
      if (stopped) return;
      const allowed = shouldProbeFileRefresh({
        kind: payload.kind,
        hasPath: true,
        isUrlReference: false,
        editorDirty: editorDirtyRef.current,
        visibility: document.visibilityState,
      });
      if (!allowed) return;
      try {
        const st = await api.files.stat(activePath);
        if (stopped || !st.exists) return;
        const base = probeBaselineRef.current;
        probeBaselineRef.current = { mtimeMs: st.mtimeMs, size: st.size };
        if (hasFileChanged(base, { mtimeMs: st.mtimeMs, size: st.size })) {
          setReloadNonce(n => n + 1);                      // 真变了才重读
        }
      } catch {
        /* 探测失败静默：下一轮再试 */
      }
    };

    void probe();
    const timer = window.setInterval(() => { void probe(); }, FILE_AUTO_REFRESH_MS);
    const onWake = () => { void probe(); };               // 切回来立刻对一次
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [activePath, payload.kind, contentKey]);

  // Reset in-panel directory navigation when the payload / active tab changes.
  useEffect(() => { setDirNavPath(null); setHistoryOpen(false); }, [contentKey]);

  const sourceLabel = title || activePath;

  const buildChip = useCallback((text: string, htmlMeta?: { xpath: string; cssSelector: string }): ChatContextChip => {
    // The label is a one-line title: a terminal selection can span lines, and the
    // composer draws this label as literal text inside the textarea.
    const flat = oneLineLabel(text);
    const short = flat.length > 40 ? `${flat.slice(0, 24)}…${flat.slice(-12)}` : flat;
    if (htmlMeta) {
      return {
        kind: 'web',
        label: `🌐 ${short}`,
        content: [
          `[html-selection]`,
          `Text: "${text}"`,
          `CSS Selector: ${htmlMeta.cssSelector}`,
          `XPath: ${htmlMeta.xpath}`,
          reference ? `File: ${reference}` : '',
        ].filter(Boolean).join('\n'),
      };
    }
    if (payload.kind === 'terminal') {
      return {
        kind: 'terminal',
        label: `⌘ ${short}`,
        content: [
          `[terminal-selection]`,
          `Terminal: ${payload.title || 'Terminal'} (${payload.terminalId})`,
          payload.cwd ? `Cwd: ${payload.cwd}` : '',
          '"""',
          text,
          '"""',
        ].filter(Boolean).join('\n'),
      };
    }
    return {
      kind: 'selection',
      label: `“${short}”`,
      content: `${t('deliverables:chat.selectedFrom', { defaultValue: 'Selected from' })} ${sourceLabel}:\n\n"""\n${text}\n"""`,
    };
  }, [reference, sourceLabel, t, payload]);

  const commitSelection = useCallback((text: string, htmlMeta?: { xpath: string; cssSelector: string }) => {
    if (!text.trim() || !onAddToChat) return;
    onAddToChat(buildChip(text.trim(), htmlMeta));
    setSelectionToolbar(null);
    window.getSelection()?.removeAllRanges();
    terminalApiRef.current?.clearSelection();
  }, [onAddToChat, buildChip]);

  const addRecentTerminalOutput = useCallback(async () => {
    if (!onAddToChat || payload.kind !== 'terminal') return;
    const text = (await terminalApiRef.current?.getRecentOutput(80))?.trim();
    if (!text) return;
    const flat = oneLineLabel(text);
    const short = flat.length > 40 ? `${flat.slice(0, 24)}…${flat.slice(-12)}` : flat;
    onAddToChat({
      kind: 'terminal',
      label: `⌘ ${short}`,
      content: [
        `[terminal-output]`,
        `Terminal: ${payload.title || 'Terminal'} (${payload.terminalId})`,
        payload.cwd ? `Cwd: ${payload.cwd}` : '',
        '"""',
        text,
        '"""',
      ].filter(Boolean).join('\n'),
    });
  }, [onAddToChat, payload]);

  // Cmd/Ctrl+Shift+A → add terminal selection to chat
  useEffect(() => {
    if (payload.kind !== 'terminal' || !onAddToChat) return;
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
      if (!mod || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== 'a') return;
      const sel = terminalApiRef.current?.getSelection()?.trim();
      if (!sel) return;
      e.preventDefault();
      commitSelection(sel);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [payload.kind, onAddToChat, commitSelection]);

  const handleHtmlSelection = useCallback((data: HtmlSelectionData) => {
    if (!data.text.trim() || !onAddToChat) return;
    const iframeRect = contentRef.current?.querySelector('iframe')?.getBoundingClientRect();
    const x = (iframeRect?.left ?? 0) + data.rect.x + data.rect.width / 2;
    const y = (iframeRect?.top ?? 0) + data.rect.y;
    setSelectionToolbar({ x, y, text: data.text, htmlMeta: { xpath: data.xpath, cssSelector: data.cssSelector } });
  }, [onAddToChat]);

  // Plain-text selection inside markdown/text/json previews.
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !onAddToChat) return;
    const onMouseUp = () => {
      requestAnimationFrame(() => {
        const sel = window.getSelection();
        const text = sel?.toString().trim();
        if (!text || !sel?.rangeCount) { setSelectionToolbar(null); return; }
        const range = sel.getRangeAt(0);
        if (!el.contains(range.commonAncestorContainer)) { setSelectionToolbar(null); return; }
        const rect = range.getBoundingClientRect();
        setSelectionToolbar({ x: rect.left + rect.width / 2, y: rect.top, text });
      });
    };
    const onMouseDown = (e: MouseEvent) => {
      const toolbar = document.getElementById('right-panel-selection-toolbar');
      if (toolbar && toolbar.contains(e.target as Node)) return;
      setSelectionToolbar(null);
    };
    el.addEventListener('mouseup', onMouseUp);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      el.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [onAddToChat, preview.mode]);

  const reveal = () => { api.files.reveal(activePath || reference).catch(() => {}); };
  const copyPath = () => {
    navigator.clipboard?.writeText(activePath || reference).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  /**
   * 「发送给对话」上下文标签（右侧栏预览 → 聊天输入框顶部）。
   * 与产出物页右下角 FAB 行为一致：把当前正在看的文件 / 产出物本身作为上下文，
   * 让 agent 明确知道「现在讨论的是哪个文件」，而不是把正文塞进输入框。
   * 仅在有真实本地路径时提供 —— URL 预览（网页）没有可引用的文件路径，不显示入口。
   */
  const chatContextChip = useMemo<ChatContextChip | null>(() => {
    if (!onAddToChat) return null;
    const path = activePath || reference;
    if (payload.kind === 'deliverable') {
      const d = payload.deliverable;
      if (!d.id && !d.reference) return null;
      const name = title || d.title || d.reference || d.id;
      const short = name.length > 40 ? `${name.slice(0, 24)}…${name.slice(-12)}` : name;
      return {
        kind: 'deliverable',
        label: `📄 ${short}`,
        content: [
          '[deliverable]',
          d.id ? `ID: ${d.id}` : '',
          d.title ? `Title: ${d.title}` : '',
          d.reference ? `Reference: ${d.reference}` : '',
          d.taskId ? `Task: ${d.taskId}` : '',
          d.projectId ? `Project: ${d.projectId}` : '',
        ].filter(Boolean).join('\n'),
      };
    }
    if (payload.kind === 'file') {
      if (!path || isUrl(path)) return null;
      const name = title || path.split(/[/\\]/).pop() || path;
      const short = name.length > 40 ? `${name.slice(0, 24)}…${name.slice(-12)}` : name;
      return {
        kind: 'file',
        label: `📄 ${short}`,
        content: [
          '[file]',
          `Path: ${path}`,
          preview.mode === 'content' && preview.format ? `Format: ${preview.format}` : '',
        ].filter(Boolean).join('\n'),
      };
    }
    return null;
  }, [onAddToChat, payload, activePath, reference, title, preview]);

  // Explicit "pin this page to the conversation" (P3: context only ever comes
  // from a user action, never derived from what is on screen).
  const urlPinChip = useMemo<ChatContextChip | null>(() => {
    if (!onAddToChat || payload.kind !== 'url') return null;
    const ctx = buildPanelChatContext(payload, panelMode);
    return ctx ? { kind: ctx.chip.kind, label: ctx.chip.label, content: ctx.chip.content } : null;
  }, [onAddToChat, payload, panelMode]);

  const [chipAdded, setChipAdded] = useState(false);
  const addContextToChat = useCallback(() => {
    if (!chatContextChip) return;
    onAddToChat?.(chatContextChip);
    // 轻量反馈：标签加在输入框上方（面板外），按钮自己变绿提示"已加入"。
    setChipAdded(true);
    setTimeout(() => setChipAdded(false), 1200);
  }, [chatContextChip, onAddToChat]);

  /**
   * 面板渲染不了的内容 → 用系统应用打开（二进制 / 不可预览）。
   *
   * Owner 2026-12-14 口径：「在产出物页面打开 / 在系统浏览器打开」这种按钮没必要存在——
   * 面板本身就是那份内容。所以：
   *   · 产出物外跳（navBus → 产出物页面）删掉；面板能看的（markdown / 代码 / 图片 / office / artifact）
   *     也不再给外部打开；
   *   · 只有面板确实渲染不了的格式（binary / unpreviewable，如 pdf、zip）保留「用系统应用打开」，
   *     那是用户看到内容的唯一出口。
   */
  const openExternally = useCallback(async () => {
    if (payload.kind === 'deliverable') {
      const target = payload.deliverable.reference;
      if (!target) return;
      if (/^https?:\/\//i.test(target) || /^file:\/\//i.test(target)) {
        openExternal(target);
        return;
      }
      await api.system.openPath(target).catch(() => openExternal(toFileUrl(target)));
      return;
    }

    if (payload.kind === 'url') {
      let target = payload.url;
      if (payload.browserId && window.markusDesktop?.browser) {
        try {
          const s = await window.markusDesktop.browser.getState(payload.browserId);
          if (s.ok) {
            if (s.directoryPath) {
              await api.system.openPath(s.directoryPath).catch(() => api.files.reveal(s.directoryPath!));
              return;
            }
            if (s.url && s.url !== 'about:blank') target = s.url;
          }
        } catch { /* fall through with payload.url */ }
      }
      if (!target || target === 'about:blank') return;
      if (/^https?:\/\//i.test(target) || /^file:\/\//i.test(target)) {
        openExternal(target);
        return;
      }
      // Local path typed into the address bar
      await api.system.openPath(target).catch(() => openExternal(toFileUrl(target)));
      return;
    }

    // file
    if (payload.kind !== 'file') return;
    const path = payload.path;
    if (!path) return;
    if (/^https?:\/\//i.test(path) || /^file:\/\//i.test(path)) {
      openExternal(path);
      return;
    }
    await api.system.openPath(path).catch(() => openExternal(toFileUrl(path)));
  }, [payload]);

  // 只有「面板自己渲不出来」的内容才需要系统应用兜底（唯一能看到内容的出口）。
  const canOpenExternally = (preview.mode === 'binary' || preview.mode === 'unpreviewable')
    && (payload.kind === 'file' || payload.kind === 'deliverable')
    && !!reference;

  const openExternallyTitle = t('common:openWithSystemApp', { defaultValue: '用系统应用打开' });

  // Local path that can be revealed in Finder / Explorer (not a remote URL / embedded browser).
  const canRevealInFileBrowser = !!reference && !isUrl(reference)
    && (payload.kind === 'file' || payload.kind === 'deliverable');

  // 分享到 Hub：仅产出物「文件」（reference 指向存在的本地文件）可用；URL / 目录 / builder 产物不可。
  // 且格式必须命中分享白名单（markdown / html）——非文本格式分享即发布，公开页无法正确展示，
  // 服务端也会 400 拒绝，所以客户端直接不提供入口。
  const canShare = payload.kind === 'deliverable'
    && payload.deliverable.type === 'file'
    && !!reference
    && !isUrl(reference)
    && !payload.deliverable.artifactType
    && canShareDeliverableFormat(payload.deliverable.format);

  // 供分享弹窗回显的产出物（用本地分享状态覆盖初始字段，随分享/轮询/revoke 更新）。
  const shareItem = payload.kind === 'deliverable'
    ? {
        ...payload.deliverable,
        hubShareId: shareRecord?.id ?? payload.deliverable.hubShareId ?? null,
        shareStatus: shareRecord?.status ?? payload.deliverable.shareStatus ?? null,
        shareUrl: shareRecord?.url ?? payload.deliverable.shareUrl ?? null,
        shareVisibility: shareRecord?.visibility ?? payload.deliverable.shareVisibility ?? null,
      }
    : null;

  const onShareResult = useCallback((r: DeliverableShareRecord) => {
    setShareRecord(r);
  }, []);

  // 右侧栏分享状态同步：与 Deliverables 页一致，周期性从 Hub 拉取当前用户的
  // 全部产出物分享状态，把 moderationStatus（pending/published/rejected/revoked）
  // 映射回右侧栏按钮/徽标（shareRecord → shareItem），并回写本地 DB。
  // 这样管理员在 Hub 批准/拒绝后，右侧栏在不重新打开弹窗的情况下也能自动更新，
  // 重开 tab / 重启应用后也能从 Hub 恢复正确状态（不再退回「未分享」）。
  const shareSyncService = useMemo(
    () => createDeliverableShareService(getHubToken, hubApi.getUrl()),
    [],
  );

  const shareSyncDeliverableId = payload.kind === 'deliverable' ? payload.deliverable.id : null;

  useEffect(() => {
    if (!shareSyncDeliverableId) return;
    if (!getHubToken()) return; // 未登录 Hub 不轮询
    let cancelled = false;
    const run = async () => {
      try {
        const records = await shareSyncService.listMine();
        if (cancelled) return;
        // 按 hubShareId 或本地 id 匹配当前展示的产出物
        const snapshot = payload.kind === 'deliverable' ? payload.deliverable : null;
        if (!snapshot) return;
        const match = (snapshot.hubShareId && records.find(r => r.id === snapshot.hubShareId))
          || records.find(r => r.localId === snapshot.id);
        if (!match) return;
        setShareRecord(prev => (prev && prev.id === match.id && prev.status === match.status ? prev : match));
        // 回写本地 DB（静默，仅当快照字段缺失/变化时写；失败下轮重试）
        const patch = {
          hubShareId: snapshot.hubShareId ?? match.id ?? null,
          shareStatus: match.status ?? null,
          shareUrl: match.url ?? null,
          shareVisibility: snapshot.shareVisibility ?? match.visibility ?? null,
        };
        const changed = snapshot.shareStatus !== patch.shareStatus
          || snapshot.hubShareId !== patch.hubShareId
          || snapshot.shareUrl !== patch.shareUrl
          || snapshot.shareVisibility !== patch.shareVisibility;
        if (changed && snapshot.id) {
          void api.deliverables.update(snapshot.id, patch).catch((err) => {
            console.warn('[right-panel] Hub 分享状态本地持久化失败:', err);
          });
        }
      } catch {
        /* Hub 未就绪/网络失败：静默，下轮重试 */
      }
    };
    run();
    const timer = setInterval(run, 30000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [shareSyncService, shareSyncDeliverableId, payload]);

  const shareStatus = shareItem?.shareStatus ?? null;

  // 地址栏**里面**的按键（贴着路径、与「这份内容」相关）：分享 / 用系统应用打开 / 复制路径 / 打开目录。
  // Owner 2026-12-14 口径：「复制路径、打开目录应该在地址栏里面，只有 add to chat 在地址栏右侧，这样好区分。」
  const fileInlineActions = (canShare || canOpenExternally || canRevealInFileBrowser) ? (
    <>
      {canShare && (
        <button
          type="button"
          onClick={() => setShareOpen(true)}
          title={t('deliverables:share.title', { defaultValue: '分享到 Markus Hub' })}
          aria-label={t('deliverables:share.title', { defaultValue: '分享到 Markus Hub' })}
          className={`relative w-6 h-6 flex items-center justify-center rounded transition-colors ${
            shareStatus === 'published'
              ? 'text-green-500 hover:text-green-400'
              : shareStatus === 'pending_review'
                ? 'text-amber-500 hover:text-amber-400'
                : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'
          }`}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" /><line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
          </svg>
          {(shareStatus === 'published' || shareStatus === 'pending_review' || shareStatus === 'rejected') && (
            <span
              className={`absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full border border-surface-primary ${
                shareStatus === 'published'
                  ? 'bg-green-500'
                  : shareStatus === 'pending_review'
                    ? 'bg-amber-500'
                    : 'bg-red-500'
              }`}
              aria-hidden
            />
          )}
        </button>
      )}
      {canOpenExternally && (
        <button
          type="button"
          onClick={() => { void openExternally(); }}
          title={openExternallyTitle}
          aria-label={openExternallyTitle}
          className="w-6 h-6 flex items-center justify-center rounded transition-colors text-fg-tertiary hover:text-fg-primary hover:bg-surface-elevated"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" />
          </svg>
        </button>
      )}
      {/* 路径类按钮：图标就够（在地址栏框内，位置本身就说明它作用于这条路径），
          tooltip / aria-label 保留完整文案 */}
      {canRevealInFileBrowser && (
        <button
          type="button"
          onClick={copyPath}
          title={copied ? t('common:copied', { defaultValue: 'Copied' }) : t('common:copyPath', { defaultValue: '复制路径' })}
          aria-label={t('common:copyPath', { defaultValue: '复制路径' })}
          className={`w-6 h-6 flex items-center justify-center rounded transition-colors ${copied ? 'text-green-500' : 'text-fg-tertiary hover:text-fg-primary hover:bg-surface-elevated'}`}
        >
          {copied ? (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
          ) : (
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          )}
        </button>
      )}
      {canRevealInFileBrowser && (
        <button
          type="button"
          onClick={reveal}
          title={t('common:openFolder', { defaultValue: '打开目录' })}
          aria-label={t('common:openFolder', { defaultValue: '打开目录' })}
          className="w-6 h-6 flex items-center justify-center rounded transition-colors text-fg-tertiary hover:text-fg-primary hover:bg-surface-elevated"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
        </button>
      )}
    </>
  ) : null;

  // 地址栏**外面**右侧：只放与路径无关的对话动作（加入对话）。
  const fileChatAction = (chatContextChip && onAddToChat) ? (
    <button
      type="button"
      onClick={addContextToChat}
      title={chipAdded
        ? t('common:addedToChat', { defaultValue: 'Added to chat' })
        : payload.kind === 'deliverable'
          ? t('common:addDeliverableToChat', { defaultValue: 'Add deliverable to chat' })
          : t('common:addFilePathToChat', { defaultValue: 'Add file path to chat' })}
      aria-label={payload.kind === 'deliverable'
        ? t('common:addDeliverableToChat', { defaultValue: 'Add deliverable to chat' })
        : t('common:addFilePathToChat', { defaultValue: 'Add file path to chat' })}
      className={`inline-flex items-center gap-1 px-2 h-7 rounded-md text-[11px] font-medium transition-colors ${
        chipAdded ? 'bg-green-500/10 text-green-500' : 'bg-brand-500/10 text-brand-500 hover:bg-brand-500/20'
      }`}
    >
      {chipAdded ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h6" />
          <line x1="17" y1="3" x2="17" y2="9" /><line x1="14" y1="6" x2="20" y2="6" />
        </svg>
      )}
      <span>{chipAdded
        ? t('common:addedToChat', { defaultValue: '已加入' })
        : t('common:addToChatShort', { defaultValue: '加入对话' })}</span>
    </button>
  ) : null;

  // 本地文件 / 产出物（磁盘上的东西）也有地址栏：显示当前路径，可复制可编辑，回车切到该路径。
  // 目录模式下显示当前浏览的目录；其余模式显示当前文件。非路径型内容（网页 / 终端 / 纯摘要）不出。
  const fileAddressPath = preview.mode === 'directory' ? preview.path : activePath;
  const showFileAddressBar = (payload.kind === 'file' || payload.kind === 'deliverable')
    && !!reference && !isUrl(reference) && preview.mode !== 'artifact';

  return (
    <>
      {/* Resize handle (drag left edge) — hidden in fullscreen.
          这也是聊天区与右栏之间**唯一**的分割线（Owner 2026-11-28）：常显，且从顶部纵贯到底。 */}
      {!fullscreen && (
        <div
          data-panel-divider
          className="w-1.5 cursor-col-resize touch-none shrink-0 group relative z-10 flex items-stretch justify-center"
          onPointerDown={onResizeStart}
        >
          <div className="w-px h-full bg-border-default group-hover:bg-fg-tertiary group-active:bg-brand-500 transition-colors" />
        </div>
      )}

      <div
        className={`bg-surface-primary flex flex-col overflow-hidden ${
          fullscreen ? 'flex-1 min-w-0' : autoFlex ? 'basis-0 grow-[6] shrink' : 'shrink-0'
        }`}
        style={fullscreen ? undefined : autoFlex ? { minWidth: autoFlexMinWidth } : { width }}
        data-right-panel
      >
        {/* Single chrome row: tabs (or title) + panel actions — saves a header band.
            z-20 keeps chrome above panel content; native views still paint above HTML
            but must be bounds-synced only to the host below this header.
            没有 border-b：顶部图标行与主体之间不留横线，整个右栏只有左侧一条竖直分隔线
            （Owner 2026-11-28）。 */}
        <header data-electron-drag className="electron-mac-top-safe relative z-20 flex items-center gap-1 pl-1.5 pr-1.5 pt-3 pb-3 shrink-0 bg-surface-primary">
          {/* Mode switcher: Browser (globe) / Terminal (command) */}
          {onPanelModeChange && (
            <div data-no-drag className="shrink-0 flex items-center gap-0.5 pr-1 border-r border-border-default/60">
              <button
                type="button"
                onClick={() => onPanelModeChange('browser')}
                title={t('common:browserMode', { defaultValue: 'Browser' })}
                aria-label={t('common:browserMode', { defaultValue: 'Browser' })}
                aria-pressed={panelMode === 'browser'}
                className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors ${
                  panelMode === 'browser'
                    ? `${SELECTED_SURFACE} text-brand-500`
                    : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'
                }`}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" /><line x1="2" y1="12" x2="22" y2="12" />
                  <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => onPanelModeChange('terminal')}
                title={t('common:terminalMode', { defaultValue: 'Terminal' })}
                aria-label={t('common:terminalMode', { defaultValue: 'Terminal' })}
                aria-pressed={panelMode === 'terminal'}
                className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors ${
                  panelMode === 'terminal'
                    ? `${SELECTED_SURFACE} text-brand-500`
                    : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'
                }`}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
                </svg>
              </button>
            </div>
          )}
          {/* 标签区 = 「居中的标签行」+「贴底的滚动轨道」。
              轨道绝对定位、不占布局；旧实现把它当流内兄弟，靠 `justify-end` 把它顶到底部，
              代价是标签行在任何时刻都偏离垂直中线（无溢出时更明显：标签行底下白留 6px，
              底边直接贴住分隔线 — Owner 2026-11-28 反馈的「图标不协调」）。
              另：轨道必须自绘，不能用原生滚动条 —— macOS 浮层条会画在标签行内部底边之上，
              点标签下缘就会变成拖拽滚动条（更早的一次误操作根因）。 */}
          {(showTabs || onNewTab) ? (
            <div data-no-drag className="relative flex-1 min-w-0 self-stretch flex flex-col justify-center">
              <div
                ref={tabStripRef}
                role="tablist"
                className="min-w-0 flex flex-nowrap items-center gap-0.5 overflow-x-auto overflow-y-hidden overscroll-x-contain scrollbar-hide"
                onWheel={e => {
                    const el = e.currentTarget;
                    if (el.scrollWidth <= el.clientWidth) return;
                    if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
                    el.scrollLeft += e.deltaY;
                    e.preventDefault();
                  }}
                >
                {tabs?.map(tab => {
                  const active = tab.id === activeTabId;
                  const pageId = tab.payload.kind === 'url' ? tab.payload.pageId : undefined;
                  const termId = tab.payload.kind === 'terminal' ? tab.payload.terminalId : undefined;
                  const owner = pageId != null
                    ? tabOwners[pageId]
                    : (termId ? termOwners[termId] : undefined);
                  const tabTitle = owner
                    ? `${tab.title} — ${t('common:browserTabControlledBy', { name: owner.agentName })}`
                    : tab.title;
                  return (
                    // Sibling buttons (never nest <button>): select + close stay independent.
                    <div
                      key={tab.id}
                      className={`group shrink-0 flex items-center max-w-[200px] rounded-md text-[11px] border transition-colors ${
                        active
                          // 选中态 = 模式按钮同一口径的品牌色底（owner 与否不再改底色，
                          // 「被 agent 控制」靠上方的名字胶囊区分，不靠背景色抢戏）。
                          ? `${SELECTED_SURFACE} border-brand-500/35 text-fg-primary`
                          : owner
                            ? 'border-brand-500/25 text-fg-secondary hover:bg-brand-500/8'
                            : 'border-transparent text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated/50'
                      }`}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        ref={active ? activeTabBtnRef : undefined}
                        className="min-w-0 flex-1 truncate pl-2.5 pr-1 py-1 text-left cursor-pointer flex items-center gap-1"
                        title={tabTitle}
                        onPointerDown={e => {
                          // pointerdown beats click cancellation when native views steal focus.
                          if (e.button !== 0) return;
                          if (tab.id !== activeTabId && !confirmLeaveEditor()) return;
                          tabPointerHandledRef.current = true;
                          onSelectTab?.(tab.id);
                        }}
                        onClick={() => {
                          // LN-18: the click that follows pointerdown is the SAME gesture.
                          if (tabPointerHandledRef.current) { tabPointerHandledRef.current = false; return; }
                          if (tab.id !== activeTabId && !confirmLeaveEditor()) return;
                          onSelectTab?.(tab.id);
                        }}
                      >
                        {owner && (
                          <span
                            className="shrink-0 inline-flex items-center gap-0.5 max-w-[72px] px-1 py-px rounded text-[9px] font-semibold tracking-wide bg-brand-500/20 text-brand-500"
                            title={t('common:browserTabControlledBy', { name: owner.agentName })}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-brand-500 animate-pulse shrink-0" aria-hidden />
                            <span className="truncate">{owner.agentName}</span>
                          </span>
                        )}
                        <span className="truncate min-w-0">{tab.title}</span>
                      </button>
                      {onCloseTab && (
                        <button
                          type="button"
                          onPointerDown={e => {
                            if (e.button !== 0) return;
                            e.preventDefault();
                            e.stopPropagation();
                            if (tab.id === activeTabId && !confirmLeaveEditor()) return;
                            onCloseTab(tab.id);
                          }}
                          onClick={e => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (tab.id === activeTabId && !confirmLeaveEditor()) return;
                            onCloseTab(tab.id);
                          }}
                          className={`shrink-0 mr-1 p-0.5 rounded hover:bg-surface-overlay transition-colors ${
                            active ? 'text-fg-tertiary hover:text-fg-secondary' : 'text-fg-muted hover:text-fg-secondary opacity-70 group-hover:opacity-100'
                          }`}
                          title={t('common:closeTab', { defaultValue: 'Close tab' })}
                          aria-label={t('common:closeTab', { defaultValue: 'Close tab' })}
                        >
                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                        </button>
                      )}
                    </div>
                  );
                })}
                {onNewTab && (
                  // 新建按钮待在标签条**内部**，`sticky right-0`：
                  //   · 标签没占满时 —— 它就是普通行内元素，紧贴着最后一个标签（左侧）；
                  //   · 标签占满开始滚动时 —— 它钉在滚动视口右缘，永远点得到。
                  // 背景必须是不透明的：溢出时标签会从它底下穿过，没背景就会两张皮叠在一起。
                  <div
                    ref={newTabAnchorRef}
                    data-tab-new-tab
                    className="sticky right-0 z-10 shrink-0 flex items-center pl-1 bg-surface-primary"
                  >
                    <button
                      type="button"
                      onClick={onNewTab}
                      className="w-7 h-7 flex items-center justify-center rounded-md text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated/60 transition-colors"
                      title={t('common:newTab', { defaultValue: 'New Tab' })}
                      aria-label={t('common:newTab', { defaultValue: 'New Tab' })}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                      </svg>
                    </button>
                  </div>
                )}
              </div>
              {/* 轨道绝对定位：它不占布局，所以「有/没有溢出」不会把标签行推上推下。
                  放在流内则标签行被它顶到偏离垂直中线 — 与两侧居中的图标对不齐。 */}
              <div className="absolute inset-x-0 bottom-0 pointer-events-none">
                <TabScrollRail scrollRef={tabStripRef} watch={`${tabs?.length ?? 0}:${activeTabId ?? ''}`} />
              </div>
            </div>
          ) : (
            <span className="text-sm font-semibold text-fg-primary truncate flex-1 min-w-0 px-1.5" title={reference || title}>
              {title}
            </span>
          )}

          {/* Panel actions. Local files / deliverables expose neither a manual refresh
              nor an auto-refresh toggle. The preview re-reads on payload / tab change,
              and the probe loop below polls /api/files/stat every FILE_AUTO_REFRESH_MS,
              replacing content in place (no loading skeleton, scroll preserved). */}
          <div data-no-drag data-panel-actions className="shrink-0 flex items-center gap-0.5 pl-1 border-l border-border-default/60">
            {/* 最近访问：文件 / 产出物预览没有地址栏，历史入口在面板操作区。
                url 模式不重复提供 —— 那里的地址栏本身就是入口。 */}
            {(payload.kind === 'file' || payload.kind === 'deliverable') && (
              <div ref={historyWrapRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setHistoryOpen(v => !v)}
                  title={t('common:browserHistoryRecent', { defaultValue: '最近访问' })}
                  aria-label={t('common:browserHistoryRecent', { defaultValue: '最近访问' })}
                  aria-haspopup="listbox"
                  aria-expanded={historyOpen}
                  className={`w-7 h-7 flex items-center justify-center rounded-md transition-colors ${
                    historyOpen ? 'text-brand-500 bg-brand-500/10' : 'text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated'
                  }`}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M3 12a9 9 0 1 0 3-6.7" /><polyline points="3 4 3 10 9 10" /><polyline points="12 8 12 12 15 14" />
                  </svg>
                </button>
                {historyOpen && (
                  <BrowserHistoryMenu
                    items={historyItems}
                    query=""
                    activeIndex={-1}
                    onHover={() => { /* chrome menu has no keyboard highlight */ }}
                    onPick={entry => {
                      setHistoryOpen(false);
                      void reopenHistoryEntry(entry, { openPanel: layout?.openRightPanel });
                    }}
                    onRemove={entry => setHistoryItems(removeHistoryEntry(historyEntryKey(entry)))}
                    onClear={() => { clearBrowserHistory(); setHistoryOpen(false); }}
                    anchorClassName="right-0 top-full mt-1 w-72"
                    keyboardHint={false}
                  />
                )}
              </div>
            )}
            {urlPinChip && onAddToChat && (
              <button
                type="button"
                onClick={() => onAddToChat(urlPinChip)}
                title={t('common:addToChatShort', { defaultValue: '加入对话' })}
                aria-label={t('common:addToChatShort', { defaultValue: '加入对话' })}
                className="w-7 h-7 flex items-center justify-center rounded-md transition-colors text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </button>
            )}
            {payload.kind === 'terminal' && onAddToChat && (
              <button
                type="button"
                onClick={() => { void addRecentTerminalOutput(); }}
                title={t('common:addRecentOutput', { defaultValue: 'Add recent output to chat' })}
                aria-label={t('common:addRecentOutput', { defaultValue: 'Add recent output to chat' })}
                className="w-7 h-7 flex items-center justify-center rounded-md transition-colors text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </button>
            )}
            {onToggleFullscreen && (
              <button
                onClick={onToggleFullscreen}
                title={fullscreen
                  ? t('common:exitFullscreen', { defaultValue: 'Exit fullscreen' })
                  : t('common:fullscreen', { defaultValue: 'Fullscreen' })}
                className="w-7 h-7 flex items-center justify-center rounded-md transition-colors text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
              >
                {fullscreen ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" /><line x1="14" y1="10" x2="21" y2="3" /><line x1="3" y1="21" x2="10" y2="14" />
                  </svg>
                ) : (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" /><line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" />
                  </svg>
                )}
              </button>
            )}
            <button
              onClick={() => { if (confirmLeaveEditor()) onClose(); }}
              title={t('common:collapsePanel', { defaultValue: 'Hide panel' })}
              aria-label={t('common:collapsePanel', { defaultValue: 'Hide panel' })}
              className="w-7 h-7 flex items-center justify-center rounded-md transition-colors text-fg-tertiary hover:text-fg-secondary hover:bg-surface-elevated"
            >
              {/* Owner 2026-12-21：与聊天 header 的右栏开闭按钮同形（面板记号），
                  两个按钮同形状——header 打开、面板关闭、互为镜像。
                  Owner 2026-12-22：header 开关字形统一为 18×18 + 右分隔线后，
                  此按钮同形跟随；尺寸保持本行口径（w-7 h-7 / 14px，与模式按钮一致）。 */}
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <line x1="15" y1="3" x2="15" y2="21" />
              </svg>
            </button>
          </div>
        </header>

        {showFileAddressBar && (
          <FilePathBar
            path={fileAddressPath}
            onNavigate={(next) => setDirNavPath(next)}
            inlineActions={fileInlineActions}
            actions={fileChatAction}
          />
        )}

        <div
          key={contentKey}
          className={`flex-1 min-w-0 min-h-0 ${
            preview.mode === 'url' || preview.mode === 'terminal' || preview.mode === 'office' || preview.mode === 'directory'
              || (preview.mode === 'content' && ['code', 'json', 'text', 'markdown', 'html'].includes(preview.format))
              ? 'overflow-hidden p-2 flex flex-col'
              : 'overflow-auto p-4'
          }`}
        >
          {dirNavPath && preview.mode !== 'directory' && preview.mode !== 'loading' && (
            <div className="shrink-0 mb-2">
              <button
                className="inline-flex items-center gap-1 text-xs text-fg-secondary hover:text-brand-500 transition-colors cursor-pointer"
                onClick={() => setDirNavPath(parentDir(activePath))}
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M17 10a.75.75 0 01-.75.75H5.612l4.158 3.96a.75.75 0 11-1.04 1.08l-5.5-5.25a.75.75 0 010-1.08l5.5-5.25a.75.75 0 111.04 1.08L5.612 9.25H16.25A.75.75 0 0117 10z" clipRule="evenodd" />
                </svg>
                {t('deliverables:detail.backToParentFolder')}
              </button>
            </div>
          )}

          {preview.mode === 'loading' && (
            <div className="animate-pulse space-y-3">
              <div className="h-4 bg-surface-overlay/60 rounded w-full" />
              <div className="h-4 bg-surface-overlay/60 rounded w-5/6" />
              <div className="h-32 bg-surface-overlay/40 rounded-lg w-full mt-2" />
              <div className="h-4 bg-surface-overlay/60 rounded w-3/4" />
            </div>
          )}

          {preview.mode === 'image' && (
            <div className="flex flex-col items-center gap-2">
              <img src={preview.src} alt={preview.name} className="max-w-full rounded-lg object-contain" />
              <span className="text-xs text-fg-tertiary">{preview.name}</span>
            </div>
          )}

          {preview.mode === 'audio' && (
            <div className="flex flex-col items-stretch gap-3 py-6">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-xl bg-brand-500/15 text-brand-500 flex items-center justify-center shrink-0">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-fg-primary truncate">{preview.name}</div>
                  <div className="text-[11px] text-fg-tertiary mt-0.5">
                    {preview.mimeType}{preview.size != null ? ` · ${formatBytes(preview.size)}` : ''}
                  </div>
                </div>
              </div>
              <audio controls preload="metadata" src={preview.src} className="w-full" />
            </div>
          )}

          {preview.mode === 'video' && (
            <div className="flex flex-col items-stretch gap-3">
              <video controls preload="metadata" src={preview.src} className="w-full max-h-[70vh] rounded-lg bg-black" />
              <span className="text-xs text-fg-tertiary">{preview.name}{preview.size != null ? ` · ${formatBytes(preview.size)}` : ''}</span>
            </div>
          )}

          {preview.mode === 'binary' && (
            <div className="space-y-4 py-4">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-xl bg-surface-elevated text-fg-tertiary flex items-center justify-center shrink-0 text-xs font-mono uppercase">
                  {(preview.extension || 'file').replace(/^\./, '') || 'file'}
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-fg-primary truncate">{preview.name}</div>
                  <div className="text-[11px] text-fg-tertiary mt-0.5">
                    {t('detail.cannotPreview', { type: 'file', defaultValue: 'This file type cannot be previewed.' })}
                    {preview.size != null ? ` · ${formatBytes(preview.size)}` : ''}
                  </div>
                </div>
              </div>

            </div>
          )}

          {preview.mode === 'office' && (
            <div ref={contentRef} className="flex-1 min-h-0 min-w-0 w-full">
              <OfficePreviewer
                data={{
                  format: preview.format,
                  streamUrl: preview.streamUrl,
                  name: preview.name,
                  size: preview.size,
                }}
                reference={preview.reference}
                onFallback={preview.reference ? () => { void api.files.reveal(preview.reference!); } : undefined}
              />
            </div>
          )}

          {preview.mode === 'content' && (() => {
            const basePath = reference ? reference.replace(/[/\\][^/\\]+$/, '') : undefined;
            const editablePath = reference && !isUrl(reference) ? reference : '';
            const fmt = preview.format;
            if (editablePath && (fmt === 'code' || fmt === 'json' || fmt === 'text')) {
              return (
                <div ref={contentRef} className="flex-1 min-h-0 min-w-0 w-full flex flex-col">
                  <CodeFileEditor
                    path={editablePath}
                    initialContent={preview.content}
                    language={languageFromPath(editablePath, fmt)}
                    onDirtyChange={setEditorDirty}
                  />
                </div>
              );
            }
            if (editablePath && (fmt === 'markdown' || fmt === 'html')) {
              return (
                <div ref={contentRef} className="flex-1 min-h-0 min-w-0 w-full flex flex-col">
                  <FilePreviewEditor
                    path={editablePath}
                    content={preview.content}
                    format={fmt}
                    basePath={basePath}
                    onHtmlSelection={handleHtmlSelection}
                    onDirtyChange={setEditorDirty}
                    copyVariant="preview"
                  />
                </div>
              );
            }
            return (
              <div ref={contentRef} className="min-w-0 max-w-full overflow-auto break-words [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_img]:max-w-full">
                <ContentRenderer
                  content={preview.content}
                  format={fmt}
                  className="text-fg-secondary text-sm"
                  onHtmlSelection={handleHtmlSelection}
                  basePath={basePath}
                  copyVariant="preview"
                />
              </div>
            );
          })()}

          {preview.mode === 'artifact' && (
            <div ref={contentRef} className="min-w-0 max-w-full break-words [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_img]:max-w-full">
              <ContentRenderer content={preview.summary} format="markdown" className="text-fg-secondary text-sm" copyVariant="preview" />
            </div>
          )}

          {preview.mode === 'url' && (
            <div className="flex-1 min-h-0 min-w-0 w-full flex flex-col">
              {/* key forces per-tab React state (address/loading) — native view is already per browserId */}
              <EmbeddedBrowser
                key={preview.browserId || preview.url}
                url={preview.url}
                browserId={preview.browserId}
                className="flex-1 min-h-0"
                onMeta={preview.browserId && onBrowserMeta
                  ? (meta) => onBrowserMeta(preview.browserId!, meta)
                  : undefined}
              />
            </div>
          )}

          {preview.mode === 'terminal' && (
            <div className="flex-1 min-h-0 min-w-0 w-full flex flex-col">
              <EmbeddedTerminal
                key={preview.terminalId}
                terminalId={preview.terminalId}
                title={preview.title}
                cwd={preview.cwd}
                active
                apiRef={terminalApiRef}
                onMeta={onTerminalMeta}
                onOpenUrl={onOpenUrlFromTerminal}
                onOpenPath={onOpenPathFromTerminal}
                onSelection={(sel) => {
                  if (!sel || !onAddToChat) {
                    setSelectionToolbar(null);
                    return;
                  }
                  setSelectionToolbar({ x: sel.x, y: sel.y, text: sel.text });
                }}
              />
            </div>
          )}

          {/* P2-11（review 2026-12-21）：持久化 mode 的池 tabs=0 时（payload 非空
              但没有可见标签）内容区是空白。给一个显式的空态引导按钮；动作由调用方
              传入（与 onNewTab 同一动作），面板不造第二个事实源。 */}
          {emptyStateAction && !tabs?.length && (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center px-6">
              <div className="w-12 h-12 rounded-xl bg-brand-500/15 text-brand-500 flex items-center justify-center">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  <line x1="9" y1="9" x2="15" y2="15" /><line x1="15" y1="9" x2="9" y2="15" />
                </svg>
              </div>
              <p className="text-sm text-fg-secondary">
                {panelMode === 'terminal'
                  ? t('common:noTerminalTabs', { defaultValue: 'No terminal tab open.' })
                  : t('common:noBrowserTabs', { defaultValue: 'No browser tab open.' })}
              </p>
              <button
                type="button"
                onClick={emptyStateAction}
                className="px-4 py-2 text-sm bg-brand-600 hover:bg-brand-500 text-on-brand rounded-lg font-medium transition-colors"
              >
                {panelMode === 'terminal'
                  ? t('common:openTerminalTab', { defaultValue: 'Open terminal' })
                  : t('common:openBrowserTab', { defaultValue: 'Open browser' })}
              </button>
            </div>
          )}

          {preview.mode === 'directory' && (
            <DirectoryPreview
              path={preview.path}
              entries={preview.entries}
              onNavigate={(p) => setDirNavPath(p)}
              onOpenFile={(p) => setDirNavPath(p)}
            />
          )}

          {preview.mode === 'unpreviewable' && (
            <div className="space-y-3">
              <p className="text-sm text-fg-secondary">
                {preview.isDirectory
                  ? t('detail.cannotPreview', { type: 'directory', defaultValue: 'This item cannot be previewed here.' })
                  : t('detail.cannotPreview', { type: 'file', defaultValue: 'This file cannot be previewed here.' })}
              </p>
              {preview.reference && !showFileAddressBar && (
                <p className="text-[11px] font-mono text-fg-tertiary break-all">{preview.reference}</p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Selection toolbar → send to chat */}
      {selectionToolbar && onAddToChat && (
        <div
          id="right-panel-selection-toolbar"
          className="fixed z-50 -translate-x-1/2 -translate-y-full rounded-lg shadow-xl overflow-hidden border border-brand-400/40 bg-brand-600"
          style={{ left: selectionToolbar.x, top: selectionToolbar.y - 8 }}
        >
          <button
            onMouseDown={e => { e.preventDefault(); e.stopPropagation(); commitSelection(selectionToolbar.text, selectionToolbar.htmlMeta); }}
            className="px-3 py-1.5 text-xs font-medium text-on-brand hover:bg-brand-500 transition-colors flex items-center gap-1.5 whitespace-nowrap"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
            {t('deliverables:contextMenu.addToConversation', { defaultValue: 'Add to conversation' })}
          </button>
        </div>
      )}

      {/* 分享产出物到 Hub */}
      {shareOpen && shareItem && (
        <DeliverableShareModal
          item={shareItem}
          onClose={() => setShareOpen(false)}
          onShared={onShareResult}
        />
      )}
    </>
  );
}
