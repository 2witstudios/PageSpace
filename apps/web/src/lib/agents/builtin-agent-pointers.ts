import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { BUILTIN_AGENTS, type BuiltinAgentKey } from '@pagespace/lib/agents/builtin-agents';

/**
 * One built-in Imago agent as the viewer sees it. `pageId` is null when the
 * agent has not been provisioned for the viewer yet (or its page is in the
 * trash, which the next provisioning replaces). Deliberately carries no system
 * prompt or tool list: those stay server-side in the registry.
 */
export type BuiltinAgentPointer = {
  key: BuiltinAgentKey;
  pageId: string | null;
  title: string;
};

/**
 * A user's built-in agent pointers, one per registry key, in registry order. `recorded` is
 * whether Imago was ever provisioned for them, its page in the trash included. Reads only.
 */
export async function readBuiltinAgents(userId: string): Promise<{ agents: BuiltinAgentPointer[]; recorded: boolean }> {
  const rows = await db
    .select({ key: userBuiltinAgents.key, pageId: userBuiltinAgents.pageId, isTrashed: pages.isTrashed })
    .from(userBuiltinAgents)
    .innerJoin(pages, eq(pages.id, userBuiltinAgents.pageId))
    .where(eq(userBuiltinAgents.userId, userId));

  const livePageIdByKey = new Map(rows.filter((row) => !row.isTrashed).map((row) => [row.key, row.pageId]));

  return {
    agents: BUILTIN_AGENTS.map((agent) => ({
      key: agent.key,
      pageId: livePageIdByKey.get(agent.key) ?? null,
      title: agent.title,
    })),
    recorded: rows.some((row) => row.key === 'imago'),
  };
}
