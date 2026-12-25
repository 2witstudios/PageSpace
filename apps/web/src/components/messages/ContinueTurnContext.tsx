import { createContext, useContext } from 'react';

export interface ContinueTurnContextValue {
  /** The reply that can be continued: the thread's last message, with nothing running after it. */
  messageId: string;
  onContinue: () => void;
}

/**
 * Carries "Continue" from a live chat down to the notice on a turn that was cut short (#3317).
 * Null outside one, for a read-only viewer, and while a send has to wait, so the notice then
 * says why the turn stopped and offers nothing.
 */
const ContinueTurnContext = createContext<ContinueTurnContextValue | null>(null);

export const ContinueTurnProvider = ContinueTurnContext.Provider;

export function useContinueTurn(messageId: string | undefined): (() => void) | null {
  const value = useContext(ContinueTurnContext);
  return value !== null && value.messageId === messageId ? value.onContinue : null;
}
