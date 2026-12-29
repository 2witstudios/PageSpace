import { describe, it, expect, vi } from 'vitest';
import { MACHINE_RATES } from '../../../billing/credit-pricing';
import {
  MAX_USAGE_REPORTS,
  previousUtcDay,
  reconcileComputeUsage,
  type ComputeUsageReconcileDeps,
  type MachineKind,
} from '../compute-usage-reconcile';

const GB_HOUR = 1024 ** 3 * 3600;
const hourOf = (machine: string, hours = 1) => ({
  machine,
  cpuSeconds: 3600 * hours,
  memoryByteSeconds: GB_HOUR * hours,
});
const HOUR_COST = MACHINE_RATES.usdPerCpuHour + MACHINE_RATES.usdPerMemGbHour;

const makeDeps = (over: Partial<ComputeUsageReconcileDeps> = {}): ComputeUsageReconcileDeps => ({
  resolveConfig: () => ({ token: 'tok', baseUrl: 'https://api.sprites.dev' }),
  fetchUsage: async () => ({ outcome: 'ok', partial: false, machines: [] }),
  listRecordedUsage: async () => [],
  listIdleTerminalSeconds: async () => new Map(),
  findMachineKinds: async () => new Map(),
  now: () => new Date('2026-12-23T00:40:00.000Z'),
  ...over,
});

const reconciled = async (over: Partial<ComputeUsageReconcileDeps>) => {
  const run = await reconcileComputeUsage(makeDeps(over));
  if (run.outcome !== 'reconciled') throw new Error(`expected a reconciled run, got ${run.outcome}`);
  return run;
};

describe('previousUtcDay', () => {
  it('is the last whole UTC day, across a month boundary', () => {
    expect(previousUtcDay(new Date('2026-12-01T00:00:00.000Z'))).toEqual({
      start: new Date('2026-11-30T00:00:00.000Z'),
      end: new Date('2026-12-01T00:00:00.000Z'),
    });
  });
});

describe('reconcileComputeUsage', () => {
  it('given no token, asks nobody', async () => {
    const fetchUsage = vi.fn();
    expect(await reconcileComputeUsage(makeDeps({ resolveConfig: () => null, fetchUsage }))).toEqual({
      outcome: 'unconfigured',
    });
    expect(fetchUsage).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'refused', status: 403 } as const,
    { outcome: 'unavailable', status: null } as const,
  ])('given the provider is $outcome, passes that on and reads no records', async (answer) => {
    const listRecordedUsage = vi.fn();
    expect(await reconcileComputeUsage(makeDeps({ fetchUsage: async () => answer, listRecordedUsage }))).toEqual(answer);
    expect(listRecordedUsage).not.toHaveBeenCalled();
  });

  it('asks both sides about the same day', async () => {
    const fetchUsage = vi.fn(makeDeps().fetchUsage);
    const listRecordedUsage = vi.fn(makeDeps().listRecordedUsage);

    const run = await reconciled({ fetchUsage, listRecordedUsage });

    const day = { start: new Date('2026-12-22T00:00:00.000Z'), end: new Date('2026-12-23T00:00:00.000Z') };
    expect(fetchUsage).toHaveBeenCalledWith(expect.anything(), day);
    expect(listRecordedUsage).toHaveBeenCalledWith(day);
    expect(run.window).toEqual({ start: '2026-12-22T00:00:00.000Z', end: '2026-12-23T00:00:00.000Z' });
  });

  it('prices both sides at the same rates, per machine and in total', async () => {
    const run = await reconciled({
      fetchUsage: async () => ({ outcome: 'ok', partial: true, machines: [hourOf('env-1', 2)] }),
      listRecordedUsage: async () => [{ machine: 'env-1', activeSeconds: 1800, previewSeconds: 360, filesSeconds: 720, costDollars: 0.04 }],
      findMachineKinds: async () => new Map<string, MachineKind>([['env-1', 'env']]),
    });

    expect(run).toMatchObject({ partial: true, machines: 1, differing: 1 });
    expect(run.reports).toHaveLength(1);
    expect(run.reports[0]!.recorded).toMatchObject({ activeHours: 0.5, previewHours: 0.1, filesHours: 0.2 });
    expect(run.total.recorded).toMatchObject({ previewHours: 0.1, filesHours: 0.2 });
    expect(run.reports[0]).toMatchObject({
      machine: 'env-1',
      kind: 'env',
      provider: { cpuHours: 2, memoryGbHours: 2 },
      recorded: { activeHours: 0.5, costDollars: 0.04 },
    });
    expect(run.reports[0]!.differenceDollars).toBeCloseTo(2 * HOUR_COST - 0.04, 5);
    expect(run.total.differenceDollars).toBeCloseTo(2 * HOUR_COST - 0.04, 5);
  });

  it('reports usage only we recorded as a negative difference', async () => {
    const run = await reconciled({ listRecordedUsage: async () => [{ machine: 'ses-1', activeSeconds: 36_000, previewSeconds: 0, filesSeconds: 0, costDollars: 0.8 }] });

    expect(run.reports[0]).toMatchObject({ machine: 'ses-1', kind: 'unknown', provider: { costDollars: 0 } });
    expect(run.reports[0]!.differenceDollars).toBeLessThan(0);
  });

  it('counts browser usage in the totals only, since our rows name no browser machine', async () => {
    const run = await reconciled({
      fetchUsage: async () => ({ outcome: 'ok', partial: false, machines: [hourOf('bwm-agent-0')] }),
      listRecordedUsage: async () => [{ machine: null, activeSeconds: 3600, previewSeconds: 0, filesSeconds: 0, costDollars: 0.2 }],
    });

    expect(run).toMatchObject({ differing: 0, reports: [], recordedWithoutMachineDollars: 0.2 });
    expect(run.providerCostByKind.browser).toBeCloseTo(HOUR_COST, 5);
    expect(run.total.recorded.costDollars).toBe(0.2);
  });

  it('leaves out differences too small to matter', async () => {
    const run = await reconciled({
      fetchUsage: async () => ({ outcome: 'ok', partial: false, machines: [hourOf('env-1', 0.01)] }),
    });
    expect(run).toMatchObject({ machines: 1, differing: 0, reports: [] });
  });

  it('lists the largest differences first and caps the list, not the count', async () => {
    const machines = Array.from({ length: MAX_USAGE_REPORTS + 5 }, (_, i) => hourOf(`m-${i}`, i + 1));
    const run = await reconciled({ fetchUsage: async () => ({ outcome: 'ok', partial: false, machines }) });

    expect(run.differing).toBe(MAX_USAGE_REPORTS + 5);
    expect(run.reports).toHaveLength(MAX_USAGE_REPORTS);
    expect(run.reports[0]!.machine).toBe(`m-${MAX_USAGE_REPORTS + 4}`);
  });
});

describe('hours a terminal was open with its clock stopped', () => {
  it('stand beside the machine they belong to, and never count as recorded time', async () => {
    const run = await reconcileComputeUsage(makeDeps({
      listRecordedUsage: async () => ['idle', 'background'].map((machine) => ({ machine, activeSeconds: 3600, previewSeconds: 0, filesSeconds: 0, costDollars: 5 })),
      listIdleTerminalSeconds: async () => new Map([['idle', 7200]]),
    }));
    if (run.outcome !== 'reconciled') throw new Error(run.outcome);
    const named = (machine: string) => run.reports.find((report) => report.machine === machine);
    expect(named('idle')).toMatchObject({ idleTerminalHours: 2, recorded: { activeHours: 1 } });
    expect(named('background')).toMatchObject({ idleTerminalHours: 0, recorded: { activeHours: 1 } });
  });
});
