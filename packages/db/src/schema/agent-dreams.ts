import { pgTable, text, timestamp, jsonb, index, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { users } from './auth';
import { pages } from './core';
import { conversations } from './conversations';
import { createId } from '@paralleldrive/cuid2';

/** What one dream spent, summed over its model calls. */
export interface AgentDreamUsage {
  provider: string;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

/** A follow-up a dream proposed: a morning check-in about one open thread (SLP-3.5). */
export interface AgentDreamFollowUp {
  /** What to check on, in the agent's words: becomes the wakeup's prompt. */
  topic: string;
  /** Why it is worth checking, grounded in the dream's inputs. */
  reason: string;
  /** The morning check-in scheduled for it (an agent_wakeups row, createdBy dream), when one was. */
  wakeupId?: string;
  /** When that check-in fires (ISO), the owner's next 09:00. */
  fireAt?: string;
}

export const AGENT_DREAM_TRIGGERS = ['scheduled', 'manual'] as const;
export type AgentDreamTrigger = (typeof AGENT_DREAM_TRIGGERS)[number];

export const AGENT_DREAM_STATUSES = ['running', 'succeeded', 'failed', 'skipped'] as const;
export type AgentDreamStatus = (typeof AGENT_DREAM_STATUSES)[number];

/**
 * One dream of one agent (SLP-3.2): the nightly pass that reviews the day with
 * the agent's owner, consolidates its "Agent Memory" page and writes a
 * `Dreams/<YYYY-MM-DD>` journal page.
 *
 * `userId` is the dream's owner, the owner of the agent's drive: the dream
 * reads their conversations with the agent, runs on their credits and is
 * scheduled in their local night.
 *
 * `orgIds` is the dream's org provenance (D-OW-62): the orgs whose drives fed
 * its inputs. The journal it wrote (`journalPageId`) and the Agent Memory page
 * it rewrote (`memoryPageId`) restate that content, so the page read gate
 * (`getDerivedPageOrgIds`) withholds them from a credential any of those orgs
 * refuses, as it does the personalization pages.
 *
 * One dream runs per agent at a time: the partial unique index on `running`
 * is the lock, so the hourly cron and a "Dream now" cannot both run one.
 */
export const agentDreams = pgTable('agent_dreams', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  agentPageId: text('agentPageId').notNull().references(() => pages.id, { onDelete: 'cascade' }),
  userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
  trigger: text('trigger', { enum: AGENT_DREAM_TRIGGERS }).notNull(),
  status: text('status', { enum: AGENT_DREAM_STATUSES }).notNull().default('running'),
  /** The start of the window the dream reviewed: the previous dream's start, or null for a first dream. */
  windowStart: timestamp('windowStart', { mode: 'date' }),
  startedAt: timestamp('startedAt', { mode: 'date' }).defaultNow().notNull(),
  finishedAt: timestamp('finishedAt', { mode: 'date' }),
  journalPageId: text('journalPageId').references(() => pages.id, { onDelete: 'set null' }),
  memoryPageId: text('memoryPageId').references(() => pages.id, { onDelete: 'set null' }),
  orgIds: text('orgIds').array().notNull().default(sql`ARRAY[]::text[]`),
  usage: jsonb('usage').$type<AgentDreamUsage>(),
  followUps: jsonb('followUps').$type<AgentDreamFollowUp[]>().notNull().default(sql`'[]'::jsonb`),
  /**
   * The agent's "Dream check-ins" conversation the follow-ups' wakeups resume (SLP-3.5): created by the agent's first
   * dream with follow-ups and reused by every later one (the newest dream naming a live one is where it is found).
   */
  checkInConversationId: text('checkInConversationId').references(() => conversations.id, { onDelete: 'set null' }),
  /** Why the dream failed or was skipped, in words safe to show the owner. */
  error: text('error'),
  createdAt: timestamp('createdAt', { mode: 'date' }).defaultNow().notNull(),
}, (table) => ({
  agentStartedIdx: index('agent_dreams_agent_started_idx').on(table.agentPageId, table.startedAt),
  userStartedIdx: index('agent_dreams_user_started_idx').on(table.userId, table.startedAt),
  journalPageIdx: index('agent_dreams_journal_page_idx').on(table.journalPageId),
  memoryPageIdx: index('agent_dreams_memory_page_idx').on(table.memoryPageId),
  oneRunningPerAgent: uniqueIndex('agent_dreams_one_running_per_agent_idx')
    .on(table.agentPageId)
    .where(sql`${table.status} = 'running'`),
  triggerCheck: check('agent_dreams_trigger_chk', sql`${table.trigger} IN ('scheduled', 'manual')`),
  statusCheck: check('agent_dreams_status_chk', sql`${table.status} IN ('running', 'succeeded', 'failed', 'skipped')`),
}));

export const agentDreamsRelations = relations(agentDreams, ({ one }) => ({
  agent: one(pages, { fields: [agentDreams.agentPageId], references: [pages.id] }),
  user: one(users, { fields: [agentDreams.userId], references: [users.id] }),
}));

export type AgentDream = typeof agentDreams.$inferSelect;
export type NewAgentDream = typeof agentDreams.$inferInsert;
