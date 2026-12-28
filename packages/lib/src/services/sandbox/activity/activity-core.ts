/**
 * Machine activity, the PURE half: how a stretch of activity is measured, and which of its seconds are still to be
 * charged.
 *
 * THE RULE. Activity is charged only for seconds nobody has paid for on that machine. The usage log is the record of
 * what was paid: a terminal's or a command's row covers the `duration` up to its `timestamp`, and an activity charge
 * names its exact `from` and `to`. {@link unpaidMs} removes both from the stretch being settled, so a stretch can
 * never be charged for more than the machine's clock time, whatever kinds of activity overlap.
 */

import type { MachineActivityHolderKind, MachineActivityKind } from '@pagespace/db/schema/machine-activity';
import type { ComputeCharge } from '../../../billing/compute-charge';

/** A pause up to this long is part of the same stretch: the machine stays awake through it. */
export const ACTIVITY_GAP_MS = 30_000;

/** How often an open connection moves the record forward, so a crash loses at most this much. */
export const ACTIVITY_TICK_MS = 15_000;

/** An open connection that has not asked about credits for this long no longer counts: whatever held it open is gone. */
export const ACTIVITY_UNASKED_MS = 3 * 60_000;

/** How long credits stay reserved unless renewed. Longer than the minute between renewals, and gone soon after the last viewer. */
export const ACTIVITY_HOLD_TTL_MS = 2 * 60_000;

/**
 * How far behind the settle job stays. A terminal settles every 10 minutes and a command runs for at most 200
 * seconds, so by then the time they paid for is in the usage log. A terminal charge written later than this is not
 * seen, and at most that one charge's own length is then paid twice. That is more than ten minutes: a charge is late
 * because attempts before it failed, and it carries their time too (18 minutes after two failures).
 */
export const ACTIVITY_SETTLE_LAG_MS = 12 * 60_000;

/** A machine and whose it is, as an access check has already established it. */
export interface MachineActivityPlace {
  machine: string;
  /** Null only for a global-assistant session. */
  driveId: string | null;
  /** The session's owner, or the drive's payer for an environment. Pays only when there is no drive. */
  ownerId: string;
  /** The environment the machine belongs to, if it is one's. */
  envId: string | null;
  /** The session the machine belongs to when it is not an environment's. */
  workspaceId: string | null;
}

/** The record belongs to whoever owns the machine: an env-bound session borrows its environment's. */
export function activityHolder(place: MachineActivityPlace): { holderKind: MachineActivityHolderKind; holderId: string } | null {
  if (place.envId !== null) return { holderKind: 'env', holderId: place.envId };
  return place.workspaceId === null ? null : { holderKind: 'session', holderId: place.workspaceId };
}

export interface TimeSpan {
  from: Date;
  to: Date;
}

/** The columns of a row the settle reads. */
export interface ActivityStretch {
  kind: MachineActivityKind;
  startedAt: Date;
  lastSeenAt: Date;
  settledThrough: Date | null;
}

/** What a settle at `now` covers: from where the last one stopped, to the end of the stretch or `ACTIVITY_SETTLE_LAG_MS` ago. */
export function settleSpan(stretch: Pick<ActivityStretch, 'startedAt' | 'lastSeenAt' | 'settledThrough'>, now: Date): { span: TimeSpan | null; finishes: boolean } {
  const due = now.getTime() - ACTIVITY_SETTLE_LAG_MS;
  const from = stretch.settledThrough ?? stretch.startedAt;
  const finishes = stretch.lastSeenAt.getTime() <= due;
  const to = finishes ? stretch.lastSeenAt : new Date(due);
  return { span: to.getTime() > from.getTime() ? { from, to } : null, finishes };
}

/** How much of `span` no `paid` interval covers, in milliseconds. */
export function unpaidMs(span: TimeSpan, paid: readonly TimeSpan[]): number {
  const end = span.to.getTime();
  let cursor = span.from.getTime();
  let free = 0;
  for (const { from, to } of [...paid].sort((a, b) => a.from.getTime() - b.from.getTime())) {
    if (cursor >= end) break;
    free += Math.max(0, Math.min(from.getTime(), end) - cursor);
    cursor = Math.max(cursor, to.getTime());
  }
  return free + Math.max(0, end - cursor);
}

/** The charge columns of a row, as the charge they record. */
export function chargeOfRow(row: { userId: string; orgId: string | null; accrual: boolean }): ComputeCharge {
  if (row.orgId === null) return { kind: 'user', userId: row.userId };
  return { kind: 'org', orgId: row.orgId, userId: row.userId, ...(row.accrual ? { accrual: true as const } : {}) };
}

/** {@link chargeOfRow}, the other way. */
export function chargeColumns(charge: ComputeCharge): { userId: string; orgId: string | null; accrual: boolean } {
  return charge.kind === 'user'
    ? { userId: charge.userId, orgId: null, accrual: false }
    : { userId: charge.userId, orgId: charge.orgId, accrual: charge.accrual === true };
}

/** Same payer AND same person on the record. A stretch is settled as the charge it was opened under. */
export function sameActivityCharge(a: ComputeCharge, b: ComputeCharge): boolean {
  const [x, y] = [chargeColumns(a), chargeColumns(b)];
  return x.userId === y.userId && x.orgId === y.orgId && x.accrual === y.accrual;
}
