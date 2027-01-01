/**
 * Guard for the ONE rule that decides "which language is this user in"
 * (shared/locale.ts#resolveUiLocale). Every surface — web UI, splash, menu, OS
 * notifications — reads its answer from here, so a wrong answer is no longer a
 * cosmetic bug on one screen but a whole-app inconsistency.
 *
 * Rule as specified by the owner (2026-11-28): stored user choice → OS locale →
 * English. Falsified by flipping the first two arguments: the "choice wins over
 * OS" case goes red immediately.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolveUiLocale, splashStatus, splashTips, SPLASH_COPY, SUPPORTED_UI_LOCALES } from '../src/locale.js';

/**
 * 品牌副标题只有**一个说法**：启动页（`SPLASH_COPY`，desktop 注入）与登录页
 * （`web-ui/locales/<locale>/auth.json`）是同一个概念的两块渲染面。两处各写一份
 * 文案 = 同一事实两个写者，改一处忘另一处时用户会在两个屏幕上看到两个名字。
 *
 * 咬人点：把任一侧改回旧文案（或只改一侧）本用例立刻变红。
 */
describe('brand subtitle', () => {
  const authSubtitle = (locale: string): string => {
    const path = new URL(`../../web-ui/src/locales/${locale}/auth.json`, import.meta.url);
    const json = JSON.parse(readFileSync(path, 'utf8')) as {
      subtitle?: string;
      login?: { subtitle?: string };
    };
    return json.login?.subtitle ?? json.subtitle ?? '';
  };

  it('splash and login page say the same thing in every shipped locale', () => {
    for (const locale of SUPPORTED_UI_LOCALES) {
      expect(SPLASH_COPY[locale].subtitle).toBe(authSubtitle(locale));
    }
  });

  it('names the product as AI digital employees, not an abstract "workforce"', () => {
    // Owner 口径（2026-12-14）：「数字劳动力平台」太抽象，应叫「AI 数字员工平台」。
    expect(SPLASH_COPY['zh-CN'].subtitle).toContain('数字员工');
    expect(SPLASH_COPY['zh-CN'].subtitle).not.toContain('劳动力');
    expect(SPLASH_COPY.en.subtitle).toContain('Employees');
    expect(SPLASH_COPY.es.subtitle).toContain('Empleados');
  });
});

describe('resolveUiLocale', () => {
  it('lets an explicit user choice beat the OS locale', () => {
    expect(resolveUiLocale('en', 'zh-CN')).toBe('en');
    expect(resolveUiLocale('zh-CN', 'en-US')).toBe('zh-CN');
    expect(resolveUiLocale('es', 'zh-CN')).toBe('es');
  });

  it('uses the OS locale on first run (no stored choice)', () => {
    expect(resolveUiLocale(null, 'zh-CN')).toBe('zh-CN');
    expect(resolveUiLocale(undefined, 'en-US')).toBe('en');
    expect(resolveUiLocale('', 'es-ES')).toBe('es');
  });

  it('maps OS tags onto the shipped set by language subtag', () => {
    expect(resolveUiLocale(null, 'zh-Hans-CN')).toBe('zh-CN');
    expect(resolveUiLocale(null, 'zh_TW')).toBe('zh-CN');
    expect(resolveUiLocale(null, 'es-419')).toBe('es');
    expect(resolveUiLocale(null, 'ja-JP')).toBe('ja');
    expect(resolveUiLocale(null, 'ko-KR')).toBe('ko');
    expect(resolveUiLocale(null, 'fr-FR')).toBe('fr');
    expect(resolveUiLocale(null, 'de-DE')).toBe('de');
  });

  it('falls back to English for languages we do not ship', () => {
    expect(resolveUiLocale(null, 'pt-BR')).toBe('en');
    expect(resolveUiLocale('it', 'ko-KR')).toBe('ko'); // stored 'it' is not shipped → OS decides
    expect(resolveUiLocale(null, null)).toBe('en');
  });

  it('ignores a stored value that is not a shipped locale (never guesses)', () => {
    // e.g. a stale 'pt' from a build that briefly shipped Portuguese: the OS decides.
    expect(resolveUiLocale('pt', 'zh-CN')).toBe('zh-CN');
  });
});

describe('SPLASH_COPY', () => {
  it('covers every shipped locale with real (non-empty) copy and tips', () => {
    for (const locale of SUPPORTED_UI_LOCALES) {
      const copy = SPLASH_COPY[locale];
      expect(copy.subtitle.length).toBeGreaterThan(0);
      expect(copy.tips.length).toBeGreaterThan(0);
      for (const stage of ['boot', 'config', 'llm', 'services', 'ready'] as const) {
        expect(copy.statuses[stage].length).toBeGreaterThan(0);
      }
    }
  });

  it('renders the localized stage text, and falls back to boot for unknown stages', () => {
    expect(splashStatus('zh-CN', 'services')).not.toBe(splashStatus('en', 'services'));
    expect(splashStatus('en', 'no-such-stage')).toBe(SPLASH_COPY.en.statuses.boot);
  });

  it('splash tips spell the platform modifier: ⌘ on macOS, Ctrl+ elsewhere', () => {
    for (const locale of SUPPORTED_UI_LOCALES) {
      const mac = splashTips(locale, 'darwin').join(' ');
      const win = splashTips(locale, 'win32').join(' ');
      expect(mac).not.toContain('{mod}');
      expect(win).not.toContain('{mod}');
      expect(mac).toContain('⌘');
      expect(win).toContain('Ctrl+');
      expect(win).not.toContain('⌘');
    }
  });

  it('splash tips name shortcuts that exist: search is P (not K), right panel is L / J', () => {
    const en = splashTips('en', 'darwin').join(' ');
    expect(en).toContain('⌘P');
    expect(en).not.toContain('⌘K');
    expect(en).toContain('⌘L');
    expect(en).toContain('⌘J');
  });
});
