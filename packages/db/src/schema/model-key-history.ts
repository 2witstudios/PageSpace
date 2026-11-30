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
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

export const modelKeyManagedConversations = pgTable('model_key_managed_conversations', {
  conversationId: text('conversation_id').primaryKey(),
  markedAt: timestamp('marked_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
});

/**
 * BYOK (ADR 0009) — where a model key's material may sit in the vault before the plane has confirmed it. A save writes
 * the row as its last step before sending the plane's first write (`recorded_at` is that moment, refreshed on every
 * record, so the sweep's grace period counts from the latest write sent) and clears it once the write is known
 * (committed, so the plane's own metadata references the material; or refused, so nothing was stored). A write never
 * confirmed leaves the row, and the plane's abandoned-model-key sweep deletes the material and then the row.
 *
 * No foreign key, on purpose: the reference must outlive the account row and its owner. Deleting the person cascades
 * the account row away, and a write the plane never confirmed has no plane metadata either, so this row is then the
 * only thing that can still find the material. It holds ids only (the account's and its plane tenant's), and is gone
 * once the sweep has erased the material.
 */
export const modelKeyCleanupRefs = pgTable(
  'model_key_cleanup_refs',
  {
    accountId: text('account_id').primaryKey(),
    tenantId: text('tenant_id').notNull(),
    kind: text('kind').notNull(),
    recordedAt: timestamp('recorded_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
    /**
     * Set by the plane's sweep before it deletes the material. From then on the plane refuses any first write for this
     * account (it checks this row under the writer lock it holds for the vault write), so a write still in flight can
     * never land after the delete. The row goes once the delete succeeded.
     */
    fencedAt: timestamp('fenced_at', { mode: 'date', withTimezone: true }),
  },
  (table) => ({
    recordedIdx: index('model_key_cleanup_refs_recorded_idx').on(table.recordedAt, table.accountId),
  }),
);
