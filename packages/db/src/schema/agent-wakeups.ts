import { pgTable, text, timestamp, jsonb, integer, index } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { drives, pages } from './core';
import { conversations } from './conversations';

/**
 * Agent wakeups (epic Agent Sleep, SLP-1).
 *
 * A future turn an agent schedules into ONE existing conversation, as the
 * conversation's owner. Two kinds share the table because they share the whole
 * delivery path (claim, re-check access, dispatch into the bound conversation,
 * record the outcome):
 *
 *   - `at`    — fires once at `fireAt`, then is `fired` (or `failed`).
 *   - `watch` — stays `pending` (active) until `expiresAt` or cancel. A matching
 *               activity-log event appends a compact change to `pendingChanges`
 *               and arms `fireAt` two minutes out if it is not armed already, so
 *               a burst of changes inside that window becomes ONE turn. After a
 *               fire the row returns to `pending` with `fireAt` cleared (unless
 *               more changes arrived meanwhile and re-armed it).
 *
 * The cron (`/api/cron/agent-wakeups`) claims due rows pending → firing with
 * `FOR UPDATE SKIP LOCKED`, so concurrent invocations deliver each fire at most
 * once. `deliveryMessageId` is minted at claim and is the dispatch's idempotency
 * key, so a row reset after being stuck in `firing` cannot deliver twice.
 *
 * Status values beyond the five the plan names: `failed` records a delivery the
 * pipeline refused or that errored (with `error`), so a refused wakeup is never
 * reported as `fired` and is never retried forever.
 */
export const AGENT_WAKEUP_KINDS = ['at', 'watch'] as const;
export type AgentWakeupKind = (typeof AGENT_WAKEUP_KINDS)[number];

export const AGENT_WAKEUP_STATUSES = ['pending', 'firing', 'fired', 'cancelled', 'expired', 'failed'] as const;
export type AgentWakeupStatus = (typeof AGENT_WAKEUP_STATUSES)[number];

export const AGENT_WAKEUP_CREATORS = ['agent', 'dream'] as const;
export type AgentWakeupCreator = (typeof AGENT_WAKEUP_CREATORS)[number];

/** What a watch observes. Exactly one target family is set. */
export interface AgentWatchSpec {
  pageIds?: string[];
  folderIds?: string[];
  taskListId?: string;
  /** Activity operations to match (`update`, `create`, …); absent = every operation. */
  operations?: string[];
  /** Titles of the targets at creation, for listings ("Roadmap", "Q3 tasks"). */
  targetTitles?: string[];
}

/** One buffered change a watch saw, compacted for the wakeup prompt. */
export interface AgentWatchChange {
  at: string;
  actor: string;
  operation: string;
  pageId: string | null;
  title: string | null;
}

export const agentWakeups = pgTable('agent_wakeups', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  /** The owner: the turn runs as this user, and only they see or cancel it. */
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** The agent (AI_CHAT page). Null only for a global-assistant conversation. */
  agentPageId: text('agentPageId').references(() => pages.id, { onDelete: 'cascade' }),
  conversationId: text('conversationId').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  /**
   * For a timed wakeup, the agent page's drive. For a watch, the drive its
   * targets live in (one drive per watch) — the watch matcher's lookup key.
   */
  driveId: text('driveId').references(() => drives.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: AGENT_WAKEUP_KINDS }).notNull(),
  prompt: text('prompt').notNull(),
  /** Next fire. Always set for `at`; null for an idle watch. */
  fireAt: timestamp('fireAt', { mode: 'date' }),
  watch: jsonb('watch').$type<AgentWatchSpec>(),
  expiresAt: timestamp('expiresAt', { mode: 'date' }),
  status: text('status', { enum: AGENT_WAKEUP_STATUSES }).notNull().default('pending'),
  createdBy: text('createdBy', { enum: AGENT_WAKEUP_CREATORS }).notNull().default('agent'),
  /** The last successful fire. */
  firedAt: timestamp('firedAt', { mode: 'date' }),
  /** Why the last delivery was refused or failed. */
  error: text('error'),

  // --- delivery bookkeeping -------------------------------------------------
  /** When the current `firing` claim was taken; the stuck sweep reads it. */
  claimedAt: timestamp('claimedAt', { mode: 'date' }),
  /** Idempotency key of the current delivery, minted at claim. */
  deliveryMessageId: text('deliveryMessageId'),
  /** Delivery attempts of the current fire (reset after it settles). */
  attempts: integer('attempts').notNull().default(0),

  // --- watch state ------------------------------------------------------------
  /** Changes buffered since the last fire (capped; see `pendingOverflow`). */
  pendingChanges: jsonb('pendingChanges').$type<AgentWatchChange[]>().notNull().default([]),
  /** Matching changes beyond the buffer cap, counted not stored. */
  pendingOverflow: integer('pendingOverflow').notNull().default(0),
  /**
   * The burst the current fire is delivering, moved here from `pendingChanges` at claim and cleared only when the
   * fire settles. A delivery that dies mid-flight keeps it, so the stuck sweep re-delivers the SAME changes, while
   * changes that arrive meanwhile wait in `pendingChanges` for the next burst.
   */
  inflightChanges: jsonb('inflightChanges').$type<AgentWatchChange[]>().notNull().default([]),
  inflightOverflow: integer('inflightOverflow').notNull().default(0),
  /** Total fires of this row. */
  fireCount: integer('fireCount').notNull().default(0),
  /** Fires inside the current 24h window (cap 24). */
  windowFireCount: integer('windowFireCount').notNull().default(0),
  windowStartedAt: timestamp('windowStartedAt', { mode: 'date' }),

  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updatedAt', { mode: 'date' }).defaultNow().notNull().$onUpdate(() => new Date()),
}, (table) => ({
  statusFireAtIdx: index('agent_wakeups_status_fire_at_idx').on(table.status, table.fireAt),
  agentStatusIdx: index('agent_wakeups_agent_page_id_status_idx').on(table.agentPageId, table.status),
  conversationStatusIdx: index('agent_wakeups_conversation_id_status_idx').on(table.conversationId, table.status),
  userStatusIdx: index('agent_wakeups_user_id_status_idx').on(table.userId, table.status),
  driveKindStatusIdx: index('agent_wakeups_drive_id_kind_status_idx').on(table.driveId, table.kind, table.status),
}));

export const agentWakeupsRelations = relations(agentWakeups, ({ one }) => ({
  user: one(users, { fields: [agentWakeups.userId], references: [users.id] }),
  agentPage: one(pages, { fields: [agentWakeups.agentPageId], references: [pages.id] }),
  conversation: one(conversations, { fields: [agentWakeups.conversationId], references: [conversations.id] }),
  drive: one(drives, { fields: [agentWakeups.driveId], references: [drives.id] }),
}));

export type AgentWakeup = typeof agentWakeups.$inferSelect;
export type NewAgentWakeup = typeof agentWakeups.$inferInsert;
