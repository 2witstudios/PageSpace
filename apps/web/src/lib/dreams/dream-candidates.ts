/**
 * The hourly cron's read (SLP-3.2): one `DreamCandidate` per dream-enabled
 * agent, for `selectDreamCandidates` to judge. Only live AI agents in live
 * drives whose owner is a human account are read; everything else the pure
 * selector decides.
 */

import { db } from '@pagespace/db/db';
import { and, eq, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { sessions } from '@pagespace/db/schema/sessions';
import { agentDreams } from '@pagespace/db/schema/agent-dreams';
import { messages } from '@pagespace/db/schema/conversations';
import { notBeforeMove } from '@pagespace/lib/agents/conversation-moves';
import { isMemoryAvailable } from '@pagespace/lib/billing/automation-preferences';
import { resolvePersonalCapabilityTier } from '@pagespace/lib/billing/deployment-capability';
import type { DreamCandidate } from './dream-schedule';

/**
 * Columns are qualified by hand in the correlated subqueries: drizzle drops the
 * table name from an interpolated column in a single-table select.
 */
// `.mapWith` a timestamp column: a raw `timestamp without time zone` comes back as text, and
// only the column's own mapping reads it as UTC (new Date(text) would read it in the server's zone).
const ownerLastActiveAt = sql<Date | null>`(
  SELECT max(s."last_used_at") FROM "sessions" s
  WHERE s."user_id" = "drives"."ownerId" AND s."type" = 'user' AND s."revoked_at" IS NULL
)`.mapWith(sessions.lastUsedAt);

const lastDreamStartedAt = sql<Date | null>`(
  SELECT max(ad."startedAt") FROM "agent_dreams" ad
  WHERE ad."agentPageId" = "pages"."id" AND ad."status" <> 'skipped'
)`.mapWith(agentDreams.startedAt);

const lastSucceededDreamStartedAt = sql<Date | null>`(
  SELECT max(ad."startedAt") FROM "agent_dreams" ad
  WHERE ad."agentPageId" = "pages"."id" AND ad."status" = 'succeeded'
)`.mapWith(agentDreams.startedAt);

/** The owner's newest message to the agent: a person talking to it, not its own replies, nor what a moved chat brought along. */
const lastAgentActivityAt = sql<Date | null>`(
  SELECT max(m."createdAt") FROM "messages" m
  INNER JOIN "conversations" c ON c."id" = m."conversationId"
  WHERE c."type" = 'page' AND c."contextId" = "pages"."id" AND c."userId" = "drives"."ownerId"
    AND c."isActive" = true AND m."isActive" = true AND m."role" = 'user'
    AND ${notBeforeMove(sql`c."id"`, sql`m."createdAt"`)}
)`.mapWith(messages.createdAt);


export async function loadDreamCandidates(): Promise<DreamCandidate[]> {
  const rows = await db
    .select({
      agentPageId: pages.id,
      ownerId: drives.ownerId,
      timezone: users.timezone,
      subscriptionTier: users.subscriptionTier,
      ownerLastActiveAt,
      lastDreamStartedAt,
      lastSucceededDreamStartedAt,
      lastAgentActivityAt,
    })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .innerJoin(users, eq(users.id, drives.ownerId))
    .where(and(
      eq(pages.dreamEnabled, true),
      eq(pages.type, 'AI_CHAT'),
      eq(pages.isTrashed, false),
      eq(drives.isTrashed, false),
      // Dreams are a feature of a person's agents, like Memory (ADR 0008).
      eq(users.accountType, 'human'),
    ));

  return rows.map((row) => ({
    agentPageId: row.agentPageId,
    ownerId: row.ownerId,
    timezone: row.timezone,
    ownerLastActiveAt: row.ownerLastActiveAt ?? null,
    lastDreamStartedAt: row.lastDreamStartedAt ?? null,
    lastSucceededDreamStartedAt: row.lastSucceededDreamStartedAt ?? null,
    lastAgentActivityAt: row.lastAgentActivityAt ?? null,
    memoryAvailable: isMemoryAvailable(resolvePersonalCapabilityTier(row.subscriptionTier)),
  }));
}
