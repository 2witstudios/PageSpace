import type { UIMessage } from 'ai';

type Authored = UIMessage & { userId?: string | null; userName?: string | null; userAccountType?: string | null };

/**
 * A confirmed copy of a message replaces the cached one by id. When the incoming copy names no
 * author (an event from an emitter that does not carry one) and the cached copy does (a history
 * load, or a broadcast stamped by `withRemoteAuthor`), the author is kept: the message's author
 * never changes, and dropping it would show a collaborator's words as the viewer's own.
 */
export const keepAuthor = (cached: UIMessage, incoming: UIMessage): UIMessage => {
  const before = cached as Authored;
  const after = incoming as Authored;
  if (after.userId !== undefined || before.userId === undefined) return incoming;
  return {
    ...after,
    userId: before.userId,
    ...(after.userName === undefined && before.userName !== undefined ? { userName: before.userName } : {}),
    ...(after.userAccountType === undefined && before.userAccountType !== undefined ? { userAccountType: before.userAccountType } : {}),
  } as UIMessage;
};
