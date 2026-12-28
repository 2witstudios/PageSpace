import { db } from '@pagespace/db/db';
import { and, eq, inArray, or } from '@pagespace/db/operators';
import { channelMessages } from '@pagespace/db/schema/chat';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { ThreadReplyCountUpdatedPayload } from '@/lib/websocket/socket-utils';
import type { MessageRestoredPayload } from './message-restored';

/** How many are sent at a time: a rollback to a point can go through hundreds of messages. */
const BATCH = 10;

const columns = {
  id: channelMessages.id,
  pageId: channelMessages.pageId,
  parentId: channelMessages.parentId,
  mirroredFromId: channelMessages.mirroredFromId,
  isActive: channelMessages.isActive,
};
type Message = { id: string; pageId: string; parentId: string | null; mirroredFromId: string | null; isActive: boolean };

const isId = (id: string | null): id is string => id !== null;

/** The other halves of replies also sent to the channel: an undone edit changed them too. A deleted one shows nowhere. */
function findOtherHalves(messages: readonly Message[]): Promise<Message[]> {
  const ids = messages.map(({ id }) => id);
  return db.select(columns).from(channelMessages).where(and(
    // Both are in the same channel, and that is what there is an index on.
    inArray(channelMessages.pageId, [...new Set(messages.map(({ pageId }) => pageId))]),
    eq(channelMessages.isActive, true),
    or(inArray(channelMessages.mirroredFromId, ids), inArray(channelMessages.id, messages.map(({ mirroredFromId }) => mirroredFromId).filter(isId))),
  ));
}

const messageEvent = ({ id: messageId, pageId: channelId, parentId, isActive }: Message) => {
  const restored: MessageRestoredPayload = { messageId, channelId, parentId };
  return isActive
    ? { channelId, event: 'message_restored', payload: restored }
    : { channelId, event: 'message_deleted', payload: { messageId } };
};

/** How many replies the threads of these messages have now. */
async function replyCountEvents(messages: readonly Message[]) {
  const roots = await db
    .select({ rootId: channelMessages.id, channelId: channelMessages.pageId, replyCount: channelMessages.replyCount, lastReplyAt: channelMessages.lastReplyAt })
    .from(channelMessages)
    .where(inArray(channelMessages.id, messages.map(({ parentId }) => parentId).filter(isId)));
  return roots.map(({ rootId, channelId, replyCount, lastReplyAt }) => {
    const payload: ThreadReplyCountUpdatedPayload = { rootId, replyCount, lastReplyAt: lastReplyAt?.toISOString() ?? null };
    return { channelId, event: 'thread_reply_count_updated', payload };
  });
}

/**
 * Tells the open channels about the channel messages among those an undo or redo went through, once it is committed.
 * What to say is read from the messages as they are now, not from what was undone. Never their text: whoever may read
 * the channel fetches it, so a listener who has lost access since joining learns nothing.
 */
export async function announceUndoneMessages(activities: readonly { resourceType: string; resourceId: string }[]): Promise<void> {
  const realtimeUrl = process.env.INTERNAL_REALTIME_URL;
  const ids = [...new Set(activities.filter(({ resourceType }) => resourceType === 'message').map(({ resourceId }) => resourceId))];
  if (!realtimeUrl || ids.length === 0) return;

  try {
    const undone = await db.select(columns).from(channelMessages).where(inArray(channelMessages.id, ids));
    if (undone.length === 0) return;
    const messages = [...new Map([...undone, ...(await findOtherHalves(undone))].map((message) => [message.id, message])).values()];
    const events = [...messages.map(messageEvent), ...(await replyCountEvents(undone))];

    const announce = async (event: (typeof events)[number]) => {
      const body = JSON.stringify(event);
      const response = await fetch(`${realtimeUrl}/api/broadcast`, {
        method: 'POST',
        headers: createSignedBroadcastHeaders(body),
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Broadcast HTTP ${response.status}`);
    };
    for (let start = 0; start < events.length; start += BATCH) {
      const failed = (await Promise.allSettled(events.slice(start, start + BATCH).map(announce))).find((result) => result.status === 'rejected');
      // Realtime is down: the rest would only wait for it too.
      if (failed) throw failed.reason;
    }
  } catch (error) {
    loggers.realtime.error('Failed to announce undone channel messages', error instanceof Error ? error : undefined);
  }
}
