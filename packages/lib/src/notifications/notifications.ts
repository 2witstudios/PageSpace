import { db } from '@pagespace/db/db';
import { eq, and, desc, count, notInArray, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pages, drives } from '@pagespace/db/schema/core';
import { notifications } from '@pagespace/db/schema/notifications';
import { taskItems } from '@pagespace/db/schema/tasks';
import { createId } from '@paralleldrive/cuid2';
import { sendNotificationEmail } from '../services/notification-email-service';
import { createSignedBroadcastHeaders } from '../auth/broadcast-auth';
import { sendPushNotification, type PushNotificationPayload } from './push-notifications';
import { decryptUserRow } from '../auth/user-repository';
import { decryptField } from '../encryption/field-crypto';
import { withAgentMarker } from '../auth/agent/display-name';
import { getClosedNoticeIds } from './closed-notices';
import { getUsersWhoCanViewPage } from '../permissions/permissions';

export { getClosedNoticeIds };

// Export types and guards
export * from './types';
export * from './guards';
export * from './derive-badge-count';
import type { NotificationType } from './types';
import { deriveBadgeCount } from './derive-badge-count';

async function sendBadgedPush(userId: string, payload: PushNotificationPayload) {
  try {
    // The alert matters more than its number: without a count, the device keeps the badge it has
    const badge = await getUnreadNotificationCount(userId).then(deriveBadgeCount, (error) => {
      console.error('Failed to count unread notifications for a push:', error);
      return undefined;
    });
    await sendPushNotification(userId, badge === undefined ? payload : { ...payload, badge });
  } catch (error) {
    console.error('Failed to send badged push notification:', error);
  }
}

async function sendSilentBadgeUpdate(userId: string) {
  try {
    const badge = deriveBadgeCount(await getUnreadNotificationCount(userId));
    await sendPushNotification(userId, { silent: true, badge });
  } catch (error) {
    console.error('Failed to send silent badge update:', error);
  }
}

async function broadcastNotification(userId: string, notification: unknown) {
  try {
    const realtimeUrl = process.env.INTERNAL_REALTIME_URL || 'http://localhost:3001';
    const requestBody = JSON.stringify({
      channelId: `notifications:${userId}`,
      event: 'notification:new',
      payload: notification,
    });

    await fetch(`${realtimeUrl}/api/broadcast`, {
      method: 'POST',
      headers: createSignedBroadcastHeaders(requestBody),
      body: requestBody,
    });
  } catch (error) {
    console.error('Failed to broadcast notification:', error);
  }
}

/** Whether `userId` can open every page, so a mention or assignment names none they cannot open. */
async function canOpenPages(userId: string, pageIds: string[]): Promise<boolean> {
  const viewers = await Promise.all(pageIds.map((pageId) => getUsersWhoCanViewPage(pageId, [userId])));
  return viewers.every((ids) => ids.has(userId));
}

interface CreateNotificationParams {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
  pageId?: string;
  driveId?: string;
  triggeredByUserId?: string;
}

export async function createNotification(params: CreateNotificationParams) {
  const notification = await db.insert(notifications).values({
    id: createId(),
    ...params,
  }).returning();

  // Broadcast notification to user via Socket.IO
  await broadcastNotification(params.userId, notification[0]);

  // Send email notification (fire-and-forget - don't block on email sending)
  void sendNotificationEmail({
    userId: params.userId,
    notificationId: notification[0].id,
    type: params.type,
    metadata: params.metadata || {},
  });

  // Send push notification with current unread badge count (fire-and-forget)
  void sendBadgedPush(params.userId, {
    title: params.title,
    body: params.message,
    data: {
      notificationId: notification[0].id,
      type: params.type,
      ...(params.pageId && { pageId: params.pageId }),
      ...(params.driveId && { driveId: params.driveId }),
      ...params.metadata,
    },
  });

  return notification[0];
}

/** The latest notifications, without `hiddenIds`: by default those for a page `userId` cannot open now. */
export async function getUserNotifications(userId: string, limit = 50, hiddenIds?: string[]) {
  const closedIds = hiddenIds ?? await getClosedNoticeIds(userId);
  const userNotifications = await db
    .select({
      notification: notifications,
      triggeredByUser: {
        id: users.id,
        name: users.name,
        email: users.email,
        image: users.image,
        // Joined live (Agent Signup Phase 2c): the "by <name>" line badges an
        // agent actor from the account row, never from the name.
        accountType: users.accountType,
      },
      drive: {
        id: drives.id,
        slug: drives.slug,
        name: drives.name,
      },
    })
    .from(notifications)
    .leftJoin(users, eq(notifications.triggeredByUserId, users.id))
    .leftJoin(drives, eq(notifications.driveId, drives.id))
    .where(and(eq(notifications.userId, userId), notInArray(notifications.id, closedIds)))
    .orderBy(desc(notifications.createdAt))
    .limit(limit);

  type NotificationResult = (typeof userNotifications)[number];

  return Promise.all(userNotifications.map(async (row: NotificationResult) => ({
    ...row.notification,
    // Decrypt the joined actor's PII at the edge (legacy plaintext passes through).
    triggeredByUser: await decryptUserRow(row.triggeredByUser),
    drive: row.drive,
  })));
}

/** Counts what `getUserNotifications` lists, so a badge never counts a notification its reader cannot see. */
export async function getUnreadNotificationCount(userId: string, hiddenIds?: string[]) {
  const closedIds = hiddenIds ?? await getClosedNoticeIds(userId, { unreadOnly: true });
  const result = await db
    .select({ count: count() })
    .from(notifications)
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.isRead, false),
        notInArray(notifications.id, closedIds)
      )
    );

  return Number(result[0]?.count || 0);
}

// Alias for backward compatibility
export async function getUnreadCount(userId: string) {
  return getUnreadNotificationCount(userId);
}

export async function markNotificationAsRead(notificationId: string, userId: string) {
  const updated = await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(
      and(
        eq(notifications.id, notificationId),
        eq(notifications.userId, userId)
      )
    )
    .returning();

  void sendSilentBadgeUpdate(userId);

  return updated[0];
}

/** Includes notifications the list leaves out, so none comes back unread. */
export async function markAllNotificationsAsRead(userId: string) {
  await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.isRead, false)
      )
    );

  void sendSilentBadgeUpdate(userId);
}

/**
 * Marks a user's unread MENTION notifications for a specific page as read
 * (rows left behind after `channel_read_status` is upserted — Hole C). Scoped
 * to `userId` so one user can never mark another user's notifications read.
 *
 * Filtered to `type: 'MENTION'`, not just `pageId` — a page can also carry
 * PERMISSION_UPDATED/PAGE_SHARED/TASK_ASSIGNED notifications with the same
 * `pageId` (see createPermissionNotification/createTaskAssignedNotification
 * below), and reading a channel must not silently dismiss those.
 */
export async function markPageNotificationsRead(userId: string, pageId: string): Promise<number> {
  const updated = await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.pageId, pageId),
        eq(notifications.type, 'MENTION'),
        eq(notifications.isRead, false)
      )
    )
    .returning({ id: notifications.id });

  void sendSilentBadgeUpdate(userId);

  return updated.length;
}

/**
 * Marks a user's unread NEW_DIRECT_MESSAGE notifications for a specific DM
 * conversation as read (rows left behind after reading the conversation —
 * Hole E). The `conversationId` predicate mirrors
 * `createOrUpdateMessageNotification`'s lookup exactly so the write and read
 * sides cannot drift apart. Scoped to `userId` so one user can never mark
 * another user's notifications read, and to `type: 'NEW_DIRECT_MESSAGE'` so a
 * future notification type that happens to store the same `conversationId`
 * in its metadata is never swept up by this call.
 */
export async function markDmConversationNotificationsRead(userId: string, conversationId: string): Promise<number> {
  const updated = await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
    })
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.type, 'NEW_DIRECT_MESSAGE'),
        eq(notifications.isRead, false),
        sql`${notifications.metadata}->>'conversationId' = ${conversationId}`
      )
    )
    .returning({ id: notifications.id });

  void sendSilentBadgeUpdate(userId);

  return updated.length;
}

export async function markConnectionRequestActioned(
  connectionId: string,
  userId: string,
  actionedStatus: 'accepted' | 'rejected'
) {
  const notification = await db.query.notifications.findFirst({
    where: and(
      eq(notifications.userId, userId),
      eq(notifications.type, 'CONNECTION_REQUEST'),
      sql`${notifications.metadata}->>'connectionId' = ${connectionId}`
    ),
  });
  if (!notification) return;
  await db
    .update(notifications)
    .set({
      isRead: true,
      readAt: new Date(),
      metadata: {
        ...(notification.metadata as Record<string, unknown>),
        actioned: true,
        actionedStatus,
      },
    })
    .where(eq(notifications.id, notification.id));

  void sendSilentBadgeUpdate(userId);
}

export async function deleteNotification(notificationId: string, userId: string) {
  await db
    .delete(notifications)
    .where(
      and(
        eq(notifications.id, notificationId),
        eq(notifications.userId, userId)
      )
    );

  void sendSilentBadgeUpdate(userId);
}

export async function createPermissionNotification(
  targetUserId: string,
  pageId: string,
  type: 'granted' | 'updated' | 'revoked',
  permissions: { canView?: boolean; canEdit?: boolean; canShare?: boolean; canDelete?: boolean },
  triggeredByUserId: string
) {
  const page = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    with: {
      drive: true,
    },
  });

  if (!page) return null;

  // Decrypt PII at the edge: the actor's name is embedded verbatim into the
  // stored notification `message` + email-template metadata (denormalized display
  // snapshots, NOT encrypted columns), so it must be plaintext (GDPR #965).
  const triggeredByUserRow = await db.query.users.findFirst({
    where: eq(users.id, triggeredByUserId),
  });
  const triggeredByUser = triggeredByUserRow ? await decryptUserRow(triggeredByUserRow) : null;
  // An agent actor is marked in the stored text (Agent Signup Phase 2c); a human's is unchanged.
  const sharerName = withAgentMarker(triggeredByUser?.name || 'Someone', triggeredByUser?.accountType);

  const permissionList = [];
  if (permissions.canView) permissionList.push('view');
  if (permissions.canEdit) permissionList.push('edit');
  if (permissions.canShare) permissionList.push('share');
  if (permissions.canDelete) permissionList.push('delete');

  let notificationType: NotificationType;
  let title: string;
  let message: string;

  switch (type) {
    case 'granted':
      notificationType = 'PAGE_SHARED';
      title = `Page shared with you`;
      message = `${sharerName} shared "${page.title}" with you (${permissionList.join(', ')} access)`;
      break;
    case 'updated':
      notificationType = 'PERMISSION_UPDATED';
      title = `Permissions updated`;
      message = `Your permissions for "${page.title}" have been updated (${permissionList.join(', ')} access)`;
      break;
    case 'revoked':
      notificationType = 'PERMISSION_REVOKED';
      title = `Access removed`;
      message = `Your access to "${page.title}" has been removed`;
      break;
  }

  return createNotification({
    userId: targetUserId,
    type: notificationType,
    title,
    message,
    metadata: {
      permissions,
      permissionList, // For email templates - array of strings like ['view', 'edit']
      pageName: page.title,
      pageTitle: page.title, // For email templates
      pageId, // For email templates
      driveName: page.drive?.name,
      driveId: page.driveId, // For email templates
      sharerName, // For email templates
      adderName: sharerName, // For email templates
    },
    pageId,
    driveId: page.driveId,
    triggeredByUserId,
  });
}

export async function createDriveNotification(
  targetUserId: string,
  driveId: string,
  type: 'invited' | 'joined' | 'role_changed',
  role?: string,
  triggeredByUserId?: string
) {
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
  });

  if (!drive) return null;

  // Decrypt PII at the edge (GDPR #965): the actor name is snapshotted into the
  // notification `message` + email-template metadata (plaintext display fields).
  const triggeredByUserRow = triggeredByUserId ? await db.query.users.findFirst({
    where: eq(users.id, triggeredByUserId),
  }) : null;
  const triggeredByUser = triggeredByUserRow ? await decryptUserRow(triggeredByUserRow) : null;
  // An agent actor is marked in the stored text (Agent Signup Phase 2c); a human's is unchanged.
  const inviterName = withAgentMarker(triggeredByUser?.name || 'Someone', triggeredByUser?.accountType);

  let notificationType: NotificationType;
  let title: string;
  let message: string;

  switch (type) {
    case 'invited':
      notificationType = 'DRIVE_INVITED';
      title = `Added to workspace`;
      message = `${inviterName} added you to the "${drive.name}" workspace`;
      break;
    case 'joined':
      notificationType = 'DRIVE_JOINED';
      title = `Joined drive`;
      message = `You've been added to the "${drive.name}" drive${role ? ` as ${role}` : ''}`;
      break;
    case 'role_changed':
      notificationType = 'DRIVE_ROLE_CHANGED';
      title = `Role updated`;
      message = `Your role in "${drive.name}" has been changed${role ? ` to ${role}` : ''}`;
      break;
  }

  return createNotification({
    userId: targetUserId,
    type: notificationType,
    title,
    message,
    metadata: {
      driveName: drive.name,
      driveId, // For email templates
      role,
      inviterName, // For email templates
    },
    driveId,
    triggeredByUserId,
  });
}

export async function createOrUpdateMessageNotification(
  targetUserId: string,
  conversationId: string,
  messagePreview: string,
  triggeredByUserId: string,
  senderName?: string
) {
  // Get sender name if not provided. Decrypt PII at the edge (GDPR #965): the
  // sender name is snapshotted into the notification title/push/email, which are
  // plaintext display surfaces (legacy plaintext passes through unchanged).
  if (!senderName) {
    const sender = await db.query.users.findFirst({
      where: eq(users.id, triggeredByUserId),
    });
    // An agent sender is marked in the stored/pushed text (Agent Signup Phase 2c).
    senderName = withAgentMarker((await decryptField(sender?.name)) || 'Someone', sender?.accountType);
  }

  // Check if there's an existing unread notification for this specific conversation
  const existingNotification = await db.query.notifications.findFirst({
    where: and(
      eq(notifications.userId, targetUserId),
      eq(notifications.type, 'NEW_DIRECT_MESSAGE'),
      eq(notifications.isRead, false),
      sql`${notifications.metadata}->>'conversationId' = ${conversationId}`
    ),
  });

  if (existingNotification) {
    // Update the existing notification with the new message
    const updatedNotification = await db
      .update(notifications)
      .set({
        message: messagePreview,
        createdAt: new Date(), // Update timestamp to show as recent
      })
      .where(eq(notifications.id, existingNotification.id))
      .returning();

    // Broadcast the updated notification
    await broadcastNotification(targetUserId, updatedNotification[0]);

    // Send email notification for the updated message
    void sendNotificationEmail({
      userId: targetUserId,
      notificationId: updatedNotification[0].id,
      type: 'NEW_DIRECT_MESSAGE',
      metadata: {
        conversationId,
        senderName,
        messagePreview,
      },
    });

    // Push the updated DM so 2nd, 3rd, ... messages still surface and bump the badge
    void sendBadgedPush(targetUserId, {
      title: senderName ? `${senderName}` : 'New Direct Message',
      body: messagePreview,
      threadId: `dm:${conversationId}`,
      data: {
        notificationId: updatedNotification[0].id,
        type: 'NEW_DIRECT_MESSAGE',
        conversationId,
      },
    });

    return updatedNotification[0];
  }

  // Create a new notification if none exists for this conversation
  return createNotification({
    userId: targetUserId,
    type: 'NEW_DIRECT_MESSAGE',
    title: 'New Direct Message',
    message: messagePreview,
    metadata: {
      conversationId,
      senderName, // For email template
      messagePreview, // For email template
    },
    triggeredByUserId,
  });
}

/**
 * Creates a notification when a user is @mentioned in a page they can open
 */
export async function createMentionNotification(
  targetUserId: string,
  pageId: string,
  triggeredByUserId: string,
  options?: { mentionerNameOverride?: string }
) {
  // Don't notify users who mention themselves
  if (targetUserId === triggeredByUserId) return null;
  if (!(await canOpenPages(targetUserId, [pageId]))) return null;

  const page = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    with: {
      drive: true,
    },
  });

  if (!page) return null;

  // Decrypt PII at the edge (GDPR #965): the mentioner name is snapshotted into
  // the notification message/metadata (plaintext display surface).
  const triggeredByUserRow = options?.mentionerNameOverride
    ? null
    : await db.query.users.findFirst({
        where: eq(users.id, triggeredByUserId),
      });
  const triggeredByUser = triggeredByUserRow ? await decryptUserRow(triggeredByUserRow) : null;

  // An override is an agent PAGE's title (an AI reply), not a user name. A user
  // mentioner who is an agent account is marked in the stored text (Agent Signup
  // Phase 2c); a human's is unchanged.
  const mentionerName = options?.mentionerNameOverride
    || withAgentMarker(triggeredByUser?.name || 'Someone', triggeredByUser?.accountType);

  return createNotification({
    userId: targetUserId,
    type: 'MENTION',
    title: 'You were mentioned',
    message: `${mentionerName} mentioned you in "${page.title}"`,
    metadata: {
      pageTitle: page.title,
      pageType: page.type,
      driveName: page.drive?.name,
      driveSlug: page.drive?.slug,
      mentionerName,
    },
    pageId,
    driveId: page.driveId,
    triggeredByUserId,
  });
}

/**
 * Creates a notification when a user is assigned to a task, if they can open the task and its list.
 * Otherwise the task is in none of their task views either.
 */
export async function createTaskAssignedNotification(
  targetUserId: string,
  taskId: string,
  taskTitle: string,
  taskListPageId: string,
  triggeredByUserId: string
) {
  // Don't notify users who assign tasks to themselves
  if (targetUserId === triggeredByUserId) return null;

  const task = await db.query.taskItems.findFirst({ where: eq(taskItems.id, taskId), columns: { pageId: true } });
  if (!task?.pageId || !(await canOpenPages(targetUserId, [task.pageId, taskListPageId]))) return null;

  const taskListPage = await db.query.pages.findFirst({
    where: eq(pages.id, taskListPageId),
    with: {
      drive: true,
    },
  });

  if (!taskListPage) return null;

  // Decrypt PII at the edge (GDPR #965): the assigner name is snapshotted into
  // the notification message/metadata (plaintext display surface).
  const triggeredByUserRow = await db.query.users.findFirst({
    where: eq(users.id, triggeredByUserId),
  });
  const triggeredByUser = triggeredByUserRow ? await decryptUserRow(triggeredByUserRow) : null;

  // An agent assigner is marked in the stored text (Agent Signup Phase 2c).
  const assignerName = withAgentMarker(triggeredByUser?.name || 'Someone', triggeredByUser?.accountType);

  return createNotification({
    userId: targetUserId,
    type: 'TASK_ASSIGNED',
    title: 'Task assigned to you',
    message: `${assignerName} assigned you to "${taskTitle}"`,
    metadata: {
      taskId,
      taskTitle,
      taskListPageId,
      taskListPageTitle: taskListPage.title,
      driveName: taskListPage.drive?.name,
      driveSlug: taskListPage.drive?.slug,
      assignerName,
    },
    pageId: taskListPageId,
    driveId: taskListPage.driveId,
    triggeredByUserId,
  });
}

/**
 * Broadcasts TOS/Privacy update notifications to all users
 * @param documentType - The type of document that was updated ('tos' | 'privacy')
 * @param documentUrl - The URL to the updated document (e.g., '/terms' or '/privacy')
 */
export async function broadcastTosPrivacyUpdate(
  documentType: 'tos' | 'privacy'
) {
  try {
    // Get all active users (users with verified emails or at least one login)
    const allUsers = await db.select({ id: users.id }).from(users);

    const title = documentType === 'tos'
      ? 'Terms of Service Updated'
      : 'Privacy Policy Updated';

    const message = documentType === 'tos'
      ? 'Our Terms of Service have been updated. Please review the changes.'
      : 'Our Privacy Policy has been updated. Please review the changes.';

    const documentUrl = documentType === 'tos' ? '/terms' : '/privacy';

    // Create notifications for all users
    const notificationPromises = allUsers.map(user =>
      createNotification({
        userId: user.id,
        type: 'TOS_PRIVACY_UPDATED',
        title,
        message,
        metadata: {
          documentType,
          documentUrl,
          updatedAt: new Date().toISOString(),
        },
      })
    );

    await Promise.all(notificationPromises);

    return {
      success: true,
      notifiedUsers: allUsers.length,
    };
  } catch (error) {
    console.error('Failed to broadcast TOS/Privacy update:', error);
    throw error;
  }
}
