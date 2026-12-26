/**
 * THE GENERATION START — takeover, stream lifecycle and the `'streaming'`
 * placeholder, under one per-conversation advisory lock (epic "Agent-Session
 * Single Source of Truth", Phase 5). A lock protocol has one home: a second
 * copy that drifted would mean double generation and double billing.
 */

import { createStreamLifecycle, type StreamLifecycleHandle } from '@/lib/ai/core/stream-lifecycle';
import { takeOverConversationStreams } from '@/lib/ai/core/stream-takeover';
import { startGenerationExclusive } from '@/lib/ai/core/start-generation-exclusive';
import { messageRepository } from '@/lib/repositories/message-repository';
import { findStandingReply, type StandingReply } from './repeated-send';
import { loggers } from '@pagespace/lib/logging/logger-config';

export { findStandingReply, standingReplyResponse } from './repeated-send';

export interface StartChatGenerationArgs {
  /** The user message this request sent. Absent for a Retry or an ask_user answer. */
  userMessageId?: string;
  /** The user message this generation answers, new or retried. Recorded with the stream. */
  answeredMessageId?: string;
  conversationId: string;
  /** The realtime channel the takeover and lifecycle name (the page id). */
  channelId: string;
  messageId: string;
  userId: string;
  displayName: string;
  /** The generating user's `users.accountType`, so an agent is marked to co-viewers. */
  accountType?: string | null;
  browserSessionId: string;
  streamId: string;
  isShared: boolean;
  pageId: string;
}

/**
 * Per-conversation in-flight guard + lifecycle + placeholder.
 *
 * A second send takes the conversation OVER — aborts whatever is live,
 * reconciles its row — rather than being rejected, because a row whose terminal
 * write never landed (crashed process; the write is fire-and-forget) would
 * otherwise lock the user out of their own chat. See stream-liveness.ts.
 *
 * BEST-EFFORT, not an invariant — named honestly. `startGenerationExclusive`
 * closes the check-then-act race (the SELECT inside
 * `takeOverConversationStreams` and the INSERT inside `createStreamLifecycle`
 * are not atomic on their own) by holding a per-conversation Postgres advisory
 * lock across both. On lock_busy it retries briefly, then proceeds UNLOCKED
 * rather than blocking the send — availability wins over serialization, so a
 * rare contention/pool-exhaustion case can still double-generate. See
 * start-generation-exclusive.ts and the PR 4 board page.
 *
 * The exception is the SAME message sent again (repeated-send.ts): its reply already stands, so
 * nothing is taken over or started, and the caller is handed that reply instead of a lifecycle.
 */
export async function startChatGeneration(
  args: StartChatGenerationArgs,
): Promise<{ lifecycle: StreamLifecycleHandle } | { standingReply: StandingReply }> {
  const generation = await startGenerationExclusive({
    conversationId: args.conversationId,
    run: async () => {
      const standingReply = await findStandingReply(args);
      if (standingReply) return { standingReply };

      await takeOverConversationStreams({
        conversationId: args.conversationId,
        channelId: args.channelId,
      });

      const streamLifecycle = await createStreamLifecycle({
        messageId: args.messageId,
        channelId: args.channelId,
        conversationId: args.conversationId,
        userId: args.userId,
        answeredMessageId: args.answeredMessageId,
        displayName: args.displayName,
        ...(args.accountType !== undefined ? { accountType: args.accountType } : {}),
        browserSessionId: args.browserSessionId,
        streamId: args.streamId,
        isShared: args.isShared,
      });

      // Assistant message row at stream start (Server Stream Durability epic, PR 2): a
      // 'streaming' placeholder so history can show in-flight entries and pre-checkpoint
      // process death doesn't silently lose the reply. Same critical section as
      // takeover+lifecycle-create (PR 4 seam note) so a second send observes the stream row
      // and its placeholder together — except on the best-effort insert failure below, where
      // the placeholder is skipped and only the stream row exists (named honestly, not an
      // invariant). Skipped when pre-aborted — the user pressed Stop before streamText ever
      // ran, so there is no generation to show and no execute-end/onFinish write will ever
      // arrive to flip this row out of 'streaming'.
      //
      // Own try/catch, matching every other operation in this closure (takeOverConversationStreams,
      // createStreamLifecycle): `run` must never throw while the advisory lock is held, or
      // start-generation-exclusive.ts's caller misclassifies it as lock-machinery failure and
      // invokes `run` a SECOND time, unlocked — double generation, double billing. Best-effort:
      // a failed placeholder just means history can't show this entry mid-stream; the generation
      // itself still proceeds.
      if (!streamLifecycle.preAborted) {
        try {
          // A History delete permitted between the user-message write and here
          // must not plant an isActive:true 'streaming' row under a conversation
          // already gone from every listing (review finding —
          // chatgpt-codex-connector on PR #2299). The atomic re-check lives in
          // the repository method. An absent conversation row is tolerated
          // (the eager `createConversation` call is best-effort);
          // only an explicitly inactive row skips.
          const { inserted } = await messageRepository.insertPageStreamingPlaceholder({
            messageId: args.messageId,
            pageId: args.pageId,
            conversationId: args.conversationId,
            triggeredBy: { userId: args.userId, browserSessionId: args.browserSessionId },
          });
          if (!inserted) {
            loggers.ai.warn('AI Chat API: skipped placeholder assistant row, conversation no longer active', {
              messageId: args.messageId,
              conversationId: args.conversationId,
            });
          }
        } catch (error) {
          loggers.ai.warn('AI Chat API: placeholder assistant row INSERT failed', {
            messageId: args.messageId,
            conversationId: args.conversationId,
            error: error instanceof Error ? error.message : 'unknown',
          });
        }
      }

      return { lifecycle: streamLifecycle };
    },
  });

  return generation.result;
}
