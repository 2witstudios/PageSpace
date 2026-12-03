import { mainWindow } from './state';
import { buildDesktopCss } from './desktop-css';
import { desktopDoubleClickScript } from './desktop-double-click';

export function injectDesktopStyles(): void {
  if (!mainWindow) return;

  mainWindow.webContents.insertCSS(buildDesktopCss(process.platform === 'darwin'));
}

export function injectDoubleClickHandler(): void {
  if (!mainWindow) return;

  mainWindow.webContents.executeJavaScript(desktopDoubleClickScript);
}
