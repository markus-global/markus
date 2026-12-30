/**
 * Windows 字体渲染开关（2026-12-30）。
 *
 * Chromium 在 Windows 上默认用 ClearType 子像素抗锯齿：文字边缘带橙/蓝彩边，
 * 在 125% / 150% 这类非整数缩放下中文笔画还会被 hinting 打虚。macOS 走的是
 * 灰度抗锯齿 —— 这是两端观感差异的一半来源（另一半是字体本身，见 web-ui 的
 * index.css --font-sans）。
 *
 * 关掉 LCD text（Chromium switch `disable-lcd-text`）后 Windows 改走灰度抗锯齿，
 * 和 macOS 一致。只在 Windows 上开：macOS / Linux 本来就是灰度。
 *
 * 注意：`appendSwitch` 必须在 app ready 之前调用，否则不生效。
 */
export const DISABLE_LCD_TEXT_SWITCH = 'disable-lcd-text';

export function shouldDisableLcdText(platform: NodeJS.Platform): boolean {
  return platform === 'win32';
}
