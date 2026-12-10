/**
 * 头像上传的体积策略。
 *
 * 为什么要这层（Owner 2026-12-08「为什么设置头像不能超过 2MB」）：`Avatar.tsx` 曾
 * 写死 2MB 直接拒，而服务端真实上限是 `UPLOAD_IMAGE_MAX_BYTES = 10MB` + HTTP body
 * 10MB（base64 膨胀 4/3 ⇒ 约 7MB 原图可收）。那条 2MB 是客户端自造的、比任何真实
 * 限制都紧的规矩。
 *
 * 所以不靠调数字：头像最大显示 128px，上传前等比降采样即可 ——
 * 2MB 以下原样传（尊重已压好的小图/动图）→ 以上缩到长边 1024 webp → 25MB 以上拒。
 */

/** 落盘图最长边（界面最大 128px，1024 给足高分屏余量）。 */
export const AVATAR_MAX_EDGE = 1024;
/** 超过就先降采样，而不是拒。 */
export const AVATAR_DOWNSCALE_OVER_BYTES = 2 * 1024 * 1024;
/** 源文件硬上限：解码 / 画布的内存保护，不是业务限制。 */
export const AVATAR_MAX_SOURCE_BYTES = 25 * 1024 * 1024;

const WEBP_QUALITY = 0.9;

export type AvatarPlan =
  | { action: 'reject'; reason: 'not-image' | 'too-large' }
  | { action: 'passthrough' }
  | { action: 'resize' };

/** 等比缩到长边 ≤ maxEdge，绝不放大。纯函数 —— 「上传多大图」只有这一处可测。 */
export function fitWithin(width: number, height: number, maxEdge = AVATAR_MAX_EDGE) {
  const sane = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
  const w = sane ? width : maxEdge;
  const h = sane ? height : maxEdge;
  const longest = Math.max(w, h);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** 拒绝 / 原样 / 缩放。 */
export function planAvatarUpload(file: { size: number; type: string }): AvatarPlan {
  if (!file.type.startsWith('image/')) return { action: 'reject', reason: 'not-image' };
  if (file.size > AVATAR_MAX_SOURCE_BYTES) return { action: 'reject', reason: 'too-large' };
  return file.size <= AVATAR_DOWNSCALE_OVER_BYTES ? { action: 'passthrough' } : { action: 'resize' };
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function downscale(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.drawImage(bitmap, 0, 0, width, height);
    // webp 保留透明且比 png 小；不支持 webp 编码的环境退回 jpeg。
    const webp = canvas.toDataURL('image/webp', WEBP_QUALITY);
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', WEBP_QUALITY);
  } finally {
    bitmap.close();
  }
}

/** 选中的图 → 可上传的 data URL；`null` = 不该传（调用方按 plan 给提示）。 */
export async function prepareAvatarUpload(file: File): Promise<string | null> {
  const plan = planAvatarUpload(file);
  if (plan.action === 'reject') return null;
  if (plan.action === 'passthrough') return readAsDataUrl(file);
  try {
    return await downscale(file);
  } catch {
    // 画布不可用（老 Safari / 解码失败）→ 退回原样传。
    return readAsDataUrl(file);
  }
}
