import { pgTable, text, timestamp, boolean, jsonb, pgEnum, index } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { users } from './auth';
import { pages } from './core';
import { drives } from './core';
import { createId } from '@paralleldrive/cuid2';

export const notificationType = pgEnum('NotificationType', [
  'PERMISSION_GRANTED',
  'PERMISSION_REVOKED',
  'PERMISSION_UPDATED',
  'PAGE_SHARED',
  'DRIVE_INVITED',
  'DRIVE_JOINED',
  'DRIVE_ROLE_CHANGED',
  'CONNECTION_REQUEST',
  'CONNECTION_ACCEPTED',
  'CONNECTION_REJECTED',
  'NEW_DIRECT_MESSAGE',
  'EMAIL_VERIFICATION_REQUIRED',
  'TOS_PRIVACY_UPDATED',
  'MENTION',
  'TASK_ASSIGNED',
  // An automation in the lead's drive was skipped because the drive wallet could not cover
  // it (SPEND-6). In-app only, at most once per period per drive (automation_skip_notices).
  'AUTOMATION_SKIPPED',
  // A shared wallet carries debt from actual-cost overshoot (WAL-6e): its funder is told, in-app
  // only, at most once per period of that wallet (wallet_debt_notices).
  'WALLET_DEBT',
  // A consumer reached 80% or 100% of their per-consumer cap on a wallet leg (WAL-7, D20.6): its
  // funder is told, in-app only, once per threshold per cap window per period (wallet_cap_alerts).
  'WALLET_CAP_ALERT',
  // Product announcements (SDK/CLI launch and the like). Broadcast-only: never
  // raised as an in-app notification, but it needs an enum value so recipients
  // can opt out through the same email_notification_preferences mechanism.
  'PRODUCT_UPDATE',
  // An agent messaged its owner on its own (SLP-2, notify_user). Bell, toast, desktop, push and
  // email; held during quiet hours and capped per day (agent_message_deliveries).
  'AGENT_MESSAGE'
]);

/**
 * Every value the `NotificationType` enum accepts.
 *
 * Deliberately WIDER than `@pagespace/lib`'s `NotificationType`, which is derived from the
 * in-app `Notification` union: `PRODUCT_UPDATE` is broadcast-only and never raised in-app,
 * but it is a legal value for the `email_notification_preferences` / `email_notification_log`
 * / `email_unsubscribe_tokens` columns. Code on the EMAIL side of that line (opt-out tokens,
 * broadcasts) should type against this, not against the in-app union.
 */
export type NotificationTypeValue = (typeof notificationType.enumValues)[number];

export const notifications = pgTable('notifications', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: notificationType('type').notNull(),
  title: text('title').notNull(),
  message: text('message').notNull(),
  metadata: jsonb('metadata'),
  isRead: boolean('isRead').default(false).notNull(),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  readAt: timestamp('readAt', { mode: 'date' }),
  
  // Optional references to related entities
  pageId: text('pageId').references(() => pages.id, { onDelete: 'cascade' }),
  driveId: text('driveId').references(() => drives.id, { onDelete: 'cascade' }),
  triggeredByUserId: text('triggeredByUserId').references(() => users.id, { onDelete: 'set null' }),
}, (table) => {
  return {
    userIdx: index('notifications_user_id_idx').on(table.userId),
    userIsReadIdx: index('notifications_user_id_is_read_idx').on(table.userId, table.isRead),
    userIsReadCreatedAtIdx: index('notifications_user_id_is_read_created_at_idx').on(table.userId, table.isRead, table.createdAt),
    createdAtIdx: index('notifications_created_at_idx').on(table.createdAt),
    typeIdx: index('notifications_type_idx').on(table.type),
  }
});

export const notificationsRelations = relations(notifications, ({ one }) => ({
  user: one(users, {
    fields: [notifications.userId],
    references: [users.id],
  }),
  page: one(pages, {
    fields: [notifications.pageId],
    references: [pages.id],
  }),
  drive: one(drives, {
    fields: [notifications.driveId],
    references: [drives.id],
  }),
  triggeredByUser: one(users, {
    fields: [notifications.triggeredByUserId],
    references: [users.id],
  }),
}));