/**
 * What a dream reads (SLP-3.3): the owner's conversations with the agent since
 * its last dream, and the activity in the drives the agent can reach.
 *
 * Every read honors the rules the agent's own turns and the memory cron do:
 *
 *   - **Reach.** Activity comes only from drives the agent can reach for its
 *     owner: Imago, every drive the owner holds minus the ones they keep it
 *     out of (`imagoExcludedDriveIds`, imago-reach); an agent with the
 *     owner's reach (`userScopedAccess`), every drive the owner holds; any
 *     other agent, the drives it is a member of that the owner also holds.
 *     An activity line is kept only when the owner can view its page, and a
 *     line about an AI chat only when they may open that conversation.
 *   - **The model's org allowlist (POL-8).** A drive whose org does not allow
 *     the dream's model contributes nothing, the conversations included
 *     (`scopeReadableByModel`, the rule `memberDrivesReadableByModel` applies
 *     for memory discovery). A chat with Imago can hold content from any drive
 *     its owner is in, so those are read only when every one of them allows
 *     the model, as memory discovery reads them.
 *   - **Provenance.** The orgs of every drive that contributed are returned,
 *     for `agent_dreams.orgIds` and BYOK's `keyOnlyContent` (ADR 0009 I6),
 *     which for an agent with its owner's reach also counts every org the owner is in.
 *
 * Conversations are read summary-first: a compacted conversation contributes
 * its `conversation_compactions.summary` and only the messages after it. A chat
 * that was moved to the agent contributes only what was written since, so not
 * its summary, which covers what came before.
 */

import { db } from '@pagespace/db/db';
import { and, desc, eq, gt, inArray, isNull, ne, notInArray, or, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { activityLogs } from '@pagespace/db/schema/monitoring';
import { driveAgentMembers } from '@pagespace/db/schema/members';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { neverMoved, notBeforeMove } from '@pagespace/lib/agents/conversation-moves';
import { findPagesMadeAsImago } from '@pagespace/lib/agents/imago-page-origin';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { getMemberDriveIds } from '@pagespace/lib/permissions/member-drives';
import { canUserViewPage, isDriveOwnerOrAdmin } from '@pagespace/lib/permissions/permissions';
import { orgIdsOfDrives } from '@pagespace/lib/permissions/org-derived-content';
import { memberDrivesReadableByModel, scopeReadableByModel } from '@/lib/ai/core/org-model-policy';
import { isWrittenByPerson } from '@/lib/ai/core/person-written';
import { readMessageText } from '@/lib/ai/core/message-utils';
import { chatActivityCondition, purgedPageCondition } from '@/lib/activities/activity-access';
import { dreamReadActor } from './dream-actor';
import { DREAMS_FOLDER_TITLE } from './dream-journal-format';

/** How far back a first dream reads. */
export const FIRST_DREAM_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CONVERSATIONS = 10;
const MAX_MESSAGES_PER_CONVERSATION = 30;
const MAX_MESSAGES = 80;
const MAX_MESSAGE_CHARS = 1500;
const MAX_SUMMARY_CHARS = 4000;
const MAX_ACTIVITY = 60;

export interface DreamAgent {
  id: string;
  title: string;
  driveId: string;
  userScopedAccess: boolean;
  /** The user whose built-in (Imago) agent this is; null for any other agent. */
  builtinOwnerId: string | null;
}

export interface DreamInputs {
  conversationsText: string;
  conversationCount: number;
  messageCount: number;
  activityText: string;
  activityCount: number;
  /** The orgs whose drives fed the inputs, sorted (D-OW-62). */
  orgIds: string[];
  /** The orgs whose content the inputs may carry, for the choice of key: `orgIds`, and for an agent with its owner's reach every org the owner is in. */
  keyContentOrgIds: string[];
}

/** The drives the agent can reach for its owner, before the model's org allowlist. */
export async function dreamReachableDriveIds(agent: DreamAgent, ownerId: string): Promise<string[]> {
  const ownerDrives = await getMemberDriveIds(dreamReadActor(ownerId), { includeTrashed: false });
  if (agent.builtinOwnerId !== null) {
    // Someone else's Imago reaches nothing (actor-permissions' `nobody`).
    if (agent.builtinOwnerId !== ownerId) return [];
    const excluded = await imagoExcludedDriveIds(ownerId);
    return ownerDrives.filter((driveId) => !excluded.has(driveId));
  }
  if (agent.userScopedAccess) return ownerDrives;
  const memberships = await db
    .select({ driveId: driveAgentMembers.driveId })
    .from(driveAgentMembers)
    .where(eq(driveAgentMembers.agentPageId, agent.id));
  const held = new Set(ownerDrives);
  return [...new Set([agent.driveId, ...memberships.map((row) => row.driveId)])].filter((driveId) => held.has(driveId));
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function dayLabel(date: Date): string {
  return date.toISOString().slice(0, 16).replace('T', ' ');
}

/** Who a transcript line names: `user` only for the person's own words. */
function speaker(row: { role: string; source: string | null; sourceAgentId: string | null }): string {
  return row.role === 'user' && !isWrittenByPerson(row) ? 'automated message' : row.role;
}

async function gatherConversations(agent: DreamAgent, ownerId: string, since: Date): Promise<{ text: string; conversationCount: number; messageCount: number }> {
  const recent = await db
    .select({ id: conversations.id, title: conversations.title })
    .from(conversations)
    .where(and(
      eq(conversations.type, 'page'),
      eq(conversations.contextId, agent.id),
      eq(conversations.userId, ownerId),
      eq(conversations.isActive, true),
      // On the messages themselves, not the denormalized lastMessageAt, which older rows may lack.
      // Qualified by hand: drizzle drops the table name from an interpolated column in a single-table select.
      sql`EXISTS (SELECT 1 FROM "messages" nm WHERE nm."conversationId" = "conversations"."id" AND nm."isActive" = true AND nm."createdAt" > ${since} AND ${notBeforeMove(sql`nm."conversationId"`, sql`nm."createdAt"`)})`,
    ))
    .orderBy(sql`${conversations.lastMessageAt} DESC NULLS LAST`)
    .limit(MAX_CONVERSATIONS);
  if (recent.length === 0) return { text: '', conversationCount: 0, messageCount: 0 };

  const compactions = await db
    .select({
      conversationId: conversationCompactions.conversationId,
      summary: conversationCompactions.summary,
      upTo: conversationCompactions.compactedUpToCreatedAt,
    })
    .from(conversationCompactions)
    .where(and(
      inArray(conversationCompactions.conversationId, recent.map((c) => c.id)),
      eq(conversationCompactions.source, 'page'),
      neverMoved(conversationCompactions.conversationId),
    ));
  const compactionOf = new Map(compactions.map((row) => [row.conversationId, row]));

  const blocks: string[] = [];
  let messageCount = 0;
  let conversationCount = 0;
  // Oldest conversation first, so the transcript reads in time order.
  for (const conversation of [...recent].reverse()) {
    if (messageCount >= MAX_MESSAGES) break;
    const compaction = compactionOf.get(conversation.id);
    const summary = compaction?.summary.trim() ? compaction.summary.trim() : '';
    // After a summary, only what it does not already cover; never before the dream's window.
    const after = summary && compaction?.upTo && compaction.upTo > since ? compaction.upTo : since;
    const rows = await db
      .select({ role: messages.role, content: messages.content, createdAt: messages.createdAt, source: messages.source, sourceAgentId: messages.sourceAgentId })
      .from(messages)
      .where(and(
        eq(messages.conversationId, conversation.id),
        eq(messages.isActive, true),
        ne(messages.status, 'streaming'),
        inArray(messages.role, ['user', 'assistant']),
        gt(messages.createdAt, after),
        notBeforeMove(messages.conversationId, messages.createdAt),
      ))
      .orderBy(desc(messages.createdAt))
      .limit(Math.min(MAX_MESSAGES_PER_CONVERSATION, MAX_MESSAGES - messageCount));
    const lines = rows
      .reverse()
      .map((row) => ({ ...row, text: readMessageText(row.content).trim() }))
      .filter((row) => row.text)
      .map((row) => `[${dayLabel(row.createdAt)} ${speaker(row)}]: ${clip(row.text, MAX_MESSAGE_CHARS)}`);
    if (!summary && lines.length === 0) continue;
    conversationCount++;
    messageCount += lines.length;
    blocks.push([
      `### Conversation: ${conversation.title?.trim() || 'Untitled'}`,
      ...(summary ? [`Summary of earlier messages: ${clip(summary, MAX_SUMMARY_CHARS)}`] : []),
      ...lines,
    ].join('\n'));
  }
  return { text: blocks.join('\n\n'), conversationCount, messageCount };
}

/** The pages this agent's dreams wrote, so a dream never reviews its own writing as workspace activity. */
async function dreamOutputPageIds(agent: DreamAgent): Promise<string[]> {
  const [outputs, folders] = await Promise.all([
    db
      .select({ journalPageId: agentDreams.journalPageId, memoryPageId: agentDreams.memoryPageId })
      .from(agentDreams)
      .where(eq(agentDreams.agentPageId, agent.id)),
    db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.parentId, agent.id), eq(pages.title, DREAMS_FOLDER_TITLE), eq(pages.type, 'FOLDER'))),
  ]);
  return [...new Set([
    ...outputs.flatMap((row) => [row.journalPageId, row.memoryPageId]).filter((id): id is string => id !== null),
    ...folders.map((row) => row.id),
  ])];
}

async function gatherActivity(agent: DreamAgent, ownerId: string, driveIds: string[], since: Date): Promise<{ lines: string[]; driveIds: string[] }> {
  if (driveIds.length === 0) return { lines: [], driveIds: [] };
  const excluded = await dreamOutputPageIds(agent);
  const actor = dreamReadActor(ownerId);
  const pageStillKnown = await purgedPageCondition(ownerId, driveIds, (driveId) => isDriveOwnerOrAdmin(actor, driveId));
  const scope = and(
    inArray(activityLogs.driveId, driveIds),
    gt(activityLogs.timestamp, since),
    pageStillKnown,
    ...(excluded.length > 0
      ? [or(isNull(activityLogs.pageId), notInArray(activityLogs.pageId, excluded))]
      : []),
  );
  const rows = await db
    .select({
      userId: activityLogs.userId,
      actorDisplayName: activityLogs.actorDisplayName,
      operation: activityLogs.operation,
      resourceType: activityLogs.resourceType,
      resourceTitle: activityLogs.resourceTitle,
      driveId: activityLogs.driveId,
      pageId: activityLogs.pageId,
      timestamp: activityLogs.timestamp,
    })
    .from(activityLogs)
    .where(and(scope, chatActivityCondition(ownerId, false, scope)))
    .orderBy(desc(activityLogs.timestamp))
    .limit(MAX_ACTIVITY);

  // The owner must be able to view each page a line names.
  const viewable = new Map<string, boolean>();
  for (const pageId of new Set(rows.flatMap((row) => (row.pageId ? [row.pageId] : [])))) {
    viewable.set(pageId, await canUserViewPage(actor, pageId));
  }
  const kept = rows.filter((row) => !row.pageId || viewable.get(row.pageId) === true).reverse();
  return {
    lines: kept.map((row) => {
      const who = row.userId === ownerId ? 'you' : row.actorDisplayName?.trim() || 'a teammate';
      const title = row.resourceTitle ? ` "${clip(row.resourceTitle, 120)}"` : '';
      return `[${dayLabel(row.timestamp)}] ${who}: ${row.operation} ${row.resourceType}${title}`;
    }),
    driveIds: [...new Set(kept.flatMap((row) => (row.driveId ? [row.driveId] : [])))],
  };
}

export async function gatherDreamInputs(input: {
  agent: DreamAgent;
  ownerId: string;
  since: Date;
  model: { provider: string; modelId: string };
}): Promise<DreamInputs> {
  const { agent, ownerId, since, model } = input;
  const reachable = await dreamReachableDriveIds(agent, ownerId);
  // POL-8: the agent's own drive (where its conversations live) is judged with the rest.
  const { driveIds: readable } = await scopeReadableByModel(model, { driveIds: [...new Set([agent.driveId, ...reachable])] });
  // An agent with its owner's reach (Imago, or one the owner gave it to) may quote any of the owner's drives in its
  // chats, so every one of them is judged, and counted for the key.
  const hasOwnerReach = agent.userScopedAccess || (await findPagesMadeAsImago([agent.id])).has(agent.id);
  const memberDrives = hasOwnerReach ? await memberDrivesReadableByModel(dreamReadActor(ownerId), model) : null;
  const conversationsReadable = readable.includes(agent.driveId) && (memberDrives === null || memberDrives.allReadable);
  const activityDrives = readable.filter((driveId) => reachable.includes(driveId));

  const [conversation, activity] = await Promise.all([
    conversationsReadable ? gatherConversations(agent, ownerId, since) : Promise.resolve({ text: '', conversationCount: 0, messageCount: 0 }),
    gatherActivity(agent, ownerId, activityDrives, since),
  ]);

  const contributing = [
    ...(conversation.conversationCount > 0 ? [agent.driveId] : []),
    ...activity.driveIds,
  ];
  const orgIds = await orgIdsOfDrives(contributing);
  const accountWideOrgIds = memberDrives !== null && conversation.conversationCount > 0 ? await orgIdsOfDrives(memberDrives.driveIds) : [];
  return {
    conversationsText: conversation.text,
    conversationCount: conversation.conversationCount,
    messageCount: conversation.messageCount,
    activityText: activity.lines.join('\n'),
    activityCount: activity.lines.length,
    orgIds,
    keyContentOrgIds: [...new Set([...orgIds, ...accountWideOrgIds])].sort(),
  };
}
