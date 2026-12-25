import { listAgentDrives } from '@pagespace/lib/services/drive-agent-service';
import { listAccessibleDrives } from '@pagespace/lib/services/drive-service';
import type { ToolExecutionContext } from '../core/types';
import { drivesForModel } from '../core/drive-model-reach';
import { filterAgentDriveIdsByActorReach, filterDriveIdsByAppTokenScope, resolveActingAgentId, toolActor, withoutModelRules } from './actor-permissions';

export interface ListableDrives {
  drives: { id: string; name: string; slug: string }[];
  /** The line for the model when some drives were left out for its rules (`drivesForModel`). */
  note: string | null;
  /** The drives are an agent's own memberships, not the person's drives. */
  ofAgent: boolean;
}

/**
 * The drives a tool may name when it lists across drives: a page agent's explicit memberships (plus its home drive), so
 * discovery matches where it can act, or, for the person, the assistant and an agent with user-scoped reach, every drive
 * the person can open (owned, member, by page permission). A scoped token is held to its drives and its role.
 *
 * The model rules come last, so the note speaks only of drives within the run's own reach: one closed to it for another
 * reason is not hinted at.
 */
export async function listableDrives(context: ToolExecutionContext): Promise<ListableDrives> {
  const agentPageId = await resolveActingAgentId(context);
  const reach = withoutModelRules(context);
  if (agentPageId) {
    const all = await listAgentDrives(agentPageId);
    const open = new Set(await filterAgentDriveIdsByActorReach(reach, all.map((d) => d.driveId)));
    const own = all.filter((d) => open.has(d.driveId)).map((d) => ({ id: d.driveId, name: d.driveName, slug: d.driveSlug }));
    return { ...(await drivesForModel(own, context)), ofAgent: true };
  }
  const all = await listAccessibleDrives(toolActor(context));
  const open = new Set(await filterDriveIdsByAppTokenScope(reach, all.map((d) => d.id)));
  return { ...(await drivesForModel(all.filter((d) => open.has(d.id)), context)), ofAgent: false };
}
