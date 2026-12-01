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
import { startGenerationExclusive } from '@/lib/ai/core/start-generation-exclusive';
import { takeOverConversationStreams } from '@/lib/ai/core/stream-takeover';
import { hasFileParts } from '@/lib/ai/core/validate-image-parts';
import { hasVisionCapability } from '@/lib/ai/core/model-capabilities';
import { userMessageSaveRefusal } from './user-message-save-refusal';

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

/** How long a regenerate waits for the generations its takeover aborted to settle their rows. */
const SETTLE_WAIT = { settleTimeoutMs: 5_000, pollMs: 100 };

const targetRefusal = (outcome: 'user_message_not_found' | 'not_latest_user_message'): NextResponse =>
  outcome === 'user_message_not_found'
    ? NextResponse.json({ error: 'Message not found' }, { status: 404 })
    : NextResponse.json({ error: 'Only the latest message can be regenerated' }, { status: 409 });

/**
 * Supersede the replies to the regenerated message — one repository write, tombstones and rev
 * bumps in its transaction, emits after commit — and answer the refusal the turn must return,
 * or null when the turn should go on to generate.
 *
 * WHEN: a turn calls this after every refusal it can make (credit gate, admission, provider),
 * immediately before it loads history. Superseding earlier let a refused Retry delete the answer
 * and put nothing in its place.
 *
 * IN ORDER:
 *  1. A read-only check of the target, so a Retry the transaction would refuse (a stale pane
 *     retrying an earlier message of a shared conversation) answers its 404/409 before it touches
 *     anyone's live generation.
 *  2. Take the conversation over — the lock and takeover a generation start uses. It drives a row
 *     orphaned by a crash terminal itself, but for a generation THIS instance aborts it only
 *     signals the abort; that generation's own onFinish settles its row a moment later.
 *  3. Wait, bounded, for the replies after the target to leave 'streaming'. The supersede skips
 *     'streaming' rows (a live writer owns them), so superseding before the settle left a stopped
 *     reply to settle 'interrupted' and active beside the new answer. The wait polls the replies
 *     themselves, not the takeover's report: a reply the user Stopped just before Retry is already
 *     out of the abort registry, so the takeover never lists it, yet it is still settling. A row
 *     still streaming at the bound belongs to a generation that would not stop; the turn's own
 *     generation start takes the conversation over again.
 *  4. The transaction — authoritative: it re-reads the target under the conversation lock.
 */
export async function supersedeForRegenerate(
  {
    channelId,
    ...args
  }: Parameters<typeof messageRepository.supersedeRepliesForRegenerate>[0] & {
    /** The realtime channel the takeover names (the page id, or the user's global channel). */
    channelId: string;
  },
  { settleTimeoutMs, pollMs } = SETTLE_WAIT,
): Promise<NextResponse | null> {
  try {
    const target = await messageRepository.checkRegenerateTarget(args);
    if (target !== 'ok') return targetRefusal(target);

    await startGenerationExclusive({
      conversationId: args.conversationId,
      run: () => takeOverConversationStreams({ conversationId: args.conversationId, channelId }),
    });
    const deadline = Date.now() + settleTimeoutMs;
    let settling = await messageRepository.streamingRepliesAfter(args);
    while (settling.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      settling = await messageRepository.streamingRepliesAfter(args);
    }

    const superseded = await messageRepository.supersedeRepliesForRegenerate(args);
    if (superseded.outcome !== 'superseded') return targetRefusal(superseded.outcome);
    loggers.ai.debug('Chat turn: regenerate superseded replies', {
      conversationId: args.conversationId,
      supersededCount: superseded.supersededIds.length,
      stillSettling: settling.length,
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

/**
 * The vision gate for a regenerated message. A send checks its NEW message's images against the
 * model before saving it; a regenerate carries no new message, so the images of the message being
 * re-answered would otherwise reach a model that cannot take them (now that Retry sends the
 * composer's model). Same refusal, same copy, as the send.
 */
export function visionRefusalFor(message: UIMessage, model: string | null | undefined): NextResponse | null {
  if (!model || !hasFileParts(message) || hasVisionCapability(model)) return null;
  return NextResponse.json(
    { error: `The selected model "${model}" does not support image attachments. Please choose a vision-capable model.` },
    { status: 400 },
  );
}
