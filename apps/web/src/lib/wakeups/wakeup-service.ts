/**
 * The one writer of `agent_wakeups` rows (SLP-1 owns the table; SLP-3 dreams
 * seed follow-ups through `createWakeup` here and nowhere else).
 *
 * Every create runs its pending-cap count and its insert in ONE transaction
 * under an advisory lock keyed on (owner, agent), so two concurrent tool calls
 * cannot both read 19 and land 21.
 */

import { db } from '@pagespace/db/db';
import { and, eq, inArray, sql, asc } from '@pagespace/db/operators';
import {
  agentWakeups,
  type AgentWakeup,
  type AgentWakeupCreator,
  type AgentWatchSpec,
} from '@pagespace/db/schema/agent-wakeups';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import {
  decideFireTime,
  decidePendingCap,
  decidePrompt,
  type BoundConversation,
  type Decision,
} from './wakeup-policy';
import { ownedAgent, type OwnedAgent } from './assistant-agent';
import type { WakeupListItem, WatchBar } from './wakeup-shared';
import { watchBars } from './watching-agents';

/** Statuses that hold a slot under the cap and show in the Scheduled UI. */
export const LIVE_STATUSES = ['pending', 'firing'] as const;

type Executor = Pick<typeof db, 'select' | 'insert' | 'update' | 'execute'>;

/** Load the conversation a tool call is bound to, in the policy's shape. */
export async function loadBoundConversation(conversationId: string): Promise<BoundConversation | null> {
  const [row] = await db
    .select({
      id: conversations.id,
      userId: conversations.userId,
      isActive: conversations.isActive,
      type: conversations.type,
      contextId: conversations.contextId,
      agentPageId: conversations.agentPageId,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId,
    isActive: row.isActive,
    type: row.type,
    // A page conversation names its agent in `contextId`; `agentPageId` is the
    // newer column, set on session conversations. Either identifies the agent.
    agentPageId: row.type === 'page' ? (row.agentPageId ?? row.contextId) : row.agentPageId,
  };
}

async function lockOwnerAgent(tx: Executor, userId: string, agent: OwnedAgent): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`agent_wakeups:${userId}:${agent.key}`}))`);
}

async function countLive(tx: Executor, userId: string, agent: OwnedAgent): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agentWakeups)
    .where(
      and(
        eq(agentWakeups.userId, userId),
        agent.rows,
        inArray(agentWakeups.status, [...LIVE_STATUSES]),
      ),
    );
  return row?.n ?? 0;
}

export interface CreateWakeupInput {
  userId: string;
  agentPageId: string | null;
  conversationId: string;
  driveId: string | null;
  prompt: string;
  /** Exactly one of delaySeconds / at / fireAt. `fireAt` is for server callers (dreams). */
  delaySeconds?: number;
  at?: string;
  fireAt?: Date;
  timezone?: string | null;
  createdBy?: AgentWakeupCreator;
  now?: Date;
}

/**
 * Schedule a timed wakeup into an existing conversation. Validates the prompt,
 * the fire time (≥60s, ≤90 days) and the per-agent cap; the caller has already
 * bound and authorized the conversation.
 */
export async function createWakeup(input: CreateWakeupInput): Promise<Decision<AgentWakeup>> {
  const now = input.now ?? new Date();
  const prompt = decidePrompt(input.prompt);
  if (!prompt.ok) return prompt;

  const time = input.fireAt
    ? decideFireTime({ delaySeconds: Math.round((input.fireAt.getTime() - now.getTime()) / 1000), now })
    : decideFireTime({ delaySeconds: input.delaySeconds, at: input.at, now, timezone: input.timezone });
  if (!time.ok) return time;

  return db.transaction(async (tx) => {
    const agent = await ownedAgent(input.userId, input.agentPageId, tx);
    await lockOwnerAgent(tx, input.userId, agent);
    const cap = decidePendingCap(await countLive(tx, input.userId, agent));
    if (!cap.ok) return cap;
    const [row] = await tx
      .insert(agentWakeups)
      .values({
        userId: input.userId,
        agentPageId: input.agentPageId,
        conversationId: input.conversationId,
        driveId: input.driveId,
        kind: 'at',
        prompt: prompt.value,
        fireAt: time.value.fireAt,
        expiresAt: time.value.expiresAt,
        createdBy: input.createdBy ?? 'agent',
      })
      .returning();
    return { ok: true as const, value: row };
  });
}

export interface CreateWatchInput {
  userId: string;
  agentPageId: string | null;
  conversationId: string;
  /** The drive the watched targets live in. */
  driveId: string;
  prompt: string;
  watch: AgentWatchSpec;
  expiresAt: Date;
  createdBy?: AgentWakeupCreator;
}

/** Create an active watch. Targets are validated and authorized by the caller. */
export async function createWatch(input: CreateWatchInput): Promise<Decision<AgentWakeup>> {
  const prompt = decidePrompt(input.prompt);
  if (!prompt.ok) return prompt;
  return db.transaction(async (tx) => {
    const agent = await ownedAgent(input.userId, input.agentPageId, tx);
    await lockOwnerAgent(tx, input.userId, agent);
    const cap = decidePendingCap(await countLive(tx, input.userId, agent));
    if (!cap.ok) return cap;
    const [row] = await tx
      .insert(agentWakeups)
      .values({
        userId: input.userId,
        agentPageId: input.agentPageId,
        conversationId: input.conversationId,
        driveId: input.driveId,
        kind: 'watch',
        prompt: prompt.value,
        fireAt: null,
        watch: input.watch,
        expiresAt: input.expiresAt,
        createdBy: input.createdBy ?? 'agent',
      })
      .returning();
    return { ok: true as const, value: row };
  });
}

export interface ListWakeupsFilter {
  userId: string;
  agentPageId?: string | null;
  conversationId?: string;
}

/** The owner's live wakeups and watches, soonest first, idle watches last. */
export async function listWakeups(filter: ListWakeupsFilter): Promise<WakeupListItem[]> {
  const conditions = [eq(agentWakeups.userId, filter.userId), inArray(agentWakeups.status, [...LIVE_STATUSES])];
  if (filter.agentPageId !== undefined) {
    const { rows } = await ownedAgent(filter.userId, filter.agentPageId);
    if (rows) conditions.push(rows);
  }
  if (filter.conversationId) conditions.push(eq(agentWakeups.conversationId, filter.conversationId));

  const rows = await db
    .select({
      wakeup: agentWakeups,
      conversationTitle: conversations.title,
      agentTitle: pages.title,
    })
    .from(agentWakeups)
    .innerJoin(conversations, eq(conversations.id, agentWakeups.conversationId))
    .leftJoin(pages, eq(pages.id, agentWakeups.agentPageId))
    .where(and(...conditions))
    .orderBy(sql`${agentWakeups.fireAt} ASC NULLS LAST`, asc(agentWakeups.createdAt))
    .limit(200);

  const quiet = await quietWatches(rows.map(({ wakeup }) => wakeup));
  return rows.map(({ wakeup, conversationTitle, agentTitle }) => toListItem(wakeup, conversationTitle, agentTitle, quiet.get(wakeup.id) ?? null));
}

/** The watches among `wakeups` that get no changes at present, with why: asked once for each drive they watch. */
async function quietWatches(wakeups: readonly AgentWakeup[]): Promise<Map<string, WatchBar | null>> {
  const watches = wakeups.filter(({ kind }) => kind === 'watch');
  const driveIds = [...new Set(watches.flatMap(({ driveId }) => driveId ?? []))];
  const answers = await Promise.all(driveIds.map(async (driveId) => {
    const ofDrive = watches.filter((watch) => watch.driveId === driveId);
    const bars = await watchBars(ofDrive, driveId);
    return ofDrive.map(({ id }, index): [string, WatchBar | null] => [id, bars[index]]);
  }));
  return new Map(answers.flat());
}

export function describeWatchTarget(watch: AgentWatchSpec | null): string | null {
  if (!watch) return null;
  const titles = watch.targetTitles && watch.targetTitles.length > 0 ? watch.targetTitles.join(', ') : null;
  const ops = watch.operations && watch.operations.length > 0 ? ` (${watch.operations.join(', ')})` : '';
  if (watch.taskListId) return `Task list ${titles ?? watch.taskListId}${ops}`;
  if (watch.folderIds && watch.folderIds.length > 0) {
    return `${watch.folderIds.length === 1 ? 'Folder' : 'Folders'} ${titles ?? watch.folderIds.join(', ')}${ops}`;
  }
  const ids = watch.pageIds ?? [];
  return `${ids.length === 1 ? 'Page' : 'Pages'} ${titles ?? ids.join(', ')}${ops}`;
}

function toListItem(row: AgentWakeup, conversationTitle: string | null, agentTitle: string | null, quiet: WatchBar | null): WakeupListItem {
  return {
    id: row.id,
    kind: row.kind,
    prompt: row.prompt,
    status: row.status === 'firing' ? 'firing' : 'pending',
    createdBy: row.createdBy,
    fireAt: row.fireAt ? row.fireAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    conversationId: row.conversationId,
    conversationTitle,
    agentPageId: row.agentPageId,
    agentTitle,
    watchTarget: row.kind === 'watch' ? describeWatchTarget(row.watch ?? null) : null,
    pendingChangeCount: (row.pendingChanges?.length ?? 0) + row.pendingOverflow + (row.inflightChanges?.length ?? 0) + row.inflightOverflow,
    quiet,
  };
}

export type CancelOutcome = { cancelled: true; wakeup: AgentWakeup } | { cancelled: false; reason: 'not_found' | 'not_pending' };

/**
 * Cancel one of the owner's live wakeups or watches. A row owned by someone
 * else answers `not_found`, the same as a missing id. A row mid-delivery
 * (`firing`) is cancelled too: its current fire completes, and nothing fires
 * after it.
 */
export async function cancelWakeup(input: {
  userId: string;
  wakeupId: string;
  /** When set (a tool call), only this agent's rows; null = the assistant's. */
  agentPageId?: string | null;
}): Promise<CancelOutcome> {
  const owned = [eq(agentWakeups.id, input.wakeupId), eq(agentWakeups.userId, input.userId)];
  if (input.agentPageId !== undefined) {
    const { rows } = await ownedAgent(input.userId, input.agentPageId);
    if (rows) owned.push(rows);
  }
  const [row] = await db
    .update(agentWakeups)
    .set({ status: 'cancelled', fireAt: null, updatedAt: new Date() })
    .where(and(...owned, inArray(agentWakeups.status, [...LIVE_STATUSES])))
    .returning();
  if (row) return { cancelled: true, wakeup: row };

  const [existing] = await db
    .select({ status: agentWakeups.status })
    .from(agentWakeups)
    .where(and(...owned))
    .limit(1);
  return { cancelled: false, reason: existing ? 'not_pending' : 'not_found' };
}
