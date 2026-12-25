import { pgTable, text, timestamp, boolean, index, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './auth';
import { conversations } from './conversations';

/** Which stored long-chat summaries (`conversation_compactions.source`) a chat had before it moved. */
export const PREVIOUS_SUMMARY_STATES = ['none', 'global', 'page', 'both'] as const;
export type PreviousSummaryState = (typeof PREVIOUS_SUMMARY_STATES)[number];

/**
 * One row per global chat that was moved onto its owner's Imago page: where it went, when, and the settings it had
 * before, so the move can be put back. Ids and settings only, never a title or a message.
 *
 * A row means the chat IS moved. Putting a chat back deletes its row in the same transaction, and moving it again
 * writes a new one, so readers need no second condition (`@pagespace/lib/agents/conversation-moves`).
 *
 * It goes with its chat and with its owner.
 */
export const conversationMoves = pgTable('conversation_moves', {
  conversationId: text('conversationId').primaryKey().references(() => conversations.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The page the chat was moved to. No foreign key: this records what happened, and the chat may since have been carried on to a newer page. */
  targetPageId: text('targetPageId').notNull(),
  previousContextId: text('previousContextId'),
  previousIsShared: boolean('previousIsShared').notNull(),
  /** Like `conversations.chosenWalletId`, a soft link. */
  previousChosenWalletId: text('previousChosenWalletId'),
  previousSummary: text('previousSummary', { enum: PREVIOUS_SUMMARY_STATES }).notNull().default('none'),
  /** The `agent_wakeups` rows the move gave an agent page. */
  wakeupIds: text('wakeupIds').array().notNull().default(sql`ARRAY[]::text[]`),
  /** The `agent_message_deliveries` rows the move changed. */
  deliveryIds: text('deliveryIds').array().notNull().default(sql`ARRAY[]::text[]`),
  /** The run that moved it: what a run is put back by. */
  runId: text('runId').notNull(),
  /**
   * When the chat was moved: what was written before it came along, what was written from it on is new.
   *
   * The move must set this from the clock (`clock_timestamp()`), after it has locked the chat. The default, `now()`, is
   * when the transaction began: a message written while the move waited for the lock would count as new.
   */
  movedAt: timestamp('movedAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  userIdx: index('conversation_moves_user_id_idx').on(table.userId),
  runIdx: index('conversation_moves_run_id_idx').on(table.runId),
  previousSummaryCheck: check(
    'conversation_moves_previous_summary_chk',
    sql`${table.previousSummary} IN ('none', 'global', 'page', 'both')`,
  ),
}));

export type ConversationMove = typeof conversationMoves.$inferSelect;
export type NewConversationMove = typeof conversationMoves.$inferInsert;
