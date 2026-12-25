/**
 * Reading the record of moved chats (`conversation_moves`) in a query.
 *
 * A chat that was moved onto its owner's Imago page brings its history along. What reads that page for what is new
 * (memory, dreams, onboarding) counts such a chat only from its move on. While no chat has moved, both conditions are
 * always true.
 */

import { sql, type SQL, type SQLWrapper } from '@pagespace/db/operators';
import { conversationMoves } from '@pagespace/db/schema/conversation-moves';

/** The chat's move, if it was moved: `conversation_moves` as `mv`, narrowed by `also`. */
const noMoveOf = (conversationId: SQLWrapper, also: SQL): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${conversationMoves} mv WHERE mv."conversationId" = ${conversationId}${also})`;

/** The chat `conversationId` has not been moved. */
export function neverMoved(conversationId: SQLWrapper): SQL {
  return noMoveOf(conversationId, sql``);
}

/** What was written at `createdAt` in the chat `conversationId` is not older than the chat's move, if it was moved. */
export function notBeforeMove(conversationId: SQLWrapper, createdAt: SQLWrapper): SQL {
  return noMoveOf(conversationId, sql` AND ${createdAt} < mv."movedAt"`);
}
