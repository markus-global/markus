/**
 * Language of **generated** memory output — ONE decision point (issue #598).
 *
 * Covers every string the runtime writes where a user/model later reads it: the
 * knowledge.md banner, `[FACTS:]` / `[CLAIMS:]` marks and directory footer, the
 * memory store's refusal copy, facts-ledger `reason` strings and the refresh
 * warning.
 *
 * Rule: follow the resolved UI locale — shared's `resolveUiLocale`
 * (explicit Settings → Appearance → Language choice > OS locale > 'en').
 * Only `zh` renders Chinese; every other UI locale renders English, because the
 * copy table ships en + zh ("only use Chinese when zh-CN is selected").
 *
 * The pure renderers never call this: they take an explicit `lang` so the same
 * input always renders the same bytes. Production assembly points resolve once
 * via `resolveMemoryOutputLang()` and pass the result down.
 */
import { loadConfig, normalizeLanguage, resolveHostLocale, resolveUiLocale } from '@markus/shared';

/** Languages the generated-memory copy table ships. */
export type MemoryOutputLang = 'en' | 'zh';

/** Bucket any UI-locale tag into the shipped copy language (non-zh ⇒ en). */
export function toOutputLang(locale?: string | null): MemoryOutputLang {
  return normalizeLanguage(locale ?? undefined) === 'zh' ? 'zh' : 'en';
}

/**
 * The explicit UI language choice the client syncs into config
 * (`integrations.search.language` — written by Settings → Appearance → Language).
 * Absent, blank or unreadable ⇒ null, so the OS locale decides.
 */
export function configuredUiLocale(): string | null {
  try {
    const language = loadConfig().integrations?.search?.language;
    return typeof language === 'string' && language.trim().length > 0 ? language : null;
  } catch {
    /* unreadable config is not an error here: no explicit choice ⇒ OS locale decides */
    return null;
  }
}

/** A language source: a fixed lang, or a thunk read per render (Settings can change mid-run). */
export type MemoryOutputLangSource = MemoryOutputLang | (() => MemoryOutputLang);

/** Resolve a lang source to the output language actually used this render. */
export function resolveOutputLangSource(lang?: MemoryOutputLangSource): MemoryOutputLang {
  return typeof lang === 'function' ? lang() : (lang ?? 'en');
}

export interface MemoryOutputLocaleOptions {
  /** Explicit UI-locale choice. `undefined` ⇒ read the synced config choice. */
  preferred?: string | null;
  /** OS-locale override (tests). `undefined` ⇒ the host locale. */
  osLocale?: string | null;
}

/**
 * Resolve the language for generated memory output:
 * explicit UI choice > OS locale > 'en' (shared's one rule).
 */
export function resolveMemoryOutputLang(opts: MemoryOutputLocaleOptions = {}): MemoryOutputLang {
  const preferred = opts.preferred === undefined ? configuredUiLocale() : opts.preferred;
  const osLocale = opts.osLocale === undefined ? resolveHostLocale() : opts.osLocale;
  return toOutputLang(resolveUiLocale(preferred, osLocale));
}
