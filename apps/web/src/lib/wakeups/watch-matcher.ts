/**
 * Agent watches, matched on the activity-log stream (epic Agent Sleep, SLP-1.3).
 *
 * `workflows.eventTriggers` has no live matcher, so watches ride the one stream
 * every content write already produces: `logActivity` / `logActivityWithTx`
 * call the hook `installWatchMatcher` registers (its own named slot), after the
 * write has committed.
 *
 * OFF THE WRITE'S PATH. The hook only schedules the match (`setImmediate`) and
 * returns; every error is caught and logged. A slow or failing matcher can
 * neither delay nor fail the write that caused the event.
 *
 * DEBOUNCE IN THE DATABASE, not in memory, because web runs as several
 * replicas: a match appends a compact change to the watch row's buffer and arms
 * `fireAt` two minutes out only if it is not armed already (`COALESCE`). Every
 * change inside that window therefore lands in the SAME fire, which the cron
 * delivers as one turn. Appends are single atomic UPDATEs, so concurrent
 * matches on different replicas cannot lose each other's changes.
 *
 * A change never wakes the agent that made it (any of that agent's
 * conversations), and only pages the watch's owner can view count.
 */

import { db } from '@pagespace/db/db';
import { and, eq, inArray, gt, sql } from '@pagespace/db/operators';
import { agentWakeups, type AgentWakeup, type AgentWatchChange } from '@pagespace/db/schema/agent-wakeups';
import { conversations } from '@pagespace/db/schema/conversations';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { automationActor, inDrives } from '@pagespace/lib/permissions/access-actor';
import { setActivityTriggerHook, type WorkflowTriggerEvent } from '@pagespace/lib/monitoring/activity-logger';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { findAssistantPageId } from './assistant-agent';
import { WAKEUP_LIMITS } from './wakeup-policy';
import { watchBars } from './watching-agents';
import { flattenUntrusted } from './wakeup-shared';

const logger = loggers.ai.child({ module: 'agent-watch-matcher' });

/** Resource types whose activity is about a page a watch can name. */
const PAGE_RESOURCE_TYPES = new Set(['page', 'file']);

type CandidateWatch = Pick<AgentWakeup, 'id' | 'userId' | 'agentPageId' | 'conversationId' | 'driveId' | 'watch'>;

export interface WatchMatcherDeps {
  findCandidateWatches?: (driveId: string, now: Date) => Promise<CandidateWatch[]>;
  ancestorsOf?: (pageId: string) => Promise<string[]>;
  ownerCanView?: (input: { userId: string; driveId: string; pageId: string }) => Promise<boolean>;
  agentOfConversation?: (conversationId: string) => Promise<{ agentPageId: string | null; type: string; userId: string } | null>;
}

const defaults: Required<WatchMatcherDeps> = {
  findCandidateWatches: async (driveId, now) =>
    db
      .select({
        id: agentWakeups.id,
        userId: agentWakeups.userId,
        agentPageId: agentWakeups.agentPageId,
        conversationId: agentWakeups.conversationId,
        driveId: agentWakeups.driveId,
        watch: agentWakeups.watch,
      })
      .from(agentWakeups)
      .where(
        and(
          eq(agentWakeups.driveId, driveId),
          eq(agentWakeups.kind, 'watch'),
          inArray(agentWakeups.status, ['pending', 'firing']),
          gt(agentWakeups.expiresAt, now),
        ),
      ),

  ancestorsOf: async (pageId) => {
    const result = await db.execute<{ id: string }>(sql`
      WITH RECURSIVE chain AS (
        SELECT id, "parentId", 0 AS depth FROM pages WHERE id = ${pageId}
        UNION ALL
        SELECT p.id, p."parentId", c.depth + 1 FROM pages p JOIN chain c ON p.id = c."parentId" WHERE c.depth < 64
      )
      SELECT id FROM chain WHERE id <> ${pageId}
    `);
    return result.rows.map((row) => row.id);
  },

  ownerCanView: ({ userId, driveId, pageId }) =>
    canUserViewPage(automationActor(userId, 'agent-watch', inDrives(driveId)), pageId),

  agentOfConversation: async (conversationId) => {
    const [row] = await db
      .select({ type: conversations.type, contextId: conversations.contextId, agentPageId: conversations.agentPageId, userId: conversations.userId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    if (!row) return null;
    return { type: row.type, userId: row.userId, agentPageId: row.type === 'page' ? (row.agentPageId ?? row.contextId) : row.agentPageId };
  },
};

/** Does this watch's target cover the changed page? */
function targets(watch: CandidateWatch['watch'], pageId: string, ancestors: () => Promise<string[]>): Promise<boolean> | boolean {
  if (!watch) return false;
  if (watch.pageIds && watch.pageIds.length > 0) return watch.pageIds.includes(pageId);
  const roots = watch.taskListId ? [watch.taskListId] : (watch.folderIds ?? []);
  if (roots.includes(pageId)) return true;
  return ancestors().then((chain) => chain.some((id) => roots.includes(id)));
}

/**
 * Match one activity event against the active watches in its drive, and buffer
 * it on every watch it belongs to. Exported for direct use and tests; the
 * activity hook calls it through `installWatchMatcher`.
 */
export async function matchActivityToWatches(event: WorkflowTriggerEvent, overrides: WatchMatcherDeps = {}): Promise<number> {
  const deps = { ...defaults, ...overrides };
  if (!event.driveId || !PAGE_RESOURCE_TYPES.has(event.resourceType)) return 0;
  const pageId = event.pageId ?? (event.resourceType === 'page' ? event.resourceId : null);
  if (!pageId) return 0;

  const now = new Date();
  const candidates = (await deps.findCandidateWatches(event.driveId, now)).filter(
    (watch) => !watch.watch?.operations || watch.watch.operations.length === 0 || watch.watch.operations.includes(event.operation),
  );
  if (candidates.length === 0) return 0;

  let ancestorsMemo: Promise<string[]> | null = null;
  const ancestors = () => (ancestorsMemo ??= deps.ancestorsOf(pageId));

  let actingAgent: Awaited<ReturnType<Required<WatchMatcherDeps>['agentOfConversation']>> | undefined;
  const changeAgent = async () => {
    if (actingAgent === undefined) {
      actingAgent = event.isAiGenerated && event.aiConversationId ? await deps.agentOfConversation(event.aiConversationId) : null;
    }
    return actingAgent;
  };

  const assistantPageIds = new Map<string, Promise<string | null>>();
  const assistantPageId = (userId: string) => {
    const known = assistantPageIds.get(userId) ?? findAssistantPageId(userId);
    assistantPageIds.set(userId, known);
    return known;
  };

  const change: AgentWatchChange = {
    at: now.toISOString(),
    // Untrusted (written by other people): flattened and capped before it is stored.
    actor: flattenUntrusted(event.actorDisplayName ?? '') || 'Someone',
    operation: event.operation,
    pageId,
    title: event.resourceTitle ? flattenUntrusted(event.resourceTitle) : null,
  };

  const matching: CandidateWatch[] = [];
  for (const watch of candidates) {
    if (!(await targets(watch.watch, pageId, ancestors))) continue;
    if (await isOwnChange(watch, event, changeAgent, assistantPageId)) continue;
    if (!(await deps.ownerCanView({ userId: watch.userId, driveId: event.driveId, pageId }))) continue;
    matching.push(watch);
  }
  const bars = await watchBars(matching, event.driveId);
  const reached = matching.filter((_, index) => bars[index] === null);
  for (const watch of reached) await bufferChange(watch.id, change, now);
  return reached.length;
}

/** A change the watching agent made itself — in this conversation or any other of its own. */
async function isOwnChange(
  watch: CandidateWatch,
  event: WorkflowTriggerEvent,
  changeAgent: () => Promise<{ agentPageId: string | null; type: string; userId: string } | null>,
  assistantPageId: (userId: string) => Promise<string | null>,
): Promise<boolean> {
  if (!event.isAiGenerated || !event.aiConversationId) return false;
  if (event.aiConversationId === watch.conversationId) return true;
  const agent = await changeAgent();
  if (!agent) return false;
  if (watch.agentPageId && agent.agentPageId === watch.agentPageId) return true;
  // The same person's assistant is one agent in both kinds of chat (`assistant-agent.ts`).
  if (agent.userId !== watch.userId) return false;
  const pageId = await assistantPageId(watch.userId);
  const isAssistantWatch = watch.agentPageId === null || watch.agentPageId === pageId;
  const isAssistantChange = agent.type === 'global' || (pageId !== null && agent.agentPageId === pageId);
  return isAssistantWatch && isAssistantChange;
}

async function bufferChange(watchId: string, change: AgentWatchChange, now: Date): Promise<void> {
  const armAt = new Date(now.getTime() + WAKEUP_LIMITS.watchDebounceMs);
  const armAtSql = sql`(${armAt.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const full = sql`jsonb_array_length(${agentWakeups.pendingChanges}) >= ${WAKEUP_LIMITS.watchBufferCap}`;
  await db
    .update(agentWakeups)
    .set({
      pendingChanges: sql`CASE WHEN ${full} THEN ${agentWakeups.pendingChanges} ELSE ${agentWakeups.pendingChanges} || ${JSON.stringify([change])}::jsonb END`,
      pendingOverflow: sql`${agentWakeups.pendingOverflow} + CASE WHEN ${full} THEN 1 ELSE 0 END`,
      fireAt: sql`COALESCE(${agentWakeups.fireAt}, ${armAtSql})`,
      updatedAt: now,
    })
    .where(and(eq(agentWakeups.id, watchId), eq(agentWakeups.kind, 'watch'), inArray(agentWakeups.status, ['pending', 'firing'])));
}

/** The activity logger's named slot for agent watches (a workflow matcher would register under its own name). */
export const WATCH_HOOK_NAME = 'agent-watch';

/**
 * Install the matcher as the activity logger's post-commit hook (web process
 * startup). The hook defers the match off the caller's path and never throws.
 */
export function installWatchMatcher(overrides: WatchMatcherDeps = {}): void {
  setActivityTriggerHook(
    WATCH_HOOK_NAME,
    (event) =>
      new Promise<void>((resolve) => {
        setImmediate(() => {
          matchActivityToWatches(event, overrides)
            .catch((error: unknown) => {
              logger.warn('agent watch matching failed', {
                resourceId: event.resourceId,
                error: error instanceof Error ? error.message : String(error),
              });
            })
            .finally(() => resolve());
        });
      }),
  );
}
