import { app, Menu, shell, BrowserWindow } from 'electron';
import { checkForUpdatesNow, getUpdateState, installUpdateNow } from './updater.js';
import { getUiLocale } from './ui-locale.js';

const IS_MAS = process.env['MARKUS_MAS'] === 'true';
const isMac = process.platform === 'darwin';

/**
 * Every label the native menu can render, per locale.
 *
 * Exported so a test can assert key parity: a locale that misses one key would
 * otherwise render an empty menu item with no error anywhere.
 */
export const i18n: Record<string, Record<string, string>> = {
  zh: {
    file: '文件',
    edit: '编辑',
    view: '视图',
    window: '窗口',
    help: '帮助',
    showWindow: '显示窗口',
    openInBrowser: '在浏览器中打开',
    settings: '设置',
    documentation: '文档',
    reportIssue: '反馈问题',
    accountBilling: '账户与订阅',
    checkForUpdates: '检查更新…',
    restartToUpdate: '重启升级版本…',
    downloadingUpdate: '正在下载更新…',
    checkingForUpdates: '正在检查…',
    upToDate: '已是最新版本',
    checkFailed: '检查失败，点击重试',
    updateUnsupported: '自动更新不可用',
    upgradeToFull: '升级到完整版',
    about: '关于 Markus',
    services: '服务',
    hide: '隐藏 Markus',
    hideOthers: '隐藏其他',
    unhide: '显示全部',
    quit: '退出 Markus',
    close: '关闭窗口',
    closeTab: '关闭标签页',
    newTab: '新建标签页',
    undo: '撤销',
    redo: '重做',
    cut: '剪切',
    copy: '拷贝',
    paste: '粘贴',
    selectAll: '全选',
    reload: '重新加载',
    forceReload: '强制重新加载',
    devTools: '开发者工具',
    resetZoom: '实际大小',
    zoomIn: '放大',
    zoomOut: '缩小',
    fullscreen: '进入全屏幕',
    minimize: '最小化',
    zoom: '缩放',
    front: '前置全部窗口',
  },
  en: {
    file: 'File',
    edit: 'Edit',
    view: 'View',
    window: 'Window',
    help: 'Help',
    showWindow: 'Show Window',
    openInBrowser: 'Open in Browser',
    settings: 'Settings',
    documentation: 'Documentation',
    reportIssue: 'Report Issue',
    accountBilling: 'Account & Billing',
    checkForUpdates: 'Check for Updates…',
    restartToUpdate: 'Restart to Upgrade…',
    downloadingUpdate: 'Downloading Update…',
    checkingForUpdates: 'Checking…',
    upToDate: 'You are up to date',
    checkFailed: 'Check failed — click to retry',
    updateUnsupported: 'Updates unavailable',
    upgradeToFull: 'Upgrade to Full Version',
    about: 'About Markus',
    services: 'Services',
    hide: 'Hide Markus',
    hideOthers: 'Hide Others',
    unhide: 'Show All',
    quit: 'Quit Markus',
    close: 'Close Window',
    closeTab: 'Close Tab',
    newTab: 'New Tab',
    undo: 'Undo',
    redo: 'Redo',
    cut: 'Cut',
    copy: 'Copy',
    paste: 'Paste',
    selectAll: 'Select All',
    reload: 'Reload',
    forceReload: 'Force Reload',
    devTools: 'Toggle Developer Tools',
    resetZoom: 'Actual Size',
    zoomIn: 'Zoom In',
    zoomOut: 'Zoom Out',
    fullscreen: 'Toggle Full Screen',
    minimize: 'Minimize',
    zoom: 'Zoom',
    front: 'Bring All to Front',
  },
  es: {
    file: 'Archivo',
    edit: 'Editar',
    view: 'Ver',
    window: 'Ventana',
    help: 'Ayuda',
    showWindow: 'Mostrar ventana',
    openInBrowser: 'Abrir en el navegador',
    settings: 'Ajustes',
    documentation: 'Documentación',
    reportIssue: 'Informar de un problema',
    accountBilling: 'Cuenta y facturación',
    checkForUpdates: 'Buscar actualizaciones…',
    restartToUpdate: 'Reiniciar para actualizar…',
    downloadingUpdate: 'Descargando actualización…',
    checkingForUpdates: 'Buscando…',
    upToDate: 'Ya tienes la última versión',
    checkFailed: 'No se pudo comprobar — pulsa para reintentar',
    updateUnsupported: 'Actualizaciones no disponibles',
    upgradeToFull: 'Actualizar a la versión completa',
    about: 'Acerca de Markus',
    services: 'Servicios',
    hide: 'Ocultar',
    hideOthers: 'Ocultar otros',
    unhide: 'Mostrar todo',
    quit: 'Salir',
    close: 'Cerrar ventana',
    closeTab: 'Cerrar pestaña',
    newTab: 'Nueva pestaña',
    undo: 'Deshacer',
    redo: 'Rehacer',
    cut: 'Cortar',
    copy: 'Copiar',
    paste: 'Pegar',
    selectAll: 'Seleccionar todo',
    reload: 'Recargar',
    forceReload: 'Forzar recarga',
    devTools: 'Herramientas de desarrollo',
    resetZoom: 'Tamaño real',
    zoomIn: 'Ampliar',
    zoomOut: 'Reducir',
    fullscreen: 'Pantalla completa',
    minimize: 'Minimizar',
    zoom: 'Zoom',
    front: 'Traer todo al frente',
  },
  ja: {
    file: 'ファイル',
    edit: '編集',
    view: '表示',
    window: 'ウィンドウ',
    help: 'ヘルプ',
    showWindow: 'ウインドウを表示',
    openInBrowser: 'ブラウザで開く',
    settings: '設定…',
    documentation: 'ドキュメント',
    reportIssue: '不具合を報告',
    accountBilling: 'アカウントと課金',
    checkForUpdates: 'アップデートを確認…',
    restartToUpdate: '再起動してアップグレード…',
    downloadingUpdate: 'アップデートをダウンロード中…',
    checkingForUpdates: '確認中…',
    upToDate: '最新です',
    checkFailed: '確認に失敗しました。クリックで再試行',
    updateUnsupported: 'アップデート利用不可',
    upgradeToFull: '完整版にアップグレード',
    about: 'Markus について',
    services: 'サービス',
    hide: 'Markus を隠れる',
    hideOthers: 'ほかを隠れる',
    unhide: 'すべてを表示',
    quit: 'Markus を終了',
    close: 'ウィンドウを閉じる',
    closeTab: 'タブを閉じる',
    newTab: '新規タブ',
    undo: '取り消す',
    redo: 'やり直す',
    cut: 'カット',
    copy: 'コピー',
    paste: '貼り付け',
    selectAll: 'すべて選択',
    reload: '再読み込み',
    forceReload: '強制再読み込み',
    devTools: '開発者ツール',
    resetZoom: '実際のサイズ',
    zoomIn: '拡大',
    zoomOut: '縮小',
    fullscreen: 'フルスクリーン切替',
    minimize: '最小化',
    zoom: 'ズーム',
    front: '前面にすべて移動',
  },
  ko: {
    file: '파일',
    edit: '편집',
    view: '보기',
    window: '창',
    help: '도움말',
    showWindow: '창 표시',
    openInBrowser: '브라우저에서 열기',
    settings: '설정…',
    documentation: '문서',
    reportIssue: '문제 보고',
    accountBilling: '계정 및 결제',
    checkForUpdates: '업데이트 확인…',
    restartToUpdate: '다시 시작하여 업그레이드…',
    downloadingUpdate: '업데이트 다운로드 중…',
    checkingForUpdates: '확인 중…',
    upToDate: '최신 버전입니다',
    checkFailed: '확인 실패 — 클릭하여 재시도',
    updateUnsupported: '업데이트를 사용할 수 없음',
    upgradeToFull: '전체 버전으로 업그레이드',
    about: 'Markus 정보',
    services: '서비스',
    hide: 'Markus 숨기기',
    hideOthers: '다른 항목 숨기기',
    unhide: '모두 표시',
    quit: 'Markus 종료',
    close: '창 닫기',
    closeTab: '탭 닫기',
    newTab: '새 탭',
    undo: '실행 취소',
    redo: '다시 실행',
    cut: '잘라내기',
    copy: '복사',
    paste: '붙여넣기',
    selectAll: '모두 선택',
    reload: '새로 고침',
    forceReload: '강제 새로 고침',
    devTools: '개발자 도구',
    resetZoom: '실제 크기',
    zoomIn: '확대',
    zoomOut: '축소',
    fullscreen: '전체 화면 전환',
    minimize: '최소화',
    zoom: '줌',
    front: '모두 앞으로',
  },
  fr: {
    file: 'Fichier',
    edit: 'Édition',
    view: 'Affichage',
    window: 'Fenêtre',
    help: 'Aide',
    showWindow: 'Afficher la fenêtre',
    openInBrowser: 'Ouvrir dans le navigateur',
    settings: 'Réglages…',
    documentation: 'Documentation',
    reportIssue: 'Signaler un problème',
    accountBilling: 'Compte et facturation',
    checkForUpdates: 'Rechercher des mises à jour…',
    restartToUpdate: 'Redémarrer pour mettre à niveau…',
    downloadingUpdate: 'Téléchargement de la mise à jour…',
    checkingForUpdates: 'Recherche…',
    upToDate: 'Vous êtes à jour',
    checkFailed: 'Échec de la vérification — cliquez pour réessayer',
    updateUnsupported: 'Mises à jour indisponibles',
    upgradeToFull: 'Passer à la version complète',
    about: 'À propos de Markus',
    services: 'Services',
    hide: 'Markus',
    hideOthers: 'Masquer les autres',
    unhide: 'Tout afficher',
    quit: 'Quitter Markus',
    close: 'Fermer la fenêtre',
    closeTab: "Fermer l'onglet",
    newTab: 'Nouvel onglet',
    undo: 'Annuler',
    redo: 'Rétablir',
    cut: 'Couper',
    copy: 'Copier',
    paste: 'Coller',
    selectAll: 'Tout sélectionner',
    reload: 'Recharger',
    forceReload: 'Recharger forcé',
    devTools: 'Outils de développement',
    resetZoom: 'Taille réelle',
    zoomIn: 'Zoom avant',
    zoomOut: 'Zoom arrière',
    fullscreen: 'Plein écran',
    minimize: 'Réduire',
    zoom: 'Zoom',
    front: 'Tout mettre au premier plan',
  },
  de: {
    file: 'Ablage',
    edit: 'Bearbeiten',
    view: 'Ansicht',
    window: 'Fenster',
    help: 'Hilfe',
    showWindow: 'Fenster anzeigen',
    openInBrowser: 'Im Browser öffnen',
    settings: 'Einstellungen…',
    documentation: 'Dokumentation',
    reportIssue: 'Problem melden',
    accountBilling: 'Konto und Abrechnung',
    checkForUpdates: 'Nach Updates suchen…',
    restartToUpdate: 'Zum Upgrade neu starten…',
    downloadingUpdate: 'Update wird geladen…',
    checkingForUpdates: 'Suche läuft…',
    upToDate: 'Du bist auf dem neuesten Stand',
    checkFailed: 'Prüfung fehlgeschlagen — zum Wiederholen klicken',
    updateUnsupported: 'Updates nicht verfügbar',
    upgradeToFull: 'Auf Vollversion upgraden',
    about: 'Über Markus',
    services: 'Dienste',
    hide: 'Markus ausblenden',
    hideOthers: 'Andere ausblenden',
    unhide: 'Alle anzeigen',
    quit: 'Markus beenden',
    close: 'Fenster schließen',
    closeTab: 'Tab schließen',
    newTab: 'Neuer Tab',
    undo: 'Rückgängig',
    redo: 'Wiederholen',
    cut: 'Ausschneiden',
    copy: 'Kopieren',
    paste: 'Einfügen',
    selectAll: 'Alles auswählen',
    reload: 'Neu laden',
    forceReload: 'Erzwungen neu laden',
    devTools: 'Developer Tools',
    resetZoom: 'Tatsächliche Größe',
    zoomIn: 'Vergrößern',
    zoomOut: 'Verkleinern',
    fullscreen: 'Vollbild umschalten',
    minimize: 'Minimieren',
    zoom: 'Zoom',
    front: 'Alle in den Vordergrund',
  },
};

export function getLocale(): string {
  // Same resolver as the splash, notifications and the app (shared/locale.ts).
  // The table below ships all three languages, so this can pass the locale
  // straight through instead of collapsing everything to en/zh.
  return getUiLocale() === 'zh-CN' ? 'zh' : getUiLocale();
}

function sendRendererShortcut(type: 'close-tab' | 'new-tab'): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  win.webContents.send('app:shortcut', { type });
}

function handleReload(ignoreCache = false): void {
  // Lazy import avoids circular deps with embedded-browser ↔ window.
  void import('./embedded-browser.js').then((m) => {
    m.handleReloadShortcut({ ignoreCache });
  });
}

export function setupMenu(backendUrl: string): void {
  const lang = getLocale();
  const t = i18n[lang] ?? i18n['en'];

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' as const, label: t['about'] },
        { type: 'separator' as const },
        { role: 'services' as const, label: t['services'] },
        { type: 'separator' as const },
        { role: 'hide' as const, label: t['hide'] },
        { role: 'hideOthers' as const, label: t['hideOthers'] },
        { role: 'unhide' as const, label: t['unhide'] },
        { type: 'separator' as const },
        { role: 'quit' as const, label: t['quit'] },
      ],
    }] : []),
    {
      label: t['file'],
      submenu: [
        {
          label: t['openInBrowser'],
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => shell.openExternal(backendUrl),
        },
        { type: 'separator' },
        {
          label: t['settings'],
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.loadURL(`${backendUrl}/#settings`);
          },
        },
        { type: 'separator' },
        // Cmd/Ctrl+W closes a right-panel tab (handled in renderer) — never the app window.
        {
          label: t['closeTab'],
          accelerator: 'CmdOrCtrl+W',
          click: () => sendRendererShortcut('close-tab'),
        },
        {
          label: t['newTab'],
          accelerator: 'CmdOrCtrl+T',
          click: () => sendRendererShortcut('new-tab'),
        },
        {
          label: t['close'],
          accelerator: 'CmdOrCtrl+Shift+W',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            win?.close();
          },
        },
        ...(!isMac ? [
          { type: 'separator' as const },
          { role: 'quit' as const, label: t['quit'] },
        ] : []),
      ],
    },
    {
      label: t['edit'],
      submenu: [
        { role: 'undo', label: t['undo'] },
        { role: 'redo', label: t['redo'] },
        { type: 'separator' },
        { role: 'cut', label: t['cut'] },
        { role: 'copy', label: t['copy'] },
        { role: 'paste', label: t['paste'] },
        { role: 'selectAll', label: t['selectAll'] },
      ],
    },
    {
      label: t['view'],
      submenu: [
        // Visible embedded browser → reload that tab; otherwise reload Markus.
        {
          label: t['reload'],
          accelerator: 'CmdOrCtrl+R',
          click: () => handleReload(false),
        },
        {
          label: t['forceReload'],
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => handleReload(true),
        },
        { role: 'toggleDevTools', label: t['devTools'] },
        { type: 'separator' },
        { role: 'resetZoom', label: t['resetZoom'] },
        { role: 'zoomIn', label: t['zoomIn'] },
        { role: 'zoomOut', label: t['zoomOut'] },
        { type: 'separator' },
        { role: 'togglefullscreen', label: t['fullscreen'] },
      ],
    },
    {
      label: t['window'],
      submenu: [
        { role: 'minimize', label: t['minimize'] },
        { role: 'zoom', label: t['zoom'] },
        ...(isMac ? [
          { type: 'separator' as const },
          { role: 'front' as const, label: t['front'] },
        ] : [
          {
            label: t['close'],
            accelerator: 'CmdOrCtrl+Shift+W',
            click: () => {
              const win = BrowserWindow.getFocusedWindow();
              win?.close();
            },
          },
        ]),
      ],
    },
    {
      label: t['help'],
      submenu: [
        {
          label: t['documentation'],
          click: () => shell.openExternal('https://markus.global/docs'),
        },
        {
          label: t['reportIssue'],
          click: () => shell.openExternal('https://github.com/markus-global/markus/issues'),
        },
        { type: 'separator' },
        {
          label: t['accountBilling'],
          click: () => shell.openExternal('https://markus.global/settings'),
        },
        { type: 'separator' },
        ...(IS_MAS ? [{
          label: t['upgradeToFull'],
          click: () => shell.openExternal('https://markus.global/#download'),
        }] : [(() => {
          // The menu mirrors the SAME three states as the account-popover entry and
          // the top banner: check → downloading → restart. It reads the state
          // machine instead of guessing from a version comparison of its own; the
          // menu is rebuilt by main.ts whenever that state changes.
          const updateState = getUpdateState();
          if (updateState.unsupportedReason) {
            // The updater will never run on this device/build — the item must
            // say so instead of offering a click that does nothing.
            return { label: t['updateUnsupported'], enabled: false };
          }
          if (updateState.phase === 'ready') {
            return {
              label: t['restartToUpdate'],
              click: () => { installUpdateNow(); },
            };
          }
          if (updateState.phase === 'checking') {
            // The click must visibly land; the answer is a network round trip and
            // a silent 1-2s reads as a dead menu item.
            return { label: t['checkingForUpdates'], enabled: false };
          }
          if (updateState.phase === 'downloading') {
            return { label: t['downloadingUpdate'], enabled: false };
          }
          if (updateState.phase === 'error') {
            // Clickable on purpose: the label says retry, so it must retry.
            return {
              label: t['checkFailed'],
              click: () => { void checkForUpdatesNow(); },
            };
          }
          if (updateState.phase === 'up-to-date') {
            // Transient (see UP_TO_DATE_VISIBLE_MS): the main process hands the
            // entry back to "Check for Updates" on its own.
            return { label: t['upToDate'], enabled: false };
          }
          return {
            label: t['checkForUpdates'],
            click: () => {
              // Route through the updater state machine — importing electron-updater
              // here would be a second writer of update state (and would bypass the
              // MAS/unpackaged guards plus the renderer notification).
              void checkForUpdatesNow();
            },
          };
        })()]),
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
