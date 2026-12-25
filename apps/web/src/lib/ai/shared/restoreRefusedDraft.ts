import { isAIErrorCause, type AIErrorCause } from './aiErrorCause';

/** The refusals the person can only act on with their message still in front of them: trim it, reload and send it, or send it again. */
const KEEPS_DRAFT: ReadonlySet<AIErrorCause['code']> = new Set(['body_too_large', 'client_outdated', 'new_chat_unavailable']);

/**
 * CHAT-4 — keep the composer's draft when a send is refused for its size, because this page is outdated, or because its chat
 * could not be started.
 *
 * Every attachment-capable composer clears its text and attachments the moment Send is pressed
 * (typing during the round trip must not merge into the old draft). That is right for a send that
 * goes through, and wrong for one the server refuses as too large: "remove some attachments" is
 * only advice the user can follow if the attachments are still there. So on those refusals
 * the caller's `restore` runs — the text back if the composer is still empty,
 * the attachments back — and the rejection still propagates, so the error banner shows and the
 * optimistic bubble rollback still runs.
 *
 * Takes the send's result as `rollbackOptimisticSendOnFailure` returns it: a promise, or
 * `undefined` when `wrapSend` had no conversation and sent nothing.
 */
export const restoreRefusedDraft = <T>(
  send: Promise<T> | T | undefined,
  restore: () => void,
): Promise<T> | T | undefined => {
  if (!(send instanceof Promise)) return send;
  return send.catch((error: unknown) => {
    if (error instanceof Error && isAIErrorCause(error.cause) && KEEPS_DRAFT.has(error.cause.code)) {
      restore();
    }
    throw error;
  });
};
