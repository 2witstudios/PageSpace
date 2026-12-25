/**
 * Which agents may be told what happens in a drive. A watch tells an agent page titles and people's names, so the agent
 * has to be in the drive as well as the person who set the watch up. An agent that works with that person's own access
 * (`pages.userScopedAccess`, and the person's own Imago) goes wherever the person can. Imago stays out of the drives
 * the person keeps it out of (`imago_drive_access`), and works for nobody but the person it belongs to.
 */
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { usersKeepingImagoOut } from '@pagespace/lib/agents/imago-reach';
import { agentsInDrive } from '@pagespace/lib/permissions/agent-permissions';

/** An agent and the person it watches for; a null page is the account-wide assistant, which is that person's Imago. */
export interface Watcher {
  readonly agentPageId: string | null;
  readonly userId: string;
}

/** Why an agent may not watch a drive: Imago is off there, it is someone else's Imago, or it isn't in the drive. */
export type WatchBar = 'imago-off' | 'not-their-imago' | 'not-in-drive';

/** For each of `watchers`, in order, what bars it from watching `driveId`, or null. All are asked at once. */
export async function watchBars(watchers: readonly Watcher[], driveId: string): Promise<(WatchBar | null)[]> {
  const ids = [...new Set(watchers.flatMap(({ agentPageId }) => agentPageId ?? []))];
  const rows = ids.length === 0 ? [] : await db
    .select({ id: pages.id, userScopedAccess: pages.userScopedAccess, imagoOf: userBuiltinAgents.userId })
    .from(pages)
    .leftJoin(userBuiltinAgents, eq(userBuiltinAgents.pageId, pages.id))
    .where(inArray(pages.id, ids));
  const agents = new Map(rows.map((row) => [row.id, row]));
  /** Whose Imago a watcher is; null for any other agent. */
  const imagoOf = ({ agentPageId, userId }: Watcher) => (agentPageId === null ? userId : agents.get(agentPageId)?.imagoOf ?? null);

  const [keptOut, inDrive] = await Promise.all([
    usersKeepingImagoOut(driveId, watchers.filter((watcher) => imagoOf(watcher) === watcher.userId).map(({ userId }) => userId)),
    agentsInDrive(rows.filter((row) => row.imagoOf === null && !row.userScopedAccess).map(({ id }) => id), driveId),
  ]);
  return watchers.map((watcher) => {
    const person = imagoOf(watcher);
    if (person !== null) {
      if (person !== watcher.userId) return 'not-their-imago';
      return keptOut.has(person) ? 'imago-off' : null;
    }
    const agent = agents.get(watcher.agentPageId ?? '');
    return agent && (agent.userScopedAccess || inDrive.has(agent.id)) ? null : 'not-in-drive';
  });
}

/** `watchBars` for one agent. */
export async function watchBar(watcher: Watcher, driveId: string): Promise<WatchBar | null> {
  return (await watchBars([watcher], driveId))[0];
}
