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

export const fetchDraft = (key: string): Promise<string | null> =>
  fetchWithAuth(`/api/drafts?key=${encodeURIComponent(key)}`)
    .then((r) => r.json())
    .then((d: { content?: string | null }) => d.content ?? null)
    .catch(() => null);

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
