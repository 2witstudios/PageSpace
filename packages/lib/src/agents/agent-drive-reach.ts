/**
 * An agent page's reach moves with it: its membership of the drive it leaves ends, with its use of that drive's
 * connections, and it is a member of the drive it goes to. What it has set up for later goes with it. Memberships of other
 * drives, people's own connections, and its watches, which name the drive they watch, stay.
 */
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { agentMessageDeliveries } from '@pagespace/db/schema/agent-messages';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { drives, pages } from '@pagespace/db/schema/core';
import { integrationConnections, integrationToolGrants } from '@pagespace/db/schema/integrations';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { crossDriveAgentsDecision } from '../organizations/org-action-decisions';
import { getDrivePolicies } from '../organizations/policy-reader';
import { isHomeDrive } from '../services/drive-guards';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Ids per statement: bounds each bind list. */
const CHUNK = 500;

const chunksOf = <T>(items: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, i) => items.slice(i * CHUNK, (i + 1) * CHUNK));

/** An agent page and the drive it is in. */
export interface AgentPlace {
  id: string;
  driveId: string;
}

/** The agent pages among pages a move is about to write, trash included: locked, so the drive each one leaves is the one it is in. */
export async function lockAgentsAmong(tx: Tx, pageIds: readonly string[]): Promise<AgentPlace[]> {
  const found: AgentPlace[] = [];
  for (const ids of chunksOf(pageIds)) {
    found.push(...await tx.select({ id: pages.id, driveId: pages.driveId }).from(pages)
      .where(and(inArray(pages.id, ids), eq(pages.type, 'AI_CHAT'))).for('update'));
  }
  return found;
}

const MEMBERSHIP = {
  agentPageId: driveAgentMembers.agentPageId, driveId: driveAgentMembers.driveId, role: driveAgentMembers.role,
  customRoleId: driveAgentMembers.customRoleId, includeContext: driveAgentMembers.includeContext,
  addedBy: driveAgentMembers.addedBy, addedAt: driveAgentMembers.addedAt,
};
const GRANT = {
  agentId: integrationToolGrants.agentId, connectionId: integrationToolGrants.connectionId,
  allowedTools: integrationToolGrants.allowedTools, deniedTools: integrationToolGrants.deniedTools,
  readOnly: integrationToolGrants.readOnly, rateLimitOverride: integrationToolGrants.rateLimitOverride,
};

/** What agents had in the drives they left. */
export interface EndedReach {
  memberships: Pick<typeof driveAgentMembers.$inferSelect, keyof typeof MEMBERSHIP>[];
  grants: Pick<typeof integrationToolGrants.$inferSelect, keyof typeof GRANT>[];
}

/**
 * Move the reach of `agents`, given with the drive each one leaves, to `to.driveId`, in the transaction that moves their
 * pages. A membership one already has there stays as it is. An agent that is in that drive already is left alone.
 */
export async function moveAgentReach(tx: Tx, agents: readonly AgentPlace[], to: { driveId: string; addedBy: string }): Promise<EndedReach> {
  const ended: EndedReach = { memberships: [], grants: [] };
  for (const driveId of new Set(agents.map((agent) => agent.driveId))) {
    if (driveId === to.driveId) continue;
    const ofDrive = tx.select({ id: integrationConnections.id }).from(integrationConnections).where(eq(integrationConnections.driveId, driveId));
    for (const batch of chunksOf(agents.filter((agent) => agent.driveId === driveId))) {
      const ids = batch.map(({ id }) => id);
      ended.memberships.push(...await tx.delete(driveAgentMembers)
        .where(and(inArray(driveAgentMembers.agentPageId, ids), eq(driveAgentMembers.driveId, driveId))).returning(MEMBERSHIP));
      ended.grants.push(...await tx.delete(integrationToolGrants)
        .where(and(inArray(integrationToolGrants.agentId, ids), inArray(integrationToolGrants.connectionId, ofDrive))).returning(GRANT));
      await tx.insert(driveAgentMembers)
        .values(ids.map((agentPageId) => ({ driveId: to.driveId, agentPageId, role: 'MEMBER' as const, addedBy: to.addedBy })))
        .onConflictDoNothing({ target: [driveAgentMembers.driveId, driveAgentMembers.agentPageId] });
      // A timed wakeup and a delivery name the agent's own drive, and would be deleted with the old one.
      await tx.update(agentWakeups).set({ driveId: to.driveId })
        .where(and(inArray(agentWakeups.agentPageId, ids), eq(agentWakeups.kind, 'at')));
      await tx.update(agentMessageDeliveries).set({ driveId: to.driveId })
        .where(inArray(agentMessageDeliveries.agentPageId, ids));
    }
  }
  return ended;
}

/** Whether an agent that lives elsewhere can be added to every one of these drives: never to a Home, or where the org says no. */
export async function agentsCanBeAddedTo(driveIds: readonly string[]): Promise<boolean> {
  const ids = [...new Set(driveIds)];
  if (ids.length === 0) return true;
  const found = await db.select({ id: drives.id, kind: drives.kind }).from(drives).where(inArray(drives.id, ids));
  if (found.length < ids.length || found.some(isHomeDrive)) return false;
  const policies = await Promise.all(ids.map((id) => getDrivePolicies(id)));
  return policies.every((policy) => crossDriveAgentsDecision(policy?.policies ?? null).ok);
}
