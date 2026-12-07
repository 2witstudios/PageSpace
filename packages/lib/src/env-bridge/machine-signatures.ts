/**
 * The bytes each side signs on the bridge, defined ONCE so the daemon (which
 * produces them) and the socket route (which verifies them) agree by
 * construction rather than by convention:
 *
 * - **hello** (machine → server, invariant 2): the first frame on every
 *   socket, signed by the machine key pinned at enrollment. Covers
 *   `{envId, capabilities, policyDigest, daemonEpoch, approvals}` — so a captured hello cannot be
 *   replayed for another env, and neither the advertised capabilities, the
 *   policy digest nor the approvals the machine says it holds (LEN-36) can be
 *   altered in flight.
 * - **result** (machine → server, invariant 7): every `exec_result`,
 *   `fs_read_result`, `fs_write_result`, `grant_denied` and (GA wave 2)
 *   `approval_revoke_result` is signed over `{grantId, resultHash}` — the
 *   binding id is the grant, or the namespaced approval id for an ack
 *   (`machineResultBindingId`) — where `resultHash` covers EVERY payload
 *   field of the frame (`resultHashForFrame`). A result cannot be moved onto another
 *   grant, and no field of it can be edited between the machine and the agent.
 * - **revoke** (server → machine, invariant 8): signed over
 *   `{envId, enrollmentId, keyId, issuedAt}` — a revoke for one enrollment
 *   cannot revoke another, and it must be signed by the key that enrollment
 *   pinned (`keyId`), so a rotated-out key cannot be used to revoke.
 * - **pause** (server → machine, GA wave 3 — STOP): signed under its own
 *   domain over `{envId, enrollmentId, keyId, issuedAt, pausedAt}`; the
 *   machine acks with a signed `pause_result` bound to
 *   `pause:<envId>:<pausedAt>`.
 * - **access_level** (server → machine, LEN-8): signed under its own domain
 *   over `{envId, enrollmentId, keyId, issuedAt, level}` — the computer's
 *   access level as PageSpace stores it, sent on every hello and on every
 *   change; the machine acks with a signed `access_level_result` bound to
 *   `access-level:<envId>:<issuedAt>`.
 *
 * Every encoding is domain-separated (a fixed leading `domain` string) and
 * built from the TYPED value in a fixed key order, so insertion order can never
 * change the signed message and a signature over one message type can never
 * verify as another.
 *
 * **PTY ([D-2], decided — M2):** `pty_opened` answers a grant, so it is a
 * signed result like the rest, and its payload carries the machine's
 * ephemeral X25519 key. Every frame AFTER the open (`pty_data`, `pty_exit`,
 * `pty_input`, `pty_resize`, `pty_kill`) is authenticated by the per-session
 * HMAC `pty-channel.ts` derives from that exchange — a session-bound channel,
 * not per-frame grants. `pong` stays unsigned (it carries nothing).
 *
 * Pure: the Ed25519 `verify` and the `hash` primitives are injected.
 */
import type { Frame } from './frame-codec';
import type { HelloFrame } from './bridge-session';
import type { AccessLevel } from './access-level';
import { canonicalHeldApprovals } from './held-approvals';
import { canonicalizeArgs, constantTimeEqual, decodeBase64, type Ed25519Verify, type HashBytes } from './grant';

export const HELLO_SIGNING_DOMAIN = 'pagespace-env-bridge/hello/v1';
export const RESULT_SIGNING_DOMAIN = 'pagespace-env-bridge/result/v1';
export const REVOKE_SIGNING_DOMAIN = 'pagespace-env-bridge/revoke/v1';
/** A revoke of ONE durable approval (GA wave 2): its own domain, so an approval revoke can never be replayed as an enrollment revoke by dropping the id, nor the reverse. */
export const REVOKE_APPROVAL_SIGNING_DOMAIN = 'pagespace-env-bridge/revoke-approval/v1';
/** STOP (GA wave 3): its own domain, so a pause can never be replayed as a revoke (of anything) nor a revoke as a pause. */
export const PAUSE_SIGNING_DOMAIN = 'pagespace-env-bridge/pause/v1';
/**
 * The computer's access level (LEN-8): its own domain, so a level can never be
 * replayed as a pause or a revoke, nor either of those as a level. A level
 * update is the one frame that can WIDEN what a machine pre-approves (to Full
 * access), which is exactly why it is signed under the key the enrollment
 * pinned and bound to the enrollment, the key id and the issue time.
 *
 * The signature carries no clock: freshness is the DAEMON's rule, and it is a
 * rule about RAISING. An update older than the newest one seen may not raise
 * the level; one that lowers it is applied whatever its age, because a
 * correctly signed lower level can only make the machine ask more or run less.
 * (Refusing it left the machine above the level the owner set whenever a
 * server replica's clock was behind the last one's.)
 */
export const ACCESS_LEVEL_SIGNING_DOMAIN = 'pagespace-env-bridge/access-level/v1';

export type { HelloFrame };
export type RevokeFrame = Extract<Frame, { type: 'revoke' }>;
export type PauseFrame = Extract<Frame, { type: 'pause' }>;
export type AccessLevelFrame = Extract<Frame, { type: 'access_level' }>;
export type MachineResultFrame = Extract<Frame, { type: 'exec_result' | 'fs_read_result' | 'fs_write_result' | 'grant_denied' | 'approval_revoke_result' | 'pause_result' | 'access_level_result' | 'pty_opened' }>;
export type MachineResultFrameType = MachineResultFrame['type'];

/** The machine frames that answer a grant or a server-signed update and therefore MUST be signed (invariant 7). */
export const MACHINE_RESULT_FRAME_TYPES: ReadonlySet<MachineResultFrameType> = new Set<MachineResultFrameType>(['exec_result', 'fs_read_result', 'fs_write_result', 'grant_denied', 'approval_revoke_result', 'pause_result', 'access_level_result', 'pty_opened']);

/** The correlation id an approval-revoke ack is bound to — namespaced so it can never collide with a grant id. */
export function approvalRevokeBindingId(approvalId: string): string {
  return `approval-revoke:${approvalId}`;
}

/** The correlation id a pause ack is bound to (GA wave 3): the env AND the pause it answers, so a stale ack for an earlier pause matches nothing. */
export function pauseBindingId(envId: string, pausedAt: number): string {
  return `pause:${envId}:${pausedAt}`;
}

/** The correlation id an access-level ack is bound to (LEN-8): the env AND the update it answers, so a late ack for an earlier update matches nothing. */
export function accessLevelBindingId(envId: string, issuedAt: number): string {
  return `access-level:${envId}:${issuedAt}`;
}
/**
 * What a machine result is BOUND to in its signature and correlated by on
 * the server: the grant it answers, or — for an approval-revoke ack (GA
 * wave 2), a pause ack (GA wave 3) or an access-level ack (LEN-8) — the
 * namespaced id.
 */
export function machineResultBindingId(frame: MachineResultFrame): string {
  if (frame.type === 'approval_revoke_result') return approvalRevokeBindingId(frame.approvalId);
  if (frame.type === 'pause_result') return pauseBindingId(frame.envId, frame.pausedAt);
  if (frame.type === 'access_level_result') return accessLevelBindingId(frame.envId, frame.issuedAt);
  return frame.grantId;
}

export function isMachineResultFrame(frame: Frame): frame is MachineResultFrame {
  return (MACHINE_RESULT_FRAME_TYPES as ReadonlySet<string>).has(frame.type);
}

export type MachineSignatureDenyReason = 'wrong_env' | 'bad_signature' | 'malformed';
export type MachineSignatureVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: MachineSignatureDenyReason };

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

// ---- hello -----------------------------------------------------------------

/** Canonical bytes the machine signs for its hello; rebuilt field by field from the typed value. */
export function encodeHelloForSigning(hello: Pick<HelloFrame, 'envId' | 'capabilities' | 'policyDigest' | 'daemonEpoch' | 'approvals'>): Uint8Array {
  return encode({
    domain: HELLO_SIGNING_DOMAIN,
    envId: hello.envId,
    capabilities: {
      shell: hello.capabilities.shell,
      pty: hello.capabilities.pty,
      fs: hello.capabilities.fs,
      checkpoint: hello.capabilities.checkpoint,
    },
    policyDigest: hello.policyDigest,
    // The daemon's process epoch is a fact the MACHINE attests: under the signature, so the server may act on it.
    daemonEpoch: hello.daemonEpoch,
    // What the machine holds (LEN-36): signed, so no relay can add, drop or edit an entry the approvals list shows.
    approvals: canonicalHeldApprovals(hello.approvals),
  });
}

export interface VerifyHelloInput {
  readonly hello: HelloFrame;
  /** The env the socket was authenticated for (URL + token); a hello for any other env is refused before crypto. */
  readonly expectedEnvId: string;
  /** The machine public key pinned at enrollment (SPKI DER). */
  readonly machinePublicKey: Uint8Array;
  readonly verify: Ed25519Verify;
}

/** Deny order: wrong_env → malformed (signature not base64) → bad_signature. */
export function verifyHello(input: VerifyHelloInput): MachineSignatureVerdict {
  if (input.hello.envId !== input.expectedEnvId) return { ok: false, reason: 'wrong_env' };
  const signature = decodeBase64(input.hello.sig);
  if (signature === null) return { ok: false, reason: 'malformed' };
  return safeVerify(input.verify, encodeHelloForSigning(input.hello), signature, input.machinePublicKey);
}

// ---- results ---------------------------------------------------------------

/**
 * The fixed field set `resultHash` covers, per result type. Every field, every
 * time: an optional the frame omitted is `null`, never a missing key, so
 * "absent" hashes identically on both sides and distinctly from "empty".
 */
export function resultPayloadForFrame(frame: MachineResultFrame): Record<string, unknown> {
  switch (frame.type) {
    case 'exec_result':
      // `remembered` (LEN-29) is signed: the server mirrors an approval only when the machine says it stored one.
      return { type: frame.type, grantId: frame.grantId, exitCode: frame.exitCode, stdoutB64: frame.stdoutB64, stderrB64: frame.stderrB64, truncated: frame.truncated, remembered: frame.remembered ?? null };
    case 'fs_read_result':
      return { type: frame.type, grantId: frame.grantId, found: frame.found, contentB64: frame.contentB64 ?? null, remembered: frame.remembered ?? null };
    case 'fs_write_result':
      return { type: frame.type, grantId: frame.grantId, ok: frame.ok, error: frame.error ?? null, remembered: frame.remembered ?? null };
    case 'grant_denied':
      // `pending` (a frozen request awaiting a chat click, GA wave 2) is
      // signed too: the card renders what the MACHINE said it froze.
      return { type: frame.type, grantId: frame.grantId, reason: frame.reason, pending: frame.pending ?? null };
    case 'approval_revoke_result':
      // The ack covers the id AND the count: the server may only claim what the machine signed.
      return { type: frame.type, approvalId: frame.approvalId, removed: frame.removed };
    case 'pause_result':
      // The env, the pause it answers, and how many process groups died: the server may only claim what the machine signed.
      return { type: frame.type, envId: frame.envId, pausedAt: frame.pausedAt, killed: frame.killed };
    case 'access_level_result':
      // The update it answers, the level sent, the level the machine EFFECTIVELY applies, and whether it applied this one: the server may only claim what the machine signed.
      return { type: frame.type, envId: frame.envId, issuedAt: frame.issuedAt, level: frame.level, effectiveLevel: frame.effectiveLevel, applied: frame.applied };
    case 'pty_opened':
      // The session id AND the machine's half of the key exchange ([D-2]): a key swapped in flight fails here, before any channel key is derived from it.
      return { type: frame.type, grantId: frame.grantId, sessionId: frame.sessionId, ephPub: frame.ephPub };
  }
}

/** `hash(canonicalizeArgs(resultPayloadForFrame(frame)))` — what the signature's `resultHash` must equal. */
export function resultHashForFrame(frame: MachineResultFrame, hash: HashBytes): string {
  return hash(canonicalizeArgs(resultPayloadForFrame(frame)));
}

/** Canonical bytes the machine signs for a result. */
export function encodeResultForSigning(result: { grantId: string; resultHash: string }): Uint8Array {
  return encode({ domain: RESULT_SIGNING_DOMAIN, grantId: result.grantId, resultHash: result.resultHash });
}

export interface VerifyMachineResultInput {
  readonly frame: MachineResultFrame;
  /** The machine public key pinned at enrollment (SPKI DER). */
  readonly machinePublicKey: Uint8Array;
  readonly verify: Ed25519Verify;
  readonly hash: HashBytes;
}

export type MachineResultVerdict = { readonly ok: true; readonly resultHash: string } | { readonly ok: false; readonly reason: MachineSignatureDenyReason };

/**
 * Recompute the result hash from the frame's own fields and verify the
 * machine's signature over `{grantId, resultHash}`. A result that fails here
 * is never delivered (invariant 7). Deny order: malformed → bad_signature.
 */
export function verifyMachineResult(input: VerifyMachineResultInput): MachineResultVerdict {
  const signature = decodeBase64(input.frame.sig);
  if (signature === null) return { ok: false, reason: 'malformed' };
  let resultHash: string;
  try {
    resultHash = resultHashForFrame(input.frame, input.hash);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const verdict = safeVerify(input.verify, encodeResultForSigning({ grantId: machineResultBindingId(input.frame), resultHash }), signature, input.machinePublicKey);
  return verdict.ok ? { ok: true, resultHash } : verdict;
}

// ---- revoke ----------------------------------------------------------------

export interface RevokeBinding {
  readonly envId: string;
  readonly enrollmentId: string;
  /** The server key id this enrollment pinned; the revoke must be signed by THAT key. */
  readonly keyId: string;
  /** ms since epoch; carried in the frame as `issuedAt`. */
  readonly issuedAt: number;
}

/** Canonical bytes the server signs for a revoke of the ENROLLMENT (unchanged by GA wave 2: an approval revoke uses its own domain and function). */
export function encodeRevokeForSigning(binding: RevokeBinding): Uint8Array {
  return encode({ domain: REVOKE_SIGNING_DOMAIN, envId: binding.envId, enrollmentId: binding.enrollmentId, keyId: binding.keyId, issuedAt: binding.issuedAt });
}

export interface ApprovalRevokeBinding extends RevokeBinding {
  /** The durable approval to delete — the challenge id the click was answered under. */
  readonly approvalId: string;
}

/** Canonical bytes the server signs to revoke ONE approval on the machine. This frame can only delete an approval; the one way the server can add one is a click it signs for a request the machine froze — the signed-in session's trust (ADR 0010, accepted consequence). */
export function encodeApprovalRevokeForSigning(binding: ApprovalRevokeBinding): Uint8Array {
  return encode({ domain: REVOKE_APPROVAL_SIGNING_DOMAIN, envId: binding.envId, enrollmentId: binding.enrollmentId, keyId: binding.keyId, issuedAt: binding.issuedAt, approvalId: binding.approvalId });
}

export interface VerifyRevokeInput extends RevokeBinding {
  readonly frame: RevokeFrame;
  /** The server public key the daemon pinned at enrollment (SPKI DER). */
  readonly serverPublicKey: Uint8Array;
  readonly verify: Ed25519Verify;
}

/**
 * The daemon's check before it honours a revoke (t08). `issuedAt` is taken
 * from the binding the daemon supplies, and must equal the frame's. A frame
 * carrying `approvalId` is verified under the approval-revoke domain over
 * THAT id; one without it under the enrollment-revoke domain — so a captured
 * approval revoke with the id stripped is `bad_signature`, never a key
 * deletion, and an enrollment revoke with an id added is `bad_signature`
 * too.
 */
export function verifyRevoke(input: VerifyRevokeInput): MachineSignatureVerdict {
  if (input.frame.issuedAt !== input.issuedAt) return { ok: false, reason: 'bad_signature' };
  const signature = decodeBase64(input.frame.sig);
  if (signature === null) return { ok: false, reason: 'malformed' };
  const binding = { envId: input.envId, enrollmentId: input.enrollmentId, keyId: input.keyId, issuedAt: input.issuedAt };
  const bytes = input.frame.approvalId !== undefined ? encodeApprovalRevokeForSigning({ ...binding, approvalId: input.frame.approvalId }) : encodeRevokeForSigning(binding);
  return safeVerify(input.verify, bytes, signature, input.serverPublicKey);
}

// ---- pause (STOP, GA wave 3) ----------------------------------------------

export interface PauseBinding extends RevokeBinding {
  /** ms since epoch — `drive_env_local.pausedAt` as stamped by the owner's Stop; carried in the frame. */
  readonly pausedAt: number;
}

/**
 * Canonical bytes the server signs for a STOP. Its own domain: a pause can
 * never be verified as an enrollment revoke or an approval revoke, and
 * neither of those can be verified as a pause. Binds the enrollment, the
 * pinned key, the issue time AND the pause it delivers.
 */
export function encodePauseForSigning(binding: PauseBinding): Uint8Array {
  return encode({ domain: PAUSE_SIGNING_DOMAIN, envId: binding.envId, enrollmentId: binding.enrollmentId, keyId: binding.keyId, issuedAt: binding.issuedAt, pausedAt: binding.pausedAt });
}

export interface VerifyPauseInput extends RevokeBinding {
  readonly frame: PauseFrame;
  readonly serverPublicKey: Uint8Array;
  readonly verify: Ed25519Verify;
}

/** The daemon's check before it honours a STOP: `issuedAt` from the daemon's binding must equal the frame's; the frame's `pausedAt` is under the signature. */
export function verifyPause(input: VerifyPauseInput): MachineSignatureVerdict {
  if (input.frame.issuedAt !== input.issuedAt) return { ok: false, reason: 'bad_signature' };
  const signature = decodeBase64(input.frame.sig);
  if (signature === null) return { ok: false, reason: 'malformed' };
  return safeVerify(input.verify, encodePauseForSigning({ envId: input.envId, enrollmentId: input.enrollmentId, keyId: input.keyId, issuedAt: input.issuedAt, pausedAt: input.frame.pausedAt }), signature, input.serverPublicKey);
}

// ---- access level (LEN-8) ----------------------------------------------------

export interface AccessLevelBinding extends RevokeBinding {
  /** The computer's access level as PageSpace stores it. */
  readonly level: AccessLevel;
}

/** Canonical bytes the server signs for an access-level update. Its own domain: it can never be verified as a pause or a revoke, and neither as a level. */
export function encodeAccessLevelForSigning(binding: AccessLevelBinding): Uint8Array {
  return encode({ domain: ACCESS_LEVEL_SIGNING_DOMAIN, envId: binding.envId, enrollmentId: binding.enrollmentId, keyId: binding.keyId, issuedAt: binding.issuedAt, level: binding.level });
}

export interface VerifyAccessLevelInput extends RevokeBinding {
  readonly frame: AccessLevelFrame;
  readonly serverPublicKey: Uint8Array;
  readonly verify: Ed25519Verify;
}

/** The daemon's check before it applies a level: `issuedAt` from the daemon's clock record must equal the frame's; the frame's `level` is under the signature. */
export function verifyAccessLevel(input: VerifyAccessLevelInput): MachineSignatureVerdict {
  if (input.frame.issuedAt !== input.issuedAt) return { ok: false, reason: 'bad_signature' };
  const signature = decodeBase64(input.frame.sig);
  if (signature === null) return { ok: false, reason: 'malformed' };
  return safeVerify(input.verify, encodeAccessLevelForSigning({ envId: input.envId, enrollmentId: input.enrollmentId, keyId: input.keyId, issuedAt: input.issuedAt, level: input.frame.level }), signature, input.serverPublicKey);
}

// ---- shared ----------------------------------------------------------------

function safeVerify(verify: Ed25519Verify, message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): MachineSignatureVerdict {
  let valid = false;
  try {
    valid = verify(message, signature, publicKey);
  } catch {
    valid = false;
  }
  return valid ? { ok: true } : { ok: false, reason: 'bad_signature' };
}

/**
 * Compare two digests without leaking how much matched. Re-exported for adapters that compare hashes they were handed.
 * @public Adapter API for the local-environments epic (#2590).
 */
export const digestsEqual = constantTimeEqual;
