import type { UIMessage } from 'ai';

/**
 * Who wrote a message that sends itself later: a queued message, or the first request from onboarding. It travels with
 * the message, so the server can refuse it when someone else is signed in by the time it is sent.
 */
export const withQueuedBy = (message: UIMessage, userId: string): UIMessage => ({
  ...message,
  metadata: { ...(message.metadata as Record<string, unknown> | undefined), queuedBy: userId },
});

/** Null for a message that names nobody: one sent from the composer, or queued before messages named their writer. */
export const queuedByOf = (message: Pick<UIMessage, 'metadata'>): string | null => {
  const { metadata } = message;
  if (typeof metadata !== 'object' || metadata === null || !('queuedBy' in metadata)) return null;
  return typeof metadata.queuedBy === 'string' ? metadata.queuedBy : null;
};
