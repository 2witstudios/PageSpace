import type { AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import { ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON } from '@pagespace/lib/env-bridge/bridge-session';
import type { WebSocket } from 'ws';
import { logger } from '@pagespace/lib/logging/logger-config';
import { sessionService } from '@pagespace/lib/auth/session-service';

/**
 * Env-bridge connection registry — the socket a LOCAL environment's daemon
 * holds open to this replica, keyed by **envId** (Local Environments epic,
 * M1 · t07).
 *
 * Deliberately a sibling of `ws-connections.ts` (the desktop MCP bridge's
 * per-USER map) rather than a change to it: a user with two machines needs two
 * live sockets, and the desktop bridge's one-socket-per-user rule is exactly
 * right for the desktop app. The three properties that make the desktop map
 * safe are copied here verbatim and pinned by tests:
 *
 * - the stale-connection sweep (closed / expired-session / inactive sockets
 *   are dropped on an interval, so a socket that never said goodbye cannot
 *   leak);
 * - the 5-minute session revalidation (a revoked `env:bridge` token closes the
 *   socket within the interval even when nothing else notices);
 * - the **compare-and-swap on socket identity in `unregisterEnvConnection`**:
 *   a socket is removed only if it is STILL the env's live socket. A
 *   superseded socket closing late must never evict its replacement, and —
 *   the reason the guard is load-bearing here — must never cancel the live
 *   env's in-flight requests (`onEnvConnectionLost` fires only for the live
 *   socket).
 *
 * A socket is registered in `hello_pending`, beside the env's live one, and
 * becomes `authorized` — and the live one — only when the route has verified
 * the machine-signed hello. Until then the live socket stays registered and
 * keeps serving. Server→daemon frames are only ever sent to a socket
 * `getAuthorizedEnvConnection` hands out.
 */

export type EnvConnectionState = 'hello_pending' | 'authorized';

export interface EnvConnectionMetadata {
  envId: string;
  /** The order this socket's upgrade arrived in (`nextEnvConnectionSequence`). */
  sequence: number;
  /** The machine owner — whose `env:bridge` token this is. */
  userId: string;
  sessionId: string;
  enrollmentId: string;
  /** The machine public key pinned at enrollment (base64 SPKI) — results on this socket verify under it. */
  machinePublicKey: string;
  /** The server key id this enrollment pinned — grants on this socket are signed by it. */
  serverKeyId: string | null;
  sessionExpiresAt?: Date;
  connectedAt: Date;
  lastPing?: Date;
  fingerprint?: string;
  state: EnvConnectionState;
  wsToken?: string;
  lastRevalidated?: Date;
  /** When `lastSeenAt` was last persisted for this socket — pings persist at most once per heartbeat window. */
  lastSeenPersistedAt?: Date;
  /** STOP (GA wave 3): the `pausedAt` (ms) the machine has ACKNOWLEDGED with a signed `pause_result` on this socket — the once-per-pause marker (Codex P1, review round 1: the ack, never the send). */
  pauseAckedForMs?: number;
  /** The `pausedAt` a delivery is currently awaiting an ack for; cleared on ack or failure so the next heartbeat retries. */
  pauseInFlightForMs?: number;
  /** ACCESS LEVEL (LEN-8): the level the machine has ACKNOWLEDGED with a signed `access_level_result` on this socket — only the ack sets this, so a level the row carries and the machine has not confirmed is delivered again. */
  accessLevelAcked?: AccessLevel;
  /** A level delivery is currently awaiting its ack on this socket; one at a time. */
  accessLevelInFlight?: boolean;
}

export interface RegisterEnvConnectionInput {
  /** From `nextEnvConnectionSequence`, taken when the upgrade ARRIVED; absent, the socket counts as the newest. */
  sequence?: number;
  userId: string;
  sessionId: string;
  enrollmentId: string;
  machinePublicKey: string;
  serverKeyId: string | null;
  fingerprint?: string;
  sessionExpiresAt?: Date;
  wsToken?: string;
}

/** The close a superseded socket receives. 1000 (normal): the daemon must NOT treat it as a failure and reconnect into a fight with its replacement. */
export { ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON };

export const ENV_STALE_CONNECTION_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
export const ENV_SESSION_REVALIDATION_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes - revalidate sessions to detect revoked tokens

/** Sockets of one env that may wait for their hello at once. Each ends by itself at the hello timeout; past this, the oldest ends first. */
export const MAX_PENDING_ENV_CONNECTIONS = 3;
/** "Try again later": the machine dials again after its backoff. Never the supersede code, which it takes as final. */
const TOO_MANY_PENDING_CLOSE_CODE = 1013;

/** The env's LIVE socket: the last one whose hello was verified. */
const connections = new Map<string, WebSocket>();
/** Sockets whose hello is not verified yet, per env, in the order they were registered. */
const pendingConnections = new Map<string, Set<WebSocket>>();
/** Every registered socket, live or pending. */
const connectionMetadata = new Map<WebSocket, EnvConnectionMetadata>();
const lostListeners = new Set<(envId: string, ws: WebSocket) => void>();
/** One timer per socket that closes it the instant its session expires. Dies with the socket. */
const expiryTimers = new Map<WebSocket, ReturnType<typeof setTimeout>>();
/** `setTimeout`'s ceiling (~24.8 days); a later expiry is left to the sweep and the send-path check. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

let cleanupInterval: NodeJS.Timeout | null = null;

/**
 * Built on FIRST USE, never at import: this module sits in the drive-envs
 * runtime's import graph, and suites that stub the logging module must be able
 * to import that runtime without a logger existing yet.
 */
let wsLoggerInstance: ReturnType<typeof logger.child> | null = null;
function wsLogger(): ReturnType<typeof logger.child> {
  wsLoggerInstance ??= logger.child({ component: 'ws-env-connections' });
  return wsLoggerInstance;
}

/** Subscribe to "the env's LIVE socket is gone" — the bridge client cancels that env's pending requests on it. */
export function onEnvConnectionLost(listener: (envId: string, ws: WebSocket) => void): () => void {
  lostListeners.add(listener);
  return () => {
    lostListeners.delete(listener);
  };
}

function emitLost(envId: string, ws: WebSocket): void {
  for (const listener of lostListeners) {
    try {
      listener(envId, ws);
    } catch (error) {
      wsLogger().error('Env connection lost listener threw', { envId, error: error instanceof Error ? error.message : String(error), action: 'lost_listener_error' });
    }
  }
}

function clearExpiryTimer(ws: WebSocket): void {
  const timer = expiryTimers.get(ws);
  if (timer !== undefined) clearTimeout(timer);
  expiryTimers.delete(ws);
}

/**
 * SESSION EXPIRY IS ENFORCED AT THE INSTANT IT PASSES. The bridge token lives
 * `ENV_BRIDGE_TOKEN_TTL_MS` (10 min) and the sweep below runs every 5, so
 * leaving expiry to the sweep left a window of up to 5 minutes in which this
 * server still SENT grants to the socket (`getAuthorizedEnvConnection` did not
 * look at expiry) and then DROPPED the machine's reply
 * (`checkEnvConnectionHealth` on the result path does) — the request ran, or
 * froze under a challenge, on the machine while the agent waited out a 125 s
 * timeout. Found by the exit gate's re-run on the merged tree, 2026-11-29.
 *
 * Closing 1000 "Session expired" is the daemon's cue to re-mint its token and
 * reconnect within 500 ms (`ws-client.ts`, `EXPIRED_REASON_RE`); the lost
 * listener cancels anything in flight with a typed disconnect instead of a
 * silent timeout.
 */
function expireEnvConnection(envId: string, ws: WebSocket): void {
  const metadata = connectionMetadata.get(ws);
  clearExpiryTimer(ws);
  if (!metadata) return;
  wsLogger().warn('Closing env connection at session expiry', {
    envId,
    sessionId: metadata.sessionId,
    expiredAt: metadata.sessionExpiresAt?.toISOString(),
    action: 'session_expired_close',
  });
  if (ws.readyState === 0 || ws.readyState === 1) {
    try {
      ws.close(1000, 'Session expired');
    } catch (error) {
      wsLogger().warn('Error closing expired env connection', { envId, error: error instanceof Error ? error.message : String(error), action: 'close_error' });
    }
  }
  unregisterEnvConnection(envId, ws);
}

function scheduleExpiry(envId: string, ws: WebSocket, expiresAt: Date | undefined): void {
  clearExpiryTimer(ws);
  if (!expiresAt) return;
  const delay = Math.max(0, expiresAt.getTime() - Date.now());
  if (delay > MAX_TIMER_DELAY_MS) return;
  const timer = setTimeout(() => expireEnvConnection(envId, ws), delay);
  // Never keep the process alive for a socket's sake.
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
  expiryTimers.set(ws, timer);
}

let lastSequence = 0;
/** Take a place in line as an upgrade ARRIVES, before anything is awaited: "newer" then means the later connect, not the faster check. */
export function nextEnvConnectionSequence(): number {
  lastSequence += 1;
  return lastSequence;
}

function removePending(envId: string, ws: WebSocket): void {
  const pending = pendingConnections.get(envId);
  pending?.delete(ws);
  if (pending?.size === 0) pendingConnections.delete(envId);
}

/** End a socket and drop it now, so its late `close` handler finds nothing to unregister (the CAS below). */
function dropEnvConnection(envId: string, ws: WebSocket, code: number, reason: string): void {
  if (connections.get(envId) === ws) connections.delete(envId);
  removePending(envId, ws);
  connectionMetadata.delete(ws);
  clearExpiryTimer(ws);
  if (ws.readyState !== 0 && ws.readyState !== 1) return;
  try {
    ws.close(code, reason);
  } catch (error) {
    wsLogger().warn('Error closing env connection', { envId, error: error instanceof Error ? error.message : String(error), action: 'close_existing_error' });
  }
}

/**
 * Register a socket that has yet to send its signed hello. It waits BESIDE the
 * env's live socket, which keeps serving; `markEnvAuthorized` makes it the
 * live one. One that never verifies is ended by the route's hello timeout.
 *
 * Newer is the one whose upgrade arrived later. A machine that gave up on a
 * slow connect and dialled again has two upgrades here at once, and the
 * abandoned one may finish last: were it to win, the machine would be told
 * that another daemon took over, and stop for good.
 * @returns false when a newer socket is live already: `ws` is closed, nothing is registered.
 */
export function registerEnvConnection(envId: string, ws: WebSocket, input: RegisterEnvConnectionInput): boolean {
  const sequence = input.sequence ?? nextEnvConnectionSequence();
  const existing = connections.get(envId);
  if (existing && existing !== ws && existing.readyState === 1 && (connectionMetadata.get(existing)?.sequence ?? 0) > sequence) {
    wsLogger().info('Closing late env connection: a newer one is live', { envId, action: 'close_late' });
    ws.close(ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
    return false;
  }

  const pending = pendingConnections.get(envId) ?? new Set<WebSocket>();
  if (pending.size >= MAX_PENDING_ENV_CONNECTIONS) {
    const [oldest] = pending;
    if (oldest) {
      wsLogger().warn('Closing the oldest env connection waiting for its hello: too many at once', { envId, action: 'close_pending_limit' });
      dropEnvConnection(envId, oldest, TOO_MANY_PENDING_CLOSE_CODE, 'Too many pending connections');
    }
  }
  pending.add(ws);
  pendingConnections.set(envId, pending);
  connectionMetadata.set(ws, {
    envId,
    sequence,
    userId: input.userId,
    sessionId: input.sessionId,
    enrollmentId: input.enrollmentId,
    machinePublicKey: input.machinePublicKey,
    serverKeyId: input.serverKeyId,
    sessionExpiresAt: input.sessionExpiresAt,
    connectedAt: new Date(),
    fingerprint: input.fingerprint,
    state: 'hello_pending',
    wsToken: input.wsToken,
  });
  scheduleExpiry(envId, ws, input.sessionExpiresAt);

  wsLogger().info('Env connection registered', {
    envId,
    userId: input.userId,
    sessionId: input.sessionId,
    sessionExpiresAt: input.sessionExpiresAt?.toISOString(),
    totalConnections: connections.size,
    action: 'register',
  });
  return true;
}

/**
 * Unregister a socket — ONLY if it is still the env's live socket (CAS on
 * identity). @returns true when the live socket was removed (listeners fired);
 * false for a pending, superseded or already-removed socket (nothing else happens).
 */
export function unregisterEnvConnection(envId: string, ws: WebSocket): boolean {
  const current = connections.get(envId);
  const wasLive = current === ws;
  if (wasLive) {
    connections.delete(envId);
    wsLogger().info('Env connection unregistered', { envId, totalConnections: connections.size, action: 'unregister' });
  } else {
    removePending(envId, ws);
    wsLogger().debug('Skipped unregistering stale env connection', { envId, action: 'unregister_skipped', reason: 'not_active_connection' });
  }
  // Always clean up metadata (and the expiry timer) for this specific WebSocket
  connectionMetadata.delete(ws);
  clearExpiryTimer(ws);
  if (wasLive) emitLost(envId, ws);
  return wasLive;
}

/**
 * In-band renewal (M2, `session_renew`): move an AUTHORIZED live socket onto a
 * fresh `env:bridge` session the route has already validated — new session id
 * (what revalidation checks), new token, new expiry (rescheduled). Only the
 * env's live socket may be renewed; a superseded one is left to die.
 * @returns whether the socket was renewed.
 */
export function renewEnvConnectionSession(ws: WebSocket, input: { sessionId: string; sessionExpiresAt: Date; wsToken: string }): boolean {
  const metadata = connectionMetadata.get(ws);
  if (!metadata || metadata.state !== 'authorized' || connections.get(metadata.envId) !== ws) return false;
  metadata.sessionId = input.sessionId;
  metadata.sessionExpiresAt = input.sessionExpiresAt;
  metadata.wsToken = input.wsToken;
  metadata.lastRevalidated = new Date();
  scheduleExpiry(metadata.envId, ws, input.sessionExpiresAt);
  wsLogger().info('Env connection session renewed', { envId: metadata.envId, sessionId: input.sessionId, sessionExpiresAt: input.sessionExpiresAt.toISOString(), action: 'session_renewed' });
  return true;
}

/** The env's live socket, or without one the newest still waiting for its hello — for close/cleanup paths, never for sending frames. */
export function getEnvConnection(envId: string): WebSocket | undefined {
  return connections.get(envId) ?? Array.from(pendingConnections.get(envId) ?? []).at(-1);
}

/** End every socket of the env that still waits for its hello: a revoke must leave none that could verify after it. */
export function closePendingEnvConnections(envId: string, code: number, reason: string): void {
  for (const ws of Array.from(pendingConnections.get(envId) ?? [])) dropEnvConnection(envId, ws, code, reason);
}

/** The env's socket IFF it has completed the signed hello and is open — the ONLY socket server→daemon frames may go to. */
export function getAuthorizedEnvConnection(envId: string): WebSocket | undefined {
  const ws = connections.get(envId);
  if (!ws) return undefined;
  const metadata = connectionMetadata.get(ws);
  if (!metadata || metadata.state !== 'authorized' || ws.readyState !== 1) return undefined;
  // Never hand out a socket whose reply the result path would drop — see `expireEnvConnection`.
  if (metadata.sessionExpiresAt && Date.now() > metadata.sessionExpiresAt.getTime()) {
    expireEnvConnection(envId, ws);
    return undefined;
  }
  return ws;
}

export function getEnvConnectionMetadata(ws: WebSocket): EnvConnectionMetadata | undefined {
  return connectionMetadata.get(ws);
}

/**
 * The route calls this once the machine-signed hello has verified: the socket
 * becomes the env's live one. The previous live socket, and any that arrived
 * EARLIER and still waits, are closed with the documented supersede code; one
 * that arrived later keeps its chance to take over in turn. Requests in flight
 * on the replaced socket are left to their own timeouts, as ever.
 * @returns false when `ws` is no longer registered (replaced, revoked or closed meanwhile): it must not serve.
 */
export function markEnvAuthorized(ws: WebSocket): boolean {
  const metadata = connectionMetadata.get(ws);
  if (!metadata) return false;
  if (metadata.state === 'authorized') return true;
  const { envId, sequence } = metadata;
  const replaced = Array.from(pendingConnections.get(envId) ?? []).filter((other) => other !== ws && (connectionMetadata.get(other)?.sequence ?? 0) < sequence);
  const live = connections.get(envId);
  if (live) replaced.push(live);
  removePending(envId, ws);
  for (const other of replaced) {
    wsLogger().info('Closing existing env connection for new connection', { envId, action: 'close_existing' });
    dropEnvConnection(envId, other, ENV_SUPERSEDED_CLOSE_CODE, ENV_SUPERSEDED_CLOSE_REASON);
  }
  metadata.state = 'authorized';
  connections.set(envId, ws);
  return true;
}

export function isEnvAuthorized(ws: WebSocket): boolean {
  return connectionMetadata.get(ws)?.state === 'authorized';
}

export function updateEnvLastPing(ws: WebSocket): void {
  const metadata = connectionMetadata.get(ws);
  if (metadata) metadata.lastPing = new Date();
}

/** STOP (GA wave 3): the machine ACKNOWLEDGED the pause stamped at `pausedAtMs` on this socket — only the signed ack sets this, so an unacknowledged delivery is retried. */
export function markEnvPauseAcked(ws: WebSocket, pausedAtMs: number): void {
  const metadata = connectionMetadata.get(ws);
  if (metadata) {
    metadata.pauseAckedForMs = pausedAtMs;
    metadata.pauseInFlightForMs = undefined;
  }
}

/** ACCESS LEVEL (LEN-8): the machine ACKNOWLEDGED `level` with a signed `access_level_result` on this socket — only the ack sets this. */
export function markEnvAccessLevelAcked(ws: WebSocket, level: AccessLevel): void {
  const metadata = connectionMetadata.get(ws);
  if (metadata) {
    metadata.accessLevelAcked = level;
    metadata.accessLevelInFlight = false;
  }
}

/** Whether a level delivery is awaiting its ack on this socket (`false` = none; set on failure so the next heartbeat retries). */
export function markEnvAccessLevelInFlight(ws: WebSocket, inFlight: boolean): void {
  const metadata = connectionMetadata.get(ws);
  if (metadata) metadata.accessLevelInFlight = inFlight;
}

/** A delivery of the pause stamped at `pausedAtMs` is awaiting its ack (`undefined` = none; set on failure so the next heartbeat retries). */
export function markEnvPauseInFlight(ws: WebSocket, pausedAtMs: number | undefined): void {
  const metadata = connectionMetadata.get(ws);
  if (metadata) metadata.pauseInFlightForMs = pausedAtMs;
}

/** Record that `lastSeenAt` was persisted now (heartbeat-window throttle lives in the route). */
export function markEnvLastSeenPersisted(ws: WebSocket, at: Date): void {
  const metadata = connectionMetadata.get(ws);
  if (metadata) metadata.lastSeenPersistedAt = at;
}

export function verifyEnvConnectionFingerprint(ws: WebSocket, currentFingerprint: string): boolean {
  const metadata = connectionMetadata.get(ws);
  if (!metadata || !metadata.fingerprint) return false;
  return metadata.fingerprint === currentFingerprint;
}

/**
 * This replica's live reading of an env, in the DTO's vocabulary
 * (`deriveLocalEnvStatus`'s `liveConnection` input): `connecting` while the
 * hello is pending, `connected` once authorized, `null` when there is no open
 * socket here.
 */
export function readEnvLiveConnection(envId: string): 'connecting' | 'connected' | null {
  const isOpen = (ws: WebSocket) => ws.readyState === 0 || ws.readyState === 1;
  const live = connections.get(envId);
  if (live && isOpen(live)) return 'connected';
  return Array.from(pendingConnections.get(envId) ?? []).some(isOpen) ? 'connecting' : null;
}

/**
 * Clean up stale connections that are closed, inactive, or have expired sessions
 * Prevents memory leaks and enforces session expiry security
 * Also revalidates sessions to detect revoked tokens
 */
async function cleanupStaleConnections(): Promise<void> {
  const now = Date.now();
  const nowDate = new Date();
  const staleConnections: Array<{ envId: string; ws: WebSocket; reason: string }> = [];

  // Live and pending alike.
  for (const [ws, metadata] of connectionMetadata.entries()) {
    const { envId } = metadata;

    // Check if WebSocket is closed (readyState 2 = CLOSING, 3 = CLOSED)
    if (ws.readyState === 2 || ws.readyState === 3) {
      staleConnections.push({ envId, ws, reason: 'closed' });
      continue;
    }

    // Check if session has expired (critical security check)
    if (metadata.sessionExpiresAt && nowDate > metadata.sessionExpiresAt) {
      wsLogger().warn('Closing env connection due to expired session', {
        envId,
        sessionId: metadata.sessionId,
        expiredAt: metadata.sessionExpiresAt.toISOString(),
        action: 'session_expired_cleanup',
      });
      staleConnections.push({ envId, ws, reason: 'session_expired' });
      continue;
    }

    // Check if connection has been inactive for too long
    const lastActivity = metadata.lastPing?.getTime() || metadata.connectedAt.getTime();
    const inactiveDuration = now - lastActivity;

    if (inactiveDuration > ENV_STALE_CONNECTION_TIMEOUT_MS) {
      wsLogger().warn('Env connection is stale due to inactivity', {
        envId,
        inactiveDurationMinutes: Math.round(inactiveDuration / 60000),
        action: 'stale_detected',
      });
      staleConnections.push({ envId, ws, reason: 'inactive' });
    }
  }

  if (staleConnections.length > 0) {
    wsLogger().info('Cleaning up stale env connections', { staleCount: staleConnections.length, action: 'cleanup_start' });

    for (const { envId, ws, reason } of staleConnections) {
      if (ws.readyState === 0 || ws.readyState === 1) {
        try {
          const closeMessage = reason === 'session_expired' ? 'Session expired' : 'Connection cleanup - inactive';
          ws.close(1000, closeMessage);
        } catch (error) {
          wsLogger().warn('Error closing stale env connection', {
            envId,
            reason,
            error: error instanceof Error ? error.message : String(error),
            action: 'close_error',
          });
        }
      }
      // Through the CAS, so a socket that was already superseded fires no lost event.
      unregisterEnvConnection(envId, ws);
    }

    wsLogger().info('Env cleanup complete', { activeConnections: connections.size, removedCount: staleConnections.length, action: 'cleanup_complete' });
  }

  // Revalidate sessions to detect revoked tokens (P1 security fix)
  await revalidateSessions();
}

/**
 * Revalidate active sessions to detect revoked tokens
 * Closes connections where the `env:bridge` session has been revoked (revokedAt
 * set — e.g. by `revokeLocalEnv`), the user's tokenVersion changed, or the user
 * was suspended. Parallel validation, as in the desktop map.
 */
async function revalidateSessions(): Promise<void> {
  const now = Date.now();

  const connectionsToValidate: Array<{ envId: string; ws: WebSocket; metadata: EnvConnectionMetadata; token: string }> = [];

  for (const [ws, metadata] of connectionMetadata.entries()) {
    const { envId } = metadata;
    if (!metadata.wsToken) continue;

    const lastRevalidated = metadata.lastRevalidated?.getTime() || 0;
    if (now - lastRevalidated < ENV_SESSION_REVALIDATION_INTERVAL_MS) continue;

    connectionsToValidate.push({ envId, ws, metadata, token: metadata.wsToken });
  }

  if (connectionsToValidate.length === 0) return;

  const validationResults = await Promise.allSettled(
    connectionsToValidate.map(async ({ envId, ws, metadata, token }) => {
      const claims = await sessionService.validateSession(token, { expectedType: 'mcp' });
      return { envId, ws, metadata, claims };
    }),
  );

  const connectionsToClose: Array<{ envId: string; ws: WebSocket; reason: string }> = [];

  for (let i = 0; i < validationResults.length; i++) {
    const result = validationResults[i];
    const { envId, ws, metadata, token } = connectionsToValidate[i];
    // Renewed in-band (`session_renew`) while this check was in flight: the verdict is about a session
    // the socket no longer holds, and the renewal has just validated the one it does.
    if (metadata.wsToken !== token) continue;

    if (result.status === 'fulfilled') {
      metadata.lastRevalidated = new Date();

      if (!result.value.claims) {
        wsLogger().warn('Env session revalidation failed', { envId, sessionId: metadata.sessionId, action: 'session_revoked' });
        connectionsToClose.push({ envId, ws, reason: 'session_revoked' });
      }
    } else {
      // Don't close on transient errors - will retry next interval
      wsLogger().error('Env session revalidation error', {
        envId,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        action: 'revalidation_error',
      });
    }
  }

  for (const { envId, ws, reason } of connectionsToClose) {
    if (ws.readyState === 0 || ws.readyState === 1) {
      ws.close(1008, 'Session revoked');
    }
    unregisterEnvConnection(envId, ws);
    wsLogger().info('Closed env connection due to revoked session', { envId, reason, action: 'session_revoked_cleanup' });
  }
}

export function startEnvCleanupInterval(): void {
  if (cleanupInterval) {
    wsLogger().debug('Env cleanup interval already running', { action: 'start_cleanup_interval', status: 'already_running' });
    return;
  }
  cleanupInterval = setInterval(() => {
    cleanupStaleConnections().catch((err) =>
      wsLogger().error('Env cleanup error', { error: err instanceof Error ? err.message : String(err), action: 'cleanup_interval_error' }),
    );
  }, CLEANUP_INTERVAL_MS);
  wsLogger().info('Started env cleanup interval', { intervalMinutes: CLEANUP_INTERVAL_MS / 60000, action: 'start_cleanup_interval', status: 'started' });
}

function stopEnvCleanupInterval(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    wsLogger().info('Stopped env cleanup interval', { action: 'stop_cleanup_interval', status: 'stopped' });
  }
}

/** Manually trigger cleanup (useful for testing) */
export async function triggerEnvCleanup(): Promise<void> {
  await cleanupStaleConnections();
}

export interface EnvConnectionHealthCheck {
  isHealthy: boolean;
  reason?: string;
  readyState: number;
  lastPing?: Date;
  connectedDuration: number;
  sessionExpired?: boolean;
}

/**
 * Health check before anything is sent to the daemon: registered, open,
 * authorized (signed hello verified), session not expired — the same four
 * checks as the desktop map's `checkConnectionHealth`, in the same order.
 */
export function checkEnvConnectionHealth(ws: WebSocket): EnvConnectionHealthCheck {
  const metadata = connectionMetadata.get(ws);

  if (!metadata) {
    return { isHealthy: false, reason: 'Connection not registered', readyState: ws.readyState, connectedDuration: 0 };
  }

  if (ws.readyState !== 1) {
    const stateNames = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
    return {
      isHealthy: false,
      reason: `Connection not open (state: ${stateNames[ws.readyState] || 'UNKNOWN'})`,
      readyState: ws.readyState,
      lastPing: metadata.lastPing,
      connectedDuration: Date.now() - metadata.connectedAt.getTime(),
    };
  }

  if (metadata.state !== 'authorized') {
    return {
      isHealthy: false,
      reason: 'Authentication not completed',
      readyState: ws.readyState,
      lastPing: metadata.lastPing,
      connectedDuration: Date.now() - metadata.connectedAt.getTime(),
    };
  }

  if (metadata.sessionExpiresAt && new Date() > metadata.sessionExpiresAt) {
    wsLogger().warn('Session expired for env connection', {
      envId: metadata.envId,
      sessionId: metadata.sessionId,
      expiredAt: metadata.sessionExpiresAt.toISOString(),
      action: 'session_expired',
    });
    return {
      isHealthy: false,
      reason: 'Session expired',
      readyState: ws.readyState,
      lastPing: metadata.lastPing,
      connectedDuration: Date.now() - metadata.connectedAt.getTime(),
      sessionExpired: true,
    };
  }

  return { isHealthy: true, readyState: ws.readyState, lastPing: metadata.lastPing, connectedDuration: Date.now() - metadata.connectedAt.getTime() };
}

/** @internal testing only — clears connection STATE and stops the sweep; lost listeners are module wiring (the bridge client subscribes once) and stay. */
export function clearAllEnvConnectionsForTesting(): void {
  stopEnvCleanupInterval();
  for (const timer of expiryTimers.values()) clearTimeout(timer);
  expiryTimers.clear();
  connections.clear();
  pendingConnections.clear();
  connectionMetadata.clear();
}
