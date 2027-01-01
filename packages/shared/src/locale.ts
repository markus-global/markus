/**
 * Locale helpers — the single place that answers "what language is this host /
 * user running in?".
 *
 * Used to internationalize generated *display* strings (e.g. the name of the
 * default Secretary agent) so a first-run user never sees an English name in a
 * non-English environment.
 */

/** Reduce a BCP-47 / POSIX locale to its bare language subtag ('zh-CN' → 'zh'). */
export function normalizeLanguage(locale?: string): string {
  if (!locale) return 'en';
  const lang = locale.toLowerCase().trim().split(/[-_]/, 1)[0];
  return lang || 'en';
}

/**
 * Best-effort locale of the machine running Markus. Node's `Intl` reflects the
 * OS/`LANG` setting; we fall back to the raw POSIX env vars, then to 'en'.
 */
export function resolveHostLocale(): string {
  try {
    const l = Intl.DateTimeFormat().resolvedOptions().locale;
    if (l) return l;
  } catch { /* Intl unavailable — fall through */ }
  return process.env['LC_ALL'] || process.env['LC_MESSAGES'] || process.env['LANG'] || 'en';
}

/* ────────────────────────────────────────────────────────────────────────────
 * UI locale — ONE resolver for every surface
 *
 * Before this existed, "which language is the user in?" had three answers:
 * the web UI read its own preference, the desktop main process read the OS
 * locale (`app.getLocale()`), and splash.html read `navigator.language`. A user
 * who picked English in Settings on a Chinese macOS therefore got an English
 * app behind a Chinese splash screen.
 *
 * Rule, exactly as specified by the owner (2026-11-28):
 *   1. an explicit user choice wins (Settings → Appearance → Language)
 *   2. otherwise the operating-system locale decides (first run)
 *   3. otherwise English
 * ──────────────────────────────────────────────────────────────────────────── */

export const SUPPORTED_UI_LOCALES = ['en', 'zh-CN', 'ja', 'ko', 'es', 'fr', 'de'] as const;
export type UiLocale = (typeof SUPPORTED_UI_LOCALES)[number];

/** Match a BCP-47 tag to a supported locale by language subtag ('zh-Hans-CN' → 'zh-CN'). */
function matchSupported(locale: string | null | undefined): UiLocale | null {
  if (!locale) return null;
  const tag = locale.toLowerCase().trim().replace(/_/g, '-');
  for (const supported of SUPPORTED_UI_LOCALES) {
    if (tag === supported.toLowerCase()) return supported;
  }
  // Region-qualified or differently-cased tags ('zh-TW', 'JA-jp'): match on the
  // bare subtag. Only `zh-CN` carries a region, so a bare 'zh' resolves to it.
  const bare = normalizeLanguage(tag);
  return (SUPPORTED_UI_LOCALES as readonly string[]).find((s) => s === bare || s.split('-')[0] === bare) as UiLocale | undefined ?? null;
}

/**
 * Resolve the locale every surface should use. `preferred` is the stored user
 * choice (may be empty); `osLocale` is `app.getLocale()` / `navigator.language`.
 */
export function resolveUiLocale(preferred?: string | null, osLocale?: string | null): UiLocale {
  return matchSupported(preferred) ?? matchSupported(osLocale) ?? 'en';
}

/**
 * Copy for the desktop's own surfaces (boot screen, and anything else that must
 * render before the web UI exists).
 *
 * This table is the ONLY owner of those strings: splash.html deliberately ships
 * with no words in it and the main process injects them, so a language can never
 * be "half" applied to that screen again.
 */
export interface SplashCopy {
  subtitle: string;
  statuses: {
    boot: string; config: string; llm: string; services: string; ready: string;
    /** Boot-chain transitions that are not numbered stages (main.ts emits them). */
    reuse: string; takeover: string; dbCheck: string;
    /** The boot-failure line: two fragments so the error message stays untranslated between them. */
    errorLabel: string; errorHint: string;
  };
  tips: string[];
}

export const SPLASH_COPY: Record<UiLocale, SplashCopy> = {
  en: {
    subtitle: 'AI Digital Employees',
    statuses: {
      boot: 'Preparing Markus…',
      config: 'Loading your settings…',
      llm: 'Connecting your models…',
      services: 'Restoring agents and workspaces…',
      ready: 'Opening your workspace…',
      reuse: 'Connecting to running server…',
      takeover: 'Restarting server (upgrading)…',
      dbCheck: 'Checking database… (a large database may take a few minutes on first upgrade)',
      errorLabel: 'Error',
      errorHint: 'You can use Markus CLI instead:',
    },
    tips: [
      '<b>{mod}P</b> to search agents, tasks and docs',
      '<b>{mod}/</b> for all keyboard shortcuts',
      'Agents are restoring their context in the background',
      'Right panel: browser <b>{mod}L</b> · terminal <b>{mod}J</b>',
      'First upgrade checks the database — large ones take a few minutes',
    ],
  },
  'zh-CN': {
    subtitle: 'AI 数字员工平台',
    statuses: {
      boot: '正在准备 Markus…',
      config: '正在加载你的设置…',
      llm: '正在连接模型服务…',
      services: '正在恢复智能体与工作区…',
      ready: '正在打开工作区…',
      reuse: '正在连接已运行的服务…',
      takeover: '正在重启服务（升级中）…',
      dbCheck: '正在检查数据库…（大库首次升级可能需要几分钟，请勿关闭）',
      errorLabel: '错误',
      errorHint: '你可以改用命令行启动：',
    },
    tips: [
      '<b>{mod}P</b> 打开全局搜索，找人、找任务、找文档',
      '<b>{mod}/</b> 查看全部快捷键',
      'Agent 正在恢复上下文，稍后即可继续对话',
      '右侧栏：浏览器 <b>{mod}L</b> · 终端 <b>{mod}J</b>',
      '首次升级会检查数据库，大库可能需要几分钟',
    ],
  },
  es: {
    subtitle: 'Empleados digitales con IA',
    statuses: {
      boot: 'Preparando Markus…',
      config: 'Cargando tu configuración…',
      llm: 'Conectando tus modelos…',
      services: 'Restaurando agentes y espacios de trabajo…',
      ready: 'Abriendo tu espacio de trabajo…',
      reuse: 'Conectando al servidor en ejecución…',
      takeover: 'Reiniciando el servidor (actualizando)…',
      dbCheck: 'Comprobando la base de datos… (una base grande puede tardar unos minutos en la primera actualización)',
      errorLabel: 'Error',
      errorHint: 'Puedes usar la CLI de Markus:',
    },
    tips: [
      '<b>{mod}P</b> para buscar agentes, tareas y documentos',
      '<b>{mod}/</b> para ver todos los atajos',
      'Los agentes están restaurando su contexto en segundo plano',
      'Panel derecho: navegador <b>{mod}L</b> · terminal <b>{mod}J</b>',
      'La primera actualización revisa la base de datos; una grande tarda unos minutos',
    ],
  },
  ja: {
    subtitle: 'AI デジタル社員',
    statuses: {
      boot: 'Markus を準備しています…',
      config: '設定を読み込んでいます…',
      llm: 'モデルに接続しています…',
      services: 'エージェントとワークスペースを復元しています…',
      ready: 'ワークスペースを開いています…',
      reuse: '実行中のサーバーに接続しています…',
      takeover: 'サーバーを再起動しています（アップグレード中）…',
      dbCheck: 'データベースを確認しています…（大きい場合は初回のアップグレードで数分かかることがあります）',
      errorLabel: 'エラー',
      errorHint: 'Markus CLI を代わりに使えます：',
    },
    tips: [
      '<b>{mod}P</b> でエージェント・タスク・ドキュメントを検索',
      '<b>{mod}/</b> ですべてのキーボードショートカットを表示',
      'エージェントはバックグラウンドでコンテキストを復元しています',
      '右パネル: ブラウザ <b>{mod}L</b> · ターミナル <b>{mod}J</b>',
      '初回のアップグレードではデータベースを確認します。大きい場合は数分かかります',
    ],
  },
  ko: {
    subtitle: 'AI 디지털 직원',
    statuses: {
      boot: 'Markus를 준비하는 중…',
      config: '설정을 불러오는 중…',
      llm: '모델에 연결하는 중…',
      services: '에이전트와 작업 공간을 복원하는 중…',
      ready: '작업 공간을 여는 중…',
      reuse: '실행 중인 서버에 연결 중…',
      takeover: '서버를 다시 시작하는 중(업그레이드)…',
      dbCheck: '데이터베이스 확인 중… (큰 DB는 첫 업그레이드에서 몇 분 걸릴 수 있습니다)',
      errorLabel: '오류',
      errorHint: '대신 Markus CLI를 사용할 수 있습니다:',
    },
    tips: [
      '<b>{mod}P</b>로 에이전트, 작업, 문서 검색',
      '<b>{mod}/</b>로 모든 키보드 단축키 보기',
      '에이전트가 백그라운드에서 컨텍스트를 복원하고 있습니다',
      '오른쪽 패널: 브라우저 <b>{mod}L</b> · 터미널 <b>{mod}J</b>',
      '첫 업그레이드에서는 데이터베이스를 확인합니다. 큰 DB는 몇 분 걸릴 수 있습니다',
    ],
  },
  fr: {
    subtitle: 'Employés numériques IA',
    statuses: {
      boot: 'Préparation de Markus…',
      config: "Chargement de vos paramètres…",
      llm: 'Connexion de vos modèles…',
      services: 'Restauration des agents et des espaces de travail…',
      ready: "Ouverture de votre espace de travail…",
      reuse: 'Connexion au serveur en cours d\'exécution…',
      takeover: 'Redémarrage du serveur (mise à niveau)…',
      dbCheck: 'Vérification de la base de données… (une grosse base peut prendre quelques minutes à la première mise à niveau)',
      errorLabel: 'Erreur',
      errorHint: 'Vous pouvez utiliser la CLI Markus :',
    },
    tips: [
      "<b>{mod}P</b> pour rechercher agents, tâches et documents",
      '<b>{mod}/</b> pour voir tous les raccourcis clavier',
      'Les agents restaurent leur contexte en arrière-plan',
      'Panneau droit : navigateur <b>{mod}L</b> · terminal <b>{mod}J</b>',
      "La première mise à niveau vérifie la base de données ; une grosse prend quelques minutes",
    ],
  },
  de: {
    subtitle: 'Digitale KI-Mitarbeiter',
    statuses: {
      boot: 'Markus wird vorbereitet…',
      config: 'Einstellungen werden geladen…',
      llm: 'Modelle werden verbunden…',
      services: 'Agenten und Arbeitsbereiche werden wiederhergestellt…',
      ready: 'Arbeitsbereich wird geöffnet…',
      reuse: 'Verbindung zum laufenden Server…',
      takeover: 'Server wird neu gestartet (Upgrade)…',
      dbCheck: 'Datenbank wird geprüft… (eine große Datenbank kann beim ersten Upgrade einige Minuten dauern)',
      errorLabel: 'Fehler',
      errorHint: 'Du kannst stattdessen die Markus-CLI verwenden:',
    },
    tips: [
      '<b>{mod}P</b> sucht Agenten, Aufgaben und Dokumente',
      '<b>{mod}/</b> zeigt alle Tastenkürzel',
      'Agenten stellen ihren Kontext im Hintergrund wieder her',
      'Rechtes Panel: Browser <b>{mod}L</b> · Terminal <b>{mod}J</b>',
      'Das erste Upgrade prüft die Datenbank — große dauern einige Minuten',
    ],
  },
};

/** Copy for one boot stage; unknown stages fall back to the neutral "boot" line. */
export function splashStatus(locale: UiLocale, stage: string): string {
  const copy = SPLASH_COPY[locale];
  return (copy.statuses as Record<string, string>)[stage] ?? copy.statuses.boot;
}

/**
 * The keyboard modifier the splash tips spell out: ⌘ on macOS, Ctrl+ elsewhere.
 *
 * The tips used to hard-code `⌘K` / `⌘/` / `⌘B` for every platform — and named
 * shortcuts that do not exist: global search is ⌘P (not ⌘K) and ⌘B toggles the
 * LEFT sidebar (the right panel is ⌘L browser / ⌘J terminal). `{mod}` in the
 * tips is substituted by splashTips() for the running platform.
 */
export function splashModifier(platform: string): string {
  return platform === 'darwin' ? '⌘' : 'Ctrl+';
}

/** Splash tips with `{mod}` filled in for the running platform. */
export function splashTips(locale: UiLocale, platform: string): string[] {
  return SPLASH_COPY[locale].tips.map(t => t.replace(/\{mod\}/g, splashModifier(platform)));
}
