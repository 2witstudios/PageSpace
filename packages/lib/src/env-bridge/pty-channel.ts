/**
 * The PTY channel ([D-2], decided for M2): a terminal on the owner's machine is
 * a SESSION-BOUND channel authenticated by a per-session HMAC, not a stream of
 * per-frame grants.
 *
 * How a session's keys come to exist, end to end:
 *
 * 1. The server mints an ephemeral X25519 key pair and puts the public half
 *    (`ephPub`) in `grant_pty_open`. It is inside the grant's `argsHash`
 *    (`grant-args.ts`), so the grant — signed by the server key the machine
 *    pinned — names the exact key exchange it authorizes.
 * 2. The machine mints its own ephemeral pair and answers with `pty_opened
 *    {grantId, sessionId, ephPub}`, a SIGNED machine result (invariant 7,
 *    `machine-signatures.ts`). The server only derives keys from a
 *    `pty_opened` that verified under the enrolled machine's key.
 * 3. Both ends run X25519 and feed the shared secret through HKDF-SHA256
 *    with a salt that binds the grant, the session and BOTH public keys
 *    ({@link derivePtyChannelKeys}), yielding one key per direction.
 * 4. Every frame after the open carries `seq` (strictly increasing per
 *    direction, starting at 0) and `mac` = HMAC-SHA256 under that
 *    direction's key over the frame's canonical payload
 *    ({@link ptyFrameMacPayload}). A receiver accepts exactly the next `seq`,
 *    so nothing can be injected, dropped, reordered, replayed or moved onto
 *    another session — or turned from data into an exit — without detection.
 *
 * Neither ephemeral private key ever leaves the process that minted it, and
 * the channel keys never travel at all: a party that can read and write the
 * socket but did not hold one of the two private keys can neither forge a
 * frame nor read the key material. (Confidentiality of the stream itself is
 * TLS's job, as for every other frame.)
 *
 * Pure, like everything under `env-bridge/`: the X25519 agreement, HKDF and
 * HMAC primitives are injected, so the daemon and apps/web run the same code
 * and the adversarial matrix in `__tests__/pty-channel.test.ts` is exhaustive.
 */
import type { Frame } from './frame-codec';
import { canonicalizeArgs, constantTimeEqual, decodeBase64 } from './grant';

export const PTY_CHANNEL_KDF_DOMAIN = 'pagespace-env-bridge/pty-channel/v1';
export const PTY_FRAME_MAC_DOMAIN = 'pagespace-env-bridge/pty-frame/v1';

/** Raw X25519 public keys and shared secrets are exactly 32 bytes. */
export const X25519_KEY_BYTES = 32;
const CHANNEL_KEY_BYTES = 32;

/** HKDF-SHA256 (RFC 5869), injected. */
export type HkdfSha256 = (ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) => Uint8Array;
/** HMAC-SHA256, injected. */
export type HmacSha256 = (key: Uint8Array, message: Uint8Array) => Uint8Array;

export type PtyStreamFrame = Extract<Frame, { type: 'pty_data' | 'pty_exit' | 'pty_input' | 'pty_resize' | 'pty_kill' }>;
export type PtyStreamFrameType = PtyStreamFrame['type'];
/** A stream frame before it is sealed: everything but the `mac`. */
export type UnsealedPtyFrame = PtyStreamFrame extends infer F ? (F extends PtyStreamFrame ? Omit<F, 'mac'> : never) : never;

/** Which way a stream frame travels — and so which direction key authenticates it. */
export type PtyDirection = 'machine_to_server' | 'server_to_machine';

const DIRECTION_OF: Readonly<Record<PtyStreamFrameType, PtyDirection>> = {
  pty_data: 'machine_to_server',
  pty_exit: 'machine_to_server',
  pty_input: 'server_to_machine',
  pty_resize: 'server_to_machine',
  pty_kill: 'server_to_machine',
};

export function ptyFrameDirection(type: PtyStreamFrameType): PtyDirection {
  return DIRECTION_OF[type];
}

export function isPtyStreamFrame(frame: Frame): frame is PtyStreamFrame {
  return Object.prototype.hasOwnProperty.call(DIRECTION_OF, frame.type);
}

export interface PtyChannelKeys {
  readonly machineToServer: Uint8Array;
  readonly serverToMachine: Uint8Array;
}

export interface DerivePtyChannelKeysInput {
  readonly grantId: string;
  readonly sessionId: string;
  /** base64 raw X25519 public keys, exactly as they travelled. */
  readonly serverEphPub: string;
  readonly machineEphPub: string;
  /** The X25519 output (the caller ran the agreement with its own private key). */
  readonly sharedSecret: Uint8Array;
  readonly hkdf: HkdfSha256;
}

/** The base64 key, decoded, iff it is a well-formed raw X25519 public key. */
export function decodeX25519PublicKey(value: string): Uint8Array | null {
  const bytes = decodeBase64(value);
  return bytes !== null && bytes.length === X25519_KEY_BYTES ? bytes : null;
}

/**
 * Derive the two direction keys for one session.
 * @returns `null` — never a usable key — if either public key is not a raw
 * 32-byte X25519 key, or the shared secret is not 32 bytes or is all zero (a
 * low-order point: the "agreement" a malicious peer can force, which would
 * leave the keys depending on public data alone).
 */
export function derivePtyChannelKeys(input: DerivePtyChannelKeysInput): PtyChannelKeys | null {
  if (decodeX25519PublicKey(input.serverEphPub) === null || decodeX25519PublicKey(input.machineEphPub) === null) return null;
  if (input.sharedSecret.length !== X25519_KEY_BYTES || input.sharedSecret.every((byte) => byte === 0)) return null;
  if (input.grantId.length === 0 || input.sessionId.length === 0) return null;
  const salt = canonicalizeArgs({
    domain: PTY_CHANNEL_KDF_DOMAIN,
    grantId: input.grantId,
    sessionId: input.sessionId,
    serverEphPub: input.serverEphPub,
    machineEphPub: input.machineEphPub,
  });
  const info = (direction: PtyDirection) => new TextEncoder().encode(`${PTY_CHANNEL_KDF_DOMAIN}/${direction}`);
  return {
    machineToServer: input.hkdf(input.sharedSecret, salt, info('machine_to_server'), CHANNEL_KEY_BYTES),
    serverToMachine: input.hkdf(input.sharedSecret, salt, info('server_to_machine'), CHANNEL_KEY_BYTES),
  };
}

/**
 * The bytes a stream frame's MAC covers: the domain and EVERY field but the
 * MAC itself, in canonical key order, with an omitted optional as `null` — so
 * "absent" and "empty" never collide, and an envelope extra (stripped by the
 * codec) can never change what was authenticated.
 */
export function ptyFrameMacPayload(frame: UnsealedPtyFrame | PtyStreamFrame): Uint8Array {
  const base = { domain: PTY_FRAME_MAC_DOMAIN, type: frame.type, sessionId: frame.sessionId, seq: frame.seq };
  switch (frame.type) {
    case 'pty_data':
    case 'pty_input':
      return canonicalizeArgs({ ...base, dataB64: frame.dataB64 });
    case 'pty_exit':
      return canonicalizeArgs({ ...base, code: frame.code });
    case 'pty_resize':
      return canonicalizeArgs({ ...base, cols: frame.cols, rows: frame.rows });
    case 'pty_kill':
      return canonicalizeArgs({ ...base, signal: frame.signal ?? null });
  }
}

function keyFor(keys: PtyChannelKeys, type: PtyStreamFrameType): Uint8Array {
  return ptyFrameDirection(type) === 'machine_to_server' ? keys.machineToServer : keys.serverToMachine;
}

function macOf(frame: UnsealedPtyFrame | PtyStreamFrame, keys: PtyChannelKeys, hmac: HmacSha256): string {
  return Buffer.from(hmac(keyFor(keys, frame.type), ptyFrameMacPayload(frame))).toString('base64');
}

/** Attach the MAC for `frame` under its direction's key. */
export function sealPtyFrame(frame: UnsealedPtyFrame, keys: PtyChannelKeys, hmac: HmacSha256): PtyStreamFrame {
  return { ...frame, mac: macOf(frame, keys, hmac) } as PtyStreamFrame;
}

export type PtyFrameDenyReason = 'wrong_session' | 'malformed' | 'bad_mac' | 'out_of_order';
export type PtyFrameVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: PtyFrameDenyReason };

export interface VerifyPtyFrameInput {
  readonly frame: PtyStreamFrame;
  /** The session this receiver holds keys for. */
  readonly sessionId: string;
  readonly keys: PtyChannelKeys;
  /** The only `seq` acceptable next in this frame's direction. */
  readonly expectedSeq: number;
  readonly hmac: HmacSha256;
}

/**
 * Authenticate one inbound stream frame. Deny order is fixed:
 * wrong_session → malformed (mac not base64) → bad_mac → out_of_order. The MAC
 * is checked BEFORE the sequence so a forged frame learns nothing about where
 * the stream is; a genuine frame at the wrong position (a replay, a drop, a
 * reorder) is `out_of_order`, and the receiver should end the session rather
 * than resynchronise — a gap in a terminal stream is not recoverable.
 */
export function verifyPtyFrame(input: VerifyPtyFrameInput): PtyFrameVerdict {
  if (input.frame.sessionId !== input.sessionId) return { ok: false, reason: 'wrong_session' };
  if (decodeBase64(input.frame.mac) === null) return { ok: false, reason: 'malformed' };
  let expected: string;
  try {
    expected = macOf(input.frame, input.keys, input.hmac);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!constantTimeEqual(expected, input.frame.mac)) return { ok: false, reason: 'bad_mac' };
  if (input.frame.seq !== input.expectedSeq) return { ok: false, reason: 'out_of_order' };
  return { ok: true };
}

/**
 * One end of an open channel: its keys and the next `seq` in each direction.
 * Immutable — {@link sealNextPtyFrame} and {@link acceptPtyFrame} return the
 * successor state, so a refused frame can never advance it.
 */
export interface PtyChannelState {
  readonly sessionId: string;
  readonly keys: PtyChannelKeys;
  /** The direction this end SENDS. */
  readonly sends: PtyDirection;
  readonly nextSendSeq: number;
  readonly nextRecvSeq: number;
}

export function openPtyChannel(input: { sessionId: string; keys: PtyChannelKeys; sends: PtyDirection }): PtyChannelState {
  return { sessionId: input.sessionId, keys: input.keys, sends: input.sends, nextSendSeq: 0, nextRecvSeq: 0 };
}

type UnsealedWithoutSeq = UnsealedPtyFrame extends infer F ? (F extends UnsealedPtyFrame ? Omit<F, 'seq' | 'sessionId'> : never) : never;

/**
 * Seal the next outbound frame: stamps this channel's session and next `seq`.
 * @throws if the frame type travels the OTHER way — a programming error, never input-driven.
 */
export function sealNextPtyFrame(state: PtyChannelState, body: UnsealedWithoutSeq, hmac: HmacSha256): { state: PtyChannelState; frame: PtyStreamFrame } {
  if (ptyFrameDirection(body.type) !== state.sends) throw new Error(`pty-channel: ${body.type} does not travel ${state.sends}`);
  const frame = sealPtyFrame({ ...body, sessionId: state.sessionId, seq: state.nextSendSeq } as UnsealedPtyFrame, state.keys, hmac);
  return { state: { ...state, nextSendSeq: state.nextSendSeq + 1 }, frame };
}

/** Verify the next inbound frame; only an accepted frame advances the receive counter. A frame of the sending direction is `wrong_session`-class misuse and refused as `bad_mac` would be — it can never verify under the receive key. */
export function acceptPtyFrame(state: PtyChannelState, frame: PtyStreamFrame, hmac: HmacSha256): { state: PtyChannelState; verdict: PtyFrameVerdict } {
  if (ptyFrameDirection(frame.type) === state.sends) return { state, verdict: { ok: false, reason: 'bad_mac' } };
  const verdict = verifyPtyFrame({ frame, sessionId: state.sessionId, keys: state.keys, expectedSeq: state.nextRecvSeq, hmac });
  return verdict.ok ? { state: { ...state, nextRecvSeq: state.nextRecvSeq + 1 }, verdict } : { state, verdict };
}
