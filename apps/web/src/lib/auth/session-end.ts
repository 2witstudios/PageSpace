/**
 * One place for what the client forgets when a session ends or a different person signs in. A store that
 * keeps a person's data registers its reset here, and nothing else has to know the list.
 */
import { removeKeysWithPrefixes } from './clear-user-stores';

/** Persisted lists that name things. Removed by key too: a store this page never loaded has no reset to run. */
const LIST_KEYS = ['drive-storage', 'favorites-storage', 'pagespace:sidebar:selectedAgentData'] as const;
const TAB_KEYS = ['tabs-storage'] as const;
const TAB_PREFIXES = ['imago:tabs:'] as const;

const sessionResets = new Set<() => void>();
const personResets = new Set<() => void>();
let ended = 0;

/** Runs whenever a session ends, a session that expired included. */
export function onSessionEnd(reset: () => void): void {
  sessionResets.add(reset);
}

/** Runs when someone else signs in to this page. For what the same person should find again after an expiry. */
export function onPersonChange(reset: () => void): void {
  personResets.add(reset);
}

const removeFromStorage = (keys: readonly string[], prefixes: readonly string[] = []) => {
  try {
    if (typeof window === 'undefined') return;
    for (const key of keys) window.localStorage.removeItem(key);
    removeKeysWithPrefixes(window.localStorage, prefixes);
  } catch {
    // Storage can be blocked; then nothing was kept in it either.
  }
};

export function runSessionEnd(): void {
  ended += 1;
  for (const reset of sessionResets) reset();
  removeFromStorage(LIST_KEYS);
}

export function runPersonChange(): void {
  for (const reset of personResets) reset();
}

/** Signing out closes the open tabs too; an expired session keeps them for whoever comes back. */
export function forgetOpenTabs(): void {
  removeFromStorage(TAB_KEYS, TAB_PREFIXES);
}

/**
 * Call before a request; the answer says whether the session it was sent in is still the current one.
 * When it isn't, the response must not be written to a store.
 */
export function sessionGuard(): () => boolean {
  const startedIn = ended;
  return () => ended === startedIn;
}
