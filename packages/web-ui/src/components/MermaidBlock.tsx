import { useEffect, useRef, useState, useId } from 'react';
import { useTranslation } from 'react-i18next';
// W15(RI-3)：明暗主题的订阅点收口到 lib/useDarkMode.ts（HtmlPreview 复用同一份）。
import { useIsDarkMode } from '../lib/useDarkMode.ts';

/** 流式稳定窗口（W8/RI-15）：streaming 中 code 要静默这么久才喂给渲染。 */
const STABLE_WINDOW_MS = 300;

let mermaidPromise: Promise<typeof import('mermaid')> | null = null;

function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then(m => {
      m.default.initialize({
        startOnLoad: false,
        securityLevel: 'loose',
        fontFamily: 'inherit',
      });
      return m;
    });
  }
  return mermaidPromise;
}

/* W15(RI-3) + W42：isDarkMode / subscribeToTheme / useIsDarkMode 统一由
   lib/useDarkMode.ts 提供。此文件曾留一份本地副本（无人调用），已删除 —— 留着它
   就是给下一次主题分叉留位置。 */

export function MermaidBlock({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const { t } = useTranslation('common');
  const containerRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // 稳定窗口：渲染 effect 只消费 stableCode，不直接消费 code。
  const [stableCode, setStableCode] = useState(code);
  const renderIdBase = useId();
  const renderCountRef = useRef(0);
  const renderedRef = useRef<{ code: string; dark: boolean } | null>(null);
  const dark = useIsDarkMode();

  // 流式稳定窗口（W8/RI-15）：streaming 中 code 每变一次就重置 ~300ms 定时器，
  // 只有静默期满后才把最新 code 提升为 stableCode —— 半截源码不再逐 token 重渲。
  // streaming=false（历史消息）时零延迟直通，不回退既有渲染速度。
  useEffect(() => {
    if (!streaming) {
      setStableCode(code);
      return;
    }
    const timer = setTimeout(() => setStableCode(code), STABLE_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [code, streaming]);

  useEffect(() => {
    // 空源码（```mermaid 后面还没写内容，或本来就是空 fence）没有可渲染的东西。
    // 以前这里直接 return，loading 就永远停在初始 true → pending 恒真 → spinner
    // 永久转圈（W42）。空内容必须收口成终态，不能是个没有出口的 pending。
    if (!stableCode.trim()) {
      setLoading(false);
      setError(null);
      return;
    }
    if (renderedRef.current && renderedRef.current.code === stableCode && renderedRef.current.dark === dark) return;

    let cancelled = false;
    setLoading(true);
    setError(null);
    renderCountRef.current += 1;

    (async () => {
      try {
        const mermaid = await loadMermaid();
        if (cancelled) return;

        mermaid.default.initialize({
          startOnLoad: false,
          theme: dark ? 'dark' : 'default',
          securityLevel: 'loose',
          fontFamily: 'inherit',
        });

        const id = `mermaid-${renderIdBase.replace(/:/g, '')}-${renderCountRef.current}`;
        const { svg } = await mermaid.default.render(id, stableCode.trim());
        if (cancelled) return;

        if (containerRef.current) {
          containerRef.current.innerHTML = svg;
          renderedRef.current = { code: stableCode, dark };
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [stableCode, renderIdBase, dark]);

  // 错误降级（W8/RI-15）：流式半截源码必 parse error，终态前不闪红 ——
  // streaming 中出错保持 pending（spinner），终态（streaming=false）才显示红框。
  const showError = error !== null && !streaming;
  const pending = loading || (error !== null && streaming);

  // 空 fence 且已定型 → 不渲染任何东西（否则就是一个没内容的空白边框）。
  // 流式中保留 pending 壳，等源码陆续到达。W42。
  if (!code.trim() && !streaming) return null;

  if (showError) {
    return (
      <div className="my-2 rounded-lg overflow-hidden border border-red-500/30">
        <div className="flex items-center gap-1.5 px-3 py-1.5 bg-red-500/10 border-b border-red-500/20">
          <svg className="w-3.5 h-3.5 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z" />
          </svg>
          <span className="text-[10px] font-medium text-red-400">{t('markdown.mermaidRenderError')}</span>
        </div>
        {/* Surface the parser's actual message so the user can fix the diagram —
            a bare "render error" title without the reason is useless. */}
        {error && (
          <div className="px-3 py-2 bg-surface-secondary/60 text-[11px] font-mono text-red-300/90 whitespace-pre-wrap break-words border-b border-red-500/10 max-h-40 overflow-y-auto">
            {error}
          </div>
        )}
        <pre className="p-3 bg-surface-secondary text-xs text-fg-secondary overflow-x-auto font-mono">{code}</pre>
      </div>
    );
  }

  return (
    <div className="not-prose my-2 rounded-lg bg-surface-secondary border border-border-subtle p-4 overflow-x-auto">
      {pending && (
        <div className="flex items-center gap-2 text-xs text-fg-tertiary">
          <div className="w-4 h-4 border-2 border-fg-tertiary/30 border-t-fg-tertiary rounded-full animate-spin" />
          {t('markdown.renderingDiagram')}
        </div>
      )}
      <div
        ref={containerRef}
        className={`flex justify-center [&>svg]:max-w-full${pending ? ' hidden' : ''}`}
      />
    </div>
  );
}
