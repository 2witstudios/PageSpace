/**
 * compute-usage-reconcile — sets the compute usage the provider recorded for a day beside the usage
 * we recorded for the same day, per machine and in total.
 *
 * REPORT-ONLY. It reads two records and returns the comparison: it writes nothing, charges nobody
 * and touches no machine.
 *
 * WHAT IS COMPARED. The provider reports CPU-seconds and memory byte-seconds. We record active
 * seconds and their cost before markup (`ai_usage_logs.duration` and `.cost`), priced at
 * `MACHINE_RATES` for an assumed machine shape. The provider's quantities are priced here at those
 * same rates, so a difference is never one of rate card; the dollar figures are for comparison and
 * are not the provider's invoice.
 *
 * WHAT A SMALL DIFFERENCE MEANS. Nothing: an interval is recorded when it settles, so one that
 * spans midnight lands whole on the day it ended. Read the totals and the largest differences.
 *
 * NO PERSONAL DATA. Machines are named by their `sandboxId`; no user, drive or email is read.
 */

import { db } from '@pagespace/db/db';
import { and, eq, gte, inArray, lt, sql } from '@pagespace/db/operators';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { driveEnvs } from '@pagespace/db/schema/drive-envs';
import { aiUsageLogs } from '@pagespace/db/schema/monitoring';
import { MACHINE_RATES } from '../../billing/credit-pricing';
import { MACHINE_ACTIVITY_MODELS, TERMINAL_MACHINE_MODEL } from '../../monitoring/usage-source';
import { idleTerminalSeconds } from './activity/idle-terminal';
import {
  fetchProviderUsage,
  resolveProviderUsageConfig,
  type MachineUsage,
  type ProviderUsageConfig,
  type ProviderUsageResult,
  type UsageWindow,
} from './provider-usage';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SECONDS_PER_HOUR = 3600;
const BYTES_PER_GB = 1024 ** 3;

/** How many machines a run names. The counts are exact; only the list is capped. */
export const MAX_USAGE_REPORTS = 25;

/** Differences below this are not counted or listed. */
export const MIN_REPORTED_DIFFERENCE_DOLLARS = 0.01;

/** Browser machines have no row of ours; they are known by name (`packages/browser-worker/src/browser-sprite-name.ts`). */
const BROWSER_MACHINE_NAME = /^bw[ms]-/;

/** `unknown`: no row of ours names this machine, e.g. it was deleted since or belongs to another deployment. What we recorded for it may then be in `recordedWithoutMachineDollars`. */
export type MachineKind = 'session' | 'env' | 'browser' | 'unknown';

export interface RecordedUsage {
  /** Null when the row names no machine: browser usage, or a session deleted since. */
  machine: string | null;
  activeSeconds: number;
  /** The parts of `activeSeconds` charged for previews and for reaching files. The rest is terminals, commands and browsers. */
  previewSeconds: number;
  filesSeconds: number;
  /** Before markup. */
  costDollars: number;
}

export interface ComputeUsageReconcileDeps {
  resolveConfig: () => ProviderUsageConfig | null;
  fetchUsage: (config: ProviderUsageConfig, window: UsageWindow) => Promise<ProviderUsageResult>;
  listRecordedUsage: (window: UsageWindow) => Promise<RecordedUsage[]>;
  /** Which of these machines our rows name, and as what. */
  findMachineKinds: (machines: string[]) => Promise<Map<string, MachineKind>>;
  /** Per machine, the seconds a terminal was open with its clock stopped. Never charged. */
  listIdleTerminalSeconds: (window: UsageWindow) => Promise<Map<string, number>>;
  now: () => Date;
}

const secondsOf = (model: string) =>
  sql<number>`(coalesce(sum(${aiUsageLogs.duration}) filter (where ${aiUsageLogs.model} = ${model}), 0) / 1000.0)::float8`;

export const defaultComputeUsageReconcileDeps: ComputeUsageReconcileDeps = {
  resolveConfig: resolveProviderUsageConfig,
  fetchUsage: fetchProviderUsage,

  async listRecordedUsage({ start, end }) {
    // A session bound to an env runs on the env's machine and holds no pointer of its own.
    // A machine-activity charge names its machine itself.
    const machine = sql<string | null>`coalesce(${aiUsageLogs.metadata}->>'machine', ${driveEnvs.sandboxId}, ${agentWorkspaces.sandboxId})`;
    return db
      .select({
        machine,
        activeSeconds: sql<number>`(coalesce(sum(${aiUsageLogs.duration}), 0) / 1000.0)::float8`,
        previewSeconds: secondsOf(MACHINE_ACTIVITY_MODELS.preview),
        filesSeconds: secondsOf(MACHINE_ACTIVITY_MODELS.files),
        costDollars: sql<number>`coalesce(sum(${aiUsageLogs.cost}::float8), 0)`,
      })
      .from(aiUsageLogs)
      .leftJoin(agentWorkspaces, eq(agentWorkspaces.id, aiUsageLogs.sessionId))
      .leftJoin(driveEnvs, eq(driveEnvs.id, agentWorkspaces.envId))
      .where(
        and(
          eq(aiUsageLogs.provider, 'sprites'),
          inArray(aiUsageLogs.model, [TERMINAL_MACHINE_MODEL, 'browser-machine', ...Object.values(MACHINE_ACTIVITY_MODELS)]),
          gte(aiUsageLogs.timestamp, start),
          lt(aiUsageLogs.timestamp, end),
        ),
      )
      .groupBy(machine);
  },

  async findMachineKinds(machines) {
    const kinds = new Map<string, MachineKind>();
    if (machines.length === 0) return kinds;
    const [sessions, envs] = await Promise.all([
      db.select({ machine: agentWorkspaces.sandboxId }).from(agentWorkspaces).where(inArray(agentWorkspaces.sandboxId, machines)),
      db.select({ machine: driveEnvs.sandboxId }).from(driveEnvs).where(inArray(driveEnvs.sandboxId, machines)),
    ]);
    for (const { machine } of sessions) if (machine !== null) kinds.set(machine, 'session');
    for (const { machine } of envs) if (machine !== null) kinds.set(machine, 'env');
    return kinds;
  },

  listIdleTerminalSeconds: idleTerminalSeconds,

  now: () => new Date(),
};

export interface ComparedUsage {
  provider: { cpuHours: number; memoryGbHours: number; costDollars: number };
  recorded: { activeHours: number; previewHours: number; filesHours: number; costDollars: number };
  /** Provider minus recorded, at the same rates. Positive: the provider recorded more than we did. */
  differenceDollars: number;
}

export interface MachineUsageReport extends ComparedUsage {
  machine: string;
  kind: MachineKind;
  /** Hours a terminal was open here with its clock stopped. A difference beside a high figure points to an idle terminal, beside none to a program in the background. */
  idleTerminalHours: number;
}

export interface ComputeUsageReport {
  window: { start: string; end: string };
  /** The provider says its record of this window has gaps, so its figures may be low. */
  partial: boolean;
  total: ComparedUsage;
  /** Provider usage by what the machine is. Recorded browser usage names no machine, so it is only in `total`. */
  providerCostByKind: Record<MachineKind, number>;
  /** Our recorded cost that names no machine. Part of `total.recorded`. */
  recordedWithoutMachineDollars: number;
  /** Machines either side recorded. */
  machines: number;
  /** Machines differing by at least {@link MIN_REPORTED_DIFFERENCE_DOLLARS}, excluding browser machines. */
  differing: number;
  /** The largest differences first, capped at {@link MAX_USAGE_REPORTS}. */
  reports: MachineUsageReport[];
}

export type ComputeUsageReconcileRun =
  | { outcome: 'unconfigured' }
  | { outcome: 'refused'; status: number }
  | { outcome: 'unavailable'; status: number | null }
  | ({ outcome: 'reconciled' } & ComputeUsageReport);

const round = (value: number): number => Number(value.toFixed(6));

function compare(usage: Omit<MachineUsage, 'machine'>, recorded: Omit<RecordedUsage, 'machine'>): ComparedUsage {
  const cpuHours = usage.cpuSeconds / SECONDS_PER_HOUR;
  const memoryGbHours = usage.memoryByteSeconds / BYTES_PER_GB / SECONDS_PER_HOUR;
  const providerCost = cpuHours * MACHINE_RATES.usdPerCpuHour + memoryGbHours * MACHINE_RATES.usdPerMemGbHour;
  return {
    provider: { cpuHours: round(cpuHours), memoryGbHours: round(memoryGbHours), costDollars: round(providerCost) },
    recorded: { activeHours: round(recorded.activeSeconds / SECONDS_PER_HOUR), previewHours: round(recorded.previewSeconds / SECONDS_PER_HOUR), filesHours: round(recorded.filesSeconds / SECONDS_PER_HOUR), costDollars: round(recorded.costDollars) },
    differenceDollars: round(providerCost - recorded.costDollars),
  };
}

/** The last whole UTC day. */
export function previousUtcDay(now: Date): UsageWindow {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { start: new Date(end.getTime() - MS_PER_DAY), end };
}

/** Compare one day. Throws only when our own database cannot be read. */
export async function reconcileComputeUsage(
  deps: ComputeUsageReconcileDeps = defaultComputeUsageReconcileDeps,
): Promise<ComputeUsageReconcileRun> {
  const config = deps.resolveConfig();
  if (!config) return { outcome: 'unconfigured' };

  const window = previousUtcDay(deps.now());
  const usage = await deps.fetchUsage(config, window);
  if (usage.outcome !== 'ok') return usage;

  // One row per machine: the query groups by it.
  const [recordedRows, idleSeconds] = await Promise.all([deps.listRecordedUsage(window), deps.listIdleTerminalSeconds(window)]);
  const recordedByMachine = new Map<string, RecordedUsage>();
  const recordedTotal = { activeSeconds: 0, previewSeconds: 0, filesSeconds: 0, costDollars: 0 };
  let recordedWithoutMachineDollars = 0;
  for (const row of recordedRows) {
    recordedTotal.activeSeconds += row.activeSeconds;
    recordedTotal.previewSeconds += row.previewSeconds;
    recordedTotal.filesSeconds += row.filesSeconds;
    recordedTotal.costDollars += row.costDollars;
    if (row.machine === null) recordedWithoutMachineDollars += row.costDollars;
    else recordedByMachine.set(row.machine, row);
  }

  const providerByMachine = new Map(usage.machines.map((entry) => [entry.machine, entry]));
  const names = [...new Set([...providerByMachine.keys(), ...recordedByMachine.keys()])];
  const kinds = await deps.findMachineKinds(names);

  const providerTotal = { cpuSeconds: 0, memoryByteSeconds: 0 };
  const providerCostByKind: Record<MachineKind, number> = { session: 0, env: 0, browser: 0, unknown: 0 };
  const differing: MachineUsageReport[] = [];
  for (const machine of names) {
    const provider = providerByMachine.get(machine) ?? { cpuSeconds: 0, memoryByteSeconds: 0 };
    const kind = kinds.get(machine) ?? (BROWSER_MACHINE_NAME.test(machine) ? 'browser' : 'unknown');
    const compared = compare(provider, recordedByMachine.get(machine) ?? { activeSeconds: 0, previewSeconds: 0, filesSeconds: 0, costDollars: 0 });
    providerTotal.cpuSeconds += provider.cpuSeconds;
    providerTotal.memoryByteSeconds += provider.memoryByteSeconds;
    providerCostByKind[kind] = round(providerCostByKind[kind] + compared.provider.costDollars);
    // Our browser rows name no machine, so a browser machine has nothing to be compared with one by one.
    if (kind !== 'browser' && Math.abs(compared.differenceDollars) >= MIN_REPORTED_DIFFERENCE_DOLLARS) {
      differing.push({ machine, kind, idleTerminalHours: round((idleSeconds.get(machine) ?? 0) / SECONDS_PER_HOUR), ...compared });
    }
  }
  differing.sort((a, b) => Math.abs(b.differenceDollars) - Math.abs(a.differenceDollars));

  return {
    outcome: 'reconciled',
    window: { start: window.start.toISOString(), end: window.end.toISOString() },
    partial: usage.partial,
    total: compare(providerTotal, recordedTotal),
    providerCostByKind,
    recordedWithoutMachineDollars: round(recordedWithoutMachineDollars),
    machines: names.length,
    differing: differing.length,
    reports: differing.slice(0, MAX_USAGE_REPORTS),
  };
}
