import { useSyncExternalStore } from 'react';
import { useAuthStore } from '@/stores/useAuthStore';
import { LAST_USER_KEY, lastStoredUserId } from './clear-user-stores';

const shownPersonId = (): string | null => useAuthStore.getState().user?.id ?? null;

/**
 * Who is signed in right now, for what sends itself without a click. Null when nobody is, and when another browser tab
 * signed someone else in since: this page may still show the person before, but its requests would go out as the new one.
 */
export function currentPersonId(): string | null {
  const shown = shownPersonId();
  const stored = lastStoredUserId();
  return stored !== null && stored !== shown ? null : shown;
}

/**
 * Whether something of this person's may be put back here: false once this page shows someone else. Another browser tab
 * may have signed someone else in meanwhile. It is kept even so, or closing this tab would lose it: it names its writer,
 * so nobody else is shown it or sends it.
 */
export function mayKeepFor(userId: string | null): boolean {
  const shown = shownPersonId();
  return shown === null || shown === userId;
}

const subscribe = (changed: () => void): (() => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === LAST_USER_KEY || event.key === null) changed();
  };
  const unsubscribe = useAuthStore.subscribe(changed);
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
};

/** `currentPersonId`, following a change made in another browser tab too. */
export const useCurrentPersonId = (): string | null => useSyncExternalStore(subscribe, currentPersonId, () => null);
