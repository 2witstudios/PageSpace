import { safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { DesktopPermissions } from '@pagespace/lib/env-bridge/desktop-pairing';
import { hasErrorCode } from './error-utils';
import { bridgeConsentDialog as consentDialog } from './local-bridge-permission-dialog';

const KEY_STORAGE_ERROR = 'PageSpace could not access its device key in Windows encrypted storage.';

export async function windowsBridgeKey(action: 'read' | 'write' | 'update' | 'delete', journal: string, data?: string) {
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
    if (action === 'update') {
      if (!data) throw new Error(KEY_STORAGE_ERROR);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, safeStorage.encryptString(data), { flag: 'wx', flush: true });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
      return null;
    }
    return safeStorage.decryptString(await readFile(path));
  } catch (error) {
    if (action === 'read' && hasErrorCode(error, 'ENOENT')) return null;
    throw new Error(KEY_STORAGE_ERROR);
  }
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
