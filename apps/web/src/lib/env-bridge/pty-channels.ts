/**
 * The server end of every LOCAL terminal on this web instance (M2) — the twin
 * of the daemon's `pty-sessions.ts`.
 *
 * OPEN. A terminal is a `grant_pty_open` like any other grant: it goes through
 * `EnvBridgeClient.sendGrant` — `decideSign` (server policy, Stop, revoke, the
 * flag), the audit row BEFORE the frame, the pinned signing key — and its
 * answer is a VERIFIED machine result. The frame carries this instance's
 * ephemeral X25519 key (inside the grant's `argsHash`); the verified
 * `pty_opened` carries the machine's. Only then are the channel keys derived
 * ([D-2], `pty-channel.ts`), and only a channel with keys exists.
 *
 * APPROVAL. A terminal is never durably approvable, so unless the owner
 * pre-approved `pty_open` on the machine the first answer is `ask_pending`.
 * The open then WAITS here, under the machine's challenge id, holding the
 * ephemeral private key: the owner's click (`/api/env-bridge/approvals/[id]`)
 * re-issues the SAME frame — so the same server key — and hands the machine's
 * verified answer to {@link PtyChannelRegistry.completeApproval}, which opens
 * the channel the waiting stream is listening on. A click that lands on
 * another instance is replayed here first (`holderInstanceId`).
 *
 * STREAM. Inbound `pty_data` / `pty_exit` are accepted only on the socket the
 * terminal was opened over, only with a valid MAC and exactly the next `seq`.
 * Any refusal ENDS the terminal (and tells the machine to kill it): a forged
 * byte of terminal output is not something to skip past. Outbound input is
 * chunked to the frame cap, sealed and sent.
 *
 * LIFETIME. A terminal ends when the shell exits, when the stream that asked
 * for it goes away (`close`), when the machine's socket is lost or the env is
 * stopped (`endEnv`) — never by a deadline.
 */
import type { WebSocket } from 'ws';
import { encodeFrame, MAX_PTY_CHUNK_BYTES, type PtyKillSignal } from '@pagespace/lib/env-bridge/frame-codec';
import type { GrantPrincipal } from '@pagespace/lib/env-bridge/grant';
import type { UnsignedGrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import type { MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { acceptPtyFrame, derivePtyChannelKeys, openPtyChannel, sealNextPtyFrame, type HkdfSha256, type HmacSha256, type PtyChannelState, type PtyStreamFrame } from '@pagespace/lib/env-bridge/pty-channel';
import type { LocalPtyEndReason } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { logger } from '@pagespace/lib/logging/logger-config';
import { ASK_PENDING_PREFIX, EnvBridgeError, type EnvBridgeClient } from './bridge-client';
import type { EphemeralX25519 } from './crypto';

/** What the stream that opened a terminal hears. Exactly one `onExit`, always last. */
export interface PtyChannelListener {
  onPending(info: { challengeId: string; expiresAt: number }): void;
  onOpened(sessionId: string): void;
  onData(bytes: Buffer): void;
  onExit(code: number | null, reason: LocalPtyEndReason): void;
}

export interface OpenPtyInput {
  readonly envId: string;
  readonly principal: GrantPrincipal;
  readonly cols: number;
  readonly rows: number;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly listener: PtyChannelListener;
}

export type OpenPtyOutcome = { readonly kind: 'opened'; readonly sessionId: string } | { readonly kind: 'pending'; readonly challengeId: string } | { readonly kind: 'ended'; readonly reason: LocalPtyEndReason };

export interface PtyChannelRegistryDeps {
  readonly client: Pick<EnvBridgeClient, 'sendGrant'>;
  readonly getAuthorizedConnection: (envId: string) => WebSocket | undefined;
  readonly newEphemeral: () => EphemeralX25519;
  readonly hkdf: HkdfSha256;
  readonly hmac: HmacSha256;
  readonly now: () => number;
}

interface Channel {
  readonly envId: string;
  readonly ws: WebSocket;
  state: PtyChannelState;
  readonly listener: PtyChannelListener;
}

interface PendingOpen {
  readonly envId: string;
  readonly frame: Extract<UnsignedGrantFrame, { type: 'grant_pty_open' }>;
  readonly ephemeral: EphemeralX25519;
  readonly listener: PtyChannelListener;
  readonly timer: ReturnType<typeof setTimeout>;
}

let registryLogger: ReturnType<typeof logger.child> | null = null;
function log(): ReturnType<typeof logger.child> {
  registryLogger ??= logger.child({ component: 'env-bridge-pty' });
  return registryLogger;
}

/** A bridge failure, in the closed vocabulary the pane speaks. */
export function endReasonForError(error: unknown): LocalPtyEndReason {
  if (!(error instanceof EnvBridgeError)) return 'error';
  switch (error.kind) {
    case 'not_connected':
      return 'not_connected';
    case 'disconnected':
      return 'disconnected';
    case 'paused':
      return 'paused';
    case 'server_denied':
      return error.detail?.reason === 'revoked' ? 'revoked' : error.detail?.reason === 'paused' ? 'paused' : 'denied';
    default:
      return 'error';
  }
}

/** A machine refusal, in the same vocabulary. */
function endReasonForDenial(reason: string): LocalPtyEndReason {
  if (reason === 'declined') return 'declined';
  if (reason === 'approval_expired') return 'approval_expired';
  // The machine had nowhere to ask its owner that it could trust the answer from.
  if (reason === 'ask_unavailable' || reason === 'approval_unproven') return 'approval_unavailable';
  if (reason === 'paused') return 'paused';
  if (reason === 'op_not_advertised' || reason === 'unsupported') return 'unsupported';
  return 'denied';
}

export class PtyChannelRegistry {
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Map<string, PendingOpen>();

  constructor(private readonly deps: PtyChannelRegistryDeps) {}

  liveCount(): number {
    return this.channels.size;
  }

  /** Open a terminal on the env's machine. Every outcome is also told to the listener (`onExit` for `ended`). */
  async open(input: OpenPtyInput): Promise<OpenPtyOutcome> {
    const ephemeral = this.deps.newEphemeral();
    const frame: Extract<UnsignedGrantFrame, { type: 'grant_pty_open' }> = {
      type: 'grant_pty_open',
      cols: input.cols,
      rows: input.rows,
      ...(input.command !== undefined && { command: input.command }),
      ...(input.args !== undefined && input.args.length > 0 && { args: [...input.args] }),
      ephPub: ephemeral.publicKeyB64,
    };
    let reply: MachineResultFrame;
    try {
      reply = await this.deps.client.sendGrant({ envId: input.envId, frame, principal: input.principal });
    } catch (error) {
      const reason = endReasonForError(error);
      input.listener.onExit(null, reason);
      return { kind: 'ended', reason };
    }
    return this.settle(input.envId, frame, ephemeral, input.listener, reply);
  }

  /**
   * The owner answered a terminal's approval and the click route re-issued the
   * grant: hand the machine's VERIFIED reply to the open waiting on it.
   * @returns whether a waiting terminal took it (false: not a terminal, or not waiting here).
   */
  completeApproval(challengeId: string, reply: MachineResultFrame): boolean {
    const waiting = this.pending.get(challengeId);
    if (waiting === undefined) return false;
    // A proof the machine could not use leaves the question standing (the click route restores it too).
    if (reply.type === 'grant_denied' && reply.reason === 'approval_unproven') return true;
    this.pending.delete(challengeId);
    clearTimeout(waiting.timer);
    void this.settle(waiting.envId, waiting.frame, waiting.ephemeral, waiting.listener, reply);
    return true;
  }

  /** The owner denied a terminal's approval. */
  denyApproval(challengeId: string): boolean {
    const waiting = this.pending.get(challengeId);
    if (waiting === undefined) return false;
    this.pending.delete(challengeId);
    clearTimeout(waiting.timer);
    waiting.listener.onExit(null, 'declined');
    return true;
  }

  private settle(envId: string, frame: PendingOpen['frame'], ephemeral: EphemeralX25519, listener: PtyChannelListener, reply: MachineResultFrame): OpenPtyOutcome {
    if (reply.type === 'pty_opened') return this.attach(envId, ephemeral, listener, reply);
    if (reply.type === 'grant_denied' && reply.reason.startsWith(ASK_PENDING_PREFIX) && reply.pending !== undefined) {
      const challengeId = reply.pending.challengeId;
      const delay = Math.max(0, reply.pending.expiresAt - this.deps.now());
      const timer = setTimeout(() => {
        if (this.pending.get(challengeId)?.listener !== listener) return;
        this.pending.delete(challengeId);
        listener.onExit(null, 'approval_expired');
      }, delay);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
      this.pending.set(challengeId, { envId, frame, ephemeral, listener, timer });
      listener.onPending({ challengeId, expiresAt: reply.pending.expiresAt });
      return { kind: 'pending', challengeId };
    }
    const reason = reply.type === 'grant_denied' ? endReasonForDenial(reply.reason) : 'error';
    listener.onExit(null, reason);
    return { kind: 'ended', reason };
  }

  private attach(envId: string, ephemeral: EphemeralX25519, listener: PtyChannelListener, opened: Extract<MachineResultFrame, { type: 'pty_opened' }>): OpenPtyOutcome {
    const shared = ephemeral.agree(opened.ephPub);
    const keys = shared === null ? null : derivePtyChannelKeys({ grantId: opened.grantId, sessionId: opened.sessionId, serverEphPub: ephemeral.publicKeyB64, machineEphPub: opened.ephPub, sharedSecret: shared, hkdf: this.deps.hkdf });
    const ws = this.deps.getAuthorizedConnection(envId);
    if (keys === null || ws === undefined) {
      // No keys: nothing can be said to the machine on this channel; its terminal dies with the socket or its own exit.
      log().warn('Local terminal opened but could not be attached', { envId, sessionId: opened.sessionId, reason: keys === null ? 'bad_key_exchange' : 'disconnected', action: 'pty_attach_failed' });
      const reason: LocalPtyEndReason = keys === null ? 'channel_error' : 'disconnected';
      listener.onExit(null, reason);
      return { kind: 'ended', reason };
    }
    this.channels.set(opened.sessionId, { envId, ws, state: openPtyChannel({ sessionId: opened.sessionId, keys, sends: 'server_to_machine' }), listener });
    log().info('Local terminal opened', { envId, sessionId: opened.sessionId, grantId: opened.grantId, action: 'pty_opened' });
    listener.onOpened(opened.sessionId);
    return { kind: 'opened', sessionId: opened.sessionId };
  }

  /**
   * A `pty_data` / `pty_exit` arrived on `ws`.
   * @returns what happened to it (for the route's audit).
   */
  handleMachineFrame(ws: WebSocket, frame: Extract<PtyStreamFrame, { type: 'pty_data' | 'pty_exit' }>): 'delivered' | 'ended' | 'dropped_unknown_session' | 'dropped_wrong_socket' | `refused_${string}` {
    const channel = this.channels.get(frame.sessionId);
    if (channel === undefined) return 'dropped_unknown_session';
    if (channel.ws !== ws) return 'dropped_wrong_socket';
    const accepted = acceptPtyFrame(channel.state, frame, this.deps.hmac);
    if (!accepted.verdict.ok) {
      log().error('Local terminal frame failed the channel check — terminal ended', { envId: channel.envId, sessionId: frame.sessionId, frameType: frame.type, reason: accepted.verdict.reason, action: 'pty_frame_refused' });
      this.kill(frame.sessionId, 'SIGKILL');
      this.end(frame.sessionId, null, 'channel_error');
      return `refused_${accepted.verdict.reason}`;
    }
    channel.state = accepted.state;
    if (frame.type === 'pty_data') {
      channel.listener.onData(Buffer.from(frame.dataB64, 'base64'));
      return 'delivered';
    }
    this.end(frame.sessionId, frame.code, 'exited');
    return 'ended';
  }

  private send(sessionId: string, body: Parameters<typeof sealNextPtyFrame>[1]): boolean {
    const channel = this.channels.get(sessionId);
    if (channel === undefined || channel.ws.readyState !== 1) return false;
    const sealed = sealNextPtyFrame(channel.state, body, this.deps.hmac);
    channel.state = sealed.state;
    try {
      channel.ws.send(encodeFrame(sealed.frame));
      return true;
    } catch (error) {
      log().warn('Could not send to a local terminal', { envId: channel.envId, sessionId, error: error instanceof Error ? error.message : String(error), action: 'pty_send_failed' });
      return false;
    }
  }

  /** Keystrokes, split to the frame cap. @returns false when there is no such live terminal here. */
  write(sessionId: string, bytes: Buffer): boolean {
    if (!this.channels.has(sessionId)) return false;
    if (bytes.length === 0) return true;
    for (let offset = 0; offset < bytes.length; offset += MAX_PTY_CHUNK_BYTES) {
      if (!this.send(sessionId, { type: 'pty_input', dataB64: bytes.subarray(offset, offset + MAX_PTY_CHUNK_BYTES).toString('base64') })) return false;
    }
    return true;
  }

  resize(sessionId: string, cols: number, rows: number): boolean {
    return this.send(sessionId, { type: 'pty_resize', cols, rows });
  }

  kill(sessionId: string, signal?: PtyKillSignal): boolean {
    return this.send(sessionId, { type: 'pty_kill', ...(signal !== undefined && { signal }) });
  }

  hasSession(sessionId: string): boolean {
    return this.channels.has(sessionId);
  }

  /** The stream that asked for this terminal went away: hang it up and forget it. */
  close(sessionId: string): void {
    if (!this.channels.has(sessionId)) return;
    this.kill(sessionId, 'SIGHUP');
    this.end(sessionId, null, 'closed');
  }

  /** The stream went away while its terminal was still waiting for approval. */
  abandonPending(listener: PtyChannelListener): void {
    for (const [challengeId, waiting] of this.pending) {
      if (waiting.listener !== listener) continue;
      clearTimeout(waiting.timer);
      this.pending.delete(challengeId);
    }
  }

  private end(sessionId: string, code: number | null, reason: LocalPtyEndReason): void {
    const channel = this.channels.get(sessionId);
    if (channel === undefined) return;
    this.channels.delete(sessionId);
    channel.listener.onExit(code, reason);
  }

  /** The env's socket is gone, or the env was stopped: every terminal on it ends, and every open waiting for approval. @returns how many. */
  endEnv(envId: string, reason: LocalPtyEndReason): number {
    let ended = 0;
    for (const [sessionId, channel] of [...this.channels]) {
      if (channel.envId !== envId) continue;
      this.end(sessionId, null, reason);
      ended += 1;
    }
    for (const [challengeId, waiting] of [...this.pending]) {
      if (waiting.envId !== envId) continue;
      clearTimeout(waiting.timer);
      this.pending.delete(challengeId);
      waiting.listener.onExit(null, reason);
      ended += 1;
    }
    return ended;
  }
}

let singleton: PtyChannelRegistry | null = null;

/** The production registry: the real bridge client, socket registry and crypto; ends an env's terminals when its live socket is lost. */
export async function getPtyChannelRegistry(): Promise<PtyChannelRegistry> {
  if (singleton) return singleton;
  const [{ getEnvBridgeClient }, { getAuthorizedEnvConnection, onEnvConnectionLost }, { createEphemeralX25519, envBridgeHkdf, envBridgeHmac }] = await Promise.all([
    import('./bridge-client'),
    import('@/lib/websocket/ws-env-connections'),
    import('./crypto'),
  ]);
  if (singleton) return singleton;
  const registry = new PtyChannelRegistry({
    client: getEnvBridgeClient(),
    getAuthorizedConnection: getAuthorizedEnvConnection,
    newEphemeral: createEphemeralX25519,
    hkdf: envBridgeHkdf,
    hmac: envBridgeHmac,
    now: () => Date.now(),
  });
  onEnvConnectionLost((envId) => {
    registry.endEnv(envId, 'disconnected');
  });
  singleton = registry;
  return registry;
}

/** The registry if this process ever built one — for paths (Stop, the click) that must not create it just to find nothing. */
export function peekPtyChannelRegistry(): PtyChannelRegistry | null {
  return singleton;
}

export function resetPtyChannelRegistryForTesting(): void {
  singleton = null;
}
