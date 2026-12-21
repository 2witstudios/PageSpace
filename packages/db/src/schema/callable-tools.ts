/**
 * Callable tools - Database Schema
 *
 * A script an agent wrote, registered as a tool other agents call by name with
 * typed input. Like a command, a tool belongs to EITHER a user OR a drive.
 * What runs is never the live source page: every publish stores an immutable
 * snapshot of the code and its input schema in `callable_tool_versions`, and
 * the tool points at one of them. Editing the source page changes nothing
 * until someone allowed to manage the tool publishes again, and any earlier
 * version can be made current again (rollback).
 */

import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  jsonb,
  index,
  unique,
  check,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { drives, pages } from './core';

export const callableTools = pgTable(
  'callable_tools',
  {
    id: text('id').primaryKey().$defaultFn(() => createId()),

    // EITHER user OR drive (determines scope)
    userId: text('user_id').references(() => users.id, { onDelete: 'cascade' }),
    driveId: text('drive_id').references(() => drives.id, { onDelete: 'cascade' }),

    createdById: text('created_by_id').references(() => users.id, { onDelete: 'set null' }),

    // lower snake_case; the model sees it as `tool__<name>`
    name: text('name').notNull(),
    description: text('description').notNull(),

    // The CODE page new versions are published from. Runs use the snapshot, so
    // a deleted page leaves the tool working at its current version.
    sourcePageId: text('source_page_id').references(() => pages.id, { onDelete: 'set null' }),

    // A persistent environment (drive_envs.id) to run in, for tools that need
    // state that outlives a conversation. Null = the caller's own machine for
    // the conversation. Re-resolved and re-authorized as the caller on every
    // run, so it is deliberately not a foreign key: a deleted environment makes
    // the tool refuse with a clear error instead of silently running elsewhere.
    environmentId: text('environment_id'),

    // Optional per-run timeout; the sandbox runner clamps it to its own maximum.
    timeoutMs: integer('timeout_ms'),

    // Connected-account ids the script may call through the account relay
    // (ADR 0012), passed to the caller's `bash` as `accounts`. Declaring one
    // grants nothing: every request is authorized against the CALLER's own
    // grants as it arrives, so a drive tool cannot lend its author's accounts.
    // Null = the tool calls no account.
    accounts: jsonb('accounts').$type<string[]>(),

    currentVersion: integer('current_version').notNull(),
    enabled: boolean('enabled').default(true).notNull(),

    // Health, updated after each run (best effort), shown by list_tools.
    runCount: integer('run_count').default(0).notNull(),
    failureCount: integer('failure_count').default(0).notNull(),
    lastRunAt: timestamp('last_run_at', { mode: 'date' }),
    lastError: text('last_error'),

    createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { mode: 'date' })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => ({
    userIdx: index('callable_tools_user_id_idx').on(table.userId),
    driveIdx: index('callable_tools_drive_id_idx').on(table.driveId),
    userNameUnique: unique('callable_tools_user_name').on(table.userId, table.name),
    driveNameUnique: unique('callable_tools_drive_name').on(table.driveId, table.name),
    userOrDriveScope: check(
      'callable_tools_scope_chk',
      sql`(${table.userId} IS NOT NULL AND ${table.driveId} IS NULL) OR (${table.userId} IS NULL AND ${table.driveId} IS NOT NULL)`
    ),
  })
);

export const callableToolVersions = pgTable(
  'callable_tool_versions',
  {
    id: text('id').primaryKey().$defaultFn(() => createId()),
    toolId: text('tool_id')
      .notNull()
      .references(() => callableTools.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    runtime: text('runtime').notNull(),
    code: text('code').notNull(),
    codeSha256: text('code_sha256').notNull(),
    inputSchema: jsonb('input_schema').notNull(),
    sourcePageId: text('source_page_id'),
    publishedById: text('published_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { mode: 'date' }).defaultNow().notNull(),
  },
  (table) => ({
    toolVersionUnique: unique('callable_tool_versions_tool_version').on(table.toolId, table.version),
    runtimeAllowedValues: check(
      'callable_tool_versions_runtime_chk',
      sql`${table.runtime} IN ('python', 'node', 'bash')`
    ),
  })
);

export const callableToolsRelations = relations(callableTools, ({ one, many }) => ({
  user: one(users, { fields: [callableTools.userId], references: [users.id] }),
  drive: one(drives, { fields: [callableTools.driveId], references: [drives.id] }),
  sourcePage: one(pages, { fields: [callableTools.sourcePageId], references: [pages.id] }),
  versions: many(callableToolVersions),
}));

export const callableToolVersionsRelations = relations(callableToolVersions, ({ one }) => ({
  tool: one(callableTools, { fields: [callableToolVersions.toolId], references: [callableTools.id] }),
}));

export type SelectCallableTool = typeof callableTools.$inferSelect;
export type InsertCallableTool = typeof callableTools.$inferInsert;
export type SelectCallableToolVersion = typeof callableToolVersions.$inferSelect;
