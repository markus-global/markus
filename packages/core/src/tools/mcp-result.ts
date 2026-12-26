/**
 * MCP `tools/call` result → Markus tool result.
 *
 * MCP content blocks may be text, image, audio, resource or resource_link.
 * Markus tools can return `{ content, images }` so an inlined screenshot is
 * attached to the next model request (the single normalize point is
 * `normalizeToolResult` in image-attachment.ts). This module keeps the raw
 * base64 payload out of the text result: images are persisted to temp files
 * and referenced by path only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_INLINE_IMAGE_BYTES,
  type ToolHandlerResult,
  type ToolImageAttachment,
} from '../image-attachment.js';

export interface McpContentBlock {
  type?: string;
  text?: string;
  /** base64 image bytes (MCP image content block). */
  data?: string;
  mimeType?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
  uri?: string;
  name?: string;
}

export interface McpCallToolResult {
  content?: McpContentBlock[];
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpResultOptions {
  toolName?: string;
  /** Where decoded MCP images are written. Defaults to tmpdir()/markus-mcp-images. */
  imageDir?: string;
  /** Same 4 MiB admission cap used by the image-attachment pipeline. */
  maxImageBytes?: number;
}

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
};

export function imageExtensionForMime(mimeType: string): string | undefined {
  return IMAGE_EXT_BY_MIME[mimeType.trim().toLowerCase()];
}

/**
 * Condense a `-32602` (invalid params) error text into ONE line.
 *
 * Servers (e.g. Feishu/Lark) embed the whole zod-issue array as pretty-printed
 * JSON inside the error message, so a single missing field arrives as a wall of
 * schema. Rewrite `...: [ {issue...} ]` into `... — path.field: message; …`.
 * Anything that does not parse as an issue array is returned untouched.
 */
export function condenseMcpParamError(text: string): string {
  const marker = text.indexOf(': [');
  if (marker === -1) return text;
  const head = text.slice(0, marker);
  const tail = text.slice(marker + 1).trim();
  if (!tail.startsWith('[') || !tail.endsWith(']')) return text;
  let issues: unknown;
  try {
    issues = JSON.parse(tail);
  } catch {
    return text;
  }
  if (!Array.isArray(issues) || issues.length === 0) return text;
  const parts: string[] = [];
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') return text;
    const rec = issue as Record<string, unknown>;
    const path = Array.isArray(rec['path']) ? rec['path'].join('.') : '(root)';
    const detail = typeof rec['message'] === 'string'
      ? rec['message']
      : `expected ${String(rec['expected'] ?? 'unknown')}, received ${
          'received' in rec
            ? JSON.stringify(rec['received'])
            : 'actual' in rec
              ? JSON.stringify(rec['actual'])
              : 'unknown'
        }`;
    parts.push(`${path}: ${detail}`);
  }
  return `${head} — ${parts.join('; ')}`;
}

let imageSequence = 0;

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Convert one MCP CallToolResult into a Markus tool result.
 *
 * - All text blocks are joined in order (not just content[0]).
 * - Image blocks are decoded and written to temp files; the text content never
 *   contains their base64 payload. Images over the cap, malformed images and
 *   unsupported block kinds leave a short textual note instead.
 * - When the server returned neither text nor a usable/recognized image block,
 *   the legacy fallback (`JSON.stringify(result)`) is preserved.
 */
export function mcpResultToToolResult(
  result: unknown,
  opts: McpResultOptions = {},
): ToolHandlerResult {
  const response: McpCallToolResult =
    result && typeof result === 'object' ? (result as McpCallToolResult) : {};
  const blocks = Array.isArray(response.content) ? response.content : [];
  const texts: string[] = [];
  const notes: string[] = [];
  const images: ToolImageAttachment[] = [];
  const maxBytes = opts.maxImageBytes ?? MAX_INLINE_IMAGE_BYTES;
  const imageDir = opts.imageDir ?? join(tmpdir(), 'markus-mcp-images');
  // True once we saw content this function understands (text or a well-formed
  // image block) — even if that image was rejected for size/mime. Without it
  // we keep the historical JSON.stringify fallback for opaque results.
  let sawStructuredContent = false;
  let imageIndex = 0;

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if ((block.type === 'text' || block.type === undefined) && typeof block.text === 'string') {
      texts.push(response.isError ? condenseMcpParamError(block.text) : block.text);
      sawStructuredContent = true;
      continue;
    }
    if (block.type === 'image') {
      imageIndex += 1;
      if (typeof block.data !== 'string' || block.data.trim() === '') {
        notes.push(`[MCP image #${imageIndex} omitted: missing data]`);
        continue;
      }

      let mimeType = typeof block.mimeType === 'string' ? block.mimeType : '';
      let data = block.data.trim();
      // Tolerate servers that wrap the payload as a data: URL.
      const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(data);
      if (dataUrl) {
        mimeType = mimeType || dataUrl[1]!;
        data = dataUrl[2]!;
      }
      const ext = imageExtensionForMime(mimeType);
      sawStructuredContent = true;
      if (!ext) {
        notes.push(`[MCP image #${imageIndex} omitted: unsupported mimeType ${mimeType || '(missing)'}]`);
        continue;
      }

      let buffer: Buffer;
      try {
        buffer = Buffer.from(data, 'base64');
      } catch {
        notes.push(`[MCP image #${imageIndex} omitted: invalid base64 data]`);
        continue;
      }
      if (buffer.length === 0) {
        notes.push(`[MCP image #${imageIndex} omitted: empty image]`);
        continue;
      }
      if (buffer.length > maxBytes) {
        notes.push(
          `[MCP image #${imageIndex} omitted: ${mib(buffer.length)} exceeds the ${mib(maxBytes)} inline limit]`,
        );
        continue;
      }

      try {
        mkdirSync(imageDir, { recursive: true });
        const file = join(
          imageDir,
          `mcp-${process.pid}-${Date.now()}-${++imageSequence}.${ext}`,
        );
        writeFileSync(file, buffer);
        images.push({
          path: file,
          label: `${opts.toolName ?? 'MCP'} image ${imageIndex}`,
        });
      } catch (err) {
        notes.push(`[MCP image #${imageIndex} omitted: could not persist image (${String(err)})]`);
      }
      continue;
    }
    // Resource blocks carrying text are useful; anything else (audio, binary
    // resources, resource_link) is represented only as a short placeholder.
    if (block.type === 'resource' && block.resource) {
      if (typeof block.resource.text === 'string') {
        texts.push(block.resource.text);
        sawStructuredContent = true;
      } else {
        notes.push('[MCP resource content omitted]');
      }
      continue;
    }
    if (block.type === 'resource_link') {
      const label = block.name || block.uri || 'resource';
      notes.push(`[MCP resource link: ${label}]`);
      continue;
    }
    notes.push(`[MCP ${block.type ?? 'unknown'} content omitted]`);
  }

  if (images.length > 0) {
    const content = [...texts, ...notes].filter(Boolean).join('\n').trim()
      || `[MCP tool returned ${images.length} image(s)]`;
    return { content, images };
  }

  if (sawStructuredContent) {
    return [...texts, ...notes].filter(Boolean).join('\n');
  }
  return JSON.stringify(result);
}
