/**
 * What agent settings shows about an agent's dreams (SLP-3.4), and the
 * "Dream now" allowance: at most three manual dreams per agent in any 24
 * hours. A manual dream that was skipped before spending (nothing new, no
 * credits) does not count against it.
 */

import { db } from '@pagespace/db/db';
import { and, desc, eq, gt, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { agentDreams, type AgentDreamFollowUp, type AgentDreamStatus, type AgentDreamTrigger } from '@pagespace/db/schema/agent-dreams';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { checkDerivedContentAccess } from '@pagespace/lib/permissions/org-derived-content';

export const DREAM_NOW_DAILY_LIMIT = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_DREAMS = 5;

export interface DreamSummary {
  id: string;
  status: AgentDreamStatus;
  trigger: AgentDreamTrigger;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /**
   * The follow-ups, only for the dream's owner and only when every org the dream drew on admits the viewer's sign-in
   * (D-OW-62): they retell the owner's conversations and may restate org content, like the journal.
   */
  followUps: AgentDreamFollowUp[];
  /** True when the dream had follow-ups this viewer may not see. */
  followUpsWithheld: boolean;
  /** The journal page, when the viewer can open it. */
  journal: { pageId: string; title: string } | null;
}

/** Manual dreams of `agentPageId` that count against today's allowance. */
export async function manualDreamsInLastDay(agentPageId: string, now: Date): Promise<number> {
  const rows = await db
    .select({ id: agentDreams.id })
    .from(agentDreams)
    .where(and(
      eq(agentDreams.agentPageId, agentPageId),
      eq(agentDreams.trigger, 'manual'),
      inArray(agentDreams.status, ['running', 'succeeded', 'failed']),
      gt(agentDreams.startedAt, new Date(now.getTime() - DAY_MS)),
    ));
  return rows.length;
}

/** The agent's most recent dreams, newest first, with journal links the viewer can open. */
export async function recentDreams(agentPageId: string, viewer: AccessActor): Promise<DreamSummary[]> {
  const rows = await db
    .select({
      id: agentDreams.id,
      status: agentDreams.status,
      trigger: agentDreams.trigger,
      startedAt: agentDreams.startedAt,
      finishedAt: agentDreams.finishedAt,
      error: agentDreams.error,
      followUps: agentDreams.followUps,
      userId: agentDreams.userId,
      orgIds: agentDreams.orgIds,
      journalPageId: agentDreams.journalPageId,
      journalTitle: pages.title,
      journalTrashed: pages.isTrashed,
    })
    .from(agentDreams)
    .leftJoin(pages, eq(pages.id, agentDreams.journalPageId))
    .where(eq(agentDreams.agentPageId, agentPageId))
    .orderBy(desc(agentDreams.startedAt))
    .limit(RECENT_DREAMS);

  const viewable = new Map<string, boolean>();
  for (const row of rows) {
    if (row.journalPageId && row.journalTrashed === false && !viewable.has(row.journalPageId)) {
      viewable.set(row.journalPageId, await canUserViewPage(viewer, row.journalPageId));
    }
  }

  const contentAllowed = new Map<string, boolean>();
  for (const row of rows) {
    if (row.followUps.length === 0 || contentAllowed.has(row.id)) continue;
    contentAllowed.set(
      row.id,
      row.userId === viewer.userId && (await checkDerivedContentAccess(viewer, row.orgIds)).allowed,
    );
  }

  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    trigger: row.trigger,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    error: row.error,
    followUps: contentAllowed.get(row.id) ? row.followUps : [],
    followUpsWithheld: row.followUps.length > 0 && !contentAllowed.get(row.id),
    journal: row.journalPageId && viewable.get(row.journalPageId) && row.journalTitle
      ? { pageId: row.journalPageId, title: row.journalTitle }
      : null,
  }));
}
