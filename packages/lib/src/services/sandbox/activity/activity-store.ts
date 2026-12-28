/** Machine activity in the database. No rule lives here: the meter and the settle job decide, this reads and writes. */

import { db } from '@pagespace/db/db';
import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, or, sql } from '@pagespace/db/operators';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import {
  MACHINE_ACTIVITY_KINDS,
  machineActivity,
  type MachineActivityKind,
  type MachineActivityRow,
  type NewMachineActivityRow,
} from '@pagespace/db/schema/machine-activity';
import { MACHINE_ACTIVITY_MODELS, TERMINAL_MACHINE_MODEL } from '../../../monitoring/usage-source';
import type { TimeSpan } from './activity-core';

export interface ActivityStore {
  /** The machine's current stretch of this kind: the newest one last seen at or after `seenSince`. */
  findCurrent(input: { machine: string; kind: MachineActivityKind; seenSince: Date }): Promise<MachineActivityRow | null>;
  insert(row: NewMachineActivityRow): Promise<void>;
  /** Move the current stretch forward to `at`. False when there is none to move. */
  touch(input: { machine: string; kind: MachineActivityKind; seenSince: Date; at: Date }): Promise<boolean>;
  /** Take on renewing the hold. False when another process already did: `heldAt` is no longer what was read. */
  claimHold(input: { id: string; readHeldAt: Date | null; at: Date }): Promise<boolean>;
  setHold(input: { id: string; holdId: string | null; heldAt: Date | null }): Promise<void>;
  /** The holds of this machine and kind, cleared from their stretches for the caller to release. `keepNewest` leaves the newest stretch its own. */
  takeHolds(input: { machine: string; kind: MachineActivityKind; keepNewest: boolean }): Promise<string[]>;
}

const newestFirst = [desc(machineActivity.startedAt), desc(machineActivity.id)];

const currentStretch = ({ machine, kind, seenSince }: { machine: string; kind: MachineActivityKind; seenSince: Date }) =>
  and(
    eq(machineActivity.machine, machine),
    eq(machineActivity.kind, kind),
    isNull(machineActivity.settledAt),
    gte(machineActivity.lastSeenAt, seenSince),
  );

export const dbActivityStore: ActivityStore = {
  async findCurrent(input) {
    const [row] = await db.select().from(machineActivity).where(currentStretch(input)).orderBy(...newestFirst).limit(1);
    return row ?? null;
  },
  async insert(row) {
    await db.insert(machineActivity).values(row);
  },
  async touch({ at, ...current }) {
    const newest = db.select({ id: machineActivity.id }).from(machineActivity).where(currentStretch(current)).orderBy(...newestFirst).limit(1);
    const moved = await db
      .update(machineActivity)
      .set({ lastSeenAt: sql`GREATEST(${machineActivity.lastSeenAt}, ${at.toISOString()}::timestamptz)` })
      .where(and(inArray(machineActivity.id, newest), isNull(machineActivity.settledAt)))
      .returning({ id: machineActivity.id });
    return moved.length > 0;
  },
  async claimHold({ id, readHeldAt, at }) {
    const claimed = await db
      .update(machineActivity)
      .set({ heldAt: at })
      .where(and(eq(machineActivity.id, id), readHeldAt === null ? isNull(machineActivity.heldAt) : eq(machineActivity.heldAt, readHeldAt)))
      .returning({ id: machineActivity.id });
    return claimed.length > 0;
  },
  async setHold({ id, ...hold }) {
    await db.update(machineActivity).set(hold).where(eq(machineActivity.id, id));
  },
  async takeHolds({ machine, kind, keepNewest }) {
    const stretches = await db
      .select({ id: machineActivity.id, holdId: machineActivity.holdId })
      .from(machineActivity)
      .where(and(eq(machineActivity.machine, machine), eq(machineActivity.kind, kind), isNull(machineActivity.settledAt)))
      .orderBy(...newestFirst);
    const taken = stretches.slice(keepNewest ? 1 : 0).flatMap(({ holdId }) => (holdId === null ? [] : [holdId]));
    // By hold, not by stretch: one renewed since it was read keeps its new hold.
    if (taken.length > 0) await db.update(machineActivity).set({ holdId: null }).where(and(eq(machineActivity.machine, machine), inArray(machineActivity.holdId, taken)));
    return taken;
  },
};

/** Stretches of a charged kind that started before `startedBefore` with time left to settle, the longest-waiting first; one that failed waits from that moment. */
export async function listUnsettledActivity({ startedBefore, limit }: { startedBefore: Date; limit: number }): Promise<MachineActivityRow[]> {
  return db
    .select()
    .from(machineActivity)
    .where(and(inArray(machineActivity.kind, [...MACHINE_ACTIVITY_KINDS]), isNull(machineActivity.settledAt), lte(machineActivity.startedAt, startedBefore)))
    .orderBy(asc(sql`GREATEST(coalesce(${machineActivity.settledThrough}, ${machineActivity.startedAt}), ${machineActivity.triedAt})`))
    .limit(limit);
}

type PaidLookup = Pick<MachineActivityRow, 'machine' | 'holderKind' | 'holderId' | 'driveId'>;

/**
 * Every interval of `span` already charged for this machine, from the usage log: terminals and commands of the
 * sessions on it, and earlier activity charges of any kind.
 *
 * A session deleted since no longer says which environment it was in, so in an environment's drive its time counts as
 * paid: the doubt never charges the same time twice.
 */
export async function findPaidSpans(row: PaidLookup, span: TimeSpan): Promise<TimeSpan[]> {
  const onThisMachine =
    row.holderKind === 'session'
      ? eq(aiUsageLogs.sessionId, row.holderId)
      : or(
          eq(agentWorkspaces.envId, row.holderId),
          ...(row.driveId === null ? [] : [and(eq(aiUsageLogs.driveId, row.driveId), isNull(agentWorkspaces.id))]),
        );
  const rows = await db
    .select({
      model: aiUsageLogs.model,
      endedAt: aiUsageLogs.timestamp,
      durationMs: aiUsageLogs.duration,
      from: sql<string | null>`${aiUsageLogs.metadata}->>'from'`,
      to: sql<string | null>`${aiUsageLogs.metadata}->>'to'`,
    })
    .from(aiUsageLogs)
    .leftJoin(agentWorkspaces, eq(agentWorkspaces.id, aiUsageLogs.sessionId))
    .where(
      and(
        eq(aiUsageLogs.provider, 'sprites'),
        // A charge is written once its time is over, so one written before `span` began covers none of it.
        gte(aiUsageLogs.timestamp, span.from),
        or(
          and(eq(aiUsageLogs.model, TERMINAL_MACHINE_MODEL), onThisMachine),
          and(inArray(aiUsageLogs.model, Object.values(MACHINE_ACTIVITY_MODELS)), sql`${aiUsageLogs.metadata}->>'machine' = ${row.machine}`),
        ),
      ),
    );
  return rows.flatMap((paid): TimeSpan[] => {
    if (paid.model !== TERMINAL_MACHINE_MODEL) return paid.from === null || paid.to === null ? [] : [{ from: new Date(paid.from), to: new Date(paid.to) }];
    return [{ from: new Date(paid.endedAt.getTime() - (paid.durationMs ?? 0)), to: paid.endedAt }];
  });
}

/** Record progress. `finished` also closes the stretch, unless activity has moved it on since it was read. */
export async function advanceActivity({ row, to, finishedAt }: { row: Pick<MachineActivityRow, 'id' | 'lastSeenAt'>; to: Date; finishedAt: Date | null }): Promise<void> {
  await db.update(machineActivity).set({ settledThrough: to }).where(and(eq(machineActivity.id, row.id), or(isNull(machineActivity.settledThrough), lt(machineActivity.settledThrough, to))));
  if (finishedAt === null) return;
  await db.update(machineActivity).set({ settledAt: finishedAt }).where(and(eq(machineActivity.id, row.id), lte(machineActivity.lastSeenAt, to)));
}

export async function postponeActivity({ id, at }: { id: string; at: Date }): Promise<void> {
  await db.update(machineActivity).set({ triedAt: at }).where(eq(machineActivity.id, id));
}
