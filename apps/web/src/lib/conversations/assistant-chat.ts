import { and, eq, sql } from '@pagespace/db/operators';
import { conversations } from '@pagespace/db/schema/conversations';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';

/**
 * What an assistant chat of this person is: a `page` thread
 * on the person's OWN Imago page (`user_builtin_agents`). The one
 * condition behind every listing that holds them. It says nothing about whose
 * the thread is: each caller narrows to the person's own rows itself.
 *
 * A function, not a module constant, for the reason `newestFirst` gives.
 */
export const isAssistantChat = (userId: string) => and(
  eq(conversations.type, 'page'),
  sql`${conversations.contextId} IN (
    SELECT ${userBuiltinAgents.pageId} FROM ${userBuiltinAgents}
    WHERE ${userBuiltinAgents.userId} = ${userId} AND ${userBuiltinAgents.key} = 'imago'
  )`,
);
