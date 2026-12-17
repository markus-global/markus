/**
 * Mid-turn image attachments — the shared contract for both channels:
 *
 *  - 通道 A：tool handler 返回 `{ content, images }`（工具结果附件）
 *  - 通道 B：`view_image(path)` 工具显式把一张本地图片放进上下文
 *
 * 两条通道汇入同一个队列（session-workspace `pendingImageAttachments`）、
 * 同一个 flush 点（`Agent.requestHistory`）。图片**只以 image_url content part**
 * 进入上下文，且只放在注入的 user 消息里——tool 消息永远是纯文本（I2）。
 *
 * 所有「文件能不能内联」「多大算超大」「多少张封顶」都只在这里判定一次。
 */
import { readFileSync, statSync } from 'node:fs';
import type { LLMContentPart } from '@markus/shared';

/** 工具 handler 结构化返回的图片附件（绝对本地路径）。 */
export interface ToolImageAttachment {
  path: string;
  label?: string;
}

/**
 * 工具 handler 返回值。返回 `string` == `{ content: string }` ——
 * 现有工具不需要一行改动。
 */
export type ToolHandlerResult = string | { content: string; images?: ToolImageAttachment[] };

/** 队列里的待发图片（补上来源工具名，用于注入文案）。 */
export interface PendingImageAttachment extends ToolImageAttachment {
  toolName?: string;
}

/** 上限常量（设计稿 §12 决策点 3：单图 4 MiB、单条注入消息 ≤ 4 张）。 */
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_INLINE_IMAGES_PER_MESSAGE = 4;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
};

/** 唯一 normalize 点：把 handler 的返回值收敛成 `{ content, images? }`。 */
export function normalizeToolResult(raw: unknown): { content: string; images?: ToolImageAttachment[] } {
  if (typeof raw === 'string') return { content: raw };
  if (!raw || typeof raw !== 'object') return { content: raw == null ? '' : String(raw) };
  const obj = raw as { content?: unknown; images?: unknown };
  const content = typeof obj.content === 'string' ? obj.content : '';
  if (!Array.isArray(obj.images)) return { content };
  const images = obj.images
    .map((it): ToolImageAttachment | undefined => {
      if (typeof it === 'string') return it.trim() ? { path: it } : undefined;
      if (!it || typeof it !== 'object') return undefined;
      const p = (it as { path?: unknown }).path;
      if (typeof p !== 'string' || !p.trim()) return undefined;
      const label = (it as { label?: unknown }).label;
      return typeof label === 'string' && label ? { path: p, label } : { path: p };
    })
    .filter((it): it is ToolImageAttachment => !!it);
  return images.length > 0 ? { content, images } : { content };
}

/** 由扩展名给出 image mime；非图片扩展名返回 undefined（不靠猜）。 */
export function imageMimeForPath(path: string): string | undefined {
  const m = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(path.trim());
  if (!m) return undefined;
  return MIME_BY_EXT[m[1]!.toLowerCase()];
}

export interface InlineImageLoad {
  path: string;
  /** data: URL（anthropic/google 只认 data:，http(s) 外链会被静默丢掉）。 */
  dataUrl?: string;
  /** 不能内联时的原因（供文本 note）。 */
  note?: string;
}

/**
 * 读取本地图片并编码成 data URL。任何失败都**返回 note 而不是抛**——
 * 单张图坏掉不该炸掉整个回合。
 */
export function loadInlineImage(
  path: string,
  opts?: { maxBytes?: number },
): InlineImageLoad {
  const maxBytes = opts?.maxBytes ?? MAX_INLINE_IMAGE_BYTES;
  const mime = imageMimeForPath(path);
  if (!mime) {
    return { path, note: 'not an image file (unsupported extension) — use describe_image with this path' };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch {
    return { path, note: 'file not found or unreadable' };
  }
  if (buf.length === 0) return { path, note: 'empty file' };
  if (buf.length > maxBytes) {
    const mb = (buf.length / (1024 * 1024)).toFixed(1);
    const cap = (maxBytes / (1024 * 1024)).toFixed(0);
    return { path, note: `too large to inline (${mb} MiB > ${cap} MiB) — use describe_image with this path` };
  }
  return { path, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
}

/** 轻量校验：存在、是图片、非空、≤ 上限（不读字节，不构造 data URL）。 */
export function inspectImageFile(
  path: string,
  opts?: { maxBytes?: number },
): { ok: true; mime: string } | { ok: false; reason: string } {
  const maxBytes = opts?.maxBytes ?? MAX_INLINE_IMAGE_BYTES;
  const mime = imageMimeForPath(path);
  if (!mime) {
    return { ok: false, reason: 'not an image file (unsupported extension; supported: png, jpg, jpeg, gif, webp, bmp, svg, avif)' };
  }
  try {
    const st = statSync(path);
    if (!st.isFile()) return { ok: false, reason: 'not a regular file' };
    if (st.size === 0) return { ok: false, reason: 'empty file' };
    if (st.size > maxBytes) {
      const mb = (st.size / (1024 * 1024)).toFixed(1);
      const cap = (maxBytes / (1024 * 1024)).toFixed(0);
      return { ok: false, reason: `too large to inline (${mb} MiB > ${cap} MiB)` };
    }
  } catch {
    return { ok: false, reason: 'file not found or unreadable' };
  }
  return { ok: true, mime };
}

/** 构造注入消息的 content parts：一个 text anchor + N 个 image_url。 */
export function buildInlineImageParts(
  anchorText: string,
  dataUrls: string[],
): LLMContentPart[] {
  return [
    { type: 'text', text: anchorText },
    ...dataUrls.map((url): LLMContentPart => ({ type: 'image_url', image_url: { url } })),
  ];
}
