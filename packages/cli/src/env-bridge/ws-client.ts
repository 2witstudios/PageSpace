/**
 * The bridge socket — the machine end of `apps/web/src/app/api/env-bridge/ws`
 * (invariants 1, 2, 6, 8). Lifted from `apps/desktop/src/main/ws-client.ts`:
 * reconnect with exponential backoff (1 s doubling to 30 s), an immediate
 * retry when the server says the token expired, a heartbeat watchdog, and a
 * graceful close. What changed: Electron's stored session token is replaced
 * by a token EARNED on every (re)connect through the machine key
 * (`mintToken`, the challenge/response in `token.ts`) and never cached — the
 * `env:bridge` token is short-lived by policy; and the session lifecycle is
 * no longer ad-hoc string checks but the pure reducer `reduceBridgeSession`,
 * whose effects (`send`, `dispatch`, `reject`, `deleteKey`,
 * `schedule_reconnect`) this module performs.
 *
 * Outbound only: this file opens a client socket and nothing else. It never
 * listens (a grep test pins that for the whole folder).
 *
 * Handshake: on `open` the reducer takes `socket_open` with the signed hello
 * and emits `send`. The server's FIRST frame after a valid hello is a `ping`
 * (the codec has no ack frame; see the route) — that ping is fed to the
 * reducer as `hello_ack` and then dispatched like any ping. Any other frame
 * before that ack is rejected by the reducer (`not_authorized`) and audited;
 * a `revoke` is dispatched from every state so revocation can never be
 * delayed by not being authorized yet.
 */
import { decodeFrame, encodeFrame, type Frame, type FrameLimits } from './lib-core.js';
import { ACCESS_LEVEL_LABELS } from './lib-core.js';
import { initialBridgeSession, isSupersededClose, reduceBridgeSession, type BridgeEffect, type BridgeSessionState, type BridgeStatus, type HelloFrame } from './lib-core.js';
import type { AuditLog } from './audit-log.js';
import type { Dispatcher } from './dispatcher.js';
import { MINT_TIMEOUT_MS } from './token.js';

/** The slice of `ws.WebSocket` this module uses; tests supply an EventEmitter. */
export interface BridgeSocket {
  readonly readyState: number;
  /** Bytes handed to `send` and not yet written to the network (`ws.WebSocket#bufferedAmount`). */
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  /** A protocol-level ping: the other end's WebSocket library answers it with `pong` by itself. */
  ping(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: { toString(): string }) => void): unknown;
  on(event: 'close', listener: (code: number, reason: { toString(): string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'pong', listener: () => void): unknown;
}

export type SocketFactory = (url: string, headers: Record<string, string>) => BridgeSocket;

export interface BackoffPolicy {
  readonly initialMs: number;
  readonly maxMs: number;
  /** Delay before reconnecting when the server closed because the token expired. */
  readonly expiredRetryMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 30_000, expiredRetryMs: 500 };
/** Three missed server pings (30 s cadence) — matches the server's own LOCAL_ENV_HEARTBEAT_WINDOW_MS. */
export const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
/**
 * Nothing at all received for this long (one missed server ping): ask the other end whether it is still there. A
 * network that went away closes no socket, so waiting for three missed pings alone left a computer offline for longer
 * than a minute after the network was back.
 */
export const QUIET_BEFORE_PROBE_MS = 45_000;
/** A probe nobody answers in this time means the connection is dead. */
export const PROBE_TIMEOUT_MS = 10_000;
/** From opening the socket to the server's acknowledgement. The server itself allows a hello 10 s. */
export const CONNECT_TIMEOUT_MS = 30_000;
/** How often the wall clock is compared with the timer: a jump means the computer slept. */
const WAKE_CHECK_MS = 5_000;
const WAKE_JUMP_MS = 10_000;
export const DEFAULT_FRAME_LIMITS: FrameLimits = { maxFrameBytes: 1024 * 1024 };
/** Renew this long before the session token expires. */
export const SESSION_RENEW_LEAD_MS = 60_000;
/** After a failed renewal, try again this soon (the server closes the socket at expiry if none lands). */
export const SESSION_RENEW_RETRY_MS = 15_000;
/**
 * The longest any mint may take, the first one of a connect included: one that never answers would end the
 * reconnecting for good. For a renewal, one that stalls past the lead would let the socket expire before its
 * `session_renew` is sent. Bounded like this, a first attempt
 * and one retry (`SESSION_RENEW_RETRY_MS` later) both finish inside `SESSION_RENEW_LEAD_MS`.
 */
export const SESSION_RENEW_MINT_TIMEOUT_MS = MINT_TIMEOUT_MS;

export interface MintedToken {
  readonly token: string;
  readonly expiresInMs: number;
}

export interface BridgeConnectionDeps {
  readonly url: string;
  /**
   * Called on EVERY connect; never cached. When it also reports the token's
   * lifetime, the connection RENEWS its session in-band (`session_renew`)
   * shortly before expiry, so the socket — and every terminal riding it —
   * survives the token's short TTL instead of being closed and redialled.
   */
  readonly mintToken: () => Promise<string | MintedToken>;
  /** The signed hello for this connect (policy digest may have changed). */
  readonly hello: () => HelloFrame;
  readonly dispatcher: Dispatcher;
  readonly audit: AuditLog;
  readonly createSocket: SocketFactory;
  /** The `deleteKey` effect: remove the machine credential from the store. */
  readonly deleteKey: () => Promise<void>;
  readonly onRevoked: () => void;
  /** The server closed with its env_superseded contract: another daemon took over this env. Terminal. */
  readonly onSuperseded: () => void;
  readonly log: (line: string) => void;
  readonly limits: FrameLimits;
  readonly backoff: BackoffPolicy;
  readonly idleTimeoutMs: number;
  /**
   * The socket this connection was using is gone (any close). Live terminals
   * end here: the server's half of each PTY channel lived with that socket.
   */
  readonly onSocketClosed?: () => void;
  readonly onAuthorized?: () => void;
  /** The clock a token's lifetime is counted on; `Date.now` when absent. */
  readonly now?: () => number;
}

export interface BridgeConnectionStatus {
  readonly session: BridgeStatus;
  readonly attempts: number;
  readonly stopped: boolean;
}

export interface BridgeConnection {
  start(): void;
  /** Ctrl-C / `env disconnect`: close cleanly and never reconnect. */
  stop(reason: string): void;
  status(): BridgeConnectionStatus;
  /**
   * Send a frame the daemon originates (terminal output, M2) on the live,
   * AUTHORIZED socket. Dropped — never queued — when there is none: a
   * terminal's channel does not survive its socket.
   */
  push(frame: Frame): void;
  /** Bytes queued on the live socket and not yet sent (0 with no socket): what terminal flow control watches. */
  backlog(): number;
}

const EXPIRED_REASON_RE = /expired/i;
const OPEN = 1;

export function createBridgeConnection(deps: BridgeConnectionDeps): BridgeConnection {
  let session: BridgeSessionState = initialBridgeSession();
  let socket: BridgeSocket | null = null;
  let attempts = 0;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let renewTimer: ReturnType<typeof setTimeout> | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeTimer: ReturnType<typeof setInterval> | null = null;
  const now = deps.now ?? Date.now;
  /**
   * When the current socket's token expires, when the mint reported a
   * lifetime. Counted from when the mint was REQUESTED — never later than the
   * server's own start — not from the response or the hello's
   * acknowledgement, which would add network and handshake time to the
   * renewal delay and let a slow connect expire before it renewed.
   */
  let tokenExpiresAt: number | null = null;

  const clearRenew = () => {
    if (renewTimer !== null) clearTimeout(renewTimer);
    renewTimer = null;
  };
  /** Schedule the next in-band renewal for `target`, `expiresInMs` from now. */
  const armRenew = (target: BridgeSocket, expiresInMs: number) => {
    clearRenew();
    // Floored only to keep a nonsense lifetime from spinning; a token close to expiry renews almost at once.
    const delay = Math.max(1_000, expiresInMs - SESSION_RENEW_LEAD_MS);
    renewTimer = setTimeout(() => {
      renewTimer = null;
      void renew(target);
    }, delay);
  };
  /** Mint a token, given up on after `SESSION_RENEW_MINT_TIMEOUT_MS`. */
  const mintWithin = () => new Promise<string | MintedToken>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`token mint took longer than ${SESSION_RENEW_MINT_TIMEOUT_MS} ms`)), SESSION_RENEW_MINT_TIMEOUT_MS);
    deps.mintToken().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
  const renew = async (target: BridgeSocket) => {
    if (stopped || socket !== target || session.status !== 'authorized') return;
    let minted: string | MintedToken;
    const mintStartedAt = now();
    try {
      minted = await mintWithin();
    } catch (error) {
      deps.log(`session renewal failed: ${error instanceof Error ? error.message : String(error)}; retrying`);
      if (socket === target) armRenew(target, SESSION_RENEW_RETRY_MS + SESSION_RENEW_LEAD_MS);
      return;
    }
    if (stopped || socket !== target || session.status !== 'authorized' || typeof minted === 'string') return;
    send(target, { type: 'session_renew', token: minted.token });
    // Counted from when the mint was ASKED for: the server's clock may have started at any point since.
    armRenew(target, minted.expiresInMs - (now() - mintStartedAt));
  };

  const clearReconnect = () => {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  };
  const clearIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const armIdle = (target: BridgeSocket) => {
    clearIdle();
    idleTimer = setTimeout(() => {
      deps.log(`no server heartbeat for ${deps.idleTimeoutMs} ms; reconnecting`);
      target.terminate();
    }, deps.idleTimeoutMs);
  };

  const clearProbe = () => {
    if (probeTimer !== null) clearTimeout(probeTimer);
    probeTimer = null;
  };
  /** Ask the other end for a sign of life now; without one the socket is ended and the reconnect takes over. */
  const probe = (target: BridgeSocket) => {
    clearProbe();
    try {
      target.ping();
    } catch {
      // Not open any more: its close is on the way, and the timer below covers one that never comes.
    }
    probeTimer = setTimeout(() => {
      deps.log(`no answer from the server for ${PROBE_TIMEOUT_MS} ms; reconnecting`);
      target.terminate();
    }, PROBE_TIMEOUT_MS);
  };
  /** Something arrived. It shows the network is alive; that the SERVER still serves this socket is `armIdle`'s to say. */
  const heard = (target: BridgeSocket) => {
    if (socket !== target || session.status !== 'authorized') return;
    clearProbe();
    probeTimer = setTimeout(() => probe(target), QUIET_BEFORE_PROBE_MS);
  };
  const clearConnectTimer = () => {
    if (connectTimer !== null) clearTimeout(connectTimer);
    connectTimer = null;
  };
  const stopWakeCheck = () => {
    if (wakeTimer !== null) clearInterval(wakeTimer);
    wakeTimer = null;
  };
  /**
   * A sleeping computer runs no timers, so the wall clock is far ahead of them when it wakes. Its old socket is usually
   * dead with no close to say so, and a reconnect may be waiting out a long backoff: check the one, do the other now.
   */
  const startWakeCheck = () => {
    stopWakeCheck();
    let last = now();
    wakeTimer = setInterval(() => {
      const slept = now() - last - WAKE_CHECK_MS;
      last = now();
      if (slept < WAKE_JUMP_MS) return;
      deps.log(`this computer was asleep for about ${Math.round(slept / 1_000)} s; checking the connection`);
      attempts = 0;
      if (reconnectTimer !== null) {
        clearReconnect();
        void connect();
      } else if (socket !== null && session.status === 'authorized') {
        probe(socket);
      }
    }, WAKE_CHECK_MS);
    wakeTimer.unref?.();
  };

  /** @returns whether the frame was handed to an open socket. */
  const send = (target: BridgeSocket, frame: Frame): boolean => {
    if (target.readyState !== OPEN) return false;
    try {
      target.send(encodeFrame(frame));
      return true;
    } catch (error) {
      deps.log(`send failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const scheduleReconnect = (delayMs: number) => {
    if (stopped || session.status === 'revoked') return;
    clearReconnect();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delayMs);
  };

  const backoffDelay = () => {
    attempts += 1;
    return Math.min(deps.backoff.initialMs * 2 ** (attempts - 1), deps.backoff.maxMs);
  };

  const perform = async (target: BridgeSocket, effects: readonly BridgeEffect[], frame: Frame | null) => {
    for (const effect of effects) {
      switch (effect.type) {
        case 'send':
          send(target, effect.frame);
          break;
        case 'dispatch': {
          const result = await deps.dispatcher.handle(effect.frame);
          if (result.kind === 'reply') {
            // The dispatcher may have awaited the owner's approval for a long time: the socket the grant
            // came in on can be gone by now, and its terminals already ended by the close. Start what the
            // reply opened only if it reached the server on the socket still current and authorized;
            // otherwise undo it, so no shell runs on a channel nobody holds the other end of.
            const sent = send(target, result.frame);
            if (sent && socket === target && session.status === 'authorized') result.after?.();
            else result.abandon?.();
          }
          else if (result.kind === 'revoke_verified') await revoke(target);
          else if (result.kind === 'approval_revoked') {
            // Signed ack back to the server; the enrollment stands and the socket stays open.
            send(target, result.frame);
            deps.log(`approval ${result.approvalId} revoked by the server (${result.removed} row${result.removed === 1 ? '' : 's'} removed); acknowledged, still connected`);
          } else if (result.kind === 'paused') {
            // STOP (GA wave 3): processes are already dead and challenges dropped; the signed ack goes back and the socket stays open.
            send(target, result.frame);
            deps.log(`stopped by the owner: killed ${result.killed} running process group${result.killed === 1 ? '' : 's'}, dropped ${result.dropped} pending approval${result.dropped === 1 ? '' : 's'}; still connected, grants resume when the owner resumes`);
          } else if (result.kind === 'access_level') {
            // The access level (LEN-8): applied (or refused as stale) before this
            // line; the signed ack names the level this machine effectively applies.
            send(target, result.frame);
            if (result.applied) {
              deps.log(`access level set to ${ACCESS_LEVEL_LABELS[result.level]} by PageSpace; this machine applies ${result.effective === 'none' ? 'nothing (no usable policy)' : ACCESS_LEVEL_LABELS[result.effective]}`);
            } else {
              deps.log(`ignored a stale access-level update; still at ${ACCESS_LEVEL_LABELS[result.level]}`);
            }
          }
          break;
        }
        case 'reject':
          await deps.audit.record({ grantId: null, principal: null, op: frame?.type ?? null, verdict: `rejected:${effect.reason}`, argsHash: null, exitCode: null });
          break;
        case 'deleteKey':
          await deps.deleteKey();
          break;
        case 'schedule_reconnect':
          // Performed by the close handler, which knows the close reason.
          break;
      }
    }
  };

  const revoke = async (target: BridgeSocket) => {
    const reduction = reduceBridgeSession(session, { type: 'revoke_verified' });
    session = reduction.state;
    await perform(target, reduction.effects, null);
    clearReconnect();
    clearIdle();
    clearRenew();
    clearProbe();
    clearConnectTimer();
    stopWakeCheck();
    try {
      target.close(1000, 'revoked');
    } catch {
      // already gone
    }
    deps.onRevoked();
  };

  const onMessage = async (target: BridgeSocket, raw: string) => {
    heard(target);
    const decoded = decodeFrame(raw, deps.limits);
    if (!decoded.ok) {
      await deps.audit.record({ grantId: null, principal: null, op: null, verdict: `dropped:${decoded.reason}`, argsHash: null, exitCode: null });
      return;
    }
    const frame = decoded.frame;
    if (frame.type === 'ping') armIdle(target);
    if (session.status === 'hello_sent' && frame.type === 'ping') {
      // The server's first ping after a valid hello IS the acknowledgement.
      const ack = reduceBridgeSession(session, { type: 'hello_ack' });
      session = ack.state;
      attempts = 0;
      clearConnectTimer();
      heard(target);
      deps.log('authorized');
      deps.onAuthorized?.();
      if (tokenExpiresAt !== null) armRenew(target, tokenExpiresAt - now());
      await perform(target, ack.effects, frame);
    }
    const reduction = reduceBridgeSession(session, { type: 'frame', frame });
    session = reduction.state;
    await perform(target, reduction.effects, frame);
  };

  const connect = async () => {
    if (stopped) return;
    const started = reduceBridgeSession(session, { type: 'connect' });
    if (started.effects.some((effect) => effect.type === 'reject')) return;
    session = started.state;

    let token: string;
    try {
      // Counted from before the request: the server starts the token's lifetime somewhere inside it, never earlier.
      const mintStartedAt = now();
      const minted = await mintWithin();
      token = typeof minted === 'string' ? minted : minted.token;
      tokenExpiresAt = typeof minted === 'string' ? null : mintStartedAt + minted.expiresInMs;
    } catch (error) {
      deps.log(`token refused: ${error instanceof Error ? error.message : String(error)}`);
      session = reduceBridgeSession(session, { type: 'disconnect' }).state;
      scheduleReconnect(backoffDelay());
      return;
    }
    if (stopped) return;

    // A new socket: the level is capped at the default until the server sends it on this one.
    deps.dispatcher.onConnect();
    let target: BridgeSocket;
    try {
      target = deps.createSocket(deps.url, { Authorization: `Bearer ${token}` });
    } catch (error) {
      deps.log(`connect failed: ${error instanceof Error ? error.message : String(error)}`);
      session = reduceBridgeSession(session, { type: 'disconnect' }).state;
      scheduleReconnect(backoffDelay());
      return;
    }
    socket = target;
    deps.log(`connecting to ${deps.url}`);
    clearConnectTimer();
    connectTimer = setTimeout(() => {
      deps.log(`not connected after ${CONNECT_TIMEOUT_MS} ms; trying again`);
      target.terminate();
    }, CONNECT_TIMEOUT_MS);

    target.on('open', () => {
      const opened = reduceBridgeSession(session, { type: 'socket_open', hello: deps.hello() });
      session = opened.state;
      void perform(target, opened.effects, null);
    });
    target.on('pong', () => heard(target));
    target.on('message', (data) => {
      onMessage(target, data.toString()).catch((error) => deps.log(`frame handling failed: ${error instanceof Error ? error.message : String(error)}`));
    });
    target.on('error', (error) => {
      deps.log(`socket error: ${error.message}`);
    });
    target.on('close', (code, reason) => {
      clearIdle();
      clearRenew();
      clearProbe();
      clearConnectTimer();
      if (socket === target) socket = null;
      deps.onSocketClosed?.();
      const reasonText = reason.toString();
      deps.log(`disconnected (${code}${reasonText ? ` ${reasonText}` : ''})`);
      const reduction = reduceBridgeSession(session, { type: 'disconnect' });
      session = reduction.state;
      if (stopped || session.status === 'revoked') return;
      if (isSupersededClose(code, reasonText)) {
        // Another daemon connected for this env and the server chose it.
        // Reconnecting would supersede IT and the two would fight forever.
        stopped = true;
        clearReconnect();
        stopWakeCheck();
        deps.log('another daemon took over this environment; not reconnecting');
        deps.onSuperseded();
        return;
      }
      if (!reduction.effects.some((effect) => effect.type === 'schedule_reconnect')) return;
      if (EXPIRED_REASON_RE.test(reasonText)) {
        attempts = 0;
        scheduleReconnect(deps.backoff.expiredRetryMs);
      } else {
        scheduleReconnect(backoffDelay());
      }
    });
  };

  return {
    start() {
      startWakeCheck();
      void connect();
    },
    stop(reason) {
      stopped = true;
      clearReconnect();
      clearIdle();
      clearRenew();
      clearProbe();
      clearConnectTimer();
      stopWakeCheck();
      if (socket !== null) {
        try {
          socket.close(1000, reason);
        } catch {
          // already gone
        }
      }
    },
    status: () => ({ session: session.status, attempts, stopped }),
    push(frame) {
      if (socket === null || session.status !== 'authorized') return;
      send(socket, frame);
    },
    backlog: () => socket?.bufferedAmount ?? 0,
  };
}
