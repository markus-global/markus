import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';

import enCommon from '../locales/en/common.json';
import enNav from '../locales/en/nav.json';
import enAuth from '../locales/en/auth.json';
import enHome from '../locales/en/home.json';
import enTeam from '../locales/en/team.json';
import enWork from '../locales/en/work.json';
import enSettings from '../locales/en/settings.json';
import enOnboarding from '../locales/en/onboarding.json';
import enBuilder from '../locales/en/builder.json';
import enStore from '../locales/en/store.json';
import enAgent from '../locales/en/agent.json';
import enDeliverables from '../locales/en/deliverables.json';
import enReports from '../locales/en/reports.json';
import enShowcase from '../locales/en/showcase.json';

import zhCommon from '../locales/zh-CN/common.json';
import zhNav from '../locales/zh-CN/nav.json';
import zhAuth from '../locales/zh-CN/auth.json';
import zhHome from '../locales/zh-CN/home.json';
import zhTeam from '../locales/zh-CN/team.json';
import zhWork from '../locales/zh-CN/work.json';
import zhSettings from '../locales/zh-CN/settings.json';
import zhOnboarding from '../locales/zh-CN/onboarding.json';
import zhBuilder from '../locales/zh-CN/builder.json';
import zhStore from '../locales/zh-CN/store.json';
import zhAgent from '../locales/zh-CN/agent.json';
import zhDeliverables from '../locales/zh-CN/deliverables.json';
import zhReports from '../locales/zh-CN/reports.json';
import zhShowcase from '../locales/zh-CN/showcase.json';

import esCommon from '../locales/es/common.json';
import esNav from '../locales/es/nav.json';
import esAuth from '../locales/es/auth.json';
import esHome from '../locales/es/home.json';
import esTeam from '../locales/es/team.json';
import esWork from '../locales/es/work.json';
import esSettings from '../locales/es/settings.json';
import esOnboarding from '../locales/es/onboarding.json';
import esBuilder from '../locales/es/builder.json';
import esStore from '../locales/es/store.json';
import esAgent from '../locales/es/agent.json';
import esDeliverables from '../locales/es/deliverables.json';
import esReports from '../locales/es/reports.json';
import esShowcase from '../locales/es/showcase.json';

import jaCommon from '../locales/ja/common.json';
import jaNav from '../locales/ja/nav.json';
import jaAuth from '../locales/ja/auth.json';
import jaHome from '../locales/ja/home.json';
import jaTeam from '../locales/ja/team.json';
import jaWork from '../locales/ja/work.json';
import jaSettings from '../locales/ja/settings.json';
import jaOnboarding from '../locales/ja/onboarding.json';
import jaBuilder from '../locales/ja/builder.json';
import jaStore from '../locales/ja/store.json';
import jaAgent from '../locales/ja/agent.json';
import jaDeliverables from '../locales/ja/deliverables.json';
import jaReports from '../locales/ja/reports.json';
import jaShowcase from '../locales/ja/showcase.json';

import koCommon from '../locales/ko/common.json';
import koNav from '../locales/ko/nav.json';
import koAuth from '../locales/ko/auth.json';
import koHome from '../locales/ko/home.json';
import koTeam from '../locales/ko/team.json';
import koWork from '../locales/ko/work.json';
import koSettings from '../locales/ko/settings.json';
import koOnboarding from '../locales/ko/onboarding.json';
import koBuilder from '../locales/ko/builder.json';
import koStore from '../locales/ko/store.json';
import koAgent from '../locales/ko/agent.json';
import koDeliverables from '../locales/ko/deliverables.json';
import koReports from '../locales/ko/reports.json';
import koShowcase from '../locales/ko/showcase.json';

import frCommon from '../locales/fr/common.json';
import frNav from '../locales/fr/nav.json';
import frAuth from '../locales/fr/auth.json';
import frHome from '../locales/fr/home.json';
import frTeam from '../locales/fr/team.json';
import frWork from '../locales/fr/work.json';
import frSettings from '../locales/fr/settings.json';
import frOnboarding from '../locales/fr/onboarding.json';
import frBuilder from '../locales/fr/builder.json';
import frStore from '../locales/fr/store.json';
import frAgent from '../locales/fr/agent.json';
import frDeliverables from '../locales/fr/deliverables.json';
import frReports from '../locales/fr/reports.json';
import frShowcase from '../locales/fr/showcase.json';

import deCommon from '../locales/de/common.json';
import deNav from '../locales/de/nav.json';
import deAuth from '../locales/de/auth.json';
import deHome from '../locales/de/home.json';
import deTeam from '../locales/de/team.json';
import deWork from '../locales/de/work.json';
import deSettings from '../locales/de/settings.json';
import deOnboarding from '../locales/de/onboarding.json';
import deBuilder from '../locales/de/builder.json';
import deStore from '../locales/de/store.json';
import deAgent from '../locales/de/agent.json';
import deDeliverables from '../locales/de/deliverables.json';
import deReports from '../locales/de/reports.json';
import deShowcase from '../locales/de/showcase.json';

export const SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'zh-CN', label: '中文' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
] as const;

export const DEFAULT_NS = 'common';
export const NAMESPACES = [
  'common', 'nav', 'auth', 'home', 'team', 'work',
  'settings', 'onboarding', 'builder', 'store',
  'agent', 'deliverables', 'reports', 'showcase',
] as const;

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
      en: {
        common: enCommon,
        nav: enNav,
        auth: enAuth,
        home: enHome,
        team: enTeam,
        work: enWork,
        settings: enSettings,
        onboarding: enOnboarding,
        builder: enBuilder,
        store: enStore,
        agent: enAgent,
        deliverables: enDeliverables,
        reports: enReports,
        showcase: enShowcase,
      },
      'zh-CN': {
        common: zhCommon,
        nav: zhNav,
        auth: zhAuth,
        home: zhHome,
        team: zhTeam,
        work: zhWork,
        settings: zhSettings,
        onboarding: zhOnboarding,
        builder: zhBuilder,
        store: zhStore,
        agent: zhAgent,
        deliverables: zhDeliverables,
        reports: zhReports,
        showcase: zhShowcase,
      },
      es: {
        common: esCommon,
        nav: esNav,
        auth: esAuth,
        home: esHome,
        team: esTeam,
        work: esWork,
        settings: esSettings,
        onboarding: esOnboarding,
        builder: esBuilder,
        store: esStore,
        agent: esAgent,
        deliverables: esDeliverables,
        reports: esReports,
        showcase: esShowcase,
      },
      ja: {
        common: jaCommon,
        nav: jaNav,
        auth: jaAuth,
        home: jaHome,
        team: jaTeam,
        work: jaWork,
        settings: jaSettings,
        onboarding: jaOnboarding,
        builder: jaBuilder,
        store: jaStore,
        agent: jaAgent,
        deliverables: jaDeliverables,
        reports: jaReports,
        showcase: jaShowcase,
      },
      ko: {
        common: koCommon,
        nav: koNav,
        auth: koAuth,
        home: koHome,
        team: koTeam,
        work: koWork,
        settings: koSettings,
        onboarding: koOnboarding,
        builder: koBuilder,
        store: koStore,
        agent: koAgent,
        deliverables: koDeliverables,
        reports: koReports,
        showcase: koShowcase,
      },
      fr: {
        common: frCommon,
        nav: frNav,
        auth: frAuth,
        home: frHome,
        team: frTeam,
        work: frWork,
        settings: frSettings,
        onboarding: frOnboarding,
        builder: frBuilder,
        store: frStore,
        agent: frAgent,
        deliverables: frDeliverables,
        reports: frReports,
        showcase: frShowcase,
      },
      de: {
        common: deCommon,
        nav: deNav,
        auth: deAuth,
        home: deHome,
        team: deTeam,
        work: deWork,
        settings: deSettings,
        onboarding: deOnboarding,
        builder: deBuilder,
        store: deStore,
        agent: deAgent,
        deliverables: deDeliverables,
        reports: deReports,
        showcase: deShowcase,
      },
    },
    fallbackLng: 'en',
    defaultNS: DEFAULT_NS,
    ns: [...NAMESPACES],
    // react-i18next 把 `t` 绑定到 namespaces[0]，除非 nsMode==='fallback'：
    //   useTranslation.js: getFixedT(lng, nsMode === 'fallback' ? namespaces : namespaces[0])
    // 也就是说 useTranslation(['team','common']) 里的 t **只能**查到 team 的 key，
    // 第二个 ns 里的 key 会原样渲染成 key 字符串（曾把「已工作 N 秒」显示成
    // execution.workedForMinutes）。打开 fallback 后 ns 数组才真正成为回退链：
    // ns[0] 命中即用 ns[0]，找不到才继续往下找 —— 纯增量，不影响已命中的文案。
    react: { nsMode: 'fallback' },
    interpolation: {
      escapeValue: false,
    },
    detection: {
      order: ['localStorage', 'navigator'],
      lookupLocalStorage: 'markus-language',
      caches: ['localStorage'],
    },
  });

export default i18n;
