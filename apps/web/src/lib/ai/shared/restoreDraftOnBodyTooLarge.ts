import { isAIErrorCause } from './aiErrorCause';

/**
 * CHAT-4 — keep the composer's draft when a send is refused for size.
 *
 * Every attachment-capable composer clears its text and attachments the moment Send is pressed
 * (typing during the round trip must not merge into the old draft). That is right for a send that
 * goes through, and wrong for one the server refuses as too large: "remove some attachments" is
 * only advice the user can follow if the attachments are still there. So on the typed 413
 * (`body_too_large`) the caller's `restore` runs — the text back if the composer is still empty,
 * the attachments back — and the rejection still propagates, so the error banner shows and the
 * optimistic bubble rollback still runs.
 *
 * Takes the send's result as `rollbackOptimisticSendOnFailure` returns it: a promise, or
 * `undefined` when `wrapSend` had no conversation and sent nothing.
 */
export const restoreDraftOnBodyTooLarge = <T>(
  send: Promise<T> | T | undefined,
  restore: () => void,
): Promise<T> | T | undefined => {
  if (!(send instanceof Promise)) return send;
  return send.catch((error: unknown) => {
    if (error instanceof Error && isAIErrorCause(error.cause) && error.cause.code === 'body_too_large') {
      restore();
    }
    throw error;
  });
};
