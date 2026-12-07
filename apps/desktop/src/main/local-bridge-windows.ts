import { safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hasErrorCode } from './error-utils';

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
