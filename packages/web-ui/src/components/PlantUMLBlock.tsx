import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
// W42-3：明暗订阅与 MermaidBlock / ContentRenderer 共用 lib/useDarkMode.ts 这一份。
// 本文件曾留第二份 isDarkMode/subscribeToTheme/useIsDarkMode —— 两份判据迟早分叉
// （一张图切主题变色、另一张不变）。现在这里是消费者，不再自己嗅探 documentElement。
import { useIsDarkMode } from '../lib/useDarkMode.ts';
// Vite resolves the bare specifier and returns a URL to the asset
import vizGlobalUrl from '@plantuml/core/viz-global.js?url';

type RenderToString = (
  lines: string[],
  onSuccess: (svg: string) => void,
  onError: (msg: string) => void,
  options?: { dark?: boolean },
) => void;

/** 流式稳定窗口（W8/RI-15）：streaming 中 code 要静默这么久才喂给渲染。 */
const STABLE_WINDOW_MS = 300;

let vizLoaded = false;
let enginePromise: Promise<{ renderToString: RenderToString }> | null = null;

function loadVizScript(): Promise<void> {
  if (vizLoaded) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-plantuml-viz]');
    if (existing) {
      if ((globalThis as Record<string, unknown>).Viz) {
        vizLoaded = true;
        resolve();
      } else {
        existing.addEventListener('load', () => { vizLoaded = true; resolve(); });
        existing.addEventListener('error', () => reject(new Error('Failed to load viz-global.js')));
      }
      return;
    }
    const script = document.createElement('script');
    script.setAttribute('data-plantuml-viz', '');
    script.src = vizGlobalUrl;
    script.onload = () => { vizLoaded = true; resolve(); };
    script.onerror = () => reject(new Error('Failed to load viz-global.js'));
    document.head.appendChild(script);
  });
}

function loadEngine(): Promise<{ renderToString: RenderToString }> {
  if (!enginePromise) {
    enginePromise = loadVizScript().then(() =>
      import('@plantuml/core') as Promise<{ renderToString: RenderToString }>,
    );
  }
  return enginePromise;
}

let renderQueue = Promise.resolve();

function enqueueRender(
  code: string,
  dark: boolean,
): Promise<string> {
  const job = renderQueue.then(
    () =>
      new Promise<string>((resolve, reject) => {
        loadEngine()
          .then(({ renderToString }) => {
            const lines = code.split(/\r\n|\r|\n/);
            renderToString(lines, resolve, reject, { dark });
          })
          .catch(reject);
      }),
  );
  renderQueue = job.then(() => {}, () => {});
  return job;
}

export function PlantUMLBlock({ code, streaming = false }: { code: string; streaming?: boolean }) {
  const { t } = useTranslation('common');
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // 稳定窗口：渲染 effect 只消费 stableCode，不直接消费 code。
  const [stableCode, setStableCode] = useState(code);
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
    // 空源码（```plantuml 后面还没写/本来就是空 fence）没有可渲染的东西。
    // 旧代码直接 return，loading 永远停在初始 true → spinner 永久转圈（W42）。
    if (!stableCode.trim()) {
      setLoading(false);
      setError(null);
      return;
    }
    if (renderedRef.current && renderedRef.current.code === stableCode && renderedRef.current.dark === dark) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    enqueueRender(stableCode.trim(), dark)
      .then(result => {
        if (!cancelled) {
          setSvg(result);
          renderedRef.current = { code: stableCode, dark };
        }
      })
      .catch(e => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [stableCode, dark]);

  // 错误降级（W8/RI-15）：流式半截源码必 parse error，终态前不闪红 ——
  // streaming 中出错保持 pending（spinner），终态（streaming=false）才显示红框。
  const showError = error !== null && !streaming;
  const pending = loading || (error !== null && streaming);

  if (showError) {
    return (
      <div className="my-2 rounded-lg overflow-hidden border border-red-500/30">
        <div className="flex items-center gap-1.5 px-3 py-1.5 bg-red-500/10 border-b border-red-500/20">
          <svg className="w-3.5 h-3.5 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z" />
          </svg>
          <span className="text-[10px] font-medium text-red-400">{t('markdown.plantumlRenderError')}</span>
        </div>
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
      {svg && (
        <div
          className={`flex justify-center [&>svg]:max-w-full${pending ? ' hidden' : ''}`}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
    </div>
  );
}
