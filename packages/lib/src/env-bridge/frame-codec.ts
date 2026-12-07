/**
 * The bridge wire protocol as pure data (invariant 6: the server never
 * compels — there is no privileged frame, and anything unknown or malformed is
 * dropped, never guessed).
 *
 * This module is the ENVELOPE layer only. It decides whether bytes off the
 * socket are one of the closed set of frames below, with every field the type
 * the rest of the daemon assumes. It deliberately does NOT interpret the grant
 * a `grant_*` frame carries: the grant is kept opaque (`Record<string,
 * unknown>`) so `verifyGrant` — the strict, signature-checking layer — is the
 * one place a grant is parsed and refused. Extra fields on the ENVELOPE are
 * stripped (a `isAdmin: true` riding on a frame changes nothing, because
 * authorization comes only from the grant); extra fields INSIDE the grant
 * survive to the strict layer so it can refuse them.
 *
 * `decodeFrame` is total: it never throws, and it checks size in BYTES before
 * parsing so an oversized frame costs nothing. Deny reasons are a closed
 * union: `oversized` → `malformed` (structure) → `unknown_type` → `bad_base64`
 * (a structurally valid frame whose only defect is a `*B64`/`sig` field).
 */
import { z } from 'zod';
import { SENSITIVE_WRITE_REASONS } from './classify-write';
import { accessLevelSchema } from './access-level';
import { ALWAYS_ASK_COMMAND_REASONS } from './always-ask';
import { heldApprovalsSchema } from './held-approvals';

/** Strict base64 (standard alphabet, correct padding); the empty string is allowed. */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BAD_BASE64 = 'bad_base64';

const b64 = z.string().refine((value) => BASE64_RE.test(value), { message: BAD_BASE64 });
const nonEmpty = z.string().min(1);
const nonNegInt = z.number().int().nonnegative();
const posInt = z.number().int().positive();
/**
 * How many files one write grant may carry (hardening A4). A write is a single
 * agent tool call, so a handful is the real shape; the cap exists so that a
 * request the owner may be asked to approve is always one a person can read,
 * and so that no single grant can rewrite a tree. Over the cap the frame is
 * refused whole — never truncated, never partially written.
 */
export const MAX_FS_WRITE_FILES = 32;
/**
 * The largest RAW chunk one `pty_data` / `pty_input` frame may carry. Far
 * under any frame limit on purpose: a terminal is a stream, and a small,
 * fixed chunk keeps one frame from monopolising the socket the exec and fs
 * results share. A sender splits; a receiver refuses anything bigger as
 * malformed.
 */
export const MAX_PTY_CHUNK_BYTES = 64 * 1024;
const MAX_PTY_CHUNK_B64_CHARS = Math.ceil(MAX_PTY_CHUNK_BYTES / 3) * 4;
const ptyChunkB64 = b64.refine((value) => value.length <= MAX_PTY_CHUNK_B64_CHARS, { message: 'pty chunk over MAX_PTY_CHUNK_BYTES' });
/** The signals the server may ask a PTY to receive — a closed set, never a free string the daemon would hand to `kill`. */
export const PTY_KILL_SIGNALS = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGKILL'] as const;
export type PtyKillSignal = (typeof PTY_KILL_SIGNALS)[number];
/** The grant travels opaque; `verifyGrant` is the strict parser. */
const opaqueGrant = z.record(z.string(), z.unknown());

const capabilitiesSchema = z.object({
  shell: z.boolean(),
  pty: z.boolean(),
  fs: z.boolean(),
  checkpoint: z.boolean(),
});

// ---- machine → server -----------------------------------------------------

/**
 * `daemonEpoch` (GA wave 3, Codex P2 #7): a random id per daemon PROCESS, attested inside the signed hello bytes — a restart changes it, a reconnect does not.
 * `approvals` (LEN-36): the approvals the machine holds right now, bounded, inside the signed bytes — so the server's approvals
 * list can show (and revoke) every one of them. Machine → server only: no frame carries an approval the other way.
 */
const hello = z.object({ type: z.literal('hello'), envId: nonEmpty, capabilities: capabilitiesSchema, policyDigest: z.string(), daemonEpoch: nonEmpty, approvals: heldApprovalsSchema, sig: b64 });
/**
 * `remembered` (LEN-29): present on the answer to a CLICK re-issue only, and
 * signed — whether the machine STORED the approval the click named. A click
 * the machine let through without asking (the level was raised meanwhile, or
 * an approval already covered it) stores nothing, and the server mirrors an
 * approval into settings only when the machine says it holds one.
 */
const remembered = z.boolean().optional();
const execResult = z.object({ type: z.literal('exec_result'), grantId: nonEmpty, exitCode: z.number().int(), stdoutB64: b64, stderrB64: b64, truncated: z.boolean(), remembered, sig: b64 });
const fsReadResult = z.object({ type: z.literal('fs_read_result'), grantId: nonEmpty, found: z.boolean(), contentB64: b64.optional(), remembered, sig: b64 });
const fsWriteResult = z.object({ type: z.literal('fs_write_result'), grantId: nonEmpty, ok: z.boolean(), error: z.string().optional(), remembered, sig: b64 });
/**
 * The request a daemon FROZE under a pending chat approval (GA wave 2): the
 * exact normalised request the owner's card shows and the machine will
 * byte-compare a click against. Carried on a `grant_denied` whose reason is
 * `ask_pending:<challengeId>`; covered by the result signature like every
 * other payload field, so the card shows what the machine signed.
 */
const pendingRequest = z
  .object({
    op: z.enum(['exec', 'fs_read', 'fs_write', 'pty_open']),
    cmd: z.string().optional(),
    args: z.array(z.string()).optional(),
    cwd: nonEmpty,
    paths: z.array(z.string()),
    /** Index-aligned with `paths`, for `fs_write` only (hardening A1) — part of the normalised request, so the card shows the mode that was actually signed for. */
    writeModes: z.array(nonNegInt.nullable()).optional(),
    env: z.record(z.string(), z.string()),
    timeoutMs: posInt,
    maxBytes: posInt,
    clamped: z.boolean(),
  })
  .strict();
/**
 * What the machine determined about each file of a pending WRITE (hardening
 * A7): its size, the mode it would be given, and — in the machine's OWN
 * vocabulary, from the closed set `classify-write.ts` mints — why it was
 * escalated, or `null` for an ordinary file in a mixed request. The card
 * renders these rather than any paraphrase, and the CONTENT never travels:
 * a byte count says what will be written without making the bytes themselves
 * something a browser has to render. Covered by the result signature like
 * every other payload field.
 */
const pendingWriteFile = z.object({ path: nonEmpty, mode: nonNegInt.nullable(), bytes: nonNegInt, reason: z.enum(SENSITIVE_WRITE_REASONS).nullable() }).strict();
/**
 * `coverage` (LEN-3/LEN-4) is the MACHINE'S own word for what a remembered
 * approval of this request would cover — programs, this one exact command, a
 * folder, specific files, or nothing — so the card never composes that
 * sentence itself. `alwaysAsk` (LEN-9) is present only when the always-ask
 * seatbelt fired, in its closed vocabulary. Both are optional so a daemon
 * that predates them still has its frames accepted.
 */
const pendingApproval = z
  .object({
    challengeId: nonEmpty,
    expiresAt: nonNegInt,
    request: pendingRequest,
    files: z.array(pendingWriteFile).max(MAX_FS_WRITE_FILES).optional(),
    coverage: z.enum(['program', 'command', 'folder', 'file', 'never']).optional(),
    alwaysAsk: z.enum(ALWAYS_ASK_COMMAND_REASONS).optional(),
  })
  .strict();
const grantDenied = z.object({ type: z.literal('grant_denied'), grantId: nonEmpty, reason: nonEmpty, pending: pendingApproval.optional(), sig: b64 });
/**
 * The machine's signed acknowledgement of an access-level update (LEN-8):
 * the level it was sent, the level it EFFECTIVELY applies once its own policy
 * file is taken into account (a policy can lower, never raise; `null` when
 * the machine has no usable policy and so runs nothing at all), and whether it
 * applied this update at all. Bound to `access-level:<envId>:<issuedAt>`.
 */
const accessLevelResult = z.object({ type: z.literal('access_level_result'), envId: nonEmpty, issuedAt: nonNegInt, level: accessLevelSchema, effectiveLevel: accessLevelSchema.nullable(), applied: z.boolean(), sig: b64 });
/**
 * PTY frames ([D-2], M2 — `pty-channel.ts`). `pty_opened` answers the
 * `grant_pty_open` and is a SIGNED machine result like every other answer to
 * a grant (invariant 7): it carries the machine's ephemeral X25519 key, so the
 * per-session channel keys both sides derive are bound to a key the enrolled
 * machine vouched for. Every frame AFTER the open — either direction — carries
 * a strictly increasing `seq` and a `mac` under the session's direction key:
 * nothing can be injected, dropped, reordered or replayed between the two ends
 * without the receiver refusing it.
 */
const ptyOpened = z.object({ type: z.literal('pty_opened'), grantId: nonEmpty, sessionId: nonEmpty, ephPub: b64, sig: b64 });
const ptyData = z.object({ type: z.literal('pty_data'), sessionId: nonEmpty, seq: nonNegInt, dataB64: ptyChunkB64, mac: b64 });
const ptyExit = z.object({ type: z.literal('pty_exit'), sessionId: nonEmpty, seq: nonNegInt, code: z.number().int(), mac: b64 });
const pong = z.object({ type: z.literal('pong'), ts: nonNegInt });
/**
 * In-band renewal of the socket's `env:bridge` session (M2). The token is one
 * the daemon just EARNED through the machine-key challenge (`/api/env-bridge/
 * token`), exactly as it earns the one it connects with; the server validates
 * it under the same rules as the upgrade (type, scope, bound to this env, the
 * enrollment live and owned by the token's user) and moves the socket's
 * expiry to it. Without this the server closes every socket when its token
 * expires, and a terminal — whose channel lives with its socket — would die
 * every few minutes. A server that predates it drops the frame
 * (`unknown_type`), and the socket simply cycles as it always did.
 */
const sessionRenew = z.object({ type: z.literal('session_renew'), token: nonEmpty });
/** The machine's signed acknowledgement of an approval revoke (GA wave 2): exactly this many rows were deleted for this id. */
const approvalRevokeResult = z.object({ type: z.literal('approval_revoke_result'), approvalId: nonEmpty, removed: nonNegInt, sig: b64 });
/**
 * The machine's signed acknowledgement of a STOP (GA wave 3): for the pause
 * stamped at `pausedAt` on `envId`, this many in-flight process groups were
 * killed. Carries the env so its binding id (`pause:<envId>:<pausedAt>`) is
 * derivable from the frame alone; the server still refuses one arriving on
 * another env's socket.
 */
const pauseResult = z.object({ type: z.literal('pause_result'), envId: nonEmpty, pausedAt: nonNegInt, killed: nonNegInt, sig: b64 });

// ---- server → machine -----------------------------------------------------

const grantExec = z.object({
  type: z.literal('grant_exec'),
  grant: opaqueGrant,
  sig: b64,
  cmd: z.string(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().optional(),
  maxBytes: z.number().optional(),
});
const grantFsRead = z.object({ type: z.literal('grant_fs_read'), grant: opaqueGrant, sig: b64, paths: z.array(z.string()) });
/**
 * A POSIX permission mode, and no more (hardening A4). `mode` is chosen by
 * whoever composed the frame and is applied to EXISTING files, so setuid,
 * setgid and the sticky bit (`0o7000`) are refused outright here rather than
 * escalated: they are not a thing an owner should be asked to adjudicate in a
 * chat card. `0o755` stays legal at this layer — the executable bit is a
 * question for the owner (`classify-write.ts`), not an envelope error.
 */
const fileMode = nonNegInt.refine((mode) => (mode & ~0o777) === 0, { message: 'mode must be within 0o777; setuid, setgid and sticky are refused' });
const grantFsWrite = z.object({
  type: z.literal('grant_fs_write'),
  grant: opaqueGrant,
  sig: b64,
  files: z.array(z.object({ path: z.string(), contentB64: b64, mode: fileMode.optional() })).max(MAX_FS_WRITE_FILES),
});
const grantPtyOpen = z.object({
  type: z.literal('grant_pty_open'),
  grant: opaqueGrant,
  sig: b64,
  cols: posInt,
  rows: posInt,
  cwd: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  /** The server's ephemeral X25519 public key (raw 32 bytes, base64) — inside the grant's `argsHash`, so it cannot be swapped in flight. */
  ephPub: b64,
});
const ptyInput = z.object({ type: z.literal('pty_input'), sessionId: nonEmpty, seq: nonNegInt, dataB64: ptyChunkB64, mac: b64 });
const ptyResize = z.object({ type: z.literal('pty_resize'), sessionId: nonEmpty, seq: nonNegInt, cols: posInt, rows: posInt, mac: b64 });
const ptyKill = z.object({ type: z.literal('pty_kill'), sessionId: nonEmpty, seq: nonNegInt, signal: z.enum(PTY_KILL_SIGNALS).optional(), mac: b64 });
/** `approvalId` present ⇒ revoke ONE durable approval on the machine (GA wave 2); absent ⇒ revoke the enrollment (delete the key). Signed under different domains, so neither can be turned into the other. */
const revoke = z.object({ type: z.literal('revoke'), sig: b64, issuedAt: nonNegInt, reason: z.string().optional(), approvalId: nonEmpty.optional() });
const ping = z.object({ type: z.literal('ping'), ts: nonNegInt });
/**
 * STOP (GA wave 3): server → machine, signed under its OWN domain
 * (`pause/v1`) over `{envId, enrollmentId, keyId, issuedAt, pausedAt}` by the
 * key the enrollment pinned — so a pause can never be replayed as a revoke
 * nor a revoke as a pause. Carries no approval id and can add nothing: on a
 * verified pause the daemon kills what it is running, drops its pending
 * challenges, acks with `pause_result`, and STAYS connected.
 */
const pause = z.object({ type: z.literal('pause'), sig: b64, issuedAt: nonNegInt, pausedAt: nonNegInt });
/**
 * The computer's ACCESS LEVEL (LEN-8), server → machine, signed under its own
 * domain (`access-level/v1`) over `{envId, enrollmentId, keyId, issuedAt,
 * level}` by the key the enrollment pinned — the same shape as STOP. Sent on
 * every authorized hello and whenever the owner changes the level, so the
 * machine holds the level PageSpace stores and applies the lower of it and
 * its own policy file. It carries nothing but the level: the frame can narrow
 * or widen what the machine pre-approves, never add an approval or touch the
 * key. The machine acks with a signed `access_level_result`.
 */
const accessLevel = z.object({ type: z.literal('access_level'), sig: b64, issuedAt: nonNegInt, level: accessLevelSchema });

const frameSchema = z.discriminatedUnion('type', [
  hello, execResult, fsReadResult, fsWriteResult, grantDenied, approvalRevokeResult, pauseResult, accessLevelResult, ptyOpened, ptyData, ptyExit, pong, sessionRenew,
  grantExec, grantFsRead, grantFsWrite, grantPtyOpen, ptyInput, ptyResize, ptyKill, revoke, pause, accessLevel, ping,
]);

export type Frame = z.infer<typeof frameSchema>;
/** The frozen request a `grant_denied ask_pending:<id>` carries. */
export type PendingApproval = z.infer<typeof pendingApproval>;
export type FrameType = Frame['type'];

/** The closed set. A `type` outside it is `unknown_type`, full stop. */
export const FRAME_TYPES: ReadonlySet<FrameType> = new Set<FrameType>([
  'hello', 'exec_result', 'fs_read_result', 'fs_write_result', 'grant_denied', 'approval_revoke_result', 'pause_result', 'access_level_result', 'pty_opened', 'pty_data', 'pty_exit', 'pong', 'session_renew',
  'grant_exec', 'grant_fs_read', 'grant_fs_write', 'grant_pty_open', 'pty_input', 'pty_resize', 'pty_kill', 'revoke', 'pause', 'access_level', 'ping',
]);

/**
 * The closed set split by DIRECTION. A socket end only ever accepts frames
 * from the other direction: the server drops a `grant_exec` arriving from a
 * machine (nobody grants the server anything) and the daemon drops an
 * `exec_result` arriving from the server. Every frame type is in exactly one.
 */
export const MACHINE_TO_SERVER_FRAME_TYPES: ReadonlySet<FrameType> = new Set<FrameType>([
  'hello', 'exec_result', 'fs_read_result', 'fs_write_result', 'grant_denied', 'approval_revoke_result', 'pause_result', 'access_level_result', 'pty_opened', 'pty_data', 'pty_exit', 'pong', 'session_renew',
]);
export const SERVER_TO_MACHINE_FRAME_TYPES: ReadonlySet<FrameType> = new Set<FrameType>([
  'grant_exec', 'grant_fs_read', 'grant_fs_write', 'grant_pty_open', 'pty_input', 'pty_resize', 'pty_kill', 'revoke', 'pause', 'access_level', 'ping',
]);

export function isMachineToServerFrame(frame: Frame): boolean {
  return MACHINE_TO_SERVER_FRAME_TYPES.has(frame.type);
}

export type DecodeFrameReason = 'oversized' | 'malformed' | 'unknown_type' | 'bad_base64';
export type DecodeFrameVerdict = { readonly ok: true; readonly frame: Frame } | { readonly ok: false; readonly reason: DecodeFrameReason };

export interface FrameLimits {
  /** Maximum wire size in BYTES; checked before parsing. */
  readonly maxFrameBytes: number;
}

/**
 * Bytes an `fs_read_result` spends on everything BUT the content: the JSON
 * envelope, a grantId, `found`, and a base64 Ed25519 signature (88 chars).
 * Generous on purpose — a grantId is ~42 chars today, this allows ~300.
 */
export const FS_READ_ENVELOPE_OVERHEAD_BYTES = 512;

/**
 * The largest RAW file an `fs_read_result` can carry and still decode under
 * `limits.maxFrameBytes` on the other end: base64 expands 3 → 4, and the
 * envelope needs its own room. A daemon must check the file's size against
 * this BEFORE reading it — a bigger file would be read, encoded, sent, and
 * refused as oversized by the server, so the request could never get a
 * usable answer.
 */
export function fsReadContentCeiling(limits: FrameLimits): number {
  const forContent = limits.maxFrameBytes - FS_READ_ENVELOPE_OVERHEAD_BYTES;
  return forContent <= 0 ? 0 : Math.floor(forContent / 4) * 3;
}

/**
 * The largest RAW stdout+stderr total an `exec_result` can carry and still
 * decode under `limits.maxFrameBytes`. Both streams are base64 (3 → 4) and
 * share the frame with the signed envelope, so the daemon must clamp the
 * command's captured-output cap to this BEFORE running — a policy `maxBytes`
 * near or above the frame limit would otherwise produce a completed reply the
 * server rejects as oversized. Same allowance as `fsReadContentCeiling`; the
 * exec envelope's extra field name and `exitCode`/`truncated` fit inside it.
 */
export function execOutputCeiling(limits: FrameLimits): number {
  return fsReadContentCeiling(limits);
}

function reject(reason: DecodeFrameReason): DecodeFrameVerdict {
  return { ok: false, reason };
}

/** Serialize a frame for the wire: one line of JSON, no embedded newlines. */
export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame);
}

/**
 * Decode bytes off the wire (a string) or an already-parsed value into a
 * frame. Total: never throws.
 * @returns the typed frame with envelope extras stripped, or a closed-union reason.
 */
export function decodeFrame(raw: unknown, limits: FrameLimits): DecodeFrameVerdict {
  let value: unknown;
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > limits.maxFrameBytes) return reject('oversized');
    try {
      value = JSON.parse(raw);
    } catch {
      return reject('malformed');
    }
  } else {
    // An already-parsed object must face the SAME size limit it would have
    // faced on the wire, or the limit is bypassable by any transport that
    // hands us objects (Codex P2 on PR #2529). Serializing to measure is the
    // equivalent bounded check; anything unserializable is malformed.
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(raw);
    } catch {
      return reject('malformed');
    }
    if (serialized === undefined) return reject('malformed');
    if (Buffer.byteLength(serialized, 'utf8') > limits.maxFrameBytes) return reject('oversized');
    value = raw;
  }

  if (value === null || typeof value !== 'object' || Array.isArray(value)) return reject('malformed');
  const type = (value as { type?: unknown }).type;
  if (typeof type !== 'string') return reject('malformed');
  if (!FRAME_TYPES.has(type as FrameType)) return reject('unknown_type');

  const parsed = frameSchema.safeParse(value);
  if (parsed.success) return { ok: true, frame: parsed.data };
  // A frame whose ONLY defects are base64 fields is reported as bad_base64;
  // any structural defect wins as malformed.
  const onlyBase64 = parsed.error.issues.length > 0 && parsed.error.issues.every((issue) => issue.message === BAD_BASE64);
  return reject(onlyBase64 ? 'bad_base64' : 'malformed');
}
