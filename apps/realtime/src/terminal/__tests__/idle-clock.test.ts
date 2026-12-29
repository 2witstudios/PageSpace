/**
 * The charging clock beside our own stay-awake request, with the REAL request controller over a fake client: the
 * clock runs while the request is held, stops once it is let go, and what it stood still is recorded for the report.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { createTaskHoldController } from '@pagespace/lib/services/sandbox/sandbox-client/sprite-tasks';
import type { IdleTerminalStretch } from '@pagespace/lib/services/sandbox/activity/idle-terminal';
import { buildShellHandlers, SETTLE_HEARTBEAT_MS } from '../shell-handler';
import { createTerminalSessionMap, DETACHED_IDLE_MS } from '../terminal-session-map';

const MINUTE = 60_000;
const KEY = 'shell:shl-1';
const payload = { shellId: 'shl-1', cols: 80, rows: 24 };
const charge = { kind: 'user' as const, userId: 'owner-1' };
type Deps = Parameters<typeof buildShellHandlers>[0];

function setup({ driveId = 'drive-1' }: { driveId?: string | null } = {}) {
  let quiesced = false;
  let output: ((data: string) => void) | undefined;
  let exit: ((code: number) => void) | undefined;
  const sprite = { name: 'sbx1' };
  const shell = { write: vi.fn(), resize: vi.fn(), kill: vi.fn(), setViewerAttached: vi.fn(), isQuiesced: () => quiesced };
  const client = { upsert: vi.fn(async () => ({ ok: true })), remove: vi.fn(async () => ({ ok: true })) };
  const trackUsage = vi.fn(async (_input: { activeSeconds: number; holdId?: string }) => ({ persisted: true, creditsSettled: true }));
  const billing = {
    resolveCharge: vi.fn(async () => charge),
    gate: vi.fn(async () => ({ allowed: true, holdId: 'hold' })),
    trackUsage,
    releaseHold: vi.fn(async () => {}),
  };
  const idle = new Map<string, IdleTerminalStretch>();
  const recordIdleTerminal = vi.fn(async (stretch: IdleTerminalStretch) => { idle.set(stretch.id, stretch); });
  const sessionMap = createTerminalSessionMap();
  const deps = {
    sessionMap,
    openShell: vi.fn((args: { onOutput: (data: string) => void; onExit: (code: number) => void }) => { output = args.onOutput; exit = args.onExit; return shell; }),
    checkAuth: vi.fn(async () => ({
      ok: true, sessionKey: KEY, charge, driveId, workspaceId: 'ws-1', sprite,
      resolveSandbox: async () => ({ ok: true, shellId: 'shl-1', workspaceId: 'ws-1', sandboxId: 'sbx1', cwd: '/workspace', sprite, command: 'claude', args: [], commandOverride: null, spriteExecId: null, releaseSlot: vi.fn() }),
      releaseSlot: vi.fn(),
    })),
    socket: { id: 'sock1', data: { user: { id: 'user1' }, actor: credentialActor('user1', null) }, emit: vi.fn() },
    persistSpriteExecId: vi.fn(async () => {}),
    billing,
    createTaskHold: () => createTaskHoldController({ client, taskName: 'hold' }),
    recordIdleTerminal,
  } as unknown as Deps;
  return {
    handlers: buildShellHandlers(deps), sessionMap, client, trackUsage, idle, recordIdleTerminal,
    quiet: (on: boolean) => { quiesced = on; },
    print: () => output?.('working\n'),
    exit: () => exit?.(0),
    typed: () => shell.write.mock.calls.map(([data]) => data),
    charged: () => trackUsage.mock.calls.reduce((sum, [call]) => sum + call.activeSeconds, 0),
    clockRuns: () => sessionMap.getByKey(KEY)?.connectedAt !== undefined,
  };
}

describe('the charging clock and the stay-awake request', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('stops within a minute of an idle terminal letting go, not at the next settle, and charges nothing after', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1);
    t.quiet(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(t.client.remove).toHaveBeenCalledTimes(1);
    expect(t.clockRuns()).toBe(false);
    const settled = t.charged();
    expect(settled).toBeLessThanOrEqual(3 * 60);
    expect(3 * MINUTE).toBeLessThan(SETTLE_HEARTBEAT_MS);

    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);
    expect(t.charged()).toBe(settled);
  });

  it('runs on after the window is closed while something may still be working, and ends for good after thirty minutes', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    t.print();
    t.handlers.onDisconnect();
    t.quiet(true);

    await vi.advanceTimersByTimeAsync(DETACHED_IDLE_MS - MINUTE);
    expect(t.clockRuns()).toBe(true);
    expect(t.client.remove).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(t.sessionMap.getByKey(KEY)).toBeUndefined();
    expect(t.client.remove).toHaveBeenCalledTimes(1);
    expect(t.charged()).toBeCloseTo((5 * MINUTE + DETACHED_IDLE_MS) / 1000, 0);
    const upserts = t.client.upsert.mock.calls.length;

    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(t.charged()).toBeCloseTo((5 * MINUTE + DETACHED_IDLE_MS) / 1000, 0);
    expect(t.client.upsert).toHaveBeenCalledTimes(upserts);
  });

  it('stops when the window of an idle terminal is closed', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    t.handlers.onDisconnect();
    t.quiet(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(t.clockRuns()).toBe(false);
    expect(t.charged()).toBeLessThanOrEqual(6 * 60);
  });

  it('keeps running when a keystroke brings the terminal back while its last time is being charged', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1);
    t.quiet(true);
    let finish = () => {};
    t.trackUsage.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ persisted: true, creditsSettled: true }); }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    t.quiet(false);
    t.handlers.onInput({ data: 'ls\n' });
    // Who types is checked first: only now does the keystroke reach the terminal, with the charge still open.
    await vi.advanceTimersByTimeAsync(0);
    expect(t.typed()).toEqual(['ls\n']);
    expect(t.sessionMap.getByKey(KEY)?.settling).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.clockRuns()).toBe(true);
    expect(t.sessionMap.getByKey(KEY)?.holdId).toBe('hold');
  });

  it('records the time it stood still as one stretch that ends when it runs again', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1);
    t.quiet(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    const lasted = () => [...t.idle.values()].map(({ from, to }) => Math.round((to.getTime() - from.getTime()) / (MINUTE / 10)) / 10);
    expect(lasted()).toEqual([20]);
    expect([...t.idle.values()][0]).toMatchObject({ machine: 'sbx1', workspaceId: 'ws-1', charge });

    await vi.advanceTimersByTimeAsync(30_000);
    t.quiet(false);
    t.handlers.onInput({ data: 'ls\n' });
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(lasted()).toEqual([20.5]);
  });

  it('records nothing for a terminal whose clock never stood still', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(t.idle.size).toBe(0);
  });

  it('ends the stretch when the idle terminal itself ends, also in a session without a drive', async () => {
    const t = setup({ driveId: null });
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1);
    t.quiet(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const [charged, stoodStillFrom] = [t.charged(), Date.now()];
    await vi.advanceTimersByTimeAsync(10 * MINUTE + 30_000);
    t.exit();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(t.sessionMap.getByKey(KEY)).toBeUndefined();
    const [stretch, ...more] = t.idle.values();
    expect(more).toEqual([]);
    expect(stretch.driveId).toBeNull();
    expect((stretch.to.getTime() - stoodStillFrom) / MINUTE).toBeCloseTo(10.5, 1);
    expect(t.charged()).toBe(charged);
  });

  it('records nothing when the terminal ends while its last time is being charged', async () => {
    const t = setup();
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1);
    t.quiet(true);
    let finish = () => {};
    t.trackUsage.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ persisted: true, creditsSettled: true }); }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    t.exit();
    finish();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(t.sessionMap.getByKey(KEY)).toBeUndefined();
    expect(t.idle.size).toBe(0);
  });

  it('a report that cannot be written disturbs neither the terminal nor what is charged, and is tried again', async () => {
    const t = setup();
    t.recordIdleTerminal.mockRejectedValueOnce(new Error('database away'));
    await t.handlers.onConnect(payload);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 1);
    t.quiet(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const [charged, stoodStillFrom] = [t.charged(), Date.now()];
    expect(t.recordIdleTerminal).toHaveBeenCalledTimes(1);
    expect(t.idle.size).toBe(0);

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const [stretch] = t.idle.values();
    expect((stretch.to.getTime() - stoodStillFrom) / MINUTE).toBeCloseTo(10, 1);
    expect(t.charged()).toBe(charged);

    t.quiet(false);
    t.handlers.onInput({ data: 'ls\n' });
    await vi.advanceTimersByTimeAsync(0);
    expect(t.clockRuns()).toBe(true);
  });
});
