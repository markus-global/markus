import { Tray, Menu, nativeImage, app, shell } from 'electron';
import { join } from 'node:path';
import { restoreOrCreateWindow } from './window.js';
import { getLocale, i18n } from './menu.js';

/**
 * Tray labels come from the SAME table as the native menu (menu.ts#i18n) and
 * the same resolver (getLocale → getUiLocale): the tray used to read
 * `app.getLocale()` directly, so a user who picked English in Settings still
 * got a Chinese tray on a Chinese macOS. One writer, every shipped language.
 */
const trayLabel = (key: string): string => i18n[getLocale()]?.[key] ?? i18n.en[key] ?? key;

let tray: Tray | null = null;

export function setupTray(backendUrl: string): void {
  const iconPath = join(app.getAppPath().replace('app.asar', 'app.asar.unpacked'), 'dist', 'icon.png');
  let icon: Electron.NativeImage;
  try {
    icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  } catch {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip('Markus');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: trayLabel('showWindow'),
      click: () => restoreOrCreateWindow(backendUrl),
    },
    {
      label: trayLabel('openInBrowser'),
      click: () => shell.openExternal(backendUrl),
    },
    { type: 'separator' },
    {
      label: trayLabel('quit'),
      click: () => app.quit(),
    },
  ]);

  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    restoreOrCreateWindow(backendUrl);
  });
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy();
    tray = null;
  }
}
