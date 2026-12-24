/**
 * THE SAME MESSAGE SENT TWICE IS ANSWERED ONCE (IMX-3.65), shared by both turns.
 *
 * A message is saved once per id, but a request used to start a generation however often it was
 * sent, so one message sent from two browser tabs could get two replies and two charges.
 *
 * Asked twice in a turn. Before the credit gate, which costs a repeat nothing and refuses it
 * nothing. And under the conversation lock in `startChatGeneration`, for two sends that arrive
 * together: the first to take the lock starts the reply, the second finds it. That lock is best
 * effort (start-generation-exclusive.ts), and so is this for sends that close together.
 *
 * A Retry names its turn `regenerate` and never comes through here.
 */

import { createUIMessageStream, createUIMessageStreamResponse } from 'ai';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { messageRepository } from '@/lib/repositories/message-repository';
import { isProvablyDead } from '@/lib/ai/core/stream-liveness';
import {
  ADMISSION_ENVELOPE_CONTENT_TYPE,
  STREAM_MODE_DETACHED,
  wantsDetachedStream,
  type StreamAdmissionEnvelope,
} from '@/lib/ai/core/detached-stream-mode';

export interface StandingReply {
  messageId: string;
  startedAt: Date;
}

/**
 * The reply a message already has: finished, stopped part way, or still running. Null when it has
 * none worth keeping: it was never answered, its turn failed before writing anything, or the server
 * writing the reply died. A failed read answers null too: a send is never refused because of it.
 */
export async function findStandingReply(args: {
  conversationId: string;
  userMessageId?: string;
}): Promise<StandingReply | null> {
  const { conversationId, userMessageId } = args;
  if (!userMessageId) return null;
  try {
    const replies = await messageRepository.repliesTo({ conversationId, userMessageId });
    const now = Date.now();
    const standing = replies.find((reply) => {
      if (reply.status === 'complete') return true;
      if (reply.status === 'interrupted') return !reply.isEmpty;
      return reply.stream !== null && !isProvablyDead({ messageId: reply.id, ...reply.stream }, now);
    });
    return standing ? { messageId: standing.id, startedAt: standing.createdAt } : null;
  } catch (error) {
    loggers.ai.warn('Chat turn: could not check whether the message was already answered', {
      conversationId,
      error: error instanceof Error ? error.message : 'unknown',
    });
    return null;
  }
}

/**
 * What a repeat gets: the reply that stands, named as an admitted generation would be. The client
 * joins it while it runs and loads it once it is finished. A client that reads the body gets a
 * stream that names the reply and ends.
 */
export function standingReplyResponse(args: {
  request: Request;
  reply: StandingReply;
  channelId: string;
  conversationId: string;
}): Response {
  const { messageId, startedAt } = args.reply;
  if (wantsDetachedStream(args.request.headers)) {
    const envelope: StreamAdmissionEnvelope = {
      mode: STREAM_MODE_DETACHED,
      messageId,
      conversationId: args.conversationId,
      channelId: args.channelId,
      // The generation belongs to the first send. Stop names it by its message, not by this.
      streamId: messageId,
      startedAt: startedAt.toISOString(),
    };
    return new Response(JSON.stringify(envelope), {
      status: 200,
      headers: { 'content-type': ADMISSION_ENVELOPE_CONTENT_TYPE },
    });
  }
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => {
        writer.write({ type: 'start', messageId });
        writer.write({ type: 'finish' });
      },
    }),
  });
}
