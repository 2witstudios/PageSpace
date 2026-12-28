/** An in-memory record and usage log, for driving the real meter and settle job on a virtual clock. */
import type { MachineActivityRow } from '@pagespace/db/schema/machine-activity';
import type { ActivityStore } from '../activity-store';
import type { TimeSpan } from '../activity-core';
import type { ActivitySettleDeps } from '../activity-settle';
import type { ActivityMeterDeps } from '../activity-meter';

export const PLACE = { machine: 'm1', driveId: 'd1', ownerId: 'payer', envId: 'env1', workspaceId: null };

export interface LoggedCharge { kind: string; span: TimeSpan; ms: number }

const waitingSince = (r: MachineActivityRow) => Math.max((r.settledThrough ?? r.startedAt).getTime(), r.triedAt?.getTime() ?? 0);

export function fakeRecord() {
  const rows: MachineActivityRow[] = [];
  const log: LoggedCharge[] = [];
  const holds = new Set<string>();
  let ids = 0;
  const current = ({ machine, kind, seenSince }: { machine: string; kind: string; seenSince: Date }) =>
    rows.filter((r) => r.machine === machine && r.kind === kind && r.settledAt === null && r.lastSeenAt >= seenSince).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0] ?? null;

  const store: ActivityStore = {
    findCurrent: async (input) => { const row = current(input); return row && { ...row }; },
    insert: async (row) => {
      rows.push({ id: `a${(ids += 1)}`, driveId: null, orgId: null, accrual: false, settledThrough: null, settledAt: null, holdId: null, heldAt: null, triedAt: null, ...row } as MachineActivityRow);
    },
    touch: async ({ at, ...input }) => {
      const row = current(input);
      if (!row) return false;
      if (at > row.lastSeenAt) row.lastSeenAt = at;
      return true;
    },
    claimHold: async ({ id, readHeldAt, at }) => {
      const row = rows.find((r) => r.id === id);
      if (!row || row.heldAt?.getTime() !== readHeldAt?.getTime()) return false;
      row.heldAt = at;
      return true;
    },
    setHold: async ({ id, ...hold }) => { Object.assign(rows.find((r) => r.id === id)!, hold); },
    takeHolds: async ({ machine, kind, keepNewest }) => {
      const mine = rows.filter((r) => r.machine === machine && r.kind === kind && r.settledAt === null).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || (a.id < b.id ? 1 : -1));
      return mine.slice(keepNewest ? 1 : 0).flatMap((r) => { const { holdId } = r; r.holdId = null; return holdId === null ? [] : [holdId]; });
    },
  };

  const settle: ActivitySettleDeps = {
    billingEnabled: () => true,
    listUnsettled: async ({ startedBefore, limit }) => rows.filter((r) => r.settledAt === null && r.startedAt <= startedBefore).sort((a, b) => waitingSince(a) - waitingSince(b)).slice(0, limit).map((r) => ({ ...r })),
    findPaidSpans: async () => log.map((c) => c.span),
    charge: async (row, span, ms) => { log.push({ kind: row.kind, span, ms }); return 'charged'; },
    advance: async ({ row, to, finishedAt }) => {
      const mine = rows.find((r) => r.id === row.id)!;
      mine.settledThrough = to;
      if (finishedAt !== null && mine.lastSeenAt <= to) mine.settledAt = finishedAt;
    },
    postpone: async ({ id, at }) => { rows.find((r) => r.id === id)!.triedAt = at; },
    now: () => new Date(Date.now()),
    log: { warn: () => undefined },
  };

  const meter: ActivityMeterDeps = {
    billingEnabled: () => true,
    store,
    resolveCharge: async () => ({ kind: 'user', userId: 'payer' }),
    gate: async () => { const holdId = `h${(ids += 1)}`; holds.add(holdId); return { allowed: true, holdId }; },
    releaseHold: async (id) => { holds.delete(id); },
    fundingRefusal: async () => null,
    now: Date.now,
    log: { warn: () => undefined },
  };
  return { rows, log, holds, store, settle, meter };
}
