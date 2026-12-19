import { useMemo, useState, useRef, useEffect, useCallback, memo, type ComponentProps } from 'react';
import { Icon } from './Icon.tsx';
import { useTranslation } from 'react-i18next';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkBreaks from 'remark-breaks';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import 'katex/dist/katex.min.css';
import { useLayout } from '../contexts/LayoutContext.tsx';
// W10(MB-1)：窄视口次轴默认值取断点 token 模块（对齐 Tailwind sm=640，不再手写 640）。
import { NARROW_MAX_PX } from '../lib/breakpoints.ts';
import {
  transformOutsideCode, normalizeMathDelimiters, protectCurrencyDollarSigns,
  preprocessMentions, preprocessEntityLinksInCode, preprocessEntityIds,
  autolinkBareUrls,
} from './markdown-utils.ts';
import {
  decodePercentEscapesToUnicode,
  isLocalFilesystemPath,
  normalizeWindowsPathsInMarkdown,
  rehypeSlugifyHeadings,
} from './markdown-links.ts';
import { copyPlainText, copyAsHtml } from './markdown-copy.ts';
import { TypographySettings, loadTypographyConfig, resolveTypographyCSS } from './TypographySettings.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import {
  useMarkdownComponents, ImagePreviewModal,
} from './MarkdownComponents.tsx';
import { streamingMarkdownChunks } from '../lib/streamingMarkdown.ts';

// Re-export for external consumers (e.g. Team.tsx)
export { ImagePreviewModal };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const REMARK_PLUGINS: any[] = [remarkGfm, remarkMath, remarkBreaks];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const REHYPE_PLUGINS: any[] = [
  rehypeSlugifyHeadings,
  [rehypeKatex, { strict: 'ignore' }],
  [rehypeHighlight, { detect: true, ignoreMissing: true }],
];

// 轻管线（W8 稳定窗口）：流式中丢掉 remarkMath/rehypeKatex/rehypeHighlight ——
// 半截公式与代码逐 token 闪动；收尾（streaming=false）后全管线补全。
// remarkGfm/remarkBreaks/slugify 保留：列表与换行结构在流式中不能跳。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const REMARK_PLUGINS_LIGHT: any[] = [remarkGfm, remarkBreaks];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const REHYPE_PLUGINS_LIGHT: any[] = [rehypeSlugifyHeadings];

// URL transform: allow internal entity schemes + local filesystem paths
//
// Note the ordering trap: `mdast-util-to-hast` already ran `normalizeUri()` on this
// destination, so non-ASCII characters arrive percent-encoded (`/…/%E4%B8%80%E5%91%A8…`).
// Passing that straight through made MarkdownImage re-encode it into a double-escaped
// path that no longer exists on disk. Decode it back to the real path first.
export function chatUrlTransform(url: string): string {
  const CUSTOM_URI_SCHEME_RE = /^(deliverable|task|requirement|project|agent|team|workflow):/i;
  if (CUSTOM_URI_SCHEME_RE.test(url)) return url;
  const decoded = decodePercentEscapesToUnicode(url);
  if (isLocalFilesystemPath(decoded)) return decoded;
  return defaultUrlTransform(url);
}

type ReactMarkdownProps = ComponentProps<typeof ReactMarkdown>;

/**
 * A completed Markdown block. Memoized on its source text (and the stable
 * plugin/component references) so a streaming append re-parses only the tail.
 */
const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  text, remarkPlugins, rehypePlugins, components, urlTransform,
}: {
  text: string;
  remarkPlugins: ReactMarkdownProps['remarkPlugins'];
  rehypePlugins: ReactMarkdownProps['rehypePlugins'];
  components: ReactMarkdownProps['components'];
  urlTransform: ReactMarkdownProps['urlTransform'];
}) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
      urlTransform={urlTransform}
    >
      {text}
    </ReactMarkdown>
  );
});

interface Props {
  content: string;
  className?: string;
  /** When provided, @mentions in the text become clickable */
  onMentionClick?: (name: string, event: React.MouseEvent) => void;
  /** Known agent/user names for multi-word mention matching */
  knownNames?: string[];
  /** Base directory for resolving relative image paths */
  basePath?: string;
  /**
   * Copy-button density. Deliberately a caller-supplied fact — see
   * `CopyVariant`. Defaults to `inline` (chat message).
   */
  copyVariant?: CopyVariant;
  /**
   * 流式稳定窗口（W8）：true = 这条消息仍在流式中。两个行为：
   * ① 轻管线 —— 关 katex/highlight，半截公式/代码不逐 token 闪，收尾全管线补全；
   * ② 未闭合 `<thinking>` 尾巴归入 thinking 桶，不再正文↔details 跳。
   * 调用方按身份传：只有紧邻 live delta 的末段正文 / live delta 本身才是
   * streaming（见 AgentMessageBody / ProcessTimeline / StreamingText）。
   */
  streaming?: boolean;
}

/**
 * 上游脏数据有两种标记形（44f588a0 迁移残留，兜历史消息）：
 *   `<thinking>` —— 规范形；
 *   ` thinking`（空格前缀、无 `<`）—— 部分旧上游产物的 legacy 形。
 * 两者都以 `</thinking>` 闭合。本正则只取**成对**块；流式中的未闭合尾巴由
 * `streaming` 参数在下面处理（单写者：分段层已结构化剥离 thinking，这里是
 * 文本路径的兜底，两处不重复解释同一事实）。
 */
const thinkRegex = /(?:<thinking>| thinking)([\s\S]*?)<\/thinking>/g;

function extractThinkBlocks(text: string): { thinking: string[]; rest: string } {
  const thinking: string[] = [];
  let rest = text.replace(thinkRegex, (_match, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) thinking.push(trimmed);
    return '';
  });
  // 未闭合的 `<thinking>` 尾巴一律归桶 —— **不再只在 streaming 时处理**。
  // 回合被中断 / 报错 / 触顶时，收尾那一帧 streaming 已翻成 false，若此时才
  // 只删标签，半截推理会从 <details> 里蹦出来变成正式答复正文（W42）。
  // 只认规范形：legacy ` thinking` 词形在正文里太常见，不能拿来猜未闭合块。
  const unclosed = rest.match(/<thinking>([\s\S]*)$/i);
  if (unclosed) {
    const tail = (unclosed[1] ?? '').trim();
    if (tail) thinking.push(tail);
    rest = rest.slice(0, unclosed.index);
  }
  rest = rest.replace(/<thinking>/gi, '').replace(/<\/thinking>/gi, '');
  return { thinking, rest: rest.trim() };
}

// ─── Copy menu ───────────────────────────────────────────────────────────────

/**
 * Which density the copy button gets — decided by the **call site**, never
 * inferred here.
 *
 *   inline  — one bubble in a long chat scroll. The copy button is a secondary
 *             affordance that repeats N times down the page, so it stays out of
 *             the way until the reader hovers (or tabs into) it: icon only.
 *   preview — a file / deliverable the reader deliberately opened in a panel.
 *             There the copy button *is* the action, so it is always visible,
 *             larger, filled with the theme colour and it says "Copy".
 *
 * Why an explicit parameter instead of "detect whether an ancestor looks like a
 * preview": the call site already knows the fact, and a DOM sniff would be a
 * second writer for it — the exact shape that silently flips when the component
 * is nested one level deeper or rendered in a modal.
 */
export type CopyVariant = 'inline' | 'preview';

/**
 * One row per variant. Both tiers share the same polarity rule — a `bg-brand-*`
 * fill always carries `text-on-brand` (see `--color-on-brand` in index.css), so
 * the mono theme cannot turn either tier white-on-white.
 */
const COPY_VARIANTS: Record<CopyVariant, { wrapper: string; button: string; icon: string; labelled: boolean }> = {
  inline: {
    // W10(MB-4)：触屏没有 hover 状态机——@media (hover:none) 下常显，否则 Android
    // 用户永远够不到复制按钮（iOS 首次 tap 触发 :hover 仅部分缓解，不可靠）。
    wrapper: 'absolute top-1 right-1 z-10 opacity-0 focus-within:opacity-100 group-hover/md:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity',
    button: 'p-1.5 rounded-lg bg-brand-600 text-on-brand hover:bg-brand-500 shadow-sm transition-colors',
    icon: 'w-4 h-4',
    labelled: false,
  },
  preview: {
    wrapper: 'absolute top-2 right-2 z-10',
    button: 'flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-brand-600 text-on-brand hover:bg-brand-500 shadow-md text-xs font-medium transition-colors',
    icon: 'w-4 h-4',
    labelled: true,
  },
};

/** Right padding of the rendered content, so the button never sits on the text. */
const COPY_VARIANT_CONTENT_PADDING: Record<CopyVariant, string> = {
  inline: 'pr-2 sm:pr-8',
  preview: 'pr-2 sm:pr-24',
};

// W10(MB-1)：窄视口次轴默认值从断点 token 模块取值（与 Tailwind sm=640 对齐）。
function useIsNarrow(maxPx = NARROW_MAX_PX) {
  const [narrow, setNarrow] = useState(() => window.innerWidth <= maxPx);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${maxPx}px)`);
    const handler = (e: MediaQueryListEvent) => setNarrow(e.matches);
    mq.addEventListener('change', handler);
    setNarrow(mq.matches);
    return () => mq.removeEventListener('change', handler);
  }, [maxPx]);
  return narrow;
}

function CopyMenu({ content, contentRef, variant }: {
  content: string;
  contentRef: React.RefObject<HTMLDivElement | null>;
  variant: CopyVariant;
}) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [showInfo, setShowInfo] = useState(false);
  const [showTypography, setShowTypography] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);
  const menuRef = useRef<HTMLDivElement>(null);
  const isNarrow = useIsNarrow();

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
        setShowInfo(false);
        setShowTypography(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const showFlash = useCallback((msg: string) => {
    setFlash(msg);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 1500);
  }, []);

  const handleCopyMd = async () => {
    const ok = await copyPlainText(content);
    showFlash(ok ? t('markdown.copied') : t('markdown.failed'));
    setOpen(false);
  };

  const handleCopyHtml = async (theme: 'light' | 'dark') => {
    const el = contentRef.current?.firstElementChild as HTMLElement | null;
    if (!el) return;
    const typoConfig = loadTypographyConfig();
    const resolved = resolveTypographyCSS(typoConfig);
    const result = await copyAsHtml(el, theme, content, {
      fontFamily: resolved.fontFamily,
      fontSize: resolved.fontSize,
      headingScales: resolved.headingScales,
    });
    const themeLabel = theme === 'light' ? t('markdown.themeLight') : t('markdown.themeDark');
    showFlash(result.ok ? (result.method === 'html' ? t('markdown.htmlCopied', { theme: themeLabel }) : t('markdown.textCopied')) : t('markdown.failed'));
    setOpen(false);
  };

  const styles = COPY_VARIANTS[variant];

  return (
    <div className={styles.wrapper} ref={menuRef} data-copy-variant={variant}>
      {flash && (
        <div className="absolute right-0 top-full mt-1 z-20 px-2 py-0.5 rounded bg-surface-elevated border border-border-default text-[10px] text-fg-secondary whitespace-nowrap shadow-lg">
          {flash}
        </div>
      )}
      <button
        onClick={() => setOpen(o => !o)}
        className={styles.button}
        title={t('markdown.copyContent')}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <svg className={styles.icon} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
        </svg>
        {styles.labelled && <span className="leading-none">{t('markdown.copy')}</span>}
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full mt-1 bg-surface-elevated border border-border-default rounded-lg shadow-xl py-1 min-w-[180px]">
          {showTypography ? (
            <TypographySettings onClose={() => setShowTypography(false)} />
          ) : showInfo ? (
            <div className="px-3 py-2 text-[11px] text-fg-secondary space-y-2 max-w-[260px]">
              <div className="flex items-center justify-between mb-1">
                <span className="font-medium text-fg-primary text-xs">{t('markdown.infoTitle')}</span>
                <button onClick={() => setShowInfo(false)} className="text-fg-tertiary hover:text-fg-primary p-0.5">
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
              <div><span className="font-medium text-fg-primary">{t('markdown.mdAbbrev')}</span> — {t('markdown.infoMdDesc')}</div>
              <div><span className="font-medium text-fg-primary"><Icon name="sun" size={13} /></span> — {t('markdown.infoHtmlLightDesc')}</div>
              <div><span className="font-medium text-fg-primary"><Icon name="moon" size={13} /></span> — {t('markdown.infoHtmlDarkDesc')}</div>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between px-3 py-1 border-b border-border-subtle mb-1">
                <span className="text-[10px] text-fg-tertiary font-medium">{t('markdown.copyContent')}</span>
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setShowTypography(true)}
                    className="p-0.5 rounded text-fg-tertiary hover:text-fg-primary transition-colors"
                    title={t('markdown.typographySettings')}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  </button>
                  <button
                    onClick={() => setShowInfo(true)}
                    className="p-0.5 rounded text-fg-tertiary hover:text-fg-primary transition-colors"
                    title={t('markdown.infoTitle')}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <circle cx="12" cy="12" r="10" /><path strokeLinecap="round" d="M12 16v-4m0-4h.01" />
                    </svg>
                  </button>
                </div>
              </div>
              <button
                onClick={handleCopyMd}
                className="w-full px-3 py-2 text-left text-xs text-fg-secondary hover:bg-surface-overlay hover:text-fg-primary transition-colors flex items-center gap-2"
              >
                <span className="w-4 text-center text-fg-tertiary shrink-0 font-mono text-[10px]">{t('markdown.mdAbbrev')}</span>
                {isNarrow ? t('markdown.copyMdSourceShort') : t('markdown.copyMdSource')}
              </button>
              <button
                onClick={() => handleCopyHtml('light')}
                className="w-full px-3 py-2 text-left text-xs text-fg-secondary hover:bg-surface-overlay hover:text-fg-primary transition-colors flex items-center gap-2"
              >
                <span className="w-4 flex justify-center shrink-0"><Icon name="sun" size={11} /></span>
                {isNarrow ? t('markdown.copyHtmlLightShort') : t('markdown.copyHtmlLight')}
              </button>
              <button
                onClick={() => handleCopyHtml('dark')}
                className="w-full px-3 py-2 text-left text-xs text-fg-secondary hover:bg-surface-overlay hover:text-fg-primary transition-colors flex items-center gap-2"
              >
                <span className="w-4 flex justify-center shrink-0"><Icon name="moon" size={11} /></span>
                {isNarrow ? t('markdown.copyHtmlDarkShort') : t('markdown.copyHtmlDark')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ─── MarkdownMessage ─────────────────────────────────────────────────────────

export const MarkdownMessage = memo(function MarkdownMessage({ content, className = '', onMentionClick, knownNames, basePath, copyVariant = 'inline', streaming = false }: Props) {
  const { t } = useTranslation('common');
  const { thinking, rest } = extractThinkBlocks(content);
  const contentRef = useRef<HTMLDivElement>(null);
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const layout = useLayout();

  const preprocess = useCallback((text: string) => {
    // Escape currency/price $ (e.g. $90) BEFORE math-delimiter normalisation,
    // otherwise remark-math misparses prices as inline math (see markdown-utils).
    let t = transformOutsideCode(text, protectCurrencyDollarSigns);
    t = transformOutsideCode(t, normalizeMathDelimiters);
    t = transformOutsideCode(t, normalizeWindowsPathsInMarkdown);
    t = transformOutsideCode(t, preprocessEntityLinksInCode);
    t = transformOutsideCode(t, preprocessEntityIds);
    t = transformOutsideCode(t, s => preprocessMentions(s, knownNames));
    // Must run LAST: wrap bare URLs so GFM autolink doesn't swallow CJK.
    t = transformOutsideCode(t, autolinkBareUrls);
    return t;
  }, [knownNames]);

  const processedRest = useMemo(() => preprocess(rest), [rest, preprocess]);
  // W42-3：思考全文的预处理曾在 JSX 里内联调用 preprocess 渲染思考全文——每次渲染
  // 都重跑整条预处理链，且作用在**累计增长**的 thinking 全文上（长思考时逐帧掉帧）。
  // 提到顶层 memo，按 thinking 全文与 preprocess 依赖缓存。
  const thinkingFull = thinking.length > 0 ? thinking.join('\n\n') : '';
  const processedThinking = useMemo(
    () => (thinkingFull ? preprocess(thinkingFull) : ''),
    [thinkingFull, preprocess],
  );
  const contentPadding = COPY_VARIANT_CONTENT_PADDING[copyVariant];

  // 稳定窗口（W8）：流式中用轻管线（关 katex/highlight），收尾后全管线补全。
  // 两组插件数组都是模块级常量 —— 引用稳定，无需 useMemo。
  const remarkPlugins = streaming ? REMARK_PLUGINS_LIGHT : REMARK_PLUGINS;
  const rehypePlugins = streaming ? REHYPE_PLUGINS_LIGHT : REHYPE_PLUGINS;

  const components = useMarkdownComponents({
    onMentionClick,
    basePath,
    onImagePreview: setPreviewSrc,
    contentRef,
    hostAvailable: layout?.hostAvailable,
    openRightPanel: layout?.openRightPanel,
    streaming,
  });
  // Streaming Markdown: freeze completed blocks and re-parse only the newest
  // two. On settle this becomes the normal one-shot full render (accurate
  // CommonMark parse, math/highlight enabled) so any transient split heals.
  const streamingChunks = useMemo(
    () => (streaming ? streamingMarkdownChunks(processedRest) : null),
    [streaming, processedRest],
  );

  return (
    <div className="relative group/md">
      <CopyMenu content={content} contentRef={contentRef} variant={copyVariant} />
      <div ref={contentRef}>
        <ErrorBoundary
          resetKeys={[processedRest]}
          fallback={<div className={`prose prose-sm max-w-none msg-break-anywhere whitespace-pre-wrap ${contentPadding} text-fg-secondary ${className}`}>{rest}</div>}
        >
        <div
          className={`prose prose-sm max-w-none msg-break-anywhere ${contentPadding} text-fg-secondary ${className}`}
          data-streaming-chunks={streamingChunks && streamingChunks.frozen.length > 0 ? streamingChunks.frozen.length : undefined}
        >
          {thinking.length > 0 && (() => {
            const full = thinkingFull;
            const firstLine = full.split('\n')[0] ?? '';
            const preview = firstLine.length > 80 ? firstLine.slice(0, 80) + '…' : firstLine;
            return (
              <details className="mb-3 rounded-lg bg-surface-elevated/60 border border-border-default/50 overflow-hidden group/think">
                <summary className="cursor-pointer select-none px-3 py-2 text-xs text-fg-secondary hover:text-fg-secondary transition-colors flex items-center gap-1.5 min-w-0">
                  <svg className="w-3 h-3 shrink-0 transition-transform group-open/think:rotate-90" viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z" clipRule="evenodd" />
                  </svg>
                  <span className="shrink-0">{t('execution.thinking')}</span>
                  <span className="truncate text-fg-tertiary ml-1 group-open/think:hidden">{preview}</span>
                </summary>
                <div className="px-3 pb-3 border-t border-border-default/50">
                  <div className="mt-2 pl-3 border-l-2 border-brand-500/40 text-xs text-fg-secondary leading-relaxed">
                    <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={chatUrlTransform}>
                      {processedThinking}
                    </ReactMarkdown>
                  </div>
                </div>
              </details>
            );
          })()}
          {streamingChunks && streamingChunks.frozen.length > 0 ? (
            <>
              {streamingChunks.frozen.map((chunk, i) => (
                <MemoMarkdownBlock
                  key={i}
                  text={chunk}
                  remarkPlugins={remarkPlugins}
                  rehypePlugins={rehypePlugins}
                  components={components}
                  urlTransform={chatUrlTransform}
                />
              ))}
              <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={chatUrlTransform}>
                {streamingChunks.tail}
              </ReactMarkdown>
            </>
          ) : (
            <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={chatUrlTransform}>
              {processedRest}
            </ReactMarkdown>
          )}
        </div>
        </ErrorBoundary>
      </div>
      {previewSrc && <ImagePreviewModal src={previewSrc} onClose={() => setPreviewSrc(null)} />}
    </div>
  );
}, (prev, next) =>
  prev.content === next.content
  && prev.className === next.className
  && prev.basePath === next.basePath
  && prev.copyVariant === next.copyVariant
  && prev.streaming === next.streaming
  && prev.onMentionClick === next.onMentionClick
  && arraysShallowEqual(prev.knownNames, next.knownNames));

function arraysShallowEqual(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) return false; }
  return true;
}
