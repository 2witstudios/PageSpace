/**
 * The ids of the user messages this tab composed: every send enters the cache through
 * `addOptimisticSend`, which records its id here.
 *
 * It is how a message with no author yet is known to be the viewer's own. The optimistic send has
 * no `userId` (the client never names its own author; the server does), and it can outlive the
 * optimistic list (`promoteOptimisticSends` moves it into `messages` as is). Any OTHER message
 * with no author is not presumed the viewer's: a collaborator's could arrive that way too.
 *
 * Bounded, oldest out first: an id only matters until the server's own copy, with its `userId`,
 * replaces it, and a tab that sends thousands of messages must not grow without end.
 */
const LIMIT = 500;
const ids = new Set<string>();

export const noteComposedHere = (messageId: string): void => {
  ids.delete(messageId);
  ids.add(messageId);
  if (ids.size > LIMIT) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
};

export const wasComposedHere = (messageId: string): boolean => ids.has(messageId);

/** Tests only: start from a tab that has sent nothing. */
export const forgetComposedHere = (): void => ids.clear();
