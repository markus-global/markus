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
};

function getLocale(): string {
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
