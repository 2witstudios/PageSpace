import { dialog, safeStorage } from 'electron';
import { readFile, rm, writeFile } from 'node:fs/promises';
import type { DesktopPermissions } from '@pagespace/lib/env-bridge/desktop-pairing';
import { hasErrorCode } from './error-utils';
import { mainWindow } from './state';

const KEY_STORAGE_ERROR = 'PageSpace could not access its device key in Windows encrypted storage.';

export async function windowsBridgeKey(action: 'read' | 'write' | 'delete', journal: string, data?: string) {
  const path = `${journal}.dpapi`;
  try {
    if (action === 'delete') {
      await rm(path, { force: true });
      return null;
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error(KEY_STORAGE_ERROR);
    if (action === 'write') {
      if (!data) throw new Error(KEY_STORAGE_ERROR);
      await writeFile(path, safeStorage.encryptString(data), { flag: 'wx', flush: true });
      return null;
    }
    return safeStorage.decryptString(await readFile(path));
  } catch (error) {
    if (action === 'read' && hasErrorCode(error, 'ENOENT')) return null;
    throw new Error(KEY_STORAGE_ERROR);
  }
}

function consentDialog(message: string, detail: string, buttons: string[], signal: AbortSignal) {
  const cancelId = buttons.length - 1;
  if (signal.aborted) return Promise.resolve({ response: cancelId });
  const options = { type: 'question' as const, title: 'PageSpace', message, detail, buttons, cancelId, defaultId: cancelId, signal };
  const window = mainWindow;
  return window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

export async function windowsBridgeConsent(
  { account, origin, drive, folder }: { account: string; origin: string; drive: string; folder: string },
  signal: AbortSignal,
): Promise<DesktopPermissions | null> {
  const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  const detail = [
    `PageSpace account: ${oneLine(account)}`,
    `Deployment: ${oneLine(origin)}`,
    `Drive: ${oneLine(drive)}`,
    `Folder: ${oneLine(folder)}`,
    '',
    'File contents and results can be sent to PageSpace. Disconnect or quit from the PageSpace system tray icon to stop the connection.',
  ].join('\n');

  const start = await consentDialog('Allow PageSpace to read files in this folder?', detail,
    ['Connect read-only', 'Choose permissions', 'Cancel'], signal);
  const permissions: DesktopPermissions = { write: false, execute: false, terminal: false };
  if (signal.aborted || start.response === 2) return null;
  if (start.response === 0) return permissions;

  const choices = [
    ['write', 'Allow file writes?', 'Sensitive writes require separate passkey approval.'],
    ['execute', 'Allow commands?', 'Approved commands run with your Windows privileges and can reach beyond this folder.'],
    ['terminal', 'Allow terminals?', 'Opening a terminal requires separate passkey approval. The shell can reach beyond this folder.'],
  ] as const;
  for (const [permission, title, explanation] of choices) {
    const { response } = await consentDialog(title, explanation, ['Allow', 'Skip', 'Cancel connection'], signal);
    if (signal.aborted || response === 2) return null;
    permissions[permission] = response === 0;
  }

  const { response } = await consentDialog('Connect this folder?', detail,
    ['Allow connection', 'Cancel'], signal);
  return response === 0 && !signal.aborted ? permissions : null;
}
