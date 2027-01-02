import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkBreaks from 'remark-breaks';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import { defaultUrlTransform, type Components } from 'react-markdown';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { visit } from 'unist-util-visit';
import { urlAttributes } from 'html-url-attributes';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import type { ReactElement } from 'react';
import type { Root as HastRoot } from 'hast';

import {
  decodePercentEscapesToUnicode,
  isLocalFilesystemPath,
  rehypeSlugifyHeadings,
} from './markdown-links.ts';

/**
 * URL transform: allow internal entity schemes + local filesystem paths.
 *
 * Note the ordering trap: `mdast-util-to-hast` already ran `normalizeUri()` on
 * this destination, so non-ASCII characters arrive percent-encoded
 * (`/…/%E4%B8%80%E5%91%A8…`). Passing that straight through made MarkdownImage
 * re-encode it into a double-escaped path that no longer exists on disk. Decode
 * it back to the real path first.
 */
export function chatUrlTransform(url: string): string {
  const CUSTOM_URI_SCHEME_RE = /^(deliverable|task|requirement|project|agent|team|workflow):/i;
  if (CUSTOM_URI_SCHEME_RE.test(url)) return url;
  const decoded = decodePercentEscapesToUnicode(url);
  if (isLocalFilesystemPath(decoded)) return decoded;
  return defaultUrlTransform(url);
}

export type MarkdownPipelineId = 'full' | 'light';

/**
 * The markdown pipeline, owned here so a PARSE can be cached.
 *
 * Why not just `<ReactMarkdown>`: react-markdown v10 keeps no cache — every
 * render runs `createProcessor()` + `runSync()` over the whole document (and
 * re-attaches the plugins, so `rehype-highlight` re-registers its languages
 * too). A chat message re-renders whenever its props change or its virtualised
 * row re-mounts (conversation switch, scroll window). Windows rc.7 CPU profile
 * (2026-01-02): 4 visible blocks = 2415 ms in react-markdown inclusive
 * (`runSync` 1932 ms, highlight ≈ 0.93 s) — every time.
 *
 * Same plugins, same order, same remark-rehype options react-markdown v10 uses
 * (`allowDangerousHtml: true`), so the output is unchanged; only the parse is
 * memoised on the source text.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildFull(): any {
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkBreaks)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeSlugifyHeadings)
    .use(rehypeKatex, { strict: 'ignore' })
    .use(skipAutoDetectOnOversizedBlocks)
    .use(rehypeHighlight, {
      detect: true,
      ignoreMissing: true,
      // auto-detect cost is linear in the number of candidate languages
      // (`common` ships ~37) — narrow it to the ones agent answers actually use.
      subset: AUTO_DETECT_LANGUAGES,
    });
}

/**
 * `detect: true` means every UNLABELLED code block goes through
 * `highlightAuto`, which runs every registered language over the text —
 * measured (macOS, this repo): 800-line block 171 ms auto vs 33 ms with a
 * language; the Windows rc.7 profile put highlight at ≈ 0.93 s of a 2.4 s
 * parse. A big unlabelled block is also the least likely to be guessed right.
 *
 * So: over {@link AUTO_DETECT_MAX_CHARS} an unlabelled block is marked
 * `no-highlight` (rehype-highlight skips those) and renders as plain code.
 * Labelled blocks are untouched — their language is written, not guessed.
 */
const AUTO_DETECT_MAX_CHARS = 4_000;

/** Languages `highlightAuto` is allowed to guess between (see the option above). */
const AUTO_DETECT_LANGUAGES = [
  'bash', 'css', 'go', 'java', 'javascript', 'json', 'markdown',
  'python', 'rust', 'sql', 'typescript', 'xml', 'yaml',
];

function skipAutoDetectOnOversizedBlocks() {
  return (tree: HastRoot): void => {
    visit(tree, 'element', (node) => {
      if (node.tagName !== 'code') return;
      const props = node.properties ?? {};
      const cls = Array.isArray(props.className) ? props.className.map(String) : [];
      if (cls.some(c => c.startsWith('language-') || c.startsWith('lang-'))) return;
      const text = toPlainText(node);
      if (text.length <= AUTO_DETECT_MAX_CHARS) return;
      props.className = [...cls, 'no-highlight'];
      node.properties = props;
    });
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toPlainText(node: any): string {
  if (typeof node.value === 'string') return node.value;
  if (!Array.isArray(node.children)) return '';
  let out = '';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const child of node.children as any[]) out += toPlainText(child);
  return out;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildLight(): any {
  // Streaming: no katex / highlight — half-finished math and code would flash on
  // every token and the full pipeline re-runs when the stream settles (W8).
  return unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkBreaks)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeSlugifyHeadings);
}

// Built once, after every plugin/constant it closes over is initialised.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const PROCESSORS: Record<MarkdownPipelineId, any> = {
  full: buildFull(),
  light: buildLight(),
};

/** Cap on cached source chars — a chat transcript is long, the cache must not be. */
const MAX_CACHED_CHARS = 2_000_000;
/** Hard cap on entries (a 50-char message should not cost as much as a 100 KB one). */
const MAX_CACHE_ENTRIES = 200;

type CacheEntry = { tree: HastRoot; chars: number };

const cache = new Map<string, CacheEntry>();
let cachedChars = 0;

function remember(key: string, entry: CacheEntry): void {
  cache.set(key, entry);
  cachedChars += entry.chars;
  evict();
}

function evict(): void {
  while (cache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHED_CHARS) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    const entry = cache.get(oldest.value);
    cache.delete(oldest.value);
    if (entry) cachedChars -= entry.chars;
  }
}

/**
 * Parse (and post-process) markdown, memoised on the text.
 *
 * The returned tree is shared: callers must treat it as READ-ONLY (rendering it
 * to React does not mutate it).
 */
export function getMarkdownTree(text: string, pipeline: MarkdownPipelineId = 'full'): HastRoot {
  const key = `${pipeline}\u0000${text}`;
  const hit = cache.get(key);
  if (hit) {
    // refresh LRU order
    cache.delete(key);
    cache.set(key, hit);
    return hit.tree;
  }
  const processor = PROCESSORS[pipeline];
  // Same call react-markdown makes: parse → run (no compiler in the chain, so
  // `runSync` hands back the transformed tree itself).
  const tree = processor.runSync(processor.parse(text)) as HastRoot;
  applyPostTransforms(tree);
  remember(key, { tree, chars: text.length });
  return tree;
}

/**
 * react-markdown's `post()` pass, reduced to what we use (skipHtml=false,
 * no allowElement / allowedElements / disallowedElements):
 *   - raw HTML nodes become plain text instead of nodes,
 *   - `href` / `src`-style properties get the URL transform.
 * Applied ONCE, when the tree is cached — the tree must never be transformed
 * twice (chatUrlTransform decodes percent escapes, so a second pass differs).
 */
function applyPostTransforms(tree: HastRoot): void {
  visit(tree, (node, index, parent) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const n = node as any;
    const p = parent as any;
    if (n.type === 'raw' && p && typeof index === 'number') {
      p.children[index] = { type: 'text', value: n.value };
      return index;
    }
    if (n.type === 'element') {
      const props = n.properties ?? {};
      for (const key of Object.keys(urlAttributes)) {
        if (!Object.hasOwn(props, key)) continue;
        const test = (urlAttributes as Record<string, string[] | null>)[key];
        if (test === null || test.includes(n.tagName)) {
          props[key] = chatUrlTransform(String(props[key] || ''));
        }
      }
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return undefined;
  });
}

/** Render a cached hast tree. `components` is per-instance (it carries handlers). */
export function renderMarkdownTree(tree: HastRoot, components?: Components): ReactElement {
  return toJsxRuntime(tree, {
    Fragment,
    components: components as never,
    ignoreInvalidStyle: true,
    jsx: jsx as never,
    jsxs: jsxs as never,
    passKeys: true,
    passNode: true,
  }) as ReactElement;
}

/** Test hook: current cache occupancy. */
export function __markdownCacheStats(): { size: number; chars: number } {
  return { size: cache.size, chars: cachedChars };
}

export function __clearMarkdownCache(): void {
  cache.clear();
  cachedChars = 0;
}
