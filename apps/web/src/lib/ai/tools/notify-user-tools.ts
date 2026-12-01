import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { notifyOwnerOfAgentMessage, type AgentMessageResult } from '@pagespace/lib/notifications/agent-messages';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { redactDbError } from '@pagespace/lib/logging/db-error-redaction';
import type { ToolExecutionContext } from '../core/types';

const TITLE_MAX = 80;
const MESSAGE_MAX = 500;

/**
 * The input has NO recipient, and `.strict()` refuses any extra key: who is notified is decided
 * by the run, never by the model (SLP-2.2).
 */
export const notifyUserInputSchema = z
  .object({
    title: z.string().trim().min(1).max(TITLE_MAX).describe(`Short headline for the notification, at most ${TITLE_MAX} characters (e.g. "Your launch brief is ready").`),
    message: z.string().trim().min(1).max(MESSAGE_MAX).describe(`One or two sentences the user reads in the notification, at most ${MESSAGE_MAX} characters.`),
  })
  .strict();

export type NotifyUserOutput =
  | { status: 'delivered' | 'held' | 'dropped'; reason: string; summary: string; releaseAt?: string }
  | { status: 'unavailable'; reason: string; summary: string };

const formatReleaseTime = (releaseAt: Date, timezone: string | undefined): string => {
  try {
    return releaseAt.toLocaleString('en-US', { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit', weekday: 'short' });
  } catch {
    return releaseAt.toISOString();
  }
};

/** What the model (and the tool card) is told about the outcome. */
export function summarizeNotifyOutcome(result: Pick<AgentMessageResult, 'status' | 'reason' | 'releaseAt'>, timezone?: string): string {
  if (result.status === 'delivered') return 'The user was notified. Your reply stays in this conversation.';
  if (result.status === 'held') {
    const when = result.releaseAt ? ` at ${formatReleaseTime(result.releaseAt, timezone)}` : '';
    return `It is the user's quiet hours, so the notification is held and will be delivered${when}. Your reply stays in this conversation.`;
  }
  if (result.reason === 'opted_out') return 'The user has turned agent messages off, so no notification was sent. Your reply stays in this conversation.';
  if (result.reason === 'daily_cap') return "The user's daily limit of agent messages is reached, so no notification was sent. Your reply stays in this conversation.";
  return 'No notification was sent. Your reply stays in this conversation.';
}

async function agentPageFacts(agentPageId: string): Promise<{ driveId: string | null; title: string | null }> {
  const [row] = await db
    .select({ driveId: pages.driveId, title: pages.title })
    .from(pages)
    .where(eq(pages.id, agentPageId))
    .limit(1);
  return { driveId: row?.driveId ?? null, title: row?.title ?? null };
}

export const notifyUserTools = {
  /**
   * SLP-2.2: an agent tells its owner about the message it is writing in this conversation.
   */
  notify_user: tool({
    description:
      'Notify the user about the reply you are writing in this conversation, so they see it even when they are not looking at this chat ' +
      '(bell, pop-up, phone push and email). Use it when you have something they asked you to tell them, or that clearly needs their attention ' +
      '— typically in a scheduled check-in or a wake-up you set for yourself — not for ordinary replies to a message they just sent. ' +
      'It always notifies the person this conversation belongs to and no one else. Write your full message in your reply as usual: ' +
      'the notification opens this conversation at your reply. The user controls these notifications: they may be held for quiet hours, ' +
      'dropped over a daily limit, or turned off; the result says which.',
    inputSchema: notifyUserInputSchema,
    execute: async ({ title, message }, { experimental_context: context }): Promise<NotifyUserOutput> => {
      const ctx = context as ToolExecutionContext | undefined;
      const userId = ctx?.userId;
      const conversationId = ctx?.conversationId;
      const messageId = ctx?.assistantMessageId;
      if (!userId) throw new Error('User authentication required');
      if (!conversationId || !messageId) {
        return {
          status: 'unavailable',
          reason: 'no_conversation',
          summary: 'notify_user only works from a chat conversation, where there is a reply to open. Nothing was sent.',
        };
      }

      const agentPageId = ctx.chatSource?.type === 'page' ? ctx.chatSource.agentPageId ?? null : null;
      const facts = agentPageId ? await agentPageFacts(agentPageId) : { driveId: null, title: null };
      const agentName = ctx.chatSource?.agentTitle || facts.title || (agentPageId ? 'Your agent' : 'Global Assistant');

      try {
        const result = await notifyOwnerOfAgentMessage({
          // The run's owner, and only them: there is no other recipient to choose.
          userId,
          agentPageId,
          driveId: facts.driveId,
          conversationId,
          messageId,
          agentName,
          title,
          message,
        });
        return {
          status: result.status,
          reason: result.reason,
          summary: summarizeNotifyOutcome(result, ctx.timezone),
          ...(result.releaseAt ? { releaseAt: result.releaseAt.toISOString() } : {}),
        };
      } catch (error) {
        // Redacted: a Drizzle error message carries the bound parameters (the agent's title and message).
        loggers.ai.error('notify_user failed', redactDbError(error));
        throw new Error('Could not notify the user right now. Your reply is still in this conversation.');
      }
    },
  }),
};
