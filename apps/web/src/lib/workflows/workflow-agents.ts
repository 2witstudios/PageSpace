import type { WorkflowStep } from '@pagespace/db/schema/workflows';
import { closedImagoPagesAmong } from '@/lib/ai/core/imago-chat-access';

/** What names the agents a workflow runs: its own, and the ones its ai steps name. */
export interface WorkflowAgents {
  agentPageId?: string | null;
  steps?: WorkflowStep[] | null;
}

/**
 * Whether one of these workflows runs a built-in Imago page and the credential
 * is limited to some drives. Starting Imago is talking to it, so whoever saves
 * or changes such a workflow needs the credential its chats need
 * (`imago-chat-access.ts`). Saved workflows go on running either way.
 */
export async function runsAgentClosedTo(driveLimited: boolean, saved: readonly WorkflowAgents[]): Promise<boolean> {
  const ids = saved.flatMap(({ agentPageId, steps }) => [
    agentPageId,
    ...(steps ?? []).map((step) => (step.kind === 'ai' ? step.agentPageId : null)),
  ]);
  return (await closedImagoPagesAmong(driveLimited, ids.filter((id): id is string => Boolean(id)))).size > 0;
}

/** Whether an edit does nothing but switch the workflow off, which stays open to everyone who may manage it. */
export function onlySwitchesOff(edit: object): boolean {
  const changed = Object.entries(edit).filter(([, value]) => value !== undefined);
  return changed.length === 1 && changed[0][0] === 'isEnabled' && changed[0][1] === false;
}
