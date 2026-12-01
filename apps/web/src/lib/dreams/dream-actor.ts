/**
 * Who a dream acts as (SLP-3.2). A dream runs from the cron or "Dream now"
 * with no one signing in, so it is an automation for the agent's owner
 * (D-OW-34):
 *
 *   - It READS over every drive the owner holds (`HELD_DRIVES`) and then
 *     narrows to the drives the agent itself can reach. That is the one scope
 *     wide enough for an agent with the owner's reach (Imago), and it is safe
 *     because what the dream writes from that reading records its orgs
 *     (`agent_dreams.orgIds`) and is withheld from a reader any of them
 *     refuses, as Pulse and memory are (D-OW-62).
 *   - It WRITES only in the agent's own drive (`inDrives`), where its Agent
 *     Memory page and Dreams journal live.
 */

import { type AccessActor, HELD_DRIVES, automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';

export function dreamReadActor(ownerId: string): AccessActor {
  return automationActor(ownerId, 'agent-dream', HELD_DRIVES);
}

export function dreamWriteActor(ownerId: string, agentDriveId: string): AccessActor {
  return automationActor(ownerId, 'agent-dream', inDrives(agentDriveId));
}
