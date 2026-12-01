import type { UIMessage } from 'ai';
import type { RenderedMessage } from './selectRenderedMessages';

export interface PlanRetryResult {
  /** The user message a Retry re-answers; undefined when there is nothing to retry. */
  lastUserMessage: UIMessage | undefined;
}

/**
 * Pure Retry decision over the SELECTOR output (`selectRenderedMessages`),
 * not useChat's local array — after a reload that array is empty, but Retry
 * must still work from cache. Refuses to plan anything while a stream is live
 * anywhere in the rendered list: a regenerate must never race a still-writing
 * server run (double-generation, double billing).
 *
 * It no longer plans which assistant rows to delete: the server supersedes them
 * inside the regenerate turn (CHAT-3).
 */
export const planRetry = (renderedMessages: readonly RenderedMessage[]): PlanRetryResult => {
  const hasLiveStream = renderedMessages.some((r) => r.mode === 'streaming');
  if (hasLiveStream) return { lastUserMessage: undefined };

  const lastUserMessage = renderedMessages
    .map((r) => r.message)
    .filter((m) => m.role === 'user')
    .slice(-1)[0];

  return { lastUserMessage };
};
