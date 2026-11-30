/**
 * BYOK (ADR 0009 I10) — the conversations that ran on PageSpace's key while their person had their own key
 * switched on. A conversation that ran on PageSpace's key may hold an org's content in its history (a managed turn
 * read it), so it never moves to the person's own key. The row is written by the provider factory BEFORE the
 * managed call runs, so the mark is durable before any content it protects is saved; `ai_usage_logs` (key_source
 * 'managed') remains the record for older conversations.
 *
 * Keyed by conversation id alone and written before the conversation row may exist (a first turn), so it carries
 * no foreign key to `conversations`; the person's erasure cascades through `user_id`.
 */
import { pgTable, text, timestamp, index } from 'drizzle-orm/pg-core';
import { users } from './auth';

export const modelKeyManagedConversations = pgTable(
  'model_key_managed_conversations',
  {
    conversationId: text('conversation_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    markedAt: timestamp('marked_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index('model_key_managed_conversations_user_idx').on(table.userId),
  }),
);
