import { db } from '@pagespace/db/db';
import { inArray } from '@pagespace/db/operators';
import { channelMessages } from '@pagespace/db/schema/chat';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import { loggers } from '@pagespace/lib/logging/logger-config';

/** How many are sent at a time: a rollback to a point can go through hundreds of messages. */
const BATCH = 10;

/** A channel message that an undo or redo brought back or changed. A tab of an older build ignores the event. */
export interface MessageRestoredPayload {
  messageId: string;
  channelId: string;
  /** The thread it is a reply in. */
  parentId: string | null;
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
    const messages = await db
      .select({ id: channelMessages.id, pageId: channelMessages.pageId, parentId: channelMessages.parentId, isActive: channelMessages.isActive })
      .from(channelMessages)
      .where(inArray(channelMessages.id, ids));

    const announce = async ({ id: messageId, pageId: channelId, parentId, isActive }: (typeof messages)[number]) => {
      const payload: MessageRestoredPayload | { messageId: string } = isActive ? { messageId, channelId, parentId } : { messageId };
      const body = JSON.stringify({ channelId, event: isActive ? 'message_restored' : 'message_deleted', payload });
      const response = await fetch(`${realtimeUrl}/api/broadcast`, {
        method: 'POST',
        headers: createSignedBroadcastHeaders(body),
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`Broadcast HTTP ${response.status}`);
    };
    for (let start = 0; start < messages.length; start += BATCH) {
      const failed = (await Promise.allSettled(messages.slice(start, start + BATCH).map(announce))).find((result) => result.status === 'rejected');
      // Realtime is down: the rest would only wait for it too.
      if (failed) throw failed.reason;
    }
  } catch (error) {
    loggers.realtime.error('Failed to announce undone channel messages', error instanceof Error ? error : undefined);
  }
}
