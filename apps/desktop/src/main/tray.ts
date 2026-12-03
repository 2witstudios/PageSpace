import { Menu, Tray, nativeImage, app } from 'electron';
import * as path from 'path';
import { mainWindow, setTray, tray, setIsQuitting } from './state';
import { createWindow } from './window';
import { initializeLocalBridges, localBridgeMenuItems } from './local-bridge';
import { APP_IDENTITY } from '../shared/current-app-identity';

export function createTray(): void {
  const iconPath = path.join(
    __dirname,
    '../..',
    APP_IDENTITY.iconDir,
    APP_IDENTITY.trayIconFile,
  );
  const icon = nativeImage.createFromPath(iconPath);

  const newTray = new Tray(icon.resize({ width: 16, height: 16 }));
  setTray(newTray);

  const updateMenu = () => {
    if (newTray.isDestroyed()) return;
    newTray.setContextMenu(Menu.buildFromTemplate([
      {
        label: `Show ${APP_IDENTITY.displayName}`,
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          } else {
            createWindow();
          }
        },
      },
      { type: 'separator' },
      ...localBridgeMenuItems(),
      {
        label: 'Quit',
        click: () => {
          setIsQuitting(true);
          app.quit();
        },
      },
    ]));
  };

  newTray.setToolTip(APP_IDENTITY.displayName);
  updateMenu();
  void initializeLocalBridges(updateMenu);

  newTray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    } else {
      createWindow();
    }
  });
}

export function destroyTray(): void {
  if (tray) {
    tray.destroy();
    setTray(null);
  }
}
