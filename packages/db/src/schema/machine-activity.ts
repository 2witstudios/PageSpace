import { pgTable, text, timestamp, boolean, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { organizations } from './organizations';

/**
 * What kept a machine busy. Plain text with no CHECK, so a new kind of activity needs no migration; the type is
 * the list every writer and reader shares.
 */
export const MACHINE_ACTIVITY_KINDS = ['preview', 'files'] as const;
export type MachineActivityKind = (typeof MACHINE_ACTIVITY_KINDS)[number];

/** Kinds kept only for the daily usage report. Never charged, and never time that counts as paid for another kind. */
export const MACHINE_REPORT_ONLY_KINDS = ['idle-terminal'] as const;
export type MachineReportOnlyKind = (typeof MACHINE_REPORT_ONLY_KINDS)[number];

/** Whose machine it is: an environment's, or a single session's. */
export type MachineActivityHolderKind = 'env' | 'session';

/**
 * Machine activity: one row per continuous stretch of time a machine was kept busy by one kind of activity, shared
 * by every web and realtime process.
 *
 * Every connection of that kind to the machine moves the same row's `lastSeenAt`, so any number of viewers is one
 * stretch of time. A quiet gap ends the stretch and the next activity starts a new row.
 *
 * The settle job (`@pagespace/lib/services/sandbox/activity/activity-settle`) charges a stretch some minutes after
 * the fact, less any time the usage log shows was already charged for that machine, and moves `settledThrough`
 * forward. Two rows may overlap (two processes that both started one, or two kinds of activity): each charge is in
 * the usage log before the next row is settled, so the shared time is charged once.
 *
 * PRIVACY: a machine, who pays and times. Never what was opened or by whom. It goes with the payer's account, and
 * settled rows are removed after a while (`cleanupSettledMachineActivity`).
 */
export const machineActivity = pgTable(
  'machine_activity',
  {
    id: text('id').primaryKey().$defaultFn(() => createId()),
    kind: text('kind').$type<MachineActivityKind | MachineReportOnlyKind>().notNull(),
    /** The machine's provider name (`drive_envs.sandboxId` / `agent_workspaces.sandboxId`). */
    machine: text('machine').notNull(),
    /** The `drive_envs` or `agent_workspaces` id. Neither this nor `driveId` is an FK: time already used is still settled, and still matched to what was paid, after they are deleted. */
    holderKind: text('holderKind').$type<MachineActivityHolderKind>().notNull(),
    holderId: text('holderId').notNull(),
    driveId: text('driveId'),

    /** The payer, or for an organization the person its charge is recorded under. Never the viewer. */
    userId: text('userId').notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** Set when an organization's pool pays. */
    orgId: text('orgId').references(() => organizations.id, { onDelete: 'cascade' }),
    /** The charge is an environment's own accrual (`ComputeCharge.accrual`). */
    accrual: boolean('accrual').notNull().default(false),

    startedAt: timestamp('startedAt', { mode: 'date', withTimezone: true }).notNull(),
    lastSeenAt: timestamp('lastSeenAt', { mode: 'date', withTimezone: true }).notNull(),
    /** Charged, or found already paid for, up to here. Null until the first settle. */
    settledThrough: timestamp('settledThrough', { mode: 'date', withTimezone: true }),
    /** The credits reserved for this stretch, and when they were last checked. */
    holdId: text('holdId'),
    heldAt: timestamp('heldAt', { mode: 'date', withTimezone: true }),
    /** When a settle last failed on it, which puts it behind the others. */
    triedAt: timestamp('triedAt', { mode: 'date', withTimezone: true }),
    /** The stretch ended and all of it is settled. */
    settledAt: timestamp('settledAt', { mode: 'date', withTimezone: true }),
  },
  (table) => ({
    machineIdx: index('machine_activity_machine_kind_idx').on(table.machine, table.kind, table.lastSeenAt),
    unsettledIdx: index('machine_activity_unsettled_idx').on(table.startedAt).where(sql`${table.settledAt} IS NULL`),
    settledIdx: index('machine_activity_settled_idx').on(table.settledAt).where(sql`${table.settledAt} IS NOT NULL`),
    userIdx: index('machine_activity_user_idx').on(table.userId),
    orgIdx: index('machine_activity_org_idx').on(table.orgId),
  }),
);

export type MachineActivityRow = typeof machineActivity.$inferSelect;
export type NewMachineActivityRow = typeof machineActivity.$inferInsert;
