/**
 * Block-level streaming Markdown helpers (the cheap half of DSH's
 * MarkdownText streaming strategy: freeze completed blocks, re-render only the
 * trailing blocks). The full CommonMark incremental parser is deliberately not
 * ported here; splitting on top-level blank lines handles the streaming hot
 * path and must not split inside a fenced code block.
 */

export interface StreamingMarkdownChunks {
  /** Completed source blocks that never change while a reply is streaming. */
  frozen: string[];
  /** Last N blocks, re-parsed on every chunk. */
  tail: string;
}

/** Split source at top-level blank lines, ignoring blanks inside a code fence. */
export function splitStreamingMarkdownBlocks(source: string): string[] {
  if (!source) return [];
  const lines = source.split(/\r?\n/);
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: { char: string; len: number } | null = null;

  const flush = () => {
    if (buf.length === 0) return;
    const block = buf.join('\n').trimEnd();
    if (block.trim()) blocks.push(block);
    buf = [];
  };

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fence) {
      buf.push(line);
      const close = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) fence = null;
      continue;
    }
    const open = /^(`{3,}|~{3,})/.exec(trimmed);
    if (open) {
      fence = { char: open[1]![0]!, len: open[1]!.length };
      buf.push(line);
      continue;
    }
    if (trimmed === '') {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

/**
 * Keep all but the newest `tailBlocks` frozen. Each frozen block is a stable
 * string so React can memoize its rendered element; only the tail is parsed
 * again for each chunk.
 */
export function streamingMarkdownChunks(
  source: string,
  tailBlocks = 2,
): StreamingMarkdownChunks {
  const blocks = splitStreamingMarkdownBlocks(source);
  if (blocks.length <= tailBlocks) return { frozen: [], tail: source };
  return {
    frozen: blocks.slice(0, -tailBlocks),
    tail: blocks.slice(-tailBlocks).join('\n\n'),
  };
}
