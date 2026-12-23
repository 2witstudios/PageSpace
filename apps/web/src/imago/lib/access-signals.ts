/**
 * A request the server refused for a page that was open. The code that made the request cannot
 * tell whether the viewer lost the page or only the right to edit it, so it reports the refusal
 * here and the shell finds out (useAccessRevoked).
 */
export type AccessSignal = { readonly kind: 'read-refused' | 'save-refused'; readonly pageId: string };

type Listener = (signal: AccessSignal) => void;

const listeners = new Set<Listener>();

export const onAccessSignal = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Whether anyone was listening, so a caller outside the shell can still say something itself. */
export const signalAccess = (signal: AccessSignal): boolean => {
  for (const listener of listeners) listener(signal);
  return listeners.size > 0;
};
