/**
 * REGENERATE, SHARED BY BOTH TURNS (CHAT-3) — reading the message being re-answered, and the
 * repository write that supersedes its replies, with the one mapping of their outcomes to
 * responses. Extracted rather than written into each strategy, so the page and global turns
 * cannot drift on what a regenerate refuses or how (`turn-duplication-ratchet.test.ts`).
 *
 * What stays in each turn is what genuinely differs: how it AUTHORIZES the conversation before
 * any of this runs (page: the agent page + `authorizePageConversation`; global: owner-only), and
 * how it converts a stored row for its own message shape.
 */

import { NextResponse } from 'next/server';
import type { UIMessage } from 'ai';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { messageRepository, type UnifiedMessageRow } from '@/lib/repositories/message-repository';
import type { TurnIntent } from './turn-request';
import { userMessageSaveRefusal } from './user-message-save-refusal';

/** The NEW user message a turn carries. Only a `user_message` turn has one. */
export const newUserMessageOf = (intent: TurnIntent): UIMessage | undefined =>
  intent.kind === 'user_message' ? intent.message : undefined;

/**
 * The stored user message a regenerate re-answers, from a conversation the caller has ALREADY
 * authorized. A pre-check for what the turn is answering (its text decides /help, @mentions and
 * commands); the supersede write re-resolves the message under the conversation lock.
 */
export async function readRegenerateTarget(
  conversationId: string,
  userMessageId: string,
  toUIMessage: (row: UnifiedMessageRow) => Promise<UIMessage>,
): Promise<{ ok: true; message: UIMessage } | { ok: false; response: NextResponse }> {
  const row = await messageRepository.getMessageInConversation(conversationId, userMessageId);
  if (!row || row.role !== 'user') {
    return { ok: false, response: NextResponse.json({ error: 'Message not found' }, { status: 404 }) };
  }
  return { ok: true, message: await toUIMessage(row) };
}

/**
 * Supersede the replies to the regenerated message — one repository write, tombstones and rev
 * bumps in its transaction, emits after commit — and answer the refusal the turn must return,
 * or null when the turn should go on to generate.
 */
export async function supersedeForRegenerate(
  args: Parameters<typeof messageRepository.supersedeRepliesForRegenerate>[0],
): Promise<NextResponse | null> {
  try {
    const superseded = await messageRepository.supersedeRepliesForRegenerate(args);
    if (superseded.outcome === 'user_message_not_found') {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }
    if (superseded.outcome === 'not_latest_user_message') {
      return NextResponse.json({ error: 'Only the latest message can be regenerated' }, { status: 409 });
    }
    loggers.ai.debug('Chat turn: regenerate superseded replies', {
      conversationId: args.conversationId,
      supersededCount: superseded.supersededIds.length,
    });
    return null;
  } catch (error) {
    // A conversation whose history was deleted meanwhile answers the 404 a send to it gets.
    const refusal = userMessageSaveRefusal(error);
    if (refusal) return refusal;
    loggers.ai.error('Chat turn: failed to supersede replies for regenerate', error as Error, {
      conversationId: args.conversationId,
    });
    return NextResponse.json({ error: 'Failed to regenerate. Please try again.' }, { status: 500 });
  }
}
