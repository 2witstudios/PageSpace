/**
 * Time a terminal was open while its charging clock stood still, kept for the daily usage report. It is what tells an
 * idle terminal from a program in the background when the provider recorded more than we did.
 *
 * Every row is written already settled, so the settle job never sees it, and what counts as paid is read from the
 * usage log, where it never appears.
 */

import { db } from '@pagespace/db/db';
import { and, eq, gt, lt, sql } from '@pagespace/db/operators';
import { machineActivity, type MachineReportOnlyKind } from '@pagespace/db/schema/machine-activity';
import type { ComputeCharge } from '../../../billing/compute-charge';
import { chargeColumns, unpaidMs, type TimeSpan } from './activity-core';

const IDLE_TERMINAL: MachineReportOnlyKind = 'idle-terminal';

export interface IdleTerminalStretch {
  /** Named by the caller, who writes the same stretch again as it goes on. */
  id: string;
  machine: string;
  workspaceId: string;
  driveId: string | null;
  charge: ComputeCharge;
  from: Date;
  to: Date;
}

export async function recordIdleTerminal({ id, machine, workspaceId, driveId, charge, from, to }: IdleTerminalStretch): Promise<void> {
  await db
    .insert(machineActivity)
    .values({ id, kind: IDLE_TERMINAL, machine, holderKind: 'session', holderId: workspaceId, driveId, ...chargeColumns(charge), startedAt: from, lastSeenAt: to, settledThrough: to, settledAt: to })
    .onConflictDoUpdate({
      target: machineActivity.id,
      set: {
        lastSeenAt: sql`GREATEST(${machineActivity.lastSeenAt}, excluded."lastSeenAt")`,
        settledThrough: sql`GREATEST(${machineActivity.settledThrough}, excluded."settledThrough")`,
        settledAt: sql`GREATEST(${machineActivity.settledAt}, excluded."settledAt")`,
      },
    });
}

/** Per machine, the seconds of `window` in which at least one terminal stood idle. */
export async function idleTerminalSeconds({ start, end }: { start: Date; end: Date }): Promise<Map<string, number>> {
  const rows = await db
    .select({ machine: machineActivity.machine, from: machineActivity.startedAt, to: machineActivity.lastSeenAt })
    .from(machineActivity)
    .where(and(eq(machineActivity.kind, IDLE_TERMINAL), lt(machineActivity.startedAt, end), gt(machineActivity.lastSeenAt, start)));
  const byMachine = new Map<string, TimeSpan[]>();
  for (const { machine, from, to } of rows) byMachine.set(machine, [...(byMachine.get(machine) ?? []), { from, to }]);
  const window = { from: start, to: end };
  return new Map([...byMachine].map(([machine, idle]) => [machine, (end.getTime() - start.getTime() - unpaidMs(window, idle)) / 1000]));
}
