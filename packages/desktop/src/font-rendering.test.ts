/**
 * Windows 字体渲染开关守卫（2026-12-30）。
 *
 * 起因：Owner 反馈 Windows 上界面「特别丑，尤其是字体」——Chromium 在 Windows
 * 默认用 ClearType 子像素抗锯齿（彩边 + 非整数缩放发虚）。桌面端 win32 要关掉
 * LCD text 走灰度 AA；且 `appendSwitch` 必须在 `app.whenReady()` 之前调用才生效。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DISABLE_LCD_TEXT_SWITCH, shouldDisableLcdText } from './font-rendering.js';

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, 'main.ts'), 'utf8');

describe('Windows 字体渲染：disable-lcd-text', () => {
  it('只在 win32 打开（macOS / Linux 本来就是灰度 AA）', () => {
    expect(shouldDisableLcdText('win32')).toBe(true);
    expect(shouldDisableLcdText('darwin')).toBe(false);
    expect(shouldDisableLcdText('linux')).toBe(false);
  });

  it('switch 名与 Chromium 的 disable-lcd-text 一致', () => {
    expect(DISABLE_LCD_TEXT_SWITCH).toBe('disable-lcd-text');
  });

  it('main.ts 在 app.whenReady() 之前把开关接上（否则不生效）', () => {
    const wireAt = mainSrc.indexOf('app.commandLine.appendSwitch(DISABLE_LCD_TEXT_SWITCH)');
    const readyAt = mainSrc.indexOf('app.whenReady()');
    expect(wireAt, 'main.ts 没有接 disable-lcd-text 开关').toBeGreaterThan(-1);
    expect(readyAt).toBeGreaterThan(wireAt);
    expect(mainSrc).toContain('if (shouldDisableLcdText(process.platform))');
  });
});
