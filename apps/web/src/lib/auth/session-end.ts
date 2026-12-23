/**
 * One place for what the client forgets when a session ends. A store that keeps a person's data registers
 * its reset; `useAuthStore.endSession` runs them all, whichever way the session ended.
 */
const resets = new Set<() => void>();
let ended = 0;

export function onSessionEnd(reset: () => void): void {
  resets.add(reset);
}

export function runSessionEnd(): void {
  ended += 1;
  for (const reset of resets) reset();
}

/**
 * Call before a request; the answer says whether the session it was sent in is still the current one.
 * When it isn't, the response must not be written to a store.
 */
export function sessionGuard(): () => boolean {
  const startedIn = ended;
  return () => ended === startedIn;
}
