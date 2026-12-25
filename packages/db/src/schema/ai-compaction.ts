import { pgTable, text, timestamp, integer, index, check, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { conversations } from './conversations';

export const conversationCompactions = pgTable(
  'conversation_compactions',
  {
    // A summary is its chat's content, so it goes when the chat's row does, whichever way that is deleted.
    conversationId: text('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    pageId: text('page_id'),
    summary: text('summary').notNull().default(''),
    summaryTokens: integer('summary_tokens').notNull().default(0),
    compactedUpToMessageId: text('compacted_up_to_message_id'),
    compactedUpToCreatedAt: timestamp('compacted_up_to_created_at', { mode: 'date' }),
    summaryVersion: integer('summary_version').notNull().default(1),
    summarizerModel: text('summarizer_model'),
    lastCompactedAt: timestamp('last_compacted_at', { mode: 'date' }),
    createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { mode: 'date' })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.conversationId, table.source] }),
    pageIdIdx: index('conversation_compactions_page_id_idx').on(table.pageId),
    sourceCheck: check(
      'conversation_compactions_source_chk',
      sql`${table.source} IN ('page', 'global')`
    ),
  })
);

export type SelectConversationCompaction = typeof conversationCompactions.$inferSelect;
export type InsertConversationCompaction = typeof conversationCompactions.$inferInsert;
