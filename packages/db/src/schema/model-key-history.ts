/**
 * BYOK (ADR 0009 I10) — the conversations that ever ran on PageSpace's key. A conversation that ran on PageSpace's
 * key may hold an org's content in its history (a managed turn read it), so it never moves to a person's own key.
 * The row is written by the provider factory BEFORE every managed call that names a conversation — whoever makes it,
 * since conversations are shared — so the mark is durable before any content it protects is saved; `ai_usage_logs`
 * (key_source 'managed') remains the record for conversations older than the mark.
 *
 * Keyed by conversation id alone: it names no person, and it is written before the conversation row may exist (a
 * first turn), so it carries no foreign key.
 */
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export const modelKeyManagedConversations = pgTable('model_key_managed_conversations', {
  conversationId: text('conversation_id').primaryKey(),
  markedAt: timestamp('marked_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
});
