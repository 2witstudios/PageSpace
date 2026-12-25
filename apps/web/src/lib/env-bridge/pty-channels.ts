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
 * EARLY FRAMES. The machine may send a terminal's first output (or its exit)
 * in the same socket read as `pty_opened`, and the route can hand that frame
 * over before the open's continuation has attached the channel. While an open
 * is in flight on that socket (or waits there for its owner's click), such
 * frames are HELD, briefly and within a byte budget, and delivered in order
 * the moment the channel attaches — dropping one would fail the next frame's
 * exact `seq` check and end a healthy terminal. With nothing opening, a frame
 * for an unknown session is dropped (and the route audits it) as before.
 *
 * LIFETIME. A terminal ends when the shell exits, when the stream that asked
 * for it goes away (`abandon`), when the machine's socket is lost or the env
 * is stopped (`endEnv`) — never by a deadline. A stream that goes away while
 * its open is still in flight, or still waiting for approval, is remembered:
 * whatever the machine answers later is attached only to be hung up, so no
 * shell is left running on the owner's computer with nobody to end it.
 */
import type { WebSocket } from 'ws';
import { encodeFrame, MAX_PTY_CHUNK_BYTES, type PtyKillSignal } from '@pagespace/lib/env-bridge/frame-codec';
import type { GrantPrincipal } from '@pagespace/lib/env-bridge/grant';
import type { UnsignedGrantFrame } from '@pagespace/lib/env-bridge/grant-args';
import type { MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { acceptPtyFrame, derivePtyChannelKeys, openPtyChannel, sealNextPtyFrame, type HkdfSha256, type HmacSha256, type PtyChannelState, type PtyStreamFrame } from '@pagespace/lib/env-bridge/pty-channel';
import type { LocalPtyEndReason } from '@pagespace/lib/agent-workspaces/local-pty-contract';
import { DESKTOP_PERMISSION_DENIED } from '@pagespace/lib/env-bridge/desktop-pairing';
import { logger } from '@pagespace/lib/logging/logger-config';
import { ASK_PENDING_PREFIX, EnvBridgeError, type EnvBridgeClient } from './bridge-client';
import type { EphemeralX25519 } from './crypto';

/** What the stream that opened a terminal hears. Exactly one `onExit`, always last. */
export interface PtyChannelListener {
  onPending(info: { challengeId: string; expiresAt: number }): void;
  /** `approved`: the owner was asked about this terminal, by a click here or by a grant that made the machine ask. */
  onOpened(sessionId: string, approved: boolean): void;
  onData(bytes: Buffer): void;
  onExit(code: number | null, reason: LocalPtyEndReason): void;
}

export interface OpenPtyInput {
  readonly envId: string;
  readonly principal: GrantPrincipal;
  readonly authorizeAssistantRequest?: () => Promise<boolean>;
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

/** Frames that arrived before their channel attached (see EARLY FRAMES). */
interface EarlyFrames {
  readonly ws: WebSocket;
  readonly frames: Array<Extract<PtyStreamFrame, { type: 'pty_data' | 'pty_exit' }>>;
  bytes: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** How long an early frame waits for its channel; the attach is microtasks away, so this only bounds a frame for a session that never attaches. */
export const EARLY_FRAME_TTL_MS = 10_000;
/** The most early-frame bytes held for one session, and the most sessions held at once. */
export const MAX_EARLY_FRAME_BYTES = 1024 * 1024;
export const MAX_EARLY_SESSIONS = 8;
/** The most early frames held for one session, and what each frame costs against the byte budget whatever its payload (an empty frame is not free to keep). */
export const MAX_EARLY_FRAMES_PER_SESSION = 64;
const EARLY_FRAME_OVERHEAD_BYTES = 256;
/** How many just-ended session ids are remembered, so their trailing output is dropped rather than held as "early". */
const RECENTLY_ENDED_LIMIT = 256;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
}

interface PendingOpen {
  readonly envId: string;
  readonly frame: Extract<UnsignedGrantFrame, { type: 'grant_pty_open' }>;
  readonly ephemeral: EphemeralX25519;
  readonly listener: PtyChannelListener;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Clicks whose re-issued grant is on its way to the machine right now (`beginAnswer` … `endAnswer`). */
  answering: number;
  /** The question expired while a click was in flight: kept only so that click's late open can be hung up. */
  expired: boolean;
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
    case DESKTOP_PERMISSION_DENIED:
      return error.kind;
    case 'not_connected':
      return 'not_connected';
    case 'disconnected':
      return 'disconnected';
    case 'paused':
      return 'paused';
    case 'assistant_access_denied':
      return 'denied';
    case 'server_denied':
      return error.detail?.reason === 'revoked' ? 'revoked' : error.detail?.reason === 'paused' ? 'paused' : 'denied';
    default:
      return 'error';
  }
}

/** A machine refusal, in the same vocabulary. */
function endReasonForDenial(reason: string): LocalPtyEndReason {
  if (reason === DESKTOP_PERMISSION_DENIED) return reason;
  if (reason === 'declined') return 'declined';
  if (reason === 'approval_expired') return 'approval_expired';
  // A daemon that predates one-click approvals could not USE the click (it answers `approval_unproven`): the
  // person is told to update PageSpace on that computer, which is a different advice from the next one.
  if (reason === 'approval_unproven') return 'approval_unproven';
  // The machine had nowhere to ask its owner (no terminal, no challenge store).
  if (reason === 'ask_unavailable') return 'approval_unavailable';
  if (reason === 'paused') return 'paused';
  if (reason === 'op_not_advertised' || reason === 'unsupported') return 'unsupported';
  return 'denied';
}

/**
 * The machine answered a click without spending its challenge, so the question stands (LEN-17):
 * `approval_unproven` (a daemon that predates one-click approvals) and `approval_mismatch` (the
 * daemon spends its challenge only on a verified allow). Not `approval_expired`: the machine says
 * the question is dead. ONE rule for the click route and a waiting terminal, so a restored
 * question never leaves its terminal settled — and a later allow opening a shell nobody reads.
 */
export function approvalQuestionStands(reply: MachineResultFrame): boolean {
  return reply.type === 'grant_denied' && (reply.reason === 'approval_unproven' || reply.reason === 'approval_mismatch');
}

export class PtyChannelRegistry {
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Map<string, PendingOpen>();
  private readonly early = new Map<string, EarlyFrames>();
  /** Listeners whose stream has gone away: anything that opens for them now is hung up at once. */
  private readonly abandoned = new WeakSet<PtyChannelListener>();
  /** Opens in flight per socket — the only time a frame for an unknown session may be a terminal about to attach. */
  private readonly opening = new Map<WebSocket, number>();
  /** Sessions this registry ended (insertion-ordered, bounded): a shell still printing after its hang-up is not a terminal about to attach. */
  private readonly recentlyEnded = new Set<string>();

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
    // Counted until the answer has been settled (and any early frames delivered), not just until it arrives.
    const ws = this.deps.getAuthorizedConnection(input.envId);
    this.countOpening(ws, 1);
    try {
      let reply: MachineResultFrame;
      let approvalRequired = false;
      try {
        reply = await this.deps.client.sendGrant({
          envId: input.envId, frame, principal: input.principal,
          onSigned: (signed) => { approvalRequired = signed.approvalRequired; },
          ...(input.authorizeAssistantRequest && { assistant: true, authorizeAssistantRequest: input.authorizeAssistantRequest }),
        });
      } catch (error) {
        const reason = endReasonForError(error);
        input.listener.onExit(null, reason);
        return { kind: 'ended', reason };
      }
      return this.settle(input.envId, frame, ephemeral, input.listener, reply, approvalRequired);
    } finally {
      this.countOpening(ws, -1);
    }
  }

  private countOpening(ws: WebSocket | undefined, delta: 1 | -1): void {
    if (ws === undefined) return;
    const next = (this.opening.get(ws) ?? 0) + delta;
    if (next > 0) this.opening.set(ws, next);
    else this.opening.delete(ws);
  }

  /** Could a terminal still attach on `ws`? An open is in flight on it, or one waits there for its owner's click (whose re-issue answers on this socket). */
  private expectsOpen(ws: WebSocket): boolean {
    if (this.opening.has(ws)) return true;
    for (const waiting of this.pending.values()) {
      // An approval kept only so a late click can be hung up opens nothing anyone will read.
      if (!this.abandoned.has(waiting.listener) && this.deps.getAuthorizedConnection(waiting.envId) === ws) return true;
    }
    return false;
  }

  /**
   * The owner answered a terminal's approval and the click route re-issued the
   * grant: hand the machine's VERIFIED reply to the open waiting on it.
   * `restored` is whether the click route actually put the question back; when it is not given, a
   * reply that leaves the question standing (`approvalQuestionStands`) is taken as restored.
   * @returns whether a waiting terminal took it (false: not a terminal, or not waiting here).
   */
  completeApproval(challengeId: string, reply: MachineResultFrame, options: { readonly restored?: boolean } = {}): boolean {
    const waiting = this.pending.get(challengeId);
    if (waiting === undefined) return false;
    // A click the machine did not spend, whose question the route restored, leaves it standing: this
    // terminal keeps waiting for the next answer. A question that was NOT restored (it expired in
    // flight, or the bounded store had no room) is lost: the terminal settles with the refusal now,
    // as the card does, instead of waiting for its timer.
    if (options.restored ?? approvalQuestionStands(reply)) return true;
    this.pending.delete(challengeId);
    clearTimeout(waiting.timer);
    void this.settle(waiting.envId, waiting.frame, waiting.ephemeral, waiting.listener, reply, true);
    return true;
  }

  /**
   * A click is re-issuing this terminal's grant: until `endAnswer`, the question's key exchange is
   * kept even past its expiry, so a machine that accepted the click in time but answers late still
   * reaches `completeApproval` — which, the question having expired, hangs the shell up.
   * @returns whether a terminal waits on this challenge here.
   */
  beginAnswer(challengeId: string): boolean {
    const waiting = this.pending.get(challengeId);
    if (waiting === undefined) return false;
    waiting.answering += 1;
    return true;
  }

  /** The click's re-issue settled (answered, refused or failed). An expired question with no click left in flight is forgotten. */
  endAnswer(challengeId: string): void {
    const waiting = this.pending.get(challengeId);
    if (waiting === undefined) return;
    waiting.answering = Math.max(0, waiting.answering - 1);
    if (waiting.expired && waiting.answering === 0) this.pending.delete(challengeId);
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

  private settle(envId: string, frame: PendingOpen['frame'], ephemeral: EphemeralX25519, listener: PtyChannelListener, reply: MachineResultFrame, approved: boolean): OpenPtyOutcome {
    if (reply.type === 'pty_opened') return this.attach(envId, ephemeral, listener, reply, approved);
    if (reply.type === 'grant_denied' && reply.reason.startsWith(ASK_PENDING_PREFIX) && reply.pending !== undefined) {
      const challengeId = reply.pending.challengeId;
      const delay = Math.max(0, reply.pending.expiresAt - this.deps.now());
      const timer = setTimeout(() => {
        const waiting = this.pending.get(challengeId);
        if (waiting?.listener !== listener) return;
        if (waiting.answering > 0) {
          // A click is still on its way: its answer may yet open a shell, which must then be hung up.
          waiting.expired = true;
          this.abandoned.add(listener);
        } else {
          this.pending.delete(challengeId);
        }
        listener.onExit(null, 'approval_expired');
      }, delay);
      unrefTimer(timer);
      this.pending.set(challengeId, { envId, frame, ephemeral, listener, timer, answering: 0, expired: false });
      listener.onPending({ challengeId, expiresAt: reply.pending.expiresAt });
      return { kind: 'pending', challengeId };
    }
    const reason = reply.type === 'grant_denied' ? endReasonForDenial(reply.reason) : 'error';
    listener.onExit(null, reason);
    return { kind: 'ended', reason };
  }

  private attach(envId: string, ephemeral: EphemeralX25519, listener: PtyChannelListener, opened: Extract<MachineResultFrame, { type: 'pty_opened' }>, approved: boolean): OpenPtyOutcome {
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
    if (this.abandoned.has(listener)) {
      // The stream gave up while this open (or its approval) was in flight: hang the new shell up rather than leave it running.
      log().info('Local terminal opened after its stream went away — hung up', { envId, sessionId: opened.sessionId, grantId: opened.grantId, action: 'pty_opened_abandoned' });
      this.dropEarly(opened.sessionId);
      this.close(opened.sessionId);
      return { kind: 'ended', reason: 'closed' };
    }
    log().info('Local terminal opened', { envId, sessionId: opened.sessionId, grantId: opened.grantId, action: 'pty_opened' });
    listener.onOpened(opened.sessionId, approved);
    this.deliverEarly(opened.sessionId, ws);
    return { kind: 'opened', sessionId: opened.sessionId };
  }

  /** Hold a frame whose channel has not attached yet. @returns false when it is over budget (and dropped). */
  private holdEarly(ws: WebSocket, frame: EarlyFrames['frames'][number]): boolean {
    const size = EARLY_FRAME_OVERHEAD_BYTES + (frame.type === 'pty_data' ? frame.dataB64.length : 0);
    let held = this.early.get(frame.sessionId);
    if (held === undefined) {
      if (this.early.size >= MAX_EARLY_SESSIONS) return false;
      const sessionId = frame.sessionId;
      const timer = setTimeout(() => {
        if (this.early.delete(sessionId)) log().warn('Early local terminal frames expired without a channel', { sessionId, action: 'pty_early_frames_expired' });
      }, EARLY_FRAME_TTL_MS);
      unrefTimer(timer);
      held = { ws, frames: [], bytes: 0, timer };
      this.early.set(sessionId, held);
    }
    if (held.ws !== ws || held.frames.length >= MAX_EARLY_FRAMES_PER_SESSION || held.bytes + size > MAX_EARLY_FRAME_BYTES) return false;
    held.frames.push(frame);
    held.bytes += size;
    return true;
  }

  private dropEarly(sessionId: string): EarlyFrames | undefined {
    const held = this.early.get(sessionId);
    if (held === undefined) return undefined;
    clearTimeout(held.timer);
    this.early.delete(sessionId);
    return held;
  }

  /** Replay the frames that beat the attach, in arrival order, through the same checks as any other frame. */
  private deliverEarly(sessionId: string, ws: WebSocket): void {
    const held = this.dropEarly(sessionId);
    if (held === undefined || held.ws !== ws) return;
    for (const frame of held.frames) {
      if (!this.channels.has(sessionId)) return;
      this.handleMachineFrame(ws, frame);
    }
  }

  /**
   * A `pty_data` / `pty_exit` arrived on `ws`.
   * @returns what happened to it (for the route's audit).
   */
  handleMachineFrame(ws: WebSocket, frame: Extract<PtyStreamFrame, { type: 'pty_data' | 'pty_exit' }>): 'delivered' | 'ended' | 'held' | 'dropped_unknown_session' | 'dropped_wrong_socket' | `refused_${string}` {
    const channel = this.channels.get(frame.sessionId);
    // Possibly a frame that beat its `pty_opened` attach (EARLY FRAMES): held, and judged once the channel exists.
    if (channel === undefined) return !this.recentlyEnded.has(frame.sessionId) && this.expectsOpen(ws) && this.holdEarly(ws, frame) ? 'held' : 'dropped_unknown_session';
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

  /**
   * The stream that asked for a terminal went away: hang up its live terminal,
   * and remember the listener so an open still in flight — or still waiting
   * for the owner's approval — is hung up the moment the machine answers. A
   * waiting approval is KEPT until it expires for exactly that reason: it
   * holds the key exchange a late click needs to end the shell it opens.
   */
  abandon(listener: PtyChannelListener): void {
    this.abandoned.add(listener);
    for (const [sessionId, channel] of [...this.channels]) {
      if (channel.listener === listener) this.close(sessionId);
    }
  }

  private end(sessionId: string, code: number | null, reason: LocalPtyEndReason): void {
    const channel = this.channels.get(sessionId);
    if (channel === undefined) return;
    this.channels.delete(sessionId);
    this.recentlyEnded.add(sessionId);
    if (this.recentlyEnded.size > RECENTLY_ENDED_LIMIT) this.recentlyEnded.delete(this.recentlyEnded.values().next().value!);
    channel.listener.onExit(code, reason);
  }

  /**
   * A bridge socket closed — ANY socket, live or superseded: every terminal on it ends. `endEnv` covers
   * the env's live socket; this also covers one a reconnect superseded, whose close fires no "lost"
   * event, and whose terminals the machine has already killed. @returns how many.
   */
  endSocket(ws: WebSocket, reason: LocalPtyEndReason): number {
    let ended = 0;
    for (const [sessionId, channel] of [...this.channels]) {
      if (channel.ws !== ws) continue;
      this.end(sessionId, null, reason);
      ended += 1;
    }
    return ended;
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

