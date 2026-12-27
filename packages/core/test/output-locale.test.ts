/**
 * Generated memory output language — ONE decision point (issue #598).
 *
 * The rule is shared's `resolveUiLocale`: explicit Settings → Appearance → Language
 * choice > OS locale > 'en'. Only `zh` renders Chinese; every other UI locale renders
 * English (the copy table ships en + zh).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  toOutputLang,
  configuredUiLocale,
  resolveMemoryOutputLang,
} from '../src/memory/output-locale.js';

describe('toOutputLang — only zh maps to Chinese', () => {
  it('zh tags (any region/case) → zh', () => {
    expect(toOutputLang('zh')).toBe('zh');
    expect(toOutputLang('zh-CN')).toBe('zh');
    expect(toOutputLang('zh-TW')).toBe('zh');
    expect(toOutputLang('zh_CN')).toBe('zh');
  });

  it('every other locale → en', () => {
    expect(toOutputLang('en')).toBe('en');
    expect(toOutputLang('en-US')).toBe('en');
    expect(toOutputLang('ja')).toBe('en');
    expect(toOutputLang('fr-FR')).toBe('en');
    expect(toOutputLang('')).toBe('en');
    expect(toOutputLang(null)).toBe('en');
    expect(toOutputLang(undefined)).toBe('en');
  });
});

describe('resolveMemoryOutputLang — explicit UI choice > OS locale > en', () => {
  it('an explicit choice beats the OS locale in both directions', () => {
    expect(resolveMemoryOutputLang({ preferred: 'en', osLocale: 'zh-CN' })).toBe('en');
    expect(resolveMemoryOutputLang({ preferred: 'zh-CN', osLocale: 'en-US' })).toBe('zh');
  });

  it('no explicit choice ⇒ the OS locale decides', () => {
    expect(resolveMemoryOutputLang({ preferred: null, osLocale: 'zh-CN' })).toBe('zh');
    expect(resolveMemoryOutputLang({ preferred: '', osLocale: 'zh_CN.UTF-8' })).toBe('zh');
    expect(resolveMemoryOutputLang({ preferred: null, osLocale: 'en-US' })).toBe('en');
  });

  it('a shipped non-zh UI locale renders English (no Chinese leak)', () => {
    expect(resolveMemoryOutputLang({ preferred: 'ja', osLocale: 'zh-CN' })).toBe('en');
    expect(resolveMemoryOutputLang({ preferred: 'es', osLocale: 'zh-CN' })).toBe('en');
  });

  it('nothing known ⇒ English', () => {
    expect(resolveMemoryOutputLang({ preferred: null, osLocale: null })).toBe('en');
  });
});

describe('configuredUiLocale — reads the Settings → Appearance → Language choice', () => {
  const savedHome = process.env['MARKUS_HOME'];
  let home: string | null = null;

  afterEach(() => {
    if (savedHome === undefined) delete process.env['MARKUS_HOME'];
    else process.env['MARKUS_HOME'] = savedHome;
    if (home) {
      rmSync(home, { recursive: true, force: true });
      home = null;
    }
  });

  function writeConfig(config: unknown): void {
    home = mkdtempSync(join(tmpdir(), 'markus-output-locale-'));
    writeFileSync(join(home, 'markus.json'), JSON.stringify(config), 'utf8');
    process.env['MARKUS_HOME'] = home;
  }

  it('reads integrations.search.language from markus.json', () => {
    writeConfig({ integrations: { search: { language: 'en' } } });
    expect(configuredUiLocale()).toBe('en');
  });

  it('absent / blank / unreadable config ⇒ null (OS locale then decides)', () => {
    writeConfig({});
    expect(configuredUiLocale()).toBeNull();

    writeConfig({ integrations: { search: { language: '   ' } } });
    expect(configuredUiLocale()).toBeNull();

    home = mkdtempSync(join(tmpdir(), 'markus-output-locale-'));
    writeFileSync(join(home, 'markus.json'), '{ not json', 'utf8');
    process.env['MARKUS_HOME'] = home;
    expect(configuredUiLocale()).toBeNull();
  });

  it('resolveMemoryOutputLang() without options reads the synced config choice', () => {
    writeConfig({ integrations: { search: { language: 'en' } } });
    // OS locale on the test machine may be anything; the explicit config choice wins.
    expect(resolveMemoryOutputLang()).toBe('en');

    writeConfig({ integrations: { search: { language: 'zh-CN' } } });
    expect(resolveMemoryOutputLang()).toBe('zh');
  });
});
