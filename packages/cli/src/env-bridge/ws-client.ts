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

/** The slice of `ws.WebSocket` this module uses; tests supply an EventEmitter. */
export interface BridgeSocket {
  readonly readyState: number;
  /** Bytes handed to `send` and not yet written to the network (`ws.WebSocket#bufferedAmount`). */
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: { toString(): string }) => void): unknown;
  on(event: 'close', listener: (code: number, reason: { toString(): string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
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
export const DEFAULT_FRAME_LIMITS: FrameLimits = { maxFrameBytes: 1024 * 1024 };
/** Renew this long before the session token expires. */
export const SESSION_RENEW_LEAD_MS = 60_000;
/** After a failed renewal, try again this soon (the server closes the socket at expiry if none lands). */
export const SESSION_RENEW_RETRY_MS = 15_000;
/**
 * The longest a renewal's mint may take. A mint has no timeout of its own, and one that stalls past the
 * lead would let the socket expire before its `session_renew` is sent. Bounded like this, a first attempt
 * and one retry (`SESSION_RENEW_RETRY_MS` later) both finish inside `SESSION_RENEW_LEAD_MS`.
 */
export const SESSION_RENEW_MINT_TIMEOUT_MS = 20_000;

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
  const renew = async (target: BridgeSocket) => {
    if (stopped || socket !== target || session.status !== 'authorized') return;
    let minted: string | MintedToken;
    const mintStartedAt = now();
    try {
      minted = await new Promise<string | MintedToken>((resolve, reject) => {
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
    try {
      target.close(1000, 'revoked');
    } catch {
      // already gone
    }
    deps.onRevoked();
  };

  const onMessage = async (target: BridgeSocket, raw: string) => {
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
      const minted = await deps.mintToken();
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

    target.on('open', () => {
      const opened = reduceBridgeSession(session, { type: 'socket_open', hello: deps.hello() });
      session = opened.state;
      void perform(target, opened.effects, null);
      armIdle(target);
    });
    target.on('message', (data) => {
      onMessage(target, data.toString()).catch((error) => deps.log(`frame handling failed: ${error instanceof Error ? error.message : String(error)}`));
    });
    target.on('error', (error) => {
      deps.log(`socket error: ${error.message}`);
    });
    target.on('close', (code, reason) => {
      clearIdle();
      clearRenew();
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
      void connect();
    },
    stop(reason) {
      stopped = true;
      clearReconnect();
      clearIdle();
      clearRenew();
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
