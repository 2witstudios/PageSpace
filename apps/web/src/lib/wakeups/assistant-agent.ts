/**
 * A person's assistant is ONE agent, whichever kind of chat it works in: the account-wide kind, whose rows name no
 * agent page, or a chat on the person's own Imago page, whose rows name that page. Wakeups and watches of both kinds
 * share one list and one limit, and neither kind wakes on what the other did.
 */
import { db } from '@pagespace/db/db';
import { and, eq, isNull, or, type SQL } from '@pagespace/db/operators';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';

/** `userId`'s own Imago page; null when they have none. */
export async function findAssistantPageId(userId: string, executor: Pick<typeof db, 'select'> = db): Promise<string | null> {
  const [pointer] = await executor
    .select({ pageId: userBuiltinAgents.pageId })
    .from(userBuiltinAgents)
    .where(and(eq(userBuiltinAgents.userId, userId), eq(userBuiltinAgents.key, 'imago')))
    .limit(1);
  return pointer?.pageId ?? null;
}

/** One of a person's agents: `key` names it, `rows` selects its wakeups and watches among that person's. */
export interface OwnedAgent {
  readonly key: string;
  readonly rows: SQL | undefined;
}

/** The agent of `userId` that `agentPageId` names, null being the account-wide assistant. */
export async function ownedAgent(userId: string, agentPageId: string | null, executor?: Pick<typeof db, 'select'>): Promise<OwnedAgent> {
  const assistantPageId = await findAssistantPageId(userId, executor);
  if (agentPageId !== null && agentPageId !== assistantPageId) {
    return { key: agentPageId, rows: eq(agentWakeups.agentPageId, agentPageId) };
  }
  return {
    key: 'global',
    rows: or(isNull(agentWakeups.agentPageId), ...(assistantPageId === null ? [] : [eq(agentWakeups.agentPageId, assistantPageId)])),
  };
}
