import { computeKeysToClear, computePrefixesToClear, ORG_SETUP_STORAGE_PREFIX } from './clear-user-stores-core';

const LAST_USER_KEY = 'ps-last-user-id';

/** Who signed in last in this browser, in any tab. Null when unknown. */
export function lastStoredUserId(): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(LAST_USER_KEY);
  } catch {
    return null;
  }
}

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'key' | 'length'>>;

/** Remove every key starting with one of `prefixes`, but not `kept`. Storage that cannot list its keys is left alone. */
export function removeKeysWithPrefixes(storage: KeyValueStorage, prefixes: readonly string[], kept?: string): void {
  if (prefixes.length === 0 || typeof storage.key !== 'function' || typeof storage.length !== 'number') return;
  const doomed: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && prefixes.some((prefix) => key.startsWith(prefix)) && !(kept && key.startsWith(kept))) doomed.push(key);
  }
  for (const key of doomed) storage.removeItem(key);
}

/**
 * Clear user-specific persisted stores if the user identity changed, and always
 * purge keys left behind by deleted stores. Effects are injectable for tests.
 * Answers whether it changed: the stores already in memory need a reset then too.
 * `shownUserId` is who this page last showed: another browser tab may have stored the new id already.
 */
export function clearStoresIfUserChanged(
  newUserId: string,
  storage?: KeyValueStorage,
  shownUserId: string | null = null,
): boolean {
  const target = storage ?? (typeof window === 'undefined' ? null : window.localStorage);
  const shownAnother = shownUserId !== null && shownUserId !== newUserId;
  if (!target) return shownAnother;

  const lastUserId = shownAnother ? shownUserId : target.getItem(LAST_USER_KEY);
  for (const key of computeKeysToClear(lastUserId, newUserId)) {
    target.removeItem(key);
  }
  // Another browser tab may have saved a setup plan for the new person already, under their own id.
  removeKeysWithPrefixes(target, computePrefixesToClear(lastUserId, newUserId), `${ORG_SETUP_STORAGE_PREFIX}${newUserId}.`);

  target.setItem(LAST_USER_KEY, newUserId);
  return Boolean(lastUserId) && lastUserId !== newUserId;
}
