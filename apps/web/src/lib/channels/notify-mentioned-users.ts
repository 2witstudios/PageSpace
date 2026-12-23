import { expandMentionsToUserIds } from './expand-group-mentions';
import { createMentionNotification } from '@pagespace/lib/notifications/notifications';
import { loggers } from '@pagespace/lib/logging/logger-config';

const logger = loggers.realtime;

export async function notifyMentionedUsers(opts: {
  content: string;
  pageId: string;
  driveId: string;
  triggeredByUserId: string;
  mentionerNameOverride?: string;
}): Promise<void> {
  try {
    const { content, pageId, driveId, triggeredByUserId, mentionerNameOverride } = opts;
    const mentionedIds = await expandMentionsToUserIds(content, driveId);
    const candidates = mentionedIds.filter((id) => id !== triggeredByUserId);
    if (candidates.length === 0) return;

    // createMentionNotification leaves out anyone who cannot open the page
    await Promise.all(
      candidates.map((id) =>
        createMentionNotification(
          id,
          pageId,
          triggeredByUserId,
          mentionerNameOverride ? { mentionerNameOverride } : undefined
        ).catch((err) =>
          logger.error('Failed to send agent mention notification', err as Error)
        )
      )
    );
  } catch (err) {
    logger.error('Failed to resolve agent mention targets', err as Error);
  }
}
