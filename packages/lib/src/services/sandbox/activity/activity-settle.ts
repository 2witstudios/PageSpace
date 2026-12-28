/**
 * The settle job for machine activity, whatever its kind.
 *
 * It charges each stretch some minutes behind (`ACTIVITY_SETTLE_LAG_MS`), only for the part the usage log does not
 * already show as paid. The charge is written BEFORE progress is saved: a run that stops in between finds its own
 * charge in the log next time and charges that time no more. One run at a time, under a database lock.
 */

import { getAdvisoryLockPool } from '@pagespace/db/db';
import { AdvisoryLockLostError, throwIfLockLost, withAdvisoryLock, type AdvisoryLockPool } from '@pagespace/db/advisory-lock';
import type { MachineActivityRow } from '@pagespace/db/schema/machine-activity';
import { isBillingEnabled } from '../../../deployment-mode';
import { loggers } from '../../../logging/logger-config';
import { ACTIVITY_SETTLE_LAG_MS, settleSpan, unpaidMs, type TimeSpan } from './activity-core';
import { chargeActivity } from './activity-charge';
import { advanceActivity, findPaidSpans, listUnsettledActivity, postponeActivity } from './activity-store';

/** Stretches one run takes on. What is left waits for the next, oldest first. */
export const ACTIVITY_SETTLE_BATCH = 500;

const SETTLE_LOCK_KEY = 'settle-machine-activity';

export interface ActivitySettleDeps {
  billingEnabled(): boolean;
  listUnsettled(input: { startedBefore: Date; limit: number }): Promise<MachineActivityRow[]>;
  findPaidSpans(row: MachineActivityRow, span: TimeSpan): Promise<TimeSpan[]>;
  charge(row: MachineActivityRow, span: TimeSpan, ms: number): Promise<'charged' | 'not-recorded' | 'no-payer'>;
  advance(input: { row: MachineActivityRow; to: Date; finishedAt: Date | null }): Promise<void>;
  /** Put a stretch that failed behind the others, so it cannot keep them waiting. */
  postpone(input: { id: string; at: Date }): Promise<void>;
  now(): Date;
  log: { warn(message: string, context?: Record<string, unknown>): void };
}

export const defaultActivitySettleDeps: ActivitySettleDeps = {
  billingEnabled: isBillingEnabled,
  listUnsettled: listUnsettledActivity,
  findPaidSpans,
  charge: chargeActivity,
  advance: advanceActivity,
  postpone: postponeActivity,
  now: () => new Date(),
  log: loggers.system,
};

export interface ActivitySettleRun {
  outcome: 'settled';
  processed: number;
  /** Stretches that ended and are now fully settled. */
  finished: number;
  chargedSeconds: number;
  /** Seconds left out because they were already paid for. */
  alreadyPaidSeconds: number;
  /** Stretches whose organization has no pool left to charge. */
  withoutPayer: number;
  /** Left as they were; the next run takes them up again. */
  failed: number;
}

export type ActivitySettleResult = ActivitySettleRun | { outcome: 'disabled' } | { outcome: 'lock_busy' };

/** One run. Call {@link settleMachineActivitySerialized}: this alone does not keep a second run out. */
export async function settleMachineActivity(deps: ActivitySettleDeps, signal?: AbortSignal): Promise<ActivitySettleRun> {
  const now = deps.now();
  const rows = await deps.listUnsettled({ startedBefore: new Date(now.getTime() - ACTIVITY_SETTLE_LAG_MS), limit: ACTIVITY_SETTLE_BATCH });
  const run: ActivitySettleRun = { outcome: 'settled', processed: rows.length, finished: 0, chargedSeconds: 0, alreadyPaidSeconds: 0, withoutPayer: 0, failed: 0 };

  // One at a time: each charge has to be in the log before the next row, which may overlap it, is worked out.
  for (const row of rows) {
    try {
      const { span, finishes } = settleSpan(row, now);
      if (span !== null) {
        const ms = unpaidMs(span, await deps.findPaidSpans(row, span));
        run.alreadyPaidSeconds += (span.to.getTime() - span.from.getTime() - ms) / 1000;
        if (ms > 0) {
          throwIfLockLost(signal, `the machine activity charge for ${row.id}`);
          const outcome = await deps.charge(row, span, ms);
          if (outcome === 'not-recorded') throw new Error('the charge was not recorded');
          if (outcome === 'charged') run.chargedSeconds += ms / 1000;
          else {
            run.withoutPayer += 1;
            deps.log.warn('machine activity: no pool left to charge, so this time is not charged', { id: row.id, orgId: row.orgId, seconds: ms / 1000 });
          }
        }
      }
      if (span === null && !finishes) continue;
      await deps.advance({ row, to: span?.to ?? row.lastSeenAt, finishedAt: finishes ? now : null });
      if (finishes) run.finished += 1;
    } catch (error) {
      if (error instanceof AdvisoryLockLostError) throw error;
      run.failed += 1;
      deps.log.warn('machine activity: a stretch could not be settled and waits for the next run', { id: row.id, error: error instanceof Error ? error.message : String(error) });
      await deps.postpone({ id: row.id, at: now }).catch(() => undefined);
    }
  }
  return run;
}

/** The job: does nothing where nothing is billed, and nothing while another run is at work. */
export async function settleMachineActivitySerialized(
  deps: ActivitySettleDeps = defaultActivitySettleDeps,
  pool: () => AdvisoryLockPool = getAdvisoryLockPool,
): Promise<ActivitySettleResult> {
  if (!deps.billingEnabled()) return { outcome: 'disabled' };
  const locked = await withAdvisoryLock(pool(), SETTLE_LOCK_KEY, (signal) => settleMachineActivity(deps, signal));
  if (locked.outcome === 'lock_busy') return { outcome: 'lock_busy' };
  if (locked.outcome === 'connection_error') throw locked.error;
  return locked.result;
}
