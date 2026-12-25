import { useSyncExternalStore } from 'react';

/** What the chat routes answer (410) once the code this page was loaded with can no longer use them. */
export const PAGE_OUTDATED_STATUS = 410;

export const PAGE_OUTDATED_MESSAGE = 'PageSpace has been updated. Reload to continue.';

// Of the page, not of a chat: only a reload changes it.
let isOutdated = false;
const listeners = new Set<() => void>();

/** Notes a chat response's status; true when it says this page is outdated. */
export function notePageOutdated(status: number): boolean {
  if (status !== PAGE_OUTDATED_STATUS) return false;
  if (!isOutdated) {
    isOutdated = true;
    listeners.forEach((changed) => changed());
  }
  return true;
}

const subscribe = (changed: () => void): (() => void) => {
  listeners.add(changed);
  return () => listeners.delete(changed);
};

export const useIsPageOutdated = (): boolean => useSyncExternalStore(subscribe, () => isOutdated, () => false);

/** Tests only: what a reload does. */
export const forgetPageOutdated = (): void => {
  isOutdated = false;
  listeners.forEach((changed) => changed());
};
