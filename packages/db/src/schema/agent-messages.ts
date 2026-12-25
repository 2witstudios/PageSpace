import { pgTable, text, timestamp, boolean, integer, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { pages, drives } from './core';
import { notifications } from './notifications';

/**
 * How a person wants agents to reach them when an agent messages them on its own (SLP-2,
 * `notify_user`). The message itself always lands in the agent's conversation; these switches
 * only decide whether, and when, an AGENT_MESSAGE notification is raised about it.
 *
 * Opt-OUT semantics, like `user_automation_preferences`: a missing row means agent messages are
 * ON, quiet hours are 22:00–08:00 in the person's own timezone, and the daily cap is 5. The
 * defaults below are those same values, so a row created by one PATCH never flips another field.
 */
export const userAgentMessagePreferences = pgTable('user_agent_message_preferences', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),

  /** False = an agent message never raises a notification (the message still lands in chat). */
  agentMessagesEnabled: boolean('agentMessagesEnabled').default(true).notNull(),

  /** False = no quiet hours: a notification is never held for the night. */
  quietHoursEnabled: boolean('quietHoursEnabled').default(true).notNull(),
  /** Local wall-clock "HH:MM" the quiet window opens at. May be later than the end (wraps midnight). */
  quietHoursStart: text('quietHoursStart').default('22:00').notNull(),
  /** Local wall-clock "HH:MM" the quiet window closes at; held notifications are released then. */
  quietHoursEnd: text('quietHoursEnd').default('08:00').notNull(),

  /** Most agent-message notifications per local day (1–20). Over it, the notification is dropped. */
  dailyCap: integer('dailyCap').default(5).notNull(),

  updatedAt: timestamp('updatedAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  userIdx: uniqueIndex('user_agent_message_preferences_user_idx').on(table.userId),
}));

/**
 * One row per `notify_user` call: what the policy decided and why (SLP-2.3).
 *
 *  - `delivered`: the notification was created at once (`notificationId`).
 *  - `held`: raised during quiet hours. `releaseAt` is when the quiet window closes; the release
 *    cron (`releaseHeldAgentMessages`) claims it then (`releasedAt`), creates the notification and
 *    makes the row final (`delivered` / `released`, `notificationId`), or drops it if the person
 *    has since opted out.
 *  - `dropped`: never notified — opted out, or over the daily cap. `reason` says which.
 *
 * The row carries the notification's own copy (title, message, agent name) so a held one can be
 * raised later without the agent run that asked for it.
 */
export const agentMessageDeliveries = pgTable('agent_message_deliveries', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The agent's AI_CHAT page; null for a Global Assistant conversation. */
  agentPageId: text('agentPageId').references(() => pages.id, { onDelete: 'cascade' }),
  driveId: text('driveId').references(() => drives.id, { onDelete: 'cascade' }),
  conversationId: text('conversationId').notNull(),
  /** The assistant message the notification opens at. */
  messageId: text('messageId').notNull(),
  agentName: text('agentName').notNull(),
  title: text('title').notNull(),
  message: text('message').notNull(),

  /** 'delivered' | 'held' | 'dropped' (see above). */
  outcome: text('outcome').notNull(),
  /** Why: 'sent', 'quiet_hours' (still held), 'released' (a hold raised when quiet hours ended; outcome 'delivered'), 'opted_out', 'daily_cap', 'opted_out_before_release', 'failed' (the notification could not be created; its cap slot is refunded). */
  reason: text('reason').notNull(),
  /** The person's local day the call counted against ("YYYY-MM-DD"). */
  localDate: text('localDate').notNull(),
  /** Held only: the instant quiet hours end. */
  releaseAt: timestamp('releaseAt', { mode: 'date' }),
  /** Held only: when the release cron claimed it. */
  releasedAt: timestamp('releasedAt', { mode: 'date' }),
  notificationId: text('notificationId').references(() => notifications.id, { onDelete: 'set null' }),

  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  userCreatedIdx: index('agent_message_deliveries_user_created_idx').on(table.userId, table.createdAt),
  /** For a move, which takes an agent's deliveries along, and for the delete of its page. */
  agentIdx: index('agent_message_deliveries_agent_page_id_idx').on(table.agentPageId),
  releaseIdx: index('agent_message_deliveries_release_idx').on(table.outcome, table.releasedAt, table.releaseAt),
}));

export const userAgentMessagePreferencesRelations = relations(userAgentMessagePreferences, ({ one }) => ({
  user: one(users, {
    fields: [userAgentMessagePreferences.userId],
    references: [users.id],
  }),
}));

export const agentMessageDeliveriesRelations = relations(agentMessageDeliveries, ({ one }) => ({
  user: one(users, {
    fields: [agentMessageDeliveries.userId],
    references: [users.id],
  }),
}));

export type UserAgentMessagePreferences = typeof userAgentMessagePreferences.$inferSelect;
export type AgentMessageDelivery = typeof agentMessageDeliveries.$inferSelect;
