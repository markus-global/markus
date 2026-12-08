/**
 * Avatar upload — how big a picture the client will take, and why.
 *
 * 为什么原来有 2MB 这道墙（Owner 2026-12-08 问「为什么不能超过 2MB」）：
 * `Avatar.tsx` 里写死 `file.size > 2 * 1024 * 1024`，拒绝得比服务端严得多。
 * 服务端真正的约束完全不是 2MB：
 *   - `UPLOAD_IMAGE_MAX_BYTES = 10MB`（@markus/shared/limits，解码后字节数）
 *   - HTTP body 上限 `DEFAULT_MAX_BODY_BYTES = 10MB`（api-server.ts）
 *   - 图片以 **base64 data URL 走 JSON**，编码膨胀 4/3 ⇒ 10MB body 实际只装得下
 *     约 7MB 原图。
 * 所以 2MB 是一条**客户端自造的、比任何真实限制都紧的规矩**（怀疑是从同一文件里
 * 「2MB 内联文本预览」那条限制抄过来的）。它把一个 3MB 的正常手机照片挡在门外，
 * 而服务端其实吃得下 —— 这才是用户看到的「为什么不行」。
 *
 * 正解不是把数字调到 7MB：头像在界面上最大也就 128px 显示，上传 4000px 的
 * 原图纯属浪费带宽和磁盘。改为**浏览器内等比降采样**，于是：
 *   - 2MB 以下：原样上传（尊重用户已经压好的小图 / 动图）
 *   - 2MB 以上：缩到长边 1024 + webp，通常几百 KB ⇒ 几乎任何照片都能传
 *   - 只有 25MB 以上这种明显异常的文件才拒绝（解码内存保护）
 *
 * 判据：上限只有一个来源（这里），且**不存在「小图被拒、大图能传」的荒谬区**。
 */

/** 头像落盘后显示的最大边长。界面上最大 128px，1024 已给足高分屏余量。 */
export const AVATAR_MAX_EDGE = 1024;

/** 超过这个字节数就先降采样，而不是直接拒。 */
export const AVATAR_DOWNSCALE_OVER_BYTES = 2 * 1024 * 1024;

/** 源文件硬上限：解码 + 画布的内存保护，不是业务限制。 */
export const AVATAR_MAX_SOURCE_BYTES = 25 * 1024 * 1024;

/** webp 质量：头像这种面积，0.9 基本看不出损失。 */
const AVATAR_WEBP_QUALITY = 0.9;

export type AvatarPlan =
  | { action: 'reject'; reason: 'not-image' | 'too-large' }
  | { action: 'passthrough' }
  | { action: 'resize'; width: number; height: number };

/**
 * 等比缩放到长边不超过 `maxEdge`，绝不放大。
 *
 * 纯函数：这是唯一决定「上传多大图」的地方，所以它可以被测试锁住 —— 真正的
 * 画布代码只是把这里算出的宽高画出来而已。
 */
export function fitWithin(width: number, height: number, maxEdge = AVATAR_MAX_EDGE): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: Math.max(1, Math.round(maxEdge)), height: Math.max(1, Math.round(maxEdge)) };
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width: Math.round(width), height: Math.round(height) };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 上传决策：拒绝 / 原样 / 缩放。纯函数，供组件与测试共用。 */
export function planAvatarUpload(file: { size: number; type: string }): AvatarPlan {
  if (!file.type.startsWith('image/')) return { action: 'reject', reason: 'not-image' };
  if (file.size > AVATAR_MAX_SOURCE_BYTES) return { action: 'reject', reason: 'too-large' };
  if (file.size <= AVATAR_DOWNSCALE_OVER_BYTES) return { action: 'passthrough' };
  return { action: 'resize', width: 0, height: 0 };
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

async function downscaleToDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.drawImage(bitmap, 0, 0, width, height);
    // webp 保留透明通道且比 png 小得多；不支持 webp 编码的环境退回 jpeg。
    const webp = canvas.toDataURL('image/webp', AVATAR_WEBP_QUALITY);
    if (webp.startsWith('data:image/webp')) return webp;
    return canvas.toDataURL('image/jpeg', AVATAR_WEBP_QUALITY);
  } finally {
    bitmap.close?.();
  }
}

/**
 * 把用户选的图变成可上传的 data URL。
 * 返回 `null` 表示这张图不该传（调用方据此提示，且提示文案要说出真实原因）。
 */
export async function prepareAvatarUpload(file: File): Promise<string | null> {
  const plan = planAvatarUpload(file);
  if (plan.action === 'reject') return null;
  if (plan.action === 'passthrough') return readAsDataUrl(file);
  try {
    return await downscaleToDataUrl(file);
  } catch {
    // 画布不可用（老 Safari / 解码失败）：小到能直接传就退化成原样，否则放弃。
    return readAsDataUrl(file);
  }
}
