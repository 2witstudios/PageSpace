import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { draftStoragePrefixOf } from '@/lib/auth/clear-user-stores-core';

const localKey = (userId: string, key: string) => `${draftStoragePrefixOf(userId)}${key}`;

export const readLocal = (userId: string, key: string): string =>
  (typeof window !== 'undefined' && localStorage.getItem(localKey(userId, key))) || '';

export const writeLocal = (userId: string, key: string, value: string): void => {
  if (typeof window === 'undefined') return;
  localStorage.setItem(localKey(userId, key), value);
};

export const removeLocal = (userId: string, key: string): void => {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(localKey(userId, key));
};

/** Text stored here that has not gone out to the owner's account, so a page loaded later still sends it. */
const unsentKey = (key: string) => `unsent:${key}`;
export const isUnsent = (userId: string, key: string): boolean => readLocal(userId, unsentKey(key)) !== '';
export const markUnsent = (userId: string, key: string): void => writeLocal(userId, unsentKey(key), '1');
export const markSent = (userId: string, key: string): void => removeLocal(userId, unsentKey(key));

/** What this browser keeps: the text, noted as unsent, or nothing at all. */
export const storeUnsent = (userId: string, key: string, text: string): void => {
  if (text) {
    writeLocal(userId, key, text);
    markUnsent(userId, key);
  } else {
    removeLocal(userId, key);
    markSent(userId, key);
  }
};

/** The account's draft: null when it holds none, undefined when that could not be read. */
export const fetchDraft = (key: string): Promise<string | null | undefined> =>
  fetchWithAuth(`/api/drafts?key=${encodeURIComponent(key)}`)
    .then(async (r) => {
      if (!r.ok) return undefined;
      const { content }: { content?: string | null } = await r.json();
      return content ?? null;
    })
    .catch(() => undefined);

export const saveDraft = (key: string, content: string): Promise<void> =>
  fetchWithAuth('/api/drafts', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, content }),
  })
    .then(() => undefined)
    .catch(() => undefined);

export const deleteDraft = (key: string): Promise<void> =>
  fetchWithAuth(`/api/drafts?key=${encodeURIComponent(key)}`, { method: 'DELETE' })
    .then(() => undefined)
    .catch(() => undefined);
