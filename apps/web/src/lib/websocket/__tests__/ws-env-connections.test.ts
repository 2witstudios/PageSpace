/**
 * The per-ENV bridge socket registry. Keyed by envId, not userId: one user's
 * two machines hold two live sockets. Copied from `ws-connections.ts` and
 * pinned here: the stale-cleanup sweep, the 5-minute session revalidation and
 * the CAS-on-socket-identity guard in unregister (a dead socket must never
 * cancel a live env's in-flight requests).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { WebSocket } from 'ws';

vi.mock('@pagespace/lib/auth/session-service', () => ({ sessionService: { validateSession: vi.fn() } }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));

import { sessionService } from '@pagespace/lib/auth/session-service';
import {
  nextEnvConnectionSequence,
  registerEnvConnection,
  unregisterEnvConnection,
  getEnvConnection,
  getAuthorizedEnvConnection,
  getEnvConnectionMetadata,
  markEnvAuthorized,
  updateEnvLastPing,
  readEnvLiveConnection,
  onEnvConnectionLost,
  checkEnvConnectionHealth,
  verifyEnvConnectionFingerprint,
  triggerEnvCleanup,
  renewEnvConnectionSession,
  clearAllEnvConnectionsForTesting,
  ENV_SUPERSEDED_CLOSE_CODE,
  ENV_SUPERSEDED_CLOSE_REASON,
  ENV_SESSION_REVALIDATION_INTERVAL_MS,
  MAX_PENDING_ENV_CONNECTIONS,
  ENV_STALE_CONNECTION_TIMEOUT_MS,
} from '../ws-env-connections';
import { RequestCorrelator, CorrelationError } from '@/lib/env-bridge/correlator';

type FakeSocket = WebSocket & { readyState: number };
function socket(readyState = 1): FakeSocket {
  return { readyState, send: vi.fn(), close: vi.fn(), on: vi.fn() } as unknown as FakeSocket;
}

const NOW = new Date('2026-09-06T10:00:00.000Z');
const meta = (envId: string, over: Partial<Parameters<typeof registerEnvConnection>[2]> = {}) => ({
  userId: 'user-1',
  sessionId: `sess-${envId}`,
  enrollmentId: `enr-${envId}`,
  machinePublicKey: 'MCowBQYDK2VwAyEA',
  serverKeyId: 'k1',
  fingerprint: 'fp-1',
  sessionExpiresAt: new Date(NOW.getTime() + 60 * 60 * 1000),
  wsToken: `tok-${envId}`,
  ...over,
});

describe('ws-env-connections — the per-env registry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    clearAllEnvConnectionsForTesting();
    vi.mocked(sessionService.validateSession).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('given two envs for one user, should hold two live sockets at once (regression vs the per-user map)', () => {
    const a = socket();
    const b = socket();
    registerEnvConnection('env-a', a, meta('env-a'));
    registerEnvConnection('env-b', b, meta('env-b'));
    expect(getEnvConnection('env-a')).toBe(a);
    expect(getEnvConnection('env-b')).toBe(b);
    expect(a.close).not.toHaveBeenCalled();
    expect(b.close).not.toHaveBeenCalled();
  });

  it('given a second socket for the SAME env, the newer should win and the older close with the documented code + reason', () => {
    const older = socket();
    const newer = socket();
    registerEnvConnection('env-a', older, meta('env-a'));
    markEnvAuthorized(older);
    registerEnvConnection('env-a', newer, meta('env-a'));
    markEnvAuthorized(newer);
    expect(getEnvConnection('env-a')).toBe(newer);
    expect(older.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
    expect(getEnvConnectionMetadata(older)).toBeUndefined();
    expect(getEnvConnectionMetadata(newer)?.envId).toBe('env-a');
  });

  it('given two upgrades of one env that finish out of order, the one that ARRIVED last should stay and the late one close as superseded', () => {
    const firstArrived = nextEnvConnectionSequence();
    const lastArrived = nextEnvConnectionSequence();
    const slow = socket();
    const live = socket();
    expect(registerEnvConnection('env-a', live, { ...meta('env-a'), sequence: lastArrived })).toBe(true);
    markEnvAuthorized(live);
    expect(registerEnvConnection('env-a', slow, { ...meta('env-a'), sequence: firstArrived })).toBe(false);
    expect(getEnvConnection('env-a')).toBe(live);
    expect(live.close).not.toHaveBeenCalled();
    expect(slow.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
    expect(getEnvConnectionMetadata(slow)).toBeUndefined();
  });

  it('given the later socket is already closed, an earlier one that finishes after it should be registered', () => {
    const firstArrived = nextEnvConnectionSequence();
    const lastArrived = nextEnvConnectionSequence();
    const slow = socket();
    const dead = socket();
    registerEnvConnection('env-a', dead, { ...meta('env-a'), sequence: lastArrived });
    markEnvAuthorized(dead);
    dead.readyState = 3;
    expect(registerEnvConnection('env-a', slow, { ...meta('env-a'), sequence: firstArrived })).toBe(true);
    expect(markEnvAuthorized(slow)).toBe(true);
    expect(getEnvConnection('env-a')).toBe(slow);
  });

  it('given the superseded socket then closes, its unregister should be a no-op (CAS on identity): no lost event, no cancellation of answered OR in-flight requests', async () => {
    const correlator = new RequestCorrelator<string>();
    const lost: string[] = [];
    const off = onEnvConnectionLost((envId) => {
      lost.push(envId);
      correlator.cancelGroup(envId, new CorrelationError('disconnected', 'gone'));
    });
    const older = socket();
    registerEnvConnection('env-a', older, meta('env-a'));
    markEnvAuthorized(older);
    const answered = correlator.open({ id: 'r1', group: 'env-a', timeoutMs: 10_000, send: () => {} });
    correlator.resolve('r1', 'done');
    const inFlight = correlator.open({ id: 'r2', group: 'env-a', timeoutMs: 10_000, send: () => {} });
    let inFlightState = 'pending';
    inFlight.then(() => (inFlightState = 'resolved'), () => (inFlightState = 'rejected'));

    const newer = socket();
    registerEnvConnection('env-a', newer, meta('env-a'));
    markEnvAuthorized(newer);
    // The old socket's close handler runs AFTER the new one registered — the historical race.
    expect(unregisterEnvConnection('env-a', older)).toBe(false);
    await Promise.resolve();
    expect(lost).toEqual([]);
    expect(await answered).toBe('done');
    expect(inFlightState).toBe('pending');
    expect(getEnvConnection('env-a')).toBe(newer);
    off();
  });

  describe('a new socket takes over only once its hello is verified', () => {
    function live() {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a'));
      markEnvAuthorized(ws);
      return ws;
    }

    it('given a new socket still waiting for its hello, the live one should keep serving; verified, it takes over', () => {
      const old = live();
      const fresh = socket();
      expect(registerEnvConnection('env-a', fresh, meta('env-a'))).toBe(true);
      expect(getAuthorizedEnvConnection('env-a')).toBe(old);
      expect(readEnvLiveConnection('env-a')).toBe('connected');
      expect(old.close).not.toHaveBeenCalled();

      expect(markEnvAuthorized(fresh)).toBe(true);
      expect(getAuthorizedEnvConnection('env-a')).toBe(fresh);
      expect(old.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
    });

    it('given a waiting socket ends without a hello, the live one and its requests should not notice', () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const old = live();
      const fresh = socket();
      registerEnvConnection('env-a', fresh, meta('env-a'));
      expect(unregisterEnvConnection('env-a', fresh)).toBe(false);
      expect(getEnvConnectionMetadata(fresh)).toBeUndefined();
      expect(markEnvAuthorized(fresh)).toBe(false);
      expect(getAuthorizedEnvConnection('env-a')).toBe(old);
      expect(lost).toEqual([]);
      off();
    });

    it('given the live socket ends while a new one waits, should fail its requests at once, read connecting, and connect the new one', () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const old = live();
      const fresh = socket();
      registerEnvConnection('env-a', fresh, meta('env-a'));
      old.readyState = 3;
      expect(readEnvLiveConnection('env-a')).toBe('connecting');
      expect(unregisterEnvConnection('env-a', old)).toBe(true);
      expect(lost).toEqual(['env-a']);
      expect(getEnvConnection('env-a')).toBe(fresh);
      markEnvAuthorized(fresh);
      expect(readEnvLiveConnection('env-a')).toBe('connected');
      off();
    });

    it('given an abandoned earlier dial is still waiting when the later one verifies, should end it: its own late hello changes nothing', () => {
      const abandoned = socket();
      const fresh = socket();
      registerEnvConnection('env-a', abandoned, meta('env-a'));
      registerEnvConnection('env-a', fresh, meta('env-a'));
      markEnvAuthorized(fresh);
      expect(abandoned.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
      expect(markEnvAuthorized(abandoned)).toBe(false);
      expect(getAuthorizedEnvConnection('env-a')).toBe(fresh);
      expect(fresh.close).not.toHaveBeenCalled();
    });

    it('given the earlier of two waiting sockets verifies first, the later one should stay and take over when it verifies', () => {
      const first = socket();
      const second = socket();
      registerEnvConnection('env-a', first, meta('env-a'));
      registerEnvConnection('env-a', second, meta('env-a'));
      markEnvAuthorized(first);
      expect(getAuthorizedEnvConnection('env-a')).toBe(first);
      expect(second.close).not.toHaveBeenCalled();
      expect(markEnvAuthorized(second)).toBe(true);
      expect(getAuthorizedEnvConnection('env-a')).toBe(second);
      expect(first.close).toHaveBeenCalledWith(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
    });

    it('given more waiting sockets than the limit, should end the oldest, in a way that never tells a machine another one took over', () => {
      const old = live();
      const waiting = Array.from({ length: MAX_PENDING_ENV_CONNECTIONS + 1 }, () => socket());
      for (const ws of waiting) registerEnvConnection('env-a', ws, meta('env-a'));
      expect(waiting[0]!.close).toHaveBeenCalledWith(1013, expect.any(String));
      expect(getEnvConnectionMetadata(waiting[0]!)).toBeUndefined();
      for (const ws of waiting.slice(1)) expect(ws.close).not.toHaveBeenCalled();
      expect(getAuthorizedEnvConnection('env-a')).toBe(old);
    });

    it('given waiting sockets whose session expired or was revoked, the sweep should end them too, and leave the live one', async () => {
      const old = live();
      const expired = socket();
      const revoked = socket();
      registerEnvConnection('env-a', expired, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 1000), wsToken: undefined }));
      registerEnvConnection('env-a', revoked, meta('env-a', { wsToken: 'tok-revoked' }));
      vi.mocked(sessionService.validateSession).mockImplementation(async (token) => (token === 'tok-revoked' ? null : { userId: 'user-1' }) as never);
      vi.setSystemTime(new Date(NOW.getTime() + 2000));
      await triggerEnvCleanup();
      expect(expired.close).toHaveBeenCalledWith(1000, 'Session expired');
      expect(revoked.close).toHaveBeenCalledWith(1008, 'Session revoked');
      expect(getAuthorizedEnvConnection('env-a')).toBe(old);
      expect(old.close).not.toHaveBeenCalled();
    });
  });

  it('given the LIVE socket unregisters, should fire the lost listener exactly once so its pending requests cancel with a typed disconnected error', async () => {
    const correlator = new RequestCorrelator<string>();
    const lost: string[] = [];
    const off = onEnvConnectionLost((envId) => {
      lost.push(envId);
      correlator.cancelGroup(envId, new CorrelationError('disconnected', 'gone'));
    });
    const ws = socket();
    registerEnvConnection('env-a', ws, meta('env-a'));
    markEnvAuthorized(ws);
    const pending = correlator.open({ id: 'r1', group: 'env-a', timeoutMs: 10_000, send: () => {} });
    expect(unregisterEnvConnection('env-a', ws)).toBe(true);
    expect(lost).toEqual(['env-a']);
    await expect(pending).rejects.toMatchObject({ kind: 'disconnected' });
    expect(getEnvConnection('env-a')).toBeUndefined();
    expect(getEnvConnectionMetadata(ws)).toBeUndefined();
    // A second unregister of the same dead socket is a no-op.
    expect(unregisterEnvConnection('env-a', ws)).toBe(false);
    expect(lost).toEqual(['env-a']);
    off();
  });

  it('should read the live-connection status the way the DTO expects: connecting while hello is pending, connected once authorized, null otherwise', () => {
    expect(readEnvLiveConnection('env-a')).toBeNull();
    const ws = socket();
    registerEnvConnection('env-a', ws, meta('env-a'));
    expect(readEnvLiveConnection('env-a')).toBe('connecting');
    markEnvAuthorized(ws);
    expect(readEnvLiveConnection('env-a')).toBe('connected');
    ws.readyState = 3;
    expect(readEnvLiveConnection('env-a')).toBeNull();
  });

  it('should hand out a socket for server→daemon frames ONLY when authorized and open (invariant 6 — nothing is sent to a socket that has not proven itself)', () => {
    const ws = socket();
    registerEnvConnection('env-a', ws, meta('env-a'));
    expect(getAuthorizedEnvConnection('env-a')).toBeUndefined();
    markEnvAuthorized(ws);
    expect(getAuthorizedEnvConnection('env-a')).toBe(ws);
    ws.readyState = 2;
    expect(getAuthorizedEnvConnection('env-a')).toBeUndefined();
  });

  /*
   * Found by the 2026-11-29 gate re-run on the merged tree. The daemon's socket
   * token lives 10 minutes; the sweep that closed an expired socket ran every
   * 5. In between, the server still SENT grants to the expired socket (this
   * accessor did not look at expiry) and then DROPPED the machine's reply
   * (`checkEnvConnectionHealth` on the result path does) — so the request ran
   * or froze on the machine while the agent got a 125 s timeout. The daemon
   * reconnects 500 ms after a close whose reason says "expired", so closing at
   * expiry is what makes the token roll over before any request meets it.
   */
  describe('session expiry is enforced at the instant it passes, not at the next sweep', () => {
    it('given an authorized socket whose session has expired, should NOT hand it out for server→daemon frames, and should close it 1000 "Session expired" so the daemon re-mints its token', () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 1000) }));
      markEnvAuthorized(ws);
      expect(getAuthorizedEnvConnection('env-a')).toBe(ws);

      vi.setSystemTime(new Date(NOW.getTime() + 2000)); // the clock passes expiry; no timer has run

      expect(getAuthorizedEnvConnection('env-a')).toBeUndefined();
      expect(ws.close).toHaveBeenCalledWith(1000, 'Session expired');
      expect(getEnvConnection('env-a')).toBeUndefined();
      expect(lost).toEqual(['env-a']);
      off();
    });

    it('given an authorized socket left idle, should close it 1000 "Session expired" AT its expiry and fire the lost listener once', () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 10 * 60 * 1000) }));
      markEnvAuthorized(ws);

      vi.advanceTimersByTime(10 * 60 * 1000 - 1);
      expect(ws.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2);

      expect(ws.close).toHaveBeenCalledTimes(1);
      expect(ws.close).toHaveBeenCalledWith(1000, 'Session expired');
      expect(getEnvConnection('env-a')).toBeUndefined();
      expect(lost).toEqual(['env-a']);
      off();
    });

    it('given the socket was superseded before its expiry, should close nothing when the expiry passes (the timer dies with the socket)', () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const old = socket();
      registerEnvConnection('env-a', old, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 1000) }));
      const fresh = socket();
      registerEnvConnection('env-a', fresh, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 60 * 60 * 1000) }));
      markEnvAuthorized(fresh);
      vi.mocked(old.close).mockClear();

      vi.advanceTimersByTime(5000);

      expect(old.close).not.toHaveBeenCalled();
      expect(fresh.close).not.toHaveBeenCalled();
      expect(getAuthorizedEnvConnection('env-a')).toBe(fresh);
      expect(lost).toEqual([]);
      off();
    });
  });

  it('should verify the fingerprint against what was registered', () => {
    const ws = socket();
    registerEnvConnection('env-a', ws, meta('env-a', { fingerprint: 'fp-1' }));
    expect(verifyEnvConnectionFingerprint(ws, 'fp-1')).toBe(true);
    expect(verifyEnvConnectionFingerprint(ws, 'fp-2')).toBe(false);
    expect(verifyEnvConnectionFingerprint(socket(), 'fp-1')).toBe(false);
  });

  describe('health check (mirrors checkConnectionHealth)', () => {
    it('given an unregistered socket, should be unhealthy: not registered', () => {
      expect(checkEnvConnectionHealth(socket())).toMatchObject({ isHealthy: false, reason: 'Connection not registered' });
    });
    it('given a registered but not-yet-authorized socket, should be unhealthy: authentication not completed', () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a'));
      expect(checkEnvConnectionHealth(ws)).toMatchObject({ isHealthy: false, reason: 'Authentication not completed' });
    });
    it('given a closed socket, should be unhealthy: not open', () => {
      const ws = socket(3);
      registerEnvConnection('env-a', ws, meta('env-a'));
      markEnvAuthorized(ws);
      expect(checkEnvConnectionHealth(ws).reason).toMatch(/not open/);
    });
    it('given an expired session, should be unhealthy: session expired', () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() - 1) }));
      markEnvAuthorized(ws);
      expect(checkEnvConnectionHealth(ws)).toMatchObject({ isHealthy: false, reason: 'Session expired', sessionExpired: true });
    });
    it('given an authorized, open, unexpired socket, should be healthy', () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a'));
      markEnvAuthorized(ws);
      updateEnvLastPing(ws);
      expect(checkEnvConnectionHealth(ws)).toMatchObject({ isHealthy: true, readyState: 1 });
    });
  });

  describe('stale-connection sweep (copied from ws-connections)', () => {
    it('given a socket that is already closed, should drop it from the map and fire the lost listener', async () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a'));
      markEnvAuthorized(ws);
      ws.readyState = 3;
      // The session is still valid: only the closed-socket check may remove it.
      vi.mocked(sessionService.validateSession).mockResolvedValue({ userId: 'user-1' } as never);
      await triggerEnvCleanup();
      expect(getEnvConnection('env-a')).toBeUndefined();
      expect(ws.close).not.toHaveBeenCalled();
      expect(lost).toEqual(['env-a']);
      off();
    });

    it('given an expired session, should close 1000 "Session expired" and drop it', async () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 1000) }));
      vi.setSystemTime(new Date(NOW.getTime() + 2000));
      await triggerEnvCleanup();
      expect(ws.close).toHaveBeenCalledWith(1000, 'Session expired');
      expect(getEnvConnection('env-a')).toBeUndefined();
    });

    it('given no ping for longer than the stale timeout, should close as inactive', async () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 3 * 60 * 60 * 1000) }));
      vi.setSystemTime(new Date(NOW.getTime() + ENV_STALE_CONNECTION_TIMEOUT_MS + 1));
      vi.mocked(sessionService.validateSession).mockResolvedValue({ userId: 'user-1' } as never);
      await triggerEnvCleanup();
      expect(ws.close).toHaveBeenCalledWith(1000, 'Connection cleanup - inactive');
      expect(getEnvConnection('env-a')).toBeUndefined();
    });

    it('given a recent ping, should keep the socket', async () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { sessionExpiresAt: new Date(NOW.getTime() + 3 * 60 * 60 * 1000) }));
      vi.setSystemTime(new Date(NOW.getTime() + ENV_STALE_CONNECTION_TIMEOUT_MS - 1000));
      updateEnvLastPing(ws);
      vi.setSystemTime(new Date(NOW.getTime() + ENV_STALE_CONNECTION_TIMEOUT_MS + 1000));
      vi.mocked(sessionService.validateSession).mockResolvedValue({ userId: 'user-1' } as never);
      await triggerEnvCleanup();
      expect(ws.close).not.toHaveBeenCalled();
      expect(getEnvConnection('env-a')).toBe(ws);
    });
  });

  describe('5-minute session revalidation (copied from ws-connections)', () => {
    it('given a token the session service no longer honours, should close 1008 "Session revoked", drop it and fire the lost listener', async () => {
      const lost: string[] = [];
      const off = onEnvConnectionLost((envId) => lost.push(envId));
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { wsToken: 'tok-a' }));
      markEnvAuthorized(ws);
      vi.mocked(sessionService.validateSession).mockResolvedValue(null);
      await triggerEnvCleanup();
      expect(sessionService.validateSession).toHaveBeenCalledWith('tok-a', { expectedType: 'mcp' });
      expect(ws.close).toHaveBeenCalledWith(1008, 'Session revoked');
      expect(getEnvConnection('env-a')).toBeUndefined();
      expect(lost).toEqual(['env-a']);
      off();
    });

    it('given a still-valid token, should keep the socket and not ask again within the interval', async () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { wsToken: 'tok-a' }));
      vi.mocked(sessionService.validateSession).mockResolvedValue({ userId: 'user-1' } as never);
      await triggerEnvCleanup();
      expect(sessionService.validateSession).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(NOW.getTime() + ENV_SESSION_REVALIDATION_INTERVAL_MS - 1));
      await triggerEnvCleanup();
      expect(sessionService.validateSession).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(NOW.getTime() + ENV_SESSION_REVALIDATION_INTERVAL_MS + 1));
      await triggerEnvCleanup();
      expect(sessionService.validateSession).toHaveBeenCalledTimes(2);
      expect(getEnvConnection('env-a')).toBe(ws);
    });

    it('given the socket renewed its session while the old token was being checked, should not close it on the old token\'s verdict', async () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { wsToken: 'tok-old' }));
      markEnvAuthorized(ws);
      let answer: (claims: null) => void = () => undefined;
      vi.mocked(sessionService.validateSession).mockImplementation(() => new Promise((resolve) => { answer = resolve as (claims: null) => void; }));
      const sweep = triggerEnvCleanup();
      await vi.waitFor(() => expect(sessionService.validateSession).toHaveBeenCalledWith('tok-old', { expectedType: 'mcp' }));
      expect(renewEnvConnectionSession(ws, { sessionId: 'ses-new', sessionExpiresAt: new Date(NOW.getTime() + 600_000), wsToken: 'tok-new' })).toBe(true);
      // The renewal retired the old session, so the in-flight check of it comes back revoked.
      answer(null);
      await sweep;
      expect(ws.close).not.toHaveBeenCalled();
      expect(getEnvConnection('env-a')).toBe(ws);
    });

    it('given a transient validation error, should keep the socket (retry next interval, never close on an outage)', async () => {
      const ws = socket();
      registerEnvConnection('env-a', ws, meta('env-a', { wsToken: 'tok-a' }));
      vi.mocked(sessionService.validateSession).mockRejectedValue(new Error('db down'));
      await triggerEnvCleanup();
      expect(ws.close).not.toHaveBeenCalled();
      expect(getEnvConnection('env-a')).toBe(ws);
    });
  });
});
