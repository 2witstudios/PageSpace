import type { UIMessage } from 'ai';

type Authored = UIMessage & { userId?: string | null; userName?: string | null; userAccountType?: string | null };

/**
 * A confirmed copy of a message replaces the cached one by id. A message's author never changes,
 * so what the cached copy knows of it (from a history load, or a broadcast stamped by
 * `withRemoteAuthor`) is kept wherever the incoming copy is silent:
 * - no `userId` at all: the cached author, name and account type are kept, or a collaborator's
 *   words would show as the viewer's own;
 * - the same `userId` but no name or account type (an edit's event names the author by id only):
 *   the cached name and account type are kept, or the name row would fall back to "Unknown".
 * A different `userId` is the server correcting the author, and is taken as it comes.
 */
export const keepAuthor = (cached: UIMessage, incoming: UIMessage): UIMessage => {
  const before = cached as Authored;
  const after = incoming as Authored;
  if (before.userId === undefined) return incoming;
  if (after.userId !== undefined && after.userId !== before.userId) return incoming;
  return {
    ...after,
    userId: before.userId,
    ...(after.userName == null && before.userName != null ? { userName: before.userName } : {}),
    ...(after.userAccountType == null && before.userAccountType != null ? { userAccountType: before.userAccountType } : {}),
  } as UIMessage;
};
